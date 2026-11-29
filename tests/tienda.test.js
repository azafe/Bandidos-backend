// Tienda online (etapa 1), contra PostgreSQL embebido: la migración 038, la
// vitrina pública /public/tienda/:slug y los campos de tienda del producto.
//
// Lo importante:
// - la tienda se ve solo si el local la prendió, y solo con lo publicado;
// - nunca salen costo, proveedor, SKU ni el stock exacto;
// - cada local ve y publica solo sus productos.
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
const { publicTiendaProduct, sortTiendaProducts } = await import("../src/tienda.js");

const uid = () => crypto.randomUUID();

async function createDb() {
  const db = new PGlite({ parsers: { 1082: (value) => value } });
  await db.exec(`
    CREATE TABLE tenants(id uuid PRIMARY KEY,name text,status text DEFAULT 'active',suspended_reason text,
      logo_url text,primary_color text,secondary_color text,enabled_modules jsonb);
    CREATE TABLE employees(id uuid PRIMARY KEY,tenant_id uuid,name text,status text,is_driver boolean);
    CREATE TABLE users(id uuid PRIMARY KEY,tenant_id uuid REFERENCES tenants(id),role text,email text,chofer_id uuid,employee_id uuid);
    CREATE TABLE booking_settings(tenant_id uuid PRIMARY KEY REFERENCES tenants(id),enabled boolean NOT NULL DEFAULT false,
      slug text UNIQUE,address text,whatsapp text,cancellation_policy text,capacity int DEFAULT 1,slot_interval int DEFAULT 30,
      min_notice_minutes int DEFAULT 120,max_days_ahead int DEFAULT 30,cancel_hours int DEFAULT 24,updated_at timestamptz DEFAULT now());
    CREATE TABLE petshop_products(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text NOT NULL,sku text,category text,supplier_id uuid,
      cost numeric(12,2) NOT NULL DEFAULT 0,price numeric(12,2) NOT NULL,stock int NOT NULL DEFAULT 0,stock_min int NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),tenant_id uuid NOT NULL REFERENCES tenants(id));
  `);
  const query = async (sql, params = []) => {
    const result = await db.query(sql, params);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  };
  return {
    db,
    query,
    async migrate() {
      await db.exec(await readFile(new URL("../db/migrations/038_tienda_online.sql", import.meta.url), "utf8"));
    },
    async connect() {
      return { query, release() {} };
    }
  };
}

test("vitrina: lo que ve el cliente de un producto", () => {
  const p = publicTiendaProduct({
    id: "1", name: "Shampoo", category: " Baño ", descripcion: "", foto_url: null,
    price: "9500.00", stock: 2, cost: "4000.00", sku: "SH-1", supplier_id: "x"
  });
  assert.deepEqual(p, {
    id: "1", name: "Shampoo", category: "Baño", description: null, photo_url: null,
    price: 9500, disponible: true, pocas_unidades: true
  });
  assert.equal(publicTiendaProduct({ id: "2", name: "X", price: 1, stock: 0 }).disponible, false);
  assert.equal(publicTiendaProduct({ id: "3", name: "Y", price: 1, stock: 10 }).pocas_unidades, false);

  const orden = sortTiendaProducts([
    { name: "B", category: "Baño", disponible: false },
    { name: "Z", category: null, disponible: true },
    { name: "A", category: "Baño", disponible: true }
  ]).map((x) => x.name);
  assert.deepEqual(orden, ["A", "Z", "B"]);
});

test("tienda online: migración, vitrina pública y publicación de productos", async (t) => {
  const db = await createDb();
  const A = uid(), B = uid();
  await db.query("INSERT INTO tenants(id,name) VALUES($1,'Bandidos'),($2,'Otro local')", [A, B]);
  const viejo = uid();
  await db.query("INSERT INTO petshop_products(id,name,price,stock,tenant_id) VALUES($1,'Viejo',100,4,$2)", [viejo, A]);
  await db.migrate();
  await db.migrate(); // repetible
  const sinPublicar = (await db.query("SELECT en_tienda FROM petshop_products WHERE id=$1", [viejo])).rows[0];
  assert.equal(sinPublicar.en_tienda, false, "lo que ya existía no se publica solo");

  await db.query(
    "INSERT INTO booking_settings(tenant_id,slug,whatsapp,address,enabled,tienda_enabled) VALUES($1,'bandidos','3815551234','Mate de Luna 1',true,false),($2,'otro',null,null,false,true)",
    [A, B]
  );
  const ids = {};
  for (const [key, name, price, stock, tenant, enTienda] of [
    ["shampoo", "Shampoo Pelo Blanco", 9500, 10, A, true],
    ["perfume", "Perfume", 8900, 0, A, true],
    ["oculto", "Producto interno", 100, 5, A, false],
    ["deB", "De otro local", 1, 1, B, true]
  ]) {
    ids[key] = uid();
    await db.query(
      "INSERT INTO petshop_products(id,name,category,price,stock,cost,sku,tenant_id,en_tienda) VALUES($1,$2,'Baño',$3,$4,1234,'SKU',$5,$6)",
      [ids[key], name, price, stock, tenant, enTienda]
    );
  }

  const admin = uid();
  await db.query("INSERT INTO users(id,tenant_id,role,email) VALUES($1,$2,'admin','a@test.com')", [admin, A]);
  const token = jwt.sign({ sub: admin, role: "admin", tenant_id: A }, process.env.JWT_SECRET);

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
  const get = (path) => fetch(`${base}${path}`);

  // Apagada: no existe para el público.
  assert.equal((await get("/public/tienda/bandidos")).status, 404);
  assert.equal((await get("/public/tienda/no-existe")).status, 404);

  await db.query("UPDATE booking_settings SET tienda_enabled = true WHERE tenant_id = $1", [A]);
  const res = await get("/public/tienda/bandidos");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.business.name, "Bandidos");
  assert.equal(body.business.whatsapp, "3815551234");
  assert.equal(body.booking_enabled, true);
  assert.deepEqual(body.products.map((p) => p.name), ["Shampoo Pelo Blanco", "Perfume"]);
  const [shampoo, perfume] = body.products;
  assert.equal(shampoo.price, 9500);
  assert.equal(shampoo.disponible, true);
  assert.equal(perfume.disponible, false);
  for (const p of body.products) {
    for (const campo of ["cost", "sku", "supplier_id", "stock", "tenant_id"]) {
      assert.equal(campo in p, false, `no expone ${campo}`);
    }
  }

  // El otro local no ve productos de Bandidos ni al revés.
  const otro = await (await get("/public/tienda/otro")).json();
  assert.deepEqual(otro.products.map((p) => p.name), ["De otro local"]);

  // Publicar y describir desde el PetShop.
  const put = (id, payload) =>
    fetch(`${base}/v2/petshop/products/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload)
    });
  const publicado = await put(ids.oculto, { en_tienda: true, descripcion: "Ahora sí" });
  assert.equal(publicado.status, 200);
  assert.equal((await publicado.json()).en_tienda, true);
  const despues = await (await get("/public/tienda/bandidos")).json();
  assert.equal(despues.products.find((p) => p.id === ids.oculto)?.description, "Ahora sí");

  // No puede publicar un producto de otro local.
  assert.equal((await put(ids.deB, { en_tienda: false })).status, 404);
  assert.equal((await db.query("SELECT en_tienda FROM petshop_products WHERE id=$1", [ids.deB])).rows[0].en_tienda, true);

  // Alta con los campos de tienda.
  const alta = await fetch(`${base}/v2/petshop/products`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: "Bandana", price: 6500, en_tienda: true, descripcion: "Talle M" })
  });
  assert.equal(alta.status, 201);
  const creado = await alta.json();
  assert.deepEqual([creado.en_tienda, creado.descripcion], [true, "Talle M"]);
});
