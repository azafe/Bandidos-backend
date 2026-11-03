import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createTrasladosDb } from './helpers/trasladosDb.js';
import { signTokenFor } from './helpers/authRevalidation.js';
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ||= 'postgresql://localhost/postgres';
process.env.JWT_SECRET ||= 'test-secret';
const { app } = await import('../src/index.js');
const { pool } = await import('../src/db.js');

test('pagos combinados y reparto: persistencia, validación y caja', async t => {
  const db = await createTrasladosDb();
  const originalQuery = pool.query, originalConnect = pool.connect;
  pool.query = db.query; pool.connect = db.connect;
  const server = app.listen(0);
  await once(server, 'listening');
  t.after(async () => {
    pool.query = originalQuery; pool.connect = originalConnect;
    await new Promise(resolve => server.close(resolve)); await db.close();
  });
  const [tenant, other, primary, second, third, outsider, cash, card, foreign, turno] = Array.from({ length: 10 }, () => crypto.randomUUID());
  await db.query('INSERT INTO tenants(id) VALUES($1),($2)', [tenant, other]);
  for (const [id, owner, rate] of [[primary, tenant, .4], [second, tenant, .6], [third, tenant, .5], [outsider, other, .4]])
    await db.query("INSERT INTO employees(id,tenant_id,name,commission_rate) VALUES($1,$2,'Peluquero',$3)", [id, owner, rate]);
  for (const [id, owner, name] of [[cash, tenant, 'Efectivo'], [card, tenant, 'Tarjeta'], [foreign, other, 'Ajeno']])
    await db.query('INSERT INTO payment_methods(id,tenant_id,name) VALUES($1,$2,$3)', [id, owner, name]);
  await db.query("INSERT INTO agenda_turnos(id,tenant_id,date,time,price,deposit_amount,deposit_payment_method_id) VALUES($1,$2,'2026-11-03','10:00',70000,10000,$3)", [turno, tenant, cash]);
  const token = signTokenFor({ role: 'admin', tenant_id: tenant }).token;
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const payments = [{ payment_method_id: cash, amount: 20000 }, { payment_method_id: card, amount: 40000 }];
  await t.test('recargar conserva participantes, pagos y tasa del principal', async () => {
    const saved = await request(`/agenda/${turno}`, 'PUT', { status: 'finished', groomer_id: primary, second_groomer_id: second, payments });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.second_groomer_id, second);
    assert.equal(Number(saved.body.commission_rate_snapshot), .4);
    assert.equal(saved.body.payment_method_id, null);
    const reloaded = await request('/agenda?date=2026-11-03');
    assert.deepEqual(reloaded.body[0].payments, payments);
    assert.equal(reloaded.body[0].second_groomer_id, second);
  });
  await t.test('caja separa saldo y seña sin duplicar los 70000', async () => {
    const result = await request('/v2/daily-incomes/system-totals?date=2026-11-03');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.reduce((s, row) => s + Number(row.amount), 0), 70000);
    assert.equal(result.body.filter(row => row.payment_method_id === cash).reduce((s, row) => s + Number(row.amount), 0), 30000);
    assert.equal(result.body.filter(row => row.payment_method_id === card).reduce((s, row) => s + Number(row.amount), 0), 40000);
  });
  await t.test('rechazos no modifican importes ni participantes', async () => {
    for (const body of [
      { payments: [{ payment_method_id: cash, amount: 1 }] },
      { payments: [{ payment_method_id: cash, amount: 30000 }, { payment_method_id: cash, amount: 30000 }] },
      { payments: [{ payment_method_id: cash, amount: -1 }] },
      { payments: [{ payment_method_id: foreign, amount: 60000 }] },
      { second_groomer_id: primary }, { second_groomer_id: outsider }, { price: 80000 }, { deposit_amount: 90000 },
    ]) assert.equal((await request(`/agenda/${turno}`, 'PUT', body)).status, 400, JSON.stringify(body));
    const row = (await db.query('SELECT * FROM agenda_turnos WHERE id=$1', [turno])).rows[0];
    assert.equal(Number(row.price), 70000); assert.deepEqual(row.payments, payments); assert.equal(row.second_groomer_id, second);
  });
  await t.test('tercer participante, quitar participantes y tasa histórica', async () => {
    await db.query('UPDATE employees SET commission_rate=.8 WHERE id=$1', [primary]);
    const saved = await request(`/agenda/${turno}`, 'PUT', { third_groomer_id: third });
    assert.equal(saved.status, 200); assert.equal(saved.body.third_groomer_id, third); assert.equal(Number(saved.body.commission_rate_snapshot), .4);
    const cleared = await request(`/agenda/${turno}`, 'PUT', { second_groomer_id: null, third_groomer_id: null, payments: [], payment_method_id: card });
    assert.equal(cleared.status, 200); assert.equal(cleared.body.second_groomer_id, null); assert.deepEqual(cleared.body.payments, []);
  });
  await t.test('carga manual y edición rechazada conserva pagos', async () => {
    const body = { date: '2026-11-03', pet_id: crypto.randomUUID(), customer_id: crypto.randomUUID(), service_type_id: crypto.randomUUID(), price: 60000, groomer_id: primary, second_groomer_id: second, payments };
    const created = await request('/v2/services', 'POST', body);
    assert.equal(created.status, 201, JSON.stringify(created.body)); assert.deepEqual(created.body.payments, payments); assert.equal(created.body.second_groomer_id, second);
    assert.equal((await request(`/v2/services/${created.body.id}`, 'PUT', { price: 61000 })).status, 400);
    assert.equal(Number((await request(`/v2/services/${created.body.id}`)).body.price), 60000);
    const report = await request('/reports/by-groomer?from=2026-11-03&to=2026-11-03');
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(Number(report.body.find(row => row.groomer_id === primary).total), 100000);
    assert.equal(Number(report.body.find(row => row.groomer_id === second).total), 30000);
    const summary = await request('/reports/summary?from=2026-11-03&to=2026-11-03&include_fixed=false');
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.equal(summary.body.services_total, 130000);
    assert.equal(summary.body.groomer_commissions_total, 76000);
    const daily = await request('/reports/daily?from=2026-11-03&to=2026-11-03');
    assert.equal(daily.status, 200, JSON.stringify(daily.body));
    assert.equal(Number(daily.body[0].services_total), 130000);
  });
});
