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
const { configurarAvisosChofer, avisosDeCambio } = await import("../src/traslados.js");
const avisos = [];
configurarAvisosChofer(async (lote) => { avisos.push(...lote); });
const esperarAvisos = () => new Promise((resolve) => setTimeout(resolve, 20));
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

  await t.test("avisos al chofer: asignación, cambios y viajes quitados", async () => {
    // Lo asignado en el paso anterior: un aviso por tramo para Jorge.
    assert.equal(avisos.filter((a) => a.tipo_aviso === "nuevo" && a.chofer_id === jorge).length, 4);
    assert.ok(avisos.every((a) => a.tenant === A));
    avisos.length = 0;
    const luna = (await tablero()).body.viajes.find((v) => v.pet_name === "Luna");
    const busqueda = luna.tramos.find((x) => x.tipo === "busqueda");
    await request(`/v2/traslados/${busqueda.id}`, "PATCH", { notas: "Timbre roto" });
    await esperarAvisos();
    assert.equal(avisos.length, 0, "las notas no avisan");
    await request(`/v2/traslados/${busqueda.id}`, "PATCH", { hora_programada: "08:45" });
    await esperarAvisos();
    assert.deepEqual(avisos.map((a) => [a.tipo_aviso, a.chofer_id, a.hora, a.pet_name]), [["cambio", jorge, "08:45", "Luna"]]);
    avisos.length = 0;
    const fallido = await request("/v2/traslados/asignar", "POST", { ids: [busqueda.id], chofer_id: ajeno });
    assert.equal(fallido.status, 400);
    await esperarAvisos();
    assert.equal(avisos.length, 0, "un error no avisa");
    await request(`/v2/traslados/${busqueda.id}`, "PATCH", { chofer_id: cesar });
    await esperarAvisos();
    assert.deepEqual(avisos.map((a) => [a.tipo_aviso, a.chofer_id]).sort(), [["nuevo", cesar], ["quitado", jorge]].sort());
    avisos.length = 0;
    await request(`/v2/traslados/${busqueda.id}`, "PATCH", { chofer_id: jorge });
    await esperarAvisos();
    avisos.length = 0;
    assert.equal(avisosDeCambio(A, { pet_name: "X", date: day }, null, [{ tipo: "busqueda", estado: "pendiente", chofer_id: null }]).length, 0);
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

  await t.test("el chofer ve el precio y registra su propio cobro", async () => {
    const choferUser = uid();
    await pg.query("INSERT INTO users(id,tenant_id,role,email,chofer_id) VALUES($1,$2,'staff','cesar@tablero.test',$3)", [choferUser, A, cesar]);
    users.cesar = { id: choferUser, token: jwt.sign({ sub: choferUser, role: "staff", tenant_id: A }, process.env.JWT_SECRET) };
    const ruta = await request(`/v2/traslados/hoja-de-ruta?fecha=${day}`, "GET", undefined, "cesar");
    assert.equal(ruta.status, 200, JSON.stringify(ruta.body));
    const entrega = ruta.body.items.find((x) => x.pet_name === "Luna");
    assert.ok(entrega, "César tiene la entrega de Luna");
    assert.equal(Number(entrega.precio), 8000);
    assert.equal(entrega.cobrado, false);
    for (const key of ["precio_total", "cobro", "solicitud_id", "turno_id"]) assert.ok(!Object.hasOwn(entrega, key));
    assert.deepEqual(ruta.body.medios_pago.map((m) => m.name), ["Efectivo"]);
    const path = `/v2/traslados/${entrega.id}/cobro-chofer`;
    assert.equal((await request(path, "POST", { payment_method_id: efectivo })).status, 403, "el equipo usa el cobro normal");
    assert.equal((await request(path, "POST", { payment_method_id: uid() }, "cesar")).status, 400);
    const ajeno = (await tablero()).body.viajes.find((v) => v.pet_name === "Luna").tramos.find((x) => x.chofer_id === jorge);
    assert.equal((await request(`/v2/traslados/${ajeno.id}/cobro-chofer`, "POST", { payment_method_id: efectivo }, "cesar")).status, 404, "solo tramos propios");
    const attempts = await Promise.all([request(path, "POST", { payment_method_id: efectivo }, "cesar"), request(path, "POST", { payment_method_id: efectivo }, "cesar")]);
    assert.ok(attempts.every((a) => a.status === 200), JSON.stringify(attempts));
    assert.deepEqual(Object.keys(attempts[0].body).sort(), ["cobrado", "fecha", "monto"]);
    const cobros = await pg.query("SELECT * FROM traslado_cobros WHERE chofer_id=$1", [cesar]);
    assert.equal(cobros.rows.length, 1);
    assert.equal(cobros.rows[0].cobrado_por, "chofer");
    assert.equal(cobros.rows[0].registrado_por, choferUser);
    assert.equal((await request(`/v2/traslados/hoja-de-ruta?fecha=${day}`, "GET", undefined, "cesar")).body.items.find((x) => x.id === entrega.id).cobrado, true);
    const viaje = (await tablero()).body.viajes.find((v) => v.pet_name === "Luna");
    assert.equal(viaje.cobro.chofer_nombre, "César");
    assert.equal((await request(path, "POST", { payment_method_id: efectivo }, "cesar")).status, 200, "reintento idempotente");
  });

  await t.test("los turnos cancelados salen del tablero", async () => {
    const response = await request(`/agenda/${toby.id}`, "PUT", { status: "cancelled" });
    assert.ok([200, 409].includes(response.status), JSON.stringify(response.body));
    const nube = await agendar("Nube", "16:00");
    assert.ok((await tablero()).body.viajes.some((v) => v.pet_name === "Nube"));
    const cancelled = await request(`/agenda/${nube.id}`, "PUT", { status: "cancelled" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.ok(!(await tablero()).body.viajes.some((v) => v.pet_name === "Nube"));
  });
});
