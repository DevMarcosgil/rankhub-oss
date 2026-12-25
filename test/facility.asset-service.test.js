// test/facility.asset-service.test.js — Building Components (migration 717): asset lifespan is
// owner-set, asset-save updates in place by id, service records land in integer cents, and every
// read/write is workspace+project scoped. Fake fixtures only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const maint = await import('../src/field/maintenance.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Facility', `fac-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId } };
}

test('asset-save stores the owner-set lifespan and update-by-id changes it', async () => {
  const t = await tenant('comp-a@example.com');
  const a = await maint.saveAsset(t.scope, { name: 'Main Heat Pump', category: 'HVAC', installed_on: '2020-06-01', lifespan_years: 15 });
  assert.ok(a.id);
  const upd = await maint.saveAsset(t.scope, { id: a.id, name: 'Main Heat Pump', category: 'HVAC', installed_on: '2020-06-01', lifespan_years: 20 });
  assert.equal(upd.id, a.id);
  const detail = await maint.assetDetail(t.scope, a.id);
  assert.equal(detail.lifespan_years, 20);
  assert.equal(detail.life.lifespan_years, 20);
  assert.ok(detail.life.age_years > 5, 'age computed from install date');
});

test('service records save in cents and read back newest first on the component log', async () => {
  const t = await tenant('comp-b@example.com');
  const a = await maint.saveAsset(t.scope, { name: 'Riding Mower', category: 'Grounds', installed_on: '2023-04-15', lifespan_years: 10 });
  await maint.addServiceRecord(t.scope, { asset_id: a.id, serviced_on: '2026-03-01', kind: 'service', summary: 'Oil and blade change', cost: '85.50', vendor: 'Lee County Small Engine' });
  await maint.addServiceRecord(t.scope, { asset_id: a.id, serviced_on: '2026-06-01', kind: 'repair', summary: 'Replaced drive belt', cost: 40 });
  const detail = await maint.assetDetail(t.scope, a.id);
  assert.equal(detail.records.length, 2);
  assert.equal(detail.records[0].summary, 'Replaced drive belt');
  assert.equal(detail.records[0].cost_cents, 4000);
  assert.equal(detail.records[1].cost_cents, 8550);
  assert.equal(detail.records[1].kind, 'service');
});

test('service record on another workspace\'s asset 404s; detail is scope-isolated', async () => {
  const t1 = await tenant('comp-c@example.com');
  const t2 = await tenant('comp-d@example.com');
  const a = await maint.saveAsset(t1.scope, { name: 'Water Heater', category: 'Plumbing', lifespan_years: 12 });
  await assert.rejects(() => maint.addServiceRecord(t2.scope, { asset_id: a.id, summary: 'Should not land' }), /404|not found/i);
  assert.equal(await maint.assetDetail(t2.scope, a.id), null);
});

test('an out-of-range lifespan is refused, not stored', async () => {
  const t = await tenant('comp-e@example.com');
  await assert.rejects(() => maint.saveAsset(t.scope, { name: 'Roof', lifespan_years: 900 }), /400|lifespan/i);
});
