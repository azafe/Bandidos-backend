// Pedidos de la tienda online (etapa 2), contra PostgreSQL embebido: la
// migración 039, el pedido público y el circuito del panel.
//
// Lo importante:
// - el pedido se guarda con los precios del servidor y no toca el stock;
// - solo se piden productos publicados, con stock, del mismo local;
// - confirmar crea la venta del PetShop y descuenta stock; cancelar un
//   confirmado la borra y lo devuelve;
// - un local no ve ni toca los pedidos de otro;
// - el pedido aparece en la ficha de la mascota (mismo celular y nombre).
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
const { app } = await import("../src/index.js");
const { pool } = await import("../src/db.js");
const { buildPedidoLines, canTransition, pedidoCode, pedidoSchema } = await import("../src/tienda.js");

const uid = () => crypto.randomUUID();

async function createDb() {
  const db = new PGlite({ parsers: { 1082: (value) => value } });
  await db.exec(`
    CREATE TABLE tenants(id uuid PRIMARY KEY,name text,status text DEFAULT 'active',suspended_reason text,
      logo_url text,primary_color text,secondary_color text,enabled_modules jsonb);
    CREATE TABLE employees(id uuid PRIMARY KEY,tenant_id uuid,name text,status text,is_driver boolean);
    CREATE TABLE users(id uuid PRIMARY KEY,tenant_id uuid REFERENCES tenants(id),role text,email text,chofer_id uuid,employee_id uuid);
    CREATE TABLE customers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text,phone text,tenant_id uuid);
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
  for (const file of ["030_petshop_stock_conteo.sql", "038_tienda_online.sql", "039_tienda_pedidos.sql", "040_tienda_mercadopago.sql"]) {
    await db.exec(await readFile(new URL(`../db/migrations/${file}`, import.meta.url), "utf8"));
  }
  let tail = Promise.resolve();
  const query = async (sql, params = []) => {
    const result = await db.query(sql, params);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  };
  return {
    db,
    query,
    async connect() {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      return { query, release };
    }
  };
}

test("reglas del pedido: validación, precios del servidor, estados y código", () => {
  const base = { name: "Ana", phone: "381 444 5566", delivery: "retiro", items: [{ product_id: uid(), quantity: 1 }] };
  assert.equal(pedidoSchema.safeParse(base).success, true);
  assert.equal(pedidoSchema.safeParse({ ...base, delivery: "envio" }).success, false, "envío pide dirección");
  assert.equal(pedidoSchema.safeParse({ ...base, is_pro: true }).success, false, "peluquería pide nombre");
  assert.equal(pedidoSchema.safeParse({ ...base, website: "spam" }).success, false, "trampa para bots");
  assert.equal(pedidoSchema.safeParse({ ...base, items: [] }).success, false);
  assert.equal(pedidoSchema.safeParse({ ...base, items: [{ product_id: uid(), quantity: 51 }] }).success, false);

  const a = uid(), b = uid();
  const products = new Map([
    [a, { id: a, name: "Shampoo", price: "9500.00", stock: 3 }],
    [b, { id: b, name: "Perfume", price: "8900.00", stock: 0 }]
  ]);
  const ok = buildPedidoLines([{ product_id: a, quantity: 1, unit_price: 1 }, { product_id: a, quantity: 2, note: "x" }], products);
  assert.deepEqual(ok.lines, [{ product_id: a, name: "Shampoo", quantity: 3, unit_price: 9500, note: "x" }]);
  assert.equal(ok.total, 28500);
  assert.equal(buildPedidoLines([{ product_id: b, quantity: 1 }], products).error, "OUT_OF_STOCK");
  assert.equal(buildPedidoLines([{ product_id: uid(), quantity: 1 }], products).error, "UNAVAILABLE");

  assert.equal(canTransition("nuevo", "confirmado"), true);
  assert.equal(canTransition("nuevo", "entregado"), false);
  assert.equal(canTransition("confirmado", "cancelado"), true);
  assert.equal(canTransition("entregado", "cancelado"), false);
  assert.match(pedidoCode(), /^BND-[2-9A-Z]{4}$/);
});

test("pedidos de la tienda: pedido público, confirmar, cancelar y aislamiento", async (t) => {
  const db = await createDb();
  const A = uid(), B = uid();
  await db.query("INSERT INTO tenants(id,name) VALUES($1,'Bandidos'),($2,'Otro local')", [A, B]);
  await db.query(
    "INSERT INTO booking_settings(tenant_id,slug,whatsapp,tienda_enabled) VALUES($1,'bandidos','3815551234',true),($2,'otro',null,false)",
    [A, B]
  );
  const P = {};
  for (const [key, name, price, stock, tenant, enTienda] of [
    ["shampoo", "Shampoo Pelo Blanco", 9500, 10, A, true],
    ["perfume", "Perfume", 8900, 2, A, true],
    ["agotado", "Sin stock", 100, 0, A, true],
    ["interno", "No publicado", 100, 5, A, false],
    ["deB", "De otro local", 1, 5, B, true]
  ]) {
    P[key] = uid();
    await db.query(
      "INSERT INTO petshop_products(id,name,price,stock,tenant_id,en_tienda) VALUES($1,$2,$3,$4,$5,$6)",
      [P[key], name, price, stock, tenant, enTienda]
    );
  }
  const rocco = uid();
  await db.query("INSERT INTO pets(id,name,owner_name,owner_phone,tenant_id) VALUES($1,'Rocco','Ana','+54 9 381 444-5566',$2)", [rocco, A]);
  const efectivoA = uid(), efectivoB = uid();
  await db.query("INSERT INTO payment_methods(id,name,tenant_id) VALUES($1,'Efectivo',$2),($3,'Efectivo',$4)", [efectivoA, A, efectivoB, B]);

  const tokens = {};
  for (const [key, tenant] of [["A", A], ["B", B]]) {
    const id = uid();
    await db.query("INSERT INTO users(id,tenant_id,role,email) VALUES($1,$2,'admin',$3)", [id, tenant, `${key}@test.com`]);
    tokens[key] = jwt.sign({ sub: id, role: "admin", tenant_id: tenant }, process.env.JWT_SECRET);
  }

  const old = { query: pool.query, connect: pool.connect };
  pool.query = db.query;
  pool.connect = db.connect;
  const server = app.listen(0);
  await once(server, "listening");
  t.after(() => {
    server.close();
    pool.query = old.query;
    pool.connect = old.connect;
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    });
  const get = (path, token) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const stockDe = async (id) => (await db.query("SELECT stock FROM petshop_products WHERE id=$1", [id])).rows[0].stock;

  const pedidoBase = {
    name: "Ana Gómez", phone: "381 444 5566", pet_name: "rocco", delivery: "bandimovil", address: "San Martín 500",
    payment: "efectivo", items: [{ product_id: P.shampoo, quantity: 2, note: "para Rocco" }, { product_id: P.perfume, quantity: 1 }]
  };

  // Tienda apagada o inexistente.
  assert.equal((await post("/public/tienda/otro/pedidos", { ...pedidoBase, items: [{ product_id: P.deB, quantity: 1 }] })).status, 404);
  assert.equal((await post("/public/tienda/nada/pedidos", pedidoBase)).status, 404);
  // Productos que no se pueden pedir.
  for (const id of [P.interno, P.agotado, P.deB]) {
    const r = await post("/public/tienda/bandidos/pedidos", { ...pedidoBase, items: [{ product_id: id, quantity: 1 }] });
    assert.equal(r.status, 409, `no se puede pedir ${id}`);
  }
  assert.equal((await post("/public/tienda/bandidos/pedidos", { ...pedidoBase, address: "" })).status, 400);

  // Pedido válido: precios del servidor, sin tocar stock, asociado a Rocco.
  const creado = await post("/public/tienda/bandidos/pedidos", { ...pedidoBase, items: [...pedidoBase.items.map((i) => ({ ...i, unit_price: 1 }))] });
  assert.equal(creado.status, 201);
  const body = await creado.json();
  assert.match(body.code, /^BND-/);
  assert.equal(body.total, 9500 * 2 + 8900);
  assert.equal(await stockDe(P.shampoo), 10, "un pedido nuevo no toca el stock");
  const guardado = (await db.query("SELECT * FROM tienda_pedidos WHERE code=$1", [body.code])).rows[0];
  assert.equal(guardado.pet_id, rocco);
  assert.equal(guardado.status, "nuevo");
  assert.equal(guardado.phone_key, "3814445566");

  // Panel: el local lo ve, el otro no.
  const listaA = await (await get("/v2/tienda/pedidos?status=abiertos", tokens.A)).json();
  assert.equal(listaA.items.length, 1);
  assert.equal(listaA.counts.nuevo, 1);
  assert.deepEqual(listaA.items[0].items.map((i) => [i.name, i.quantity, Number(i.unit_price), i.stock]), [
    ["Perfume", 1, 8900, 2],
    ["Shampoo Pelo Blanco", 2, 9500, 10]
  ]);
  const listaB = await (await get("/v2/tienda/pedidos", tokens.B)).json();
  assert.equal(listaB.items.length, 0);
  const id = guardado.id;
  assert.equal((await post(`/v2/tienda/pedidos/${id}/estado`, { status: "cancelado" }, tokens.B)).status, 404);

  // En la ficha de Rocco.
  const ficha = await (await get(`/v2/tienda/pedidos?pet_id=${rocco}`, tokens.A)).json();
  assert.deepEqual(ficha.items.map((p) => p.code), [body.code]);

  // Confirmar: pide medio de pago del local, crea la venta y descuenta stock.
  assert.equal((await post(`/v2/tienda/pedidos/${id}/estado`, { status: "confirmado" }, tokens.A)).status, 400);
  assert.equal((await post(`/v2/tienda/pedidos/${id}/estado`, { status: "confirmado", payment_method_id: efectivoB }, tokens.A)).status, 400);
  assert.equal((await post(`/v2/tienda/pedidos/${id}/estado`, { status: "entregado" }, tokens.A)).status, 409);
  const confirmado = await post(`/v2/tienda/pedidos/${id}/estado`, { status: "confirmado", payment_method_id: efectivoA }, tokens.A);
  assert.equal(confirmado.status, 200);
  const conf = await confirmado.json();
  assert.equal(conf.status, "confirmado");
  assert.ok(conf.petshop_sale_id);
  assert.deepEqual(conf.stock_negativo, []);
  assert.equal(await stockDe(P.shampoo), 8);
  assert.equal(await stockDe(P.perfume), 1);
  const venta = (await db.query("SELECT total, notes, tenant_id FROM petshop_sales WHERE id=$1", [conf.petshop_sale_id])).rows[0];
  assert.equal(Number(venta.total), 9500 * 2 + 8900);
  assert.match(venta.notes, new RegExp(body.code));
  assert.equal(venta.tenant_id, A);
  const movs = (await db.query("SELECT kind, delta FROM petshop_stock_movements WHERE sale_id=$1 ORDER BY delta", [conf.petshop_sale_id])).rows;
  assert.deepEqual(movs.map((m) => [m.kind, m.delta]), [["venta", -2], ["venta", -1]]);
  assert.equal((await post(`/v2/tienda/pedidos/${id}/estado`, { status: "confirmado", payment_method_id: efectivoA }, tokens.A)).status, 409);

  // Cancelar un confirmado: borra la venta y devuelve el stock.
  const cancelado = await post(`/v2/tienda/pedidos/${id}/estado`, { status: "cancelado" }, tokens.A);
  assert.equal(cancelado.status, 200);
  assert.equal((await cancelado.json()).petshop_sale_id, null);
  assert.equal(await stockDe(P.shampoo), 10);
  assert.equal(await stockDe(P.perfume), 2);
  assert.equal((await db.query("SELECT 1 FROM petshop_sales WHERE id=$1", [conf.petshop_sale_id])).rowCount, 0);
  assert.equal((await post(`/v2/tienda/pedidos/${id}/estado`, { status: "nuevo" }, tokens.A)).status, 409);

  // Circuito completo: confirmar, listo, entregado; después no se cancela.
  const otro = await (await post("/public/tienda/bandidos/pedidos", { ...pedidoBase, delivery: "retiro", address: "", items: [{ product_id: P.perfume, quantity: 2 }] })).json();
  const otroId = (await db.query("SELECT id FROM tienda_pedidos WHERE code=$1", [otro.code])).rows[0].id;
  const r1 = await (await post(`/v2/tienda/pedidos/${otroId}/estado`, { status: "confirmado", payment_method_id: efectivoA }, tokens.A)).json();
  assert.equal(await stockDe(P.perfume), 0);
  assert.deepEqual(r1.stock_negativo, []);
  assert.equal((await post(`/v2/tienda/pedidos/${otroId}/estado`, { status: "listo" }, tokens.A)).status, 200);
  assert.equal((await post(`/v2/tienda/pedidos/${otroId}/estado`, { status: "entregado" }, tokens.A)).status, 200);
  assert.equal((await post(`/v2/tienda/pedidos/${otroId}/estado`, { status: "cancelado" }, tokens.A)).status, 409);
  const cerrado = (await db.query("SELECT status, closed_at FROM tienda_pedidos WHERE id=$1", [otroId])).rows[0];
  assert.equal(cerrado.status, "entregado");
  assert.ok(cerrado.closed_at);

  // Un celular no puede dejar más de 5 pedidos sin confirmar.
  for (let i = 0; i < 5; i += 1) {
    const r = await post("/public/tienda/bandidos/pedidos", { ...pedidoBase, phone: "11 2222 3333", pet_name: null, items: [{ product_id: P.shampoo, quantity: 1 }] });
    assert.equal(r.status, 201);
  }
  assert.equal((await post("/public/tienda/bandidos/pedidos", { ...pedidoBase, phone: "11 2222 3333", items: [{ product_id: P.shampoo, quantity: 1 }] })).status, 429);
});
