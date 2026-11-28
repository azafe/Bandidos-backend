import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import jwt from "jsonwebtoken";
import { createTrasladosDb } from "./helpers/trasladosDb.js";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL ||= "postgresql://localhost:5432/unused";
process.env.JWT_SECRET ||= "test-secret";
const { app } = await import("../src/index.js");
const { pool } = await import("../src/db.js");
const uid = () => crypto.randomUUID();
const day = "2026-11-20";

test("Bandimóviles 2.0: tablero, asignación rápida y avance en menos pasos", async (t) => {
  const pg = await createTrasladosDb({ realAuth: true });
  const original = { query: pool.query, connect: pool.connect };
  pool.query = pg.query; pool.connect = pg.connect;
  const A = uid(), B = uid();
  await pg.query("INSERT INTO tenants(id) VALUES($1),($2)", [A, B]);
  const users = {};
  for (const [key, role, tenant] of [["admin", "admin", A], ["staff", "staff", A], ["other", "admin", B]]) {
    const id = uid();
    await pg.query("INSERT INTO users(id,tenant_id,role,email) VALUES($1,$2,$3,$4)", [id, tenant, role, `${key}@tablero.test`]);
    users[key] = { id, token: jwt.sign({ sub: id, role, tenant_id: tenant }, process.env.JWT_SECRET) };
  }
  const jorge = uid(), cesar = uid(), ajeno = uid();
  for (const [id, tenant, name] of [[jorge, A, "Jorge"], [cesar, A, "César"], [ajeno, B, "Ajeno"]]) {
    await pg.query("INSERT INTO employees(id,tenant_id,name,role,is_driver,status) VALUES($1,$2,$3,'Socio',true,'active')", [id, tenant, name]);
  }
  const movil = uid(), zona = uid(), efectivo = uid();
  await pg.query("INSERT INTO vehiculos(id,tenant_id,nombre,patente) VALUES($1,$2,'Bandimóvil 1','AB123CD')", [movil, A]);
  await pg.query("INSERT INTO traslado_zonas(id,tenant_id,nombre) VALUES($1,$2,'Centro')", [zona, A]);
  await pg.query("INSERT INTO payment_methods(id,tenant_id,name) VALUES($1,$2,'Efectivo')", [efectivo, A]);
  const server = app.listen(0); await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    Object.assign(pool, original); await pg.close();
  });
  const request = async (path, method = "GET", body, key = "admin") => {
    const token = users[key]?.token;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const tablero = (key = "admin", fecha = day) => request(`/v2/traslados/tablero?fecha=${fecha}`, "GET", undefined, key);
  const agendar = async (name, time, extra = {}) => {
    const response = await request("/agenda", "POST", {
      date: day, time, pet_name: name, owner_name: "Ana", traslado: true,
      traslado_solicitud: { precio_total: 8000, bonificado: false, tramos: [
        { tipo: "busqueda", direccion: "San Martín 100", zona_id: zona },
        { tipo: "entrega", direccion: "San Martín 100" },
      ] }, ...extra,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body;
  };

  const luna = await agendar("Luna", "10:00");
  const toby = await agendar("Toby", "09:00");

  await t.test("el tablero agrupa por viaje, ordena por hora y muestra precio y cobro", async () => {
    const result = await tablero();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.viajes.map((v) => v.pet_name), ["Toby", "Luna"]);
    const viaje = result.body.viajes[1];
    assert.equal(viaje.turno_id, luna.id);
    assert.equal(Number(viaje.precio_total), 8000);
    assert.equal(viaje.cobro, null);
    assert.deepEqual(viaje.tramos.map((x) => x.tipo), ["busqueda", "entrega"]);
    assert.ok(viaje.tramos.every((x) => /^\d+$/.test(x.revision)));
    assert.equal(result.body.por_cobrar.length, 0);
    assert.equal((await tablero("staff")).status, 200);
    assert.equal((await tablero("other")).body.viajes.length, 0);
    assert.equal((await request("/v2/traslados/tablero?fecha=mal")).status, 400);
    assert.equal((await tablero("none")).status, 401);
  });

  await t.test("asignar en lote conserva zona y dirección; rechaza referencias ajenas", async () => {
    const viajes = (await tablero()).body.viajes;
    const ids = viajes.flatMap((v) => v.tramos.map((x) => x.id));
    assert.equal((await request("/v2/traslados/asignar", "POST", { ids })).status, 400);
    assert.equal((await request("/v2/traslados/asignar", "POST", { ids, chofer_id: ajeno })).status, 400);
    assert.equal((await request("/v2/traslados/asignar", "POST", { ids, chofer_id: jorge }, "other")).status, 404);
    const ok = await request("/v2/traslados/asignar", "POST", { ids, chofer_id: jorge, vehiculo_id: movil }, "staff");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.actualizados, 4);
    const after = (await tablero()).body.viajes.flatMap((v) => v.tramos);
    assert.ok(after.every((x) => x.chofer_id === jorge && x.vehiculo_id === movil && x.chofer_nombre === "Jorge"));
    assert.ok(after.every((x) => x.direccion === "San Martín 100"));
    assert.equal(after.filter((x) => x.zona_id === zona).length, 2, "la zona de la búsqueda no se pierde");
  });

  await t.test("editar un tramo cambia solo lo pedido", async () => {
    const viaje = (await tablero()).body.viajes.find((v) => v.pet_name === "Luna");
    const entrega = viaje.tramos.find((x) => x.tipo === "entrega");
    assert.equal((await request(`/v2/traslados/${entrega.id}`, "PATCH", {})).status, 400);
    assert.equal((await request(`/v2/traslados/${entrega.id}`, "PATCH", { estado: "entregado" })).status, 400);
    const saved = await request(`/v2/traslados/${entrega.id}`, "PATCH", { hora_programada: "13:30", direccion: "Belgrano 200", chofer_id: cesar });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const fresh = (await tablero()).body.viajes.find((v) => v.pet_name === "Luna");
    const e = fresh.tramos.find((x) => x.tipo === "entrega");
    const b = fresh.tramos.find((x) => x.tipo === "busqueda");
    assert.equal(e.hora_programada.slice(0, 5), "13:30");
    assert.equal(e.direccion, "Belgrano 200");
    assert.equal(e.chofer_id, cesar);
    assert.equal(e.vehiculo_id, movil);
    assert.equal(b.chofer_id, jorge);
    assert.equal(b.zona_id, zona);
    const turno = await pg.query("SELECT traslado_direccion FROM agenda_turnos WHERE id=$1", [luna.id]);
    assert.equal(turno.rows[0].traslado_direccion, "San Martín 100 / Belgrano 200");
  });

  await t.test("el estado puede avanzar varios pasos, nunca retroceder", async () => {
    const viaje = (await tablero()).body.viajes.find((v) => v.pet_name === "Toby");
    const [busqueda, entrega] = viaje.tramos;
    const patch = (tramo, estado_anterior, estado) => request(`/v2/traslados/${tramo.id}/estado`, "PATCH", { estado_anterior, estado });
    assert.equal((await patch(busqueda, "pendiente", "retirado")).status, 200);
    assert.equal((await patch(busqueda, "retirado", "en_camino")).status, 409);
    assert.equal((await patch(busqueda, "retirado", "entregado")).status, 200);
    assert.equal((await patch(entrega, "pendiente", "entregado")).status, 200);
    assert.equal((await request(`/v2/traslados/${entrega.id}`, "PATCH", { hora_programada: "18:00" })).status, 409, "un tramo entregado conserva su horario");
  });

  await t.test("lo realizado sin cobrar aparece en Por cobrar hasta registrar el cobro", async () => {
    let result = (await tablero()).body;
    assert.deepEqual(result.por_cobrar.map((v) => v.pet_name), ["Toby"]);
    const later = (await tablero("admin", "2026-11-25")).body;
    assert.equal(later.viajes.length, 0);
    assert.deepEqual(later.por_cobrar.map((v) => v.pet_name), ["Toby"], "se sigue viendo días después");
    const cobro = await request(`/v2/traslado-solicitudes/${result.por_cobrar[0].id}/cobro`, "POST", { fecha: day, cobrado_por: "chofer", chofer_id: jorge, payment_method_id: efectivo }, "staff");
    assert.equal(cobro.status, 200, JSON.stringify(cobro.body));
    result = (await tablero()).body;
    assert.equal(result.por_cobrar.length, 0);
    const toby2 = result.viajes.find((v) => v.pet_name === "Toby");
    assert.equal(toby2.cobro.chofer_nombre, "Jorge");
    assert.equal(toby2.cobro.medio, "Efectivo");
    assert.equal(Number(toby2.cobro.monto), 8000);
  });

  await t.test("los turnos cancelados salen del tablero", async () => {
    const response = await request(`/agenda/${toby.id}`, "PUT", { status: "cancelled" });
    assert.ok([200, 409].includes(response.status), JSON.stringify(response.body));
    const cancelled = await request(`/agenda/${luna.id}`, "PUT", { status: "cancelled" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.ok(!(await tablero()).body.viajes.some((v) => v.pet_name === "Luna"));
  });
});
