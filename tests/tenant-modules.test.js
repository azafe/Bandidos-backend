// Módulos por local y alta de un local nuevo:
// - un módulo apagado en tenants.enabled_modules no responde en la API, aunque
//   se le pegue directo sin pasar por el menú;
// - un local sin el dato (o con el módulo prendido) sigue funcionando igual;
// - un local nuevo arranca con medios de pago, categorías de gasto y servicios,
//   y con Traslados e Inversores apagados.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import jwt from "jsonwebtoken";
import { registerUser, handleAuthRevalidation } from "./helpers/authRevalidation.js";
import { moduleForPath, isModuleEnabled } from "../src/modules.js";
import { DEFAULT_PAYMENT_METHODS, DEFAULT_EXPENSE_CATEGORIES, DEFAULT_SERVICE_TYPES } from "../src/tenantSetup.js";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL ||= "postgresql://localhost:5432/postgres";
process.env.JWT_SECRET ||= "test-secret";

const { app } = await import("../src/index.js");
const { pool } = await import("../src/db.js");

const norm = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();

test("moduleForPath reconoce las rutas de cada módulo", () => {
  assert.equal(moduleForPath("/v2/traslados"), "traslados");
  assert.equal(moduleForPath("/v2/traslados/tablero"), "traslados");
  assert.equal(moduleForPath("/v2/traslado-solicitudes/cobrados"), "traslados");
  assert.equal(moduleForPath("/v2/vehiculos"), "traslados");
  assert.equal(moduleForPath("/v2/petshop/sales"), "petshop");
  assert.equal(moduleForPath("/v2/tienda/pedidos"), "petshop");
  assert.equal(moduleForPath("/v2/supplier-movements/1"), "suppliers");
  assert.equal(moduleForPath("/v2/comunicaciones"), "comunicaciones");
  // Prefijo parecido pero otra ruta: no se confunde.
  assert.equal(moduleForPath("/v2/trasladosx"), null);
  assert.equal(moduleForPath("/v2/agenda"), null);
  assert.equal(moduleForPath("/v2/customers"), null);
});

test("isModuleEnabled: sin dato cuenta como prendido", () => {
  assert.equal(isModuleEnabled(null, "traslados"), true);
  assert.equal(isModuleEnabled({}, "traslados"), true);
  assert.equal(isModuleEnabled({ traslados: true }, "traslados"), true);
  assert.equal(isModuleEnabled({ traslados: false }, "traslados"), false);
});

test("módulos apagados y alta de local", async (t) => {
  const originalQuery = pool.query.bind(pool);
  const originalConnect = pool.connect.bind(pool);
  const queries = [];
  let fail = false;

  const handle = async (sql, params = []) => {
    const authRow = handleAuthRevalidation(sql, params);
    if (authRow) return authRow;
    const q = norm(sql);
    queries.push({ q, params });
    if (q.startsWith("select") && q.includes("from comunicaciones_enviadas")) return { rowCount: 0, rows: [] };
    if (q === "begin" || q === "commit" || q === "rollback") return { rowCount: 0, rows: [] };
    if (q.startsWith("insert into tenants")) {
      return { rowCount: 1, rows: [{ id: "new-tenant", name: params[0], enabled_modules: JSON.parse(params[5]) }] };
    }
    if (q.startsWith("insert into service_types") && fail) throw new Error("boom");
    if (q.startsWith("insert into")) return { rowCount: 1, rows: [] };
    throw new Error(`Unexpected SQL in tenant-modules test: ${sql}`);
  };
  pool.query = handle;
  let released = 0;
  pool.connect = async () => ({ query: handle, release: () => { released += 1; } });

  const server = app.listen(0);
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    pool.query = originalQuery;
    pool.connect = originalConnect;
    await new Promise((resolve) => server.close(resolve));
  });

  const tokenFor = (user) => {
    const sub = registerUser(user);
    return jwt.sign({ sub, role: user.role, tenant_id: user.tenant_id }, process.env.JWT_SECRET);
  };
  const call = async (path, token, { method = "GET", body } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const tenantId = crypto.randomUUID();
  const sinTraslados = tokenFor({ role: "admin", tenant_id: tenantId, enabled_modules: { traslados: false, comunicaciones: false } });
  const todoPrendido = tokenFor({ role: "admin", tenant_id: tenantId, enabled_modules: null });

  await t.test("un módulo apagado responde 403 aunque se llame directo", async () => {
    for (const path of ["/v2/traslados/tablero", "/v2/traslado-solicitudes", "/v2/vehiculos", "/v2/comunicaciones"]) {
      const { status, body } = await call(path, sinTraslados);
      assert.equal(status, 403, path);
      assert.equal(body.message, "Module disabled");
    }
  });

  await t.test("un local sin dato de módulos sigue usando la ruta", async () => {
    const { status } = await call("/v2/comunicaciones", todoPrendido);
    assert.equal(status, 200);
  });

  await t.test("un local nuevo arranca con catálogos y Traslados/Inversores apagados", async () => {
    queries.length = 0;
    const superToken = tokenFor({ role: "super_admin", tenant_id: null });
    const { status, body } = await call("/v2/super/tenants", superToken, { method: "POST", body: { name: "Pelu de Sonia" } });
    assert.equal(status, 201);
    assert.deepEqual(body.enabled_modules, { traslados: false, inversores: false });

    const inserts = (table) => queries.filter(({ q }) => q.startsWith(`insert into ${table}`));
    assert.deepEqual(inserts("payment_methods").map(({ params }) => params[0]), DEFAULT_PAYMENT_METHODS);
    assert.deepEqual(inserts("expense_categories").map(({ params }) => params[0]), DEFAULT_EXPENSE_CATEGORIES);
    assert.deepEqual(inserts("service_types").map(({ params }) => params[0]), DEFAULT_SERVICE_TYPES.map((s) => s.name));
    for (const { params } of [...inserts("payment_methods"), ...inserts("service_types")]) {
      assert.equal(params[params.length - 1], "new-tenant");
    }
    assert.ok(queries.some(({ q }) => q === "commit"));
  });

  await t.test("el super admin puede prender un módulo al crear el local", async () => {
    const superToken = tokenFor({ role: "super_admin", tenant_id: null });
    const { body } = await call("/v2/super/tenants", superToken, { method: "POST", body: { name: "Con traslados", enabled_modules: { traslados: true } } });
    assert.equal(body.enabled_modules.traslados, true);
    assert.equal(body.enabled_modules.inversores, false);
  });

  await t.test("si falla la carga inicial, no queda el local a medias", async () => {
    queries.length = 0;
    fail = true;
    const before = released;
    const superToken = tokenFor({ role: "super_admin", tenant_id: null });
    const { status } = await call("/v2/super/tenants", superToken, { method: "POST", body: { name: "Falla" } });
    fail = false;
    assert.equal(status, 500);
    assert.ok(queries.some(({ q }) => q === "rollback"));
    assert.ok(!queries.some(({ q }) => q === "commit"));
    assert.equal(released, before + 1);
  });
});
