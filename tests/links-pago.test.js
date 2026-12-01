// Link de pago con Mercado Pago desde un turno, contra PostgreSQL embebido y
// con la API de Mercado Pago simulada.
//
// Lo importante:
// - lo arman admin y staff (recepción), solo para turnos del propio local;
// - sin Mercado Pago conectado avisa qué hacer;
// - el aviso de Mercado Pago no se cree: se consulta el pago y se controla
//   que sea de ese link y por ese monto; al aprobarse avisa una sola vez.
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
const { app } = await import("../src/index.js");
const { pool } = await import("../src/db.js");
const mp = await import("../src/mercadoPago.js");
const { tituloLink, preferenciaLink, referenciaLink } = await import("../src/linksPago.js");

const uid = () => crypto.randomUUID();
const TOKEN_OK = "APP_USR-1234567890123456-112233-abcdefabcdefabcdefabcdefabcdef12-987654321";

async function createDb() {
  const db = new PGlite({ parsers: { 1082: (value) => value } });
  await db.exec(`
    CREATE TABLE tenants(id uuid PRIMARY KEY,name text,status text DEFAULT 'active',suspended_reason text,
      logo_url text,primary_color text,secondary_color text,enabled_modules jsonb);
    CREATE TABLE employees(id uuid PRIMARY KEY,tenant_id uuid,name text,status text,is_driver boolean);
    CREATE TABLE users(id uuid PRIMARY KEY,tenant_id uuid REFERENCES tenants(id),role text,email text,chofer_id uuid,employee_id uuid);
    CREATE TABLE agenda_turnos(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),date date NOT NULL,time time NOT NULL,
      pet_name text NOT NULL,owner_name text NOT NULL,status text NOT NULL DEFAULT 'reserved',tenant_id uuid NOT NULL);
    CREATE TABLE tienda_mercadopago(tenant_id uuid PRIMARY KEY,access_token_enc text NOT NULL,token_last4 text NOT NULL,
      account_nickname text,updated_at timestamptz NOT NULL DEFAULT now());
  `);
  await db.exec(await readFile(new URL("../db/migrations/041_links_pago.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const result = await db.query(sql, params);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  };
  return { query, connect: async () => ({ query, release() {} }) };
}

test("link de pago: título y preferencia", () => {
  assert.equal(tituloLink({ pet_name: "Frida" }, "Bandidos"), "Bandidos · turno de Frida");
  assert.equal(tituloLink({}, ""), "Peluquería · turno");
  const pref = preferenciaLink({ link: { id: "l1", turno_id: "t1", amount: "34500.00", title: "Bandidos · turno de Frida" }, notificationUrl: "https://api/x", businessName: "Bandidos Peluquería Canina Tucumán" });
  assert.deepEqual(pref.items, [{ id: "l1", title: "Bandidos · turno de Frida", quantity: 1, unit_price: 34500, currency_id: "ARS" }]);
  assert.equal(pref.external_reference, "link:l1");
  assert.equal(pref.statement_descriptor.length <= 22, true);
  assert.equal(referenciaLink("x"), "link:x");
});

test("link de pago: crear, permisos, aviso de Mercado Pago y aviso al local", async (t) => {
  const db = await createDb();
  const A = uid(), B = uid();
  await db.query("INSERT INTO tenants(id,name) VALUES($1,'Bandidos'),($2,'Otro local')", [A, B]);
  const turno = uid(), turnoB = uid();
  await db.query("INSERT INTO agenda_turnos(id,date,time,pet_name,owner_name,tenant_id) VALUES($1,'2026-12-01','09:00','Frida','Magui',$2),($3,'2026-12-01','10:00','Otro','X',$4)", [turno, A, turnoB, B]);

  const tokens = {};
  for (const [key, tenant, role] of [["admin", A, "admin"], ["staff", A, "staff"], ["employee", A, "employee"], ["adminB", B, "admin"]]) {
    const id = uid();
    await db.query("INSERT INTO users(id,tenant_id,role,email) VALUES($1,$2,$3,$4)", [id, tenant, role, `${key}@test.com`]);
    tokens[key] = jwt.sign({ sub: id, role, tenant_id: tenant }, process.env.JWT_SECRET);
  }

  const llamadas = { prefs: [], payments: {} };
  let prefFalla = false;
  const original = { ...mp.mpApi };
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

  // Sin Mercado Pago conectado: lo dice.
  const sinMp = await req("POST", `/v2/agenda/${turno}/link-pago`, { amount: 34500 }, tokens.staff);
  assert.equal(sinMp.status, 409);
  assert.equal((await sinMp.json()).code, "MP_NOT_CONFIGURED");

  await db.query("INSERT INTO tienda_mercadopago(tenant_id,access_token_enc,token_last4) VALUES($1,$2,'4321')", [A, mp.encryptToken(TOKEN_OK, mp.tokenKey())]);

  // Permisos y validaciones.
  assert.equal((await req("POST", `/v2/agenda/${turno}/link-pago`, { amount: 34500 })).status, 401);
  assert.equal((await req("POST", `/v2/agenda/${turno}/link-pago`, { amount: 34500 }, tokens.employee)).status, 403);
  assert.equal((await req("POST", `/v2/agenda/${turno}/link-pago`, { amount: 0 }, tokens.staff)).status, 400);
  assert.equal((await req("POST", `/v2/agenda/${turnoB}/link-pago`, { amount: 100 }, tokens.staff)).status, 404, "turno de otro local");
  assert.equal((await req("POST", `/v2/agenda/no-es-uuid/link-pago`, { amount: 100 }, tokens.staff)).status, 404);

  // Recepción lo crea.
  const creado = await req("POST", `/v2/agenda/${turno}/link-pago`, { amount: "34500" }, tokens.staff);
  assert.equal(creado.status, 201);
  const link = await creado.json();
  assert.deepEqual([Number(link.amount), link.checkout_url, link.pago_estado, link.title], [34500, "https://mp.test/checkout/1", "pendiente", "Bandidos · turno de Frida"]);
  assert.equal("public_token" in link, false, "el token público no vuelve al panel");
  const pref = llamadas.prefs[0];
  assert.equal(pref.external_reference, `link:${link.id}`);
  const publicToken = pref.notification_url.split("/").pop();
  assert.match(pref.notification_url, /^https:\/\/api\.bandidos\.test\/public\/mercadopago\/link\/[a-f0-9]{48}$/);

  // Si Mercado Pago falla, queda con error y se puede volver a pedir.
  prefFalla = true;
  const falla = await req("POST", `/v2/agenda/${turno}/link-pago`, { amount: 1000 }, tokens.admin);
  assert.equal(falla.status, 502);
  prefFalla = false;

  const lista = await (await req("GET", `/v2/agenda/${turno}/links-pago`, null, tokens.staff)).json();
  assert.deepEqual(lista.map((l) => l.pago_estado).sort(), ["error", "pendiente"]);
  assert.equal((await req("GET", `/v2/agenda/${turno}/links-pago`, null, tokens.adminB)).status, 404);

  // Aviso de Mercado Pago: se consulta el pago y se controla link y monto.
  llamadas.payments["111"] = { id: 111, status: "approved", external_reference: `link:${link.id}`, transaction_amount: 100, currency_id: "ARS" };
  assert.equal((await req("POST", `/public/mercadopago/link/${publicToken}?type=payment&data.id=111`, {})).status, 200);
  assert.equal((await db.query("SELECT pago_estado FROM links_pago WHERE id=$1", [link.id])).rows[0].pago_estado, "pendiente", "monto distinto: no se toma");

  llamadas.payments["222"] = { id: 222, status: "approved", external_reference: `link:${link.id}`, transaction_amount: 34500, currency_id: "ARS" };
  assert.equal((await req("POST", `/public/mercadopago/link/${publicToken}?type=payment&data.id=222`, {})).status, 200);
  const pagado = (await db.query("SELECT pago_estado, mp_payment_id, pagado_at FROM links_pago WHERE id=$1", [link.id])).rows[0];
  assert.deepEqual([pagado.pago_estado, pagado.mp_payment_id, Boolean(pagado.pagado_at)], ["aprobado", "222", true]);

  // Otros avisos y tokens inválidos no rompen nada.
  assert.equal((await req("POST", `/public/mercadopago/link/${publicToken}?type=merchant_order&data.id=1`, {})).status, 200);
  assert.equal((await req("POST", `/public/mercadopago/link/${"f".repeat(48)}?type=payment&data.id=222`, {})).status, 404);
  assert.equal((await req("POST", `/public/mercadopago/link/nada?type=payment&data.id=222`, {})).status, 404);
});
