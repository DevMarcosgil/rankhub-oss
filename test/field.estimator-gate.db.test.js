// test/field.estimator-gate.db.test.js — G-12 estimator accuracy-gate machinery (migration 945): gate runs are
// recorded, gate status is readable (the standing 0/4 becomes a number with a history), and imported vendor
// measures (G-11) can be turned into gate benchmarks so the gate can actually be run and closed end to end.
// Synthetic roofs only (the same 40 x 30 gable at 6/12 as test/field.gate.test.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-estgate-'));
process.env.FILE_STORAGE_DIR = tmp;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');
const EG = await import('../src/field/estimator-gate.js');
const Feed = await import('../src/field/measurement-feed.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(resetTables);

const O = [-84.29, 37.75];
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, scope: { workspaceId, projectId: p.insertId, userId } };
}
// One job 1,000 ft further east per index, carrying BOTH a final drawn gable and a final Hover import of the
// same roof (area within the gate's ±3 % of the drawn totals, same pitch bucket).
async function roof(t, i) {
  const origin = G.offsetLngLat(O, i * 1000, 0);
  const job = await field.createJobTx(t.scope, { customer_name: `Gate Roof ${i}` });
  const loc = await M.setJobLocation(t.scope, { job_id: job.id, lat: origin[1], lng: origin[0] });
  const made = await M.createMeasure(t.scope, { job_id: job.id, source: 'draw' });
  const off = (e, n) => G.offsetLngLat(origin, e, n);
  const row = await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [{ id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), origin], pitch: 6 }, { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6 }], edges: [] });
  await M.finalizeMeasure(t.scope, { id: made.id, revision: row.revision });
  const drawn = await M.readRow(t.scope, made.id);
  const area = (typeof drawn.totals === 'string' ? JSON.parse(drawn.totals) : drawn.totals).area_sqft;
  const hover = { roof: { roof_facets: { area, total: 2 }, pitch: [{ roof_pitch: '6/12', area }], gutters_eaves: { length: 140 }, rakes: { length: 0 }, valleys: { length: 0 }, step_flashing: { length: 0 }, ridges_hips: { length: 40 }, flashing: { length: 0 } } };
  const imp = await M.importMeasure(t.scope, { job_id: job.id, vendor: 'hover', file: { filename: 'hover.json', buffer: Buffer.from(JSON.stringify(hover)) } });
  // Vendor imports land as drafts; the gate machinery only trusts FINAL vendor measures as benchmarks.
  await q("UPDATE field_measures SET status='final' WHERE id=?", [imp.id]);
  return { job, drawnId: made.id, vendorId: imp.id, lat: loc.lat, lng: loc.lng };
}

test('gateStatus: a fresh workspace reads 0 of 4 with no runs recorded', async () => {
  const t = await tenant('eg0@example.com');
  const s = await EG.gateStatus(t.workspaceId);
  assert.equal(s.required, 4);
  assert.equal(s.verified_count, 0);
  assert.equal(s.remaining, 4);
  assert.equal(s.passes, false);
  assert.equal(s.last_run, null);
  assert.deepEqual(s.runs, []);
});

test('benchmarksFromVendorMeasures: final vendor imports on located jobs become benchmarks; other workspaces excluded', async () => {
  const t = await tenant('eg1@example.com');
  const other = await tenant('eg1b@example.com');
  await roof(t, 0);
  await roof(other, 1);
  const out = await EG.benchmarksFromVendorMeasures(t.workspaceId);
  assert.equal(out.benchmarks.length, 1);
  assert.match(out.benchmarks[0].id, /^vendor-measure-\d+$/);
  assert.equal(out.skipped.length, 0);
});

test('runGateFromVendorMeasures closes the gate end to end: 4 roofs pass, measures verify, the run is recorded', async () => {
  const t = await tenant('eg2@example.com');
  const roofs = []; for (let i = 0; i < 4; i++) roofs.push(await roof(t, i));
  const dry = await EG.runGateFromVendorMeasures({ workspaceId: t.workspaceId, runBy: t.userId, dryRun: true });
  assert.equal(dry.pass, true);
  assert.deepEqual(dry.verified, [], 'a dry run verifies nothing');
  let s = await EG.gateStatus(t.workspaceId);
  assert.equal(s.verified_count, 0);
  assert.equal(s.runs.length, 1);
  assert.equal(s.runs[0].dry_run, 1);
  assert.equal(s.runs[0].source, 'vendor_measures');

  const real = await EG.runGateFromVendorMeasures({ workspaceId: t.workspaceId, runBy: t.userId, dryRun: false });
  assert.equal(real.pass, true);
  assert.deepEqual(real.verified.slice().sort((a, b) => a - b), roofs.map(r => r.drawnId).sort((a, b) => a - b));
  s = await EG.gateStatus(t.workspaceId);
  assert.equal(s.verified_count, 4);
  assert.equal(s.remaining, 0);
  assert.equal(s.passes, true);
  assert.equal(s.last_run.gate_pass, 1);
  assert.equal(s.last_run.benchmark_count, 4);
  assert.equal(s.last_run.passed_count, 4);
  // The vendor measures themselves are never marked verified by serving as benchmarks.
  const vendor = await q("SELECT accuracy FROM field_measures WHERE source='import_hover'");
  assert.ok(vendor.every(r => r.accuracy === 'unverified'));
});

test('runGateFromVendorMeasures with too few vendor roofs fails honestly and records the failed run', async () => {
  const t = await tenant('eg3@example.com');
  await roof(t, 0);
  const res = await EG.runGateFromVendorMeasures({ workspaceId: t.workspaceId, runBy: t.userId, dryRun: false });
  assert.equal(res.pass, false);
  const s = await EG.gateStatus(t.workspaceId);
  assert.equal(s.verified_count, 0);
  assert.equal(s.last_run.gate_pass, 0);
  assert.equal(s.last_run.benchmark_count, 1);
});

test('feed orders: with no provider key the order is recorded as needs_config and nothing is sent anywhere', async () => {
  const t = await tenant('eg4@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Feed Roof' });
  const order = await Feed.createFeedOrder({ scope: t.scope, jobId: job.id, provider: 'eagleview' }, {});
  assert.equal(order.status, 'needs_config');
  assert.equal(order.provider, 'eagleview');
  assert.match(order.owner_step, /MEASURE_FEED_EAGLEVIEW_API_KEY/);
  assert.equal(order.cost_cents, null, 'no cost is invented before a provider quote exists');
  const list = await Feed.listFeedOrders(t.scope);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, order.id);
  const other = await tenant('eg4b@example.com');
  assert.deepEqual(await Feed.listFeedOrders(other.scope), [], 'orders are workspace-scoped');
});
