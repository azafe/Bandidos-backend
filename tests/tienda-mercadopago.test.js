// Pago con Mercado Pago en la tienda (etapa 3), contra PostgreSQL embebido y
// con la API de Mercado Pago simulada.
//
// Lo importante:
// - el token del local se guarda cifrado y nunca vuelve; solo el admin lo carga;
// - Mercado Pago se ofrece solo si el local lo conectó;
// - el aviso de Mercado Pago no se cree: se consulta el pago y se controla que
//   sea de ese pedido y por ese monto;
// - si no se puede armar el pago, el pedido igual queda y se puede reintentar.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import jwt from "jsonwebtoken";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL ||= "postgresql://localhost:5432/unused";
process.env.JWT_SECRET ||= "test-secret";
process.env.MP_TOKEN_KEY = crypto.randomBytes(32).toString("base64");
process.env.BACKEND_PUBLIC_URL = "https://api.bandidos.test";
process.env.PUBLIC_APP_URL = "https://panel.bandidos.test";
const { app } = await import("../src/index.js");
const { pool } = await import("../src/db.js");
const mp = await import("../src/mercadoPago.js");

const uid = () => crypto.randomUUID();
const TOKEN_OK = "APP_USR-1234567890123456-112233-abcdefabcdefabcdefabcdefabcdef12-987654321";

async function createDb() {
  const db = new PGlite({ parsers: { 1082: (value) => value } });
  await db.exec(`
    CREATE TABLE tenants(id uuid PRIMARY KEY,name text,status text DEFAULT 'active',suspended_reason text,
      logo_url text,primary_color text,secondary_color text,enabled_modules jsonb);
    CREATE TABLE employees(id uuid PRIMARY KEY,tenant_id uuid,name text,status text,is_driver boolean);
    CREATE TABLE users(id uuid PRIMARY KEY,tenant_id uuid REFERENCES tenants(id),role text,email text,chofer_id uuid,employee_id uuid);
    CREATE TABLE pets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text NOT NULL,owner_name text,owner_phone text,
      archived_at timestamptz,created_at timestamptz DEFAULT now(),tenant_id uuid);
    CREATE TABLE payment_methods(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text,tenant_id uuid);
    CREATE TABLE booking_settings(tenant_id uuid PRIMARY KEY REFERENCES tenants(id),enabled boolean NOT NULL DEFAULT false,
      slug text UNIQUE,address text,whatsapp text,updated_at timestamptz DEFAULT now());
    CREATE TABLE petshop_products(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text NOT NULL,sku text,category text,supplier_id uuid,
      cost numeric(12,2) NOT NULL DEFAULT 0,price numeric(12,2) NOT NULL,stock int NOT NULL DEFAULT 0,stock_min int NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),tenant_id uuid NOT NULL REFERENCES tenants(id));
    CREATE TABLE petshop_sales(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),date date NOT NULL,customer_id uuid,stylist_id uuid,
      payment_method_id uuid NOT NULL,notes text,total numeric(12,2) NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now(),tenant_id uuid NOT NULL);
    CREATE TABLE petshop_sale_items(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),sale_id uuid NOT NULL REFERENCES petshop_sales(id) ON DELETE CASCADE,
      product_id uuid NOT NULL REFERENCES petshop_products(id) ON DELETE RESTRICT,quantity int NOT NULL,unit_price numeric(12,2) NOT NULL,tenant_id uuid);
    CREATE TABLE petshop_stock_movements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),date date NOT NULL,
      product_id uuid NOT NULL REFERENCES petshop_products(id) ON DELETE RESTRICT,type text NOT NULL CHECK (type IN ('in','out','adjust')),
      quantity int NOT NULL,note text,created_at timestamptz NOT NULL DEFAULT now(),tenant_id uuid NOT NULL REFERENCES tenants(id));
  `);
  const migrate = async () => {
    for (const file of ["030_petshop_stock_conteo.sql", "038_tienda_online.sql", "039_tienda_pedidos.sql", "040_tienda_mercadopago.sql"]) {
      await db.exec(await readFile(new URL(`../db/migrations/${file}`, import.meta.url), "utf8"));
    }
  };
  let tail = Promise.resolve();
  const query = async (sql, params = []) => {
    const result = await db.query(sql, params);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  };
  return {
    db,
    query,
    migrate,
    async connect() {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      return { query, release };
    }
  };
}

test("Mercado Pago: cifrado, estados, control del pago y preferencia", () => {
  const key = mp.tokenKey();
  assert.ok(key, "lee MP_TOKEN_KEY");
  const blob = mp.encryptToken(TOKEN_OK, key);
  assert.equal(blob.includes(TOKEN_OK), false);
  assert.equal(mp.decryptToken(blob, key), TOKEN_OK);
  assert.throws(() => mp.decryptToken(blob, crypto.randomBytes(32)));
  assert.equal(mp.tokenKey({ MP_TOKEN_KEY: "corta" }), null);
  assert.equal(mp.tokenKey({}), null);

  assert.equal(mp.looksLikeAccessToken(TOKEN_OK), true);
  assert.equal(mp.looksLikeAccessToken("TEST-1234567890123456-abcdefabcdef"), true);
  assert.equal(mp.looksLikeAccessToken("hola"), false);

  assert.equal(mp.pagoEstadoDesde("approved"), "aprobado");
  assert.equal(mp.pagoEstadoDesde("in_process"), "pendiente");
  assert.equal(mp.pagoEstadoDesde("rejected"), "rechazado");
  assert.equal(mp.pagoEstadoDesde("refunded"), "devuelto");
  assert.equal(mp.pagoEstadoDesde("raro"), null);

  const pedido = { id: "p1", total: "27900.00" };
  assert.equal(mp.pagoCorrespondeAlPedido({ external_reference: "p1", transaction_amount: 27900, currency_id: "ARS" }, pedido), true);
  assert.equal(mp.pagoCorrespondeAlPedido({ external_reference: "otro", transaction_amount: 27900 }, pedido), false);
  assert.equal(mp.pagoCorrespondeAlPedido({ external_reference: "p1", transaction_amount: 100 }, pedido), false);
  assert.equal(mp.pagoCorrespondeAlPedido({ external_reference: "p1", transaction_amount: 27900, currency_id: "USD" }, pedido), false);

  const pref = mp.buildPreference({
    pedido: { id: "p1", code: "BND-ABCD", customer_name: "Ana" },
    items: [{ product_id: "x", name: "Shampoo", quantity: 2, unit_price: "9500.00" }],
    backUrl: "https://panel/tienda/b?pedido=t",
    notificationUrl: "https://api/webhook/t",
    businessName: "Bandidos Peluquería Canina Tucumán"
  });
  assert.deepEqual(pref.items, [{ id: "x", title: "Shampoo", quantity: 2, unit_price: 9500, currency_id: "ARS" }]);
  assert.equal(pref.external_reference, "p1");
  assert.equal(pref.auto_return, "approved");
  assert.equal(pref.statement_descriptor.length <= 22, true);
});

test("Mercado Pago: conexión del local, pago, aviso y reintento", async (t) => {
  const db = await createDb();
  const A = uid(), B = uid();
  await db.query("INSERT INTO tenants(id,name) VALUES($1,'Bandidos'),($2,'Otro local')", [A, B]);
  await db.query("INSERT INTO booking_settings(tenant_id,slug,whatsapp) VALUES($1,'bandidos','3815551234'),($2,'otro',null)", [A, B]);
  await db.migrate();
  await db.query("UPDATE booking_settings SET tienda_enabled = true");
  const prod = uid(), prodB = uid();
  await db.query("INSERT INTO petshop_products(id,name,price,stock,tenant_id,en_tienda) VALUES($1,'Shampoo',9500,10,$2,true),($3,'De B',100,5,$4,true)", [prod, A, prodB, B]);

  const tokens = {};
  for (const [key, tenant, role] of [["admin", A, "admin"], ["staff", A, "staff"], ["adminB", B, "admin"]]) {
    const id = uid();
    await db.query("INSERT INTO users(id,tenant_id,role,email) VALUES($1,$2,$3,$4)", [id, tenant, role, `${key}@test.com`]);
    tokens[key] = jwt.sign({ sub: id, role, tenant_id: tenant }, process.env.JWT_SECRET);
  }

  // API de Mercado Pago simulada.
  const llamadas = { prefs: [], payments: {} };
  let prefFalla = false;
  const original = { ...mp.mpApi };
  mp.mpApi.me = async (token) => {
    if (token !== TOKEN_OK) throw Object.assign(new Error("invalid"), { status: 401 });
    return { id: 1, nickname: "BANDIDOS.PELU" };
  };
  mp.mpApi.createPreference = async (token, pref) => {
    assert.equal(token, TOKEN_OK, "usa el token del local");
    if (prefFalla) throw Object.assign(new Error("down"), { status: 500 });
    llamadas.prefs.push(pref);
    return { id: `pref-${llamadas.prefs.length}`, init_point: `https://mp.test/checkout/${llamadas.prefs.length}` };
  };
  mp.mpApi.getPayment = async (token, id) => {
    assert.equal(token, TOKEN_OK);
    const p = llamadas.payments[id];
    if (!p) throw Object.assign(new Error("not found"), { status: 404 });
    return p;
  };

  const old = { query: pool.query, connect: pool.connect };
  pool.query = db.query;
  pool.connect = db.connect;
  const server = app.listen(0);
  await once(server, "listening");
  t.after(() => {
    server.close();
    pool.query = old.query;
    pool.connect = old.connect;
    Object.assign(mp.mpApi, original);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = (method, path, body, token) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });

  // Conectar: solo admin, token con forma válida y aceptado por Mercado Pago.
  const estado0 = await (await req("GET", "/v2/tienda/mercadopago", null, tokens.admin)).json();
  assert.deepEqual([estado0.server_ready, estado0.connected], [true, false]);
  assert.equal((await req("GET", "/v2/tienda/mercadopago", null, tokens.staff)).status, 403);
  assert.equal((await req("PUT", "/v2/tienda/mercadopago", { access_token: TOKEN_OK }, tokens.staff)).status, 403);
  assert.equal((await req("PUT", "/v2/tienda/mercadopago", { access_token: "cualquier-cosa-que-no-es-token" }, tokens.admin)).status, 400);
  const rechazado = await req("PUT", "/v2/tienda/mercadopago", { access_token: "APP_USR-0000000000000000-000000-ffffffffffffffffffffffffffffffff-1" }, tokens.admin);
  assert.equal((await rechazado.json()).code, "TOKEN_REJECTED");
  const conectado = await (await req("PUT", "/v2/tienda/mercadopago", { access_token: TOKEN_OK }, tokens.admin)).json();
  assert.deepEqual([conectado.connected, conectado.token_last4, conectado.account_nickname], [true, TOKEN_OK.slice(-4), "BANDIDOS.PELU"]);
  const guardado = (await db.query("SELECT access_token_enc FROM tienda_mercadopago WHERE tenant_id=$1", [A])).rows[0];
  assert.equal(guardado.access_token_enc.includes(TOKEN_OK), false, "el token queda cifrado");
  const estado1 = await (await req("GET", "/v2/tienda/mercadopago", null, tokens.admin)).json();
  assert.equal(JSON.stringify(estado1).includes(TOKEN_OK), false, "el token nunca vuelve");

  // La vitrina ofrece Mercado Pago solo al local conectado.
  assert.equal((await (await req("GET", "/public/tienda/bandidos")).json()).mp_enabled, true);
  assert.equal((await (await req("GET", "/public/tienda/otro")).json()).mp_enabled, false);
  const sinMp = await req("POST", "/public/tienda/otro/pedidos", {
    name: "Ana", phone: "381 444 5566", delivery: "retiro", payment: "mercadopago", items: [{ product_id: prodB, quantity: 1 }]
  });
  assert.equal(sinMp.status, 400);

  // Pedido con Mercado Pago: sale con la URL de pago y la preferencia bien armada.
  const pedidoBody = { name: "Ana Gómez", phone: "381 444 5566", delivery: "retiro", payment: "mercadopago", items: [{ product_id: prod, quantity: 2 }] };
  const creado = await req("POST", "/public/tienda/bandidos/pedidos", pedidoBody);
  assert.equal(creado.status, 201);
  const pedido = await creado.json();
  assert.equal(pedido.checkout_url, "https://mp.test/checkout/1");
  assert.equal(pedido.payment_error, null);
  assert.match(pedido.token, /^[a-f0-9]{48}$/);
  const fila = (await db.query("SELECT * FROM tienda_pedidos WHERE code=$1", [pedido.code])).rows[0];
  assert.equal(fila.pago_estado, "pendiente");
  assert.equal(fila.mp_preference_id, "pref-1");
  const pref = llamadas.prefs[0];
  assert.equal(pref.external_reference, fila.id);
  assert.equal(pref.notification_url, `https://api.bandidos.test/public/mercadopago/webhook/${pedido.token}`);
  assert.equal(pref.back_urls.success, `https://panel.bandidos.test/tienda/bandidos?pedido=${pedido.token}`);
  assert.deepEqual(pref.items.map((i) => [i.title, i.quantity, i.unit_price]), [["Shampoo", 2, 9500]]);

  // El cliente ve su pedido con el token; con otro local o un token inventado, no.
  const visto = await (await req("GET", `/public/tienda/bandidos/pedidos/${pedido.token}`)).json();
  assert.deepEqual([visto.code, visto.pago_estado, visto.total, visto.customer_first_name], [pedido.code, "pendiente", 19000, "Ana"]);
  assert.equal(JSON.stringify(visto).includes("381"), false, "no muestra el celular");
  assert.equal((await req("GET", `/public/tienda/otro/pedidos/${pedido.token}`)).status, 404);
  assert.equal((await req("GET", `/public/tienda/bandidos/pedidos/${"a".repeat(48)}`)).status, 404);

  // Avisos que no corresponden: no cambian nada.
  const webhook = (paymentId, token = pedido.token) =>
    req("POST", `/public/mercadopago/webhook/${token}?type=payment&data.id=${paymentId}`, { type: "payment", data: { id: paymentId } });
  llamadas.payments["111"] = { id: 111, status: "approved", external_reference: "otro-pedido", transaction_amount: 19000, currency_id: "ARS" };
  llamadas.payments["222"] = { id: 222, status: "approved", external_reference: fila.id, transaction_amount: 1, currency_id: "ARS" };
  assert.equal((await webhook("111")).status, 200);
  assert.equal((await webhook("222")).status, 200);
  assert.equal((await webhook("999")).status, 500, "si no se pudo consultar, Mercado Pago reintenta");
  assert.equal((await req("POST", `/public/mercadopago/webhook/${pedido.token}?topic=merchant_order&id=5`)).status, 200);
  assert.equal((await db.query("SELECT pago_estado FROM tienda_pedidos WHERE id=$1", [fila.id])).rows[0].pago_estado, "pendiente");

  // Aviso verdadero: queda pagado.
  llamadas.payments["333"] = { id: 333, status: "approved", external_reference: fila.id, transaction_amount: 19000, currency_id: "ARS" };
  assert.equal((await webhook("333")).status, 200);
  const pagado = (await db.query("SELECT pago_estado, mp_payment_id, pagado_at, status FROM tienda_pedidos WHERE id=$1", [fila.id])).rows[0];
  assert.deepEqual([pagado.pago_estado, pagado.mp_payment_id, Boolean(pagado.pagado_at), pagado.status], ["aprobado", "333", true, "nuevo"]);
  assert.equal((await webhook("333")).status, 200, "el aviso repetido no rompe nada");

  // El panel lo muestra pagado; ya no se puede volver a pagar.
  const lista = await (await req("GET", "/v2/tienda/pedidos", null, tokens.admin)).json();
  assert.equal(lista.items.find((p) => p.code === pedido.code).pago_estado, "aprobado");
  assert.equal((await req("POST", `/public/tienda/bandidos/pedidos/${pedido.token}/pagar`)).status, 409);

  // Si Mercado Pago no responde al armar el pago, el pedido queda y se reintenta.
  prefFalla = true;
  const conError = await (await req("POST", "/public/tienda/bandidos/pedidos", { ...pedidoBody, phone: "11 2222 3333" })).json();
  assert.deepEqual([conError.checkout_url, conError.payment_error], [null, "MP_ERROR"]);
  assert.equal((await db.query("SELECT pago_estado FROM tienda_pedidos WHERE code=$1", [conError.code])).rows[0].pago_estado, "error");
  assert.equal((await req("POST", `/public/tienda/bandidos/pedidos/${conError.token}/pagar`)).status, 502);
  prefFalla = false;
  const reintento = await (await req("POST", `/public/tienda/bandidos/pedidos/${conError.token}/pagar`)).json();
  assert.match(reintento.checkout_url, /^https:\/\/mp\.test\/checkout\//);

  // Otro local no ve la conexión; desconectar apaga la opción.
  assert.equal((await (await req("GET", "/v2/tienda/mercadopago", null, tokens.adminB)).json()).connected, false);
  await req("DELETE", "/v2/tienda/mercadopago", null, tokens.admin);
  assert.equal((await (await req("GET", "/public/tienda/bandidos")).json()).mp_enabled, false);
});
