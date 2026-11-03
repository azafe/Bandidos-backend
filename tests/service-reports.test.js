import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createTrasladosDb } from './helpers/trasladosDb.js';
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ||= 'postgresql://localhost/postgres';
process.env.JWT_SECRET ||= 'test-secret';
const { app } = await import('../src/index.js');
const { pool } = await import('../src/db.js');

// Invoca el handler con contexto ya autenticado y PostgreSQL real, sin abrir sockets.
test('reportes combinan agenda y cargas manuales, respetan reparto, tasas y local', async t => {
  const db = await createTrasladosDb();
  const original = pool.query;
  pool.query = db.query;
  t.after(async () => { pool.query = original; await db.close(); });
  const [tenant, other, primary, second, customer, pet] = Array.from({ length: 6 }, () => crypto.randomUUID());
  await db.query('INSERT INTO tenants(id) VALUES($1),($2)', [tenant, other]);
  await db.query("INSERT INTO employees(id,tenant_id,name,commission_rate) VALUES($1,$3,'Principal',.4),($2,$3,'Segundo',.6)", [primary, second, tenant]);
  await db.query("INSERT INTO customers(id,tenant_id,name) VALUES($1,$2,'Cliente')", [customer, tenant]);
  await db.query('INSERT INTO pets(id,tenant_id,customer_id) VALUES($1,$2,$3)', [pet, tenant, customer]);
  await db.query("INSERT INTO agenda_turnos(tenant_id,date,time,price,groomer_id,commission_rate_snapshot,status,pet_id) VALUES($1,'2026-11-03','10:00',70000,$2,.4,'finished',$3),($1,'2026-11-03','11:00',999999,$2,.4,'reserved',$3),($4,'2026-11-03','12:00',999999,null,null,'finished',null)", [tenant, primary, pet, other]);
  await db.query('UPDATE employees SET commission_rate=.8 WHERE id=$1', [primary]);
  await db.query("INSERT INTO services(tenant_id,date,price,groomer_id,second_groomer_id,commission_rate_snapshot,customer_id) VALUES($1,'2026-11-03',60000,$2,$3,.8,$4)", [tenant, primary, second, customer]);
  const request = async path => {
    const route = app._router.stack.find(layer => layer.route?.path === path && layer.route.methods.get).route;
    let body, status = 200;
    const response = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
    await route.stack.at(-1).handle({ tenantId: tenant, query: { from: '2026-11-03', to: '2026-11-03', include_fixed: 'false' } }, response);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  const summary = await request('/reports/summary');
  assert.equal(summary.services_total, 130000);
  assert.equal(summary.groomer_commissions_total, 76000);
  const daily = await request('/reports/daily');
  assert.equal(Number(daily[0].services_total), 130000);
  const report = await request('/reports/by-groomer');
  assert.equal(Number(report.find(row => row.groomer_id === primary).total), 100000);
  assert.equal(Number(report.find(row => row.groomer_id === second).total), 30000);
  const customers = await request('/reports/by-customer');
  assert.equal(Number(customers[0].total), 130000);
});
