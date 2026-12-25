// test/field.measure.auto.job.test.js — the automatic roof measure from a pin (plan docs/superpowers/plans/2026-10-30-measure-auto.md)
// through the real tick(): requestAuto creates a draft with source 'auto' and queues field/measure-auto; the job reads the
// LiDAR box around the pin (replaced by a synthetic hip roof on measureAutoDeps), runs roof-auto, and writes facets, pitch and
// edge types back under the row lock. The tile index is the real one (the pin at 37.75,-84.29 is in N113E313).
// Fixtures that must fail: a job without a location → 409 before any job; a timeout → empty draft with the reason in the
// note; a pin on open ground → reason no_building.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const J = await import('../src/jobs/measure-auto.js');
const { GATE_SOURCES } = await import('../src/field/measure-gate.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
const saved = { ...J.measureAutoDeps }; const savedTile = M.measureDeps.tileFor;
// The synthetic cloud has no overhang shadow, so the fixture is measured without the production edge calibration (roof-auto.js AUTO_CALIBRATION).
beforeEach(async () => { await resetTables(); Object.assign(J.measureAutoDeps, saved, { options: { edgeOffsetFt: 0 } }); M.measureDeps.tileFor = savedTile; });

async function tenant(email, { located = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Auto Roof' });
  if (located) await M.setJobLocation(scope, { job_id: job.id, lat: 37.75, lng: -84.29 });
  return { workspaceId, projectId: p.insertId, scope, job };
}
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// A synthetic cloud in EPSG:3089 feet centred on the requested box: flat ground (class 2) at 1000 ft, a 40 × 30 ft hip roof
// (6/12, eave 10 ft up) when `roof` is on, points ~2.2 ft apart with jitter and 0.1 ft noise.
function cloudFor(box, { roof = true } = {}) {
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2; const rand = rng(7); const pts = [];
  const gauss = () => (rand() + rand() + rand() + rand() - 2) * Math.sqrt(3);
  const hip = (x, y) => (roof && Math.abs(x) <= 20 && Math.abs(y) <= 15 ? 0.5 * Math.min(20 - Math.abs(x), 15 - Math.abs(y)) : null);
  for (let x = -70; x <= 70; x += 2.2) for (let y = -70; y <= 70; y += 2.2) {
    const jx = x + (rand() - 0.5) * 1.3, jy = y + (rand() - 0.5) * 1.3; const r = hip(jx, jy);
    if (r == null) pts.push([cx + jx, cy + jy, 1000 + gauss() * 0.05, 2]); else pts.push([cx + jx, cy + jy, 1010 + r + gauss() * 0.1, 1]);
  }
  return pts;
}
async function runOnce() { return tick({ budgetMs: 30000 }); }

test('requestAuto needs a located job: 409 with the Set-location hint, nothing created', async () => {
  const t = await tenant('a0@example.com', { located: false });
  await assert.rejects(M.requestAuto(t.scope, { job_id: t.job.id }), e => e.statusCode === 409 && /location/i.test(e.message));
  assert.equal((await q('SELECT id FROM field_measures')).length, 0);
  assert.equal((await q('SELECT id FROM jobs')).length, 0);
});

test('a hip roof under the pin: 4 facets at 6/12 from LiDAR, hips and ridge tagged, source auto, draft, note and log written', async () => {
  const t = await tenant('a1@example.com');
  const calls = [];
  J.measureAutoDeps.pointsInBox = async (key, box, opts) => { calls.push({ key, w: box[2] - box[0], h: box[3] - box[1], hasSignal: !!opts.signal }); return { crs: 'EPSG:3089', points: cloudFor(box), nodes: 2, decoded: 4000, calls: 3, bytes: 50000 }; };
  const req = await M.requestAuto(t.scope, { job_id: t.job.id });
  assert.equal(req.state, 'queued'); assert.ok(req.measure_id > 0); assert.ok(req.job_id > 0);
  const fresh = await M.readMeasure(t.scope, req.measure_id);
  assert.deepEqual([fresh.source, fresh.status, fresh.facets.length, fresh.pitch_job_id], ['auto', 'draft', 0, req.job_id]);
  const summary = await runOnce();
  assert.equal(summary.done, 1, JSON.stringify(summary));
  assert.deepEqual(calls, [{ key: 'elevation/PointCloud/Phase2/N113E313_LAS_Phase2.copc.laz', w: 200, h: 200, hasSignal: true }]);
  const jobRow = await one('SELECT state, result FROM jobs WHERE id=?', [req.job_id]);
  assert.equal(jobRow.state, 'done');
  const result = typeof jobRow.result === 'string' ? JSON.parse(jobRow.result) : jobRow.result;
  assert.equal(result.measure_id, req.measure_id); assert.equal(result.facets, 4); assert.equal(result.reason, null); assert.equal(result.tile, 'N113E313');
  assert.ok(Number.isInteger(result.wall_ms) && result.wall_ms >= 0); assert.ok(result.points > 1000);
  const m = await M.readMeasure(t.scope, req.measure_id);
  assert.equal(m.source, 'auto'); assert.equal(m.status, 'draft'); assert.equal(m.revision, 2); assert.equal(m.pdf_path, null);
  assert.equal(m.facets.length, 4);
  for (const f of m.facets) { assert.equal(f.pitch, 6, `facet ${f.id} pitch`); assert.equal(f.pitch_source, 'lidar'); assert.ok(f.lidar.points > 20); assert.equal(f.lidar.tile, 'N113E313'); assert.equal(f.lidar.crs, 'EPSG:3089'); assert.match(f.id, /^[0-9a-f-]{36}$/); }
  near(m.totals.area_sqft, 1200 * Math.sqrt(1.25), 1200 * Math.sqrt(1.25) * 0.05, 'true area within 5 %');
  assert.equal(m.totals.predominant_pitch, '6/12');
  // edge types by length (a hip may arrive as two collinear segments where the small end facet touches the corner)
  const types = m.edges.reduce((a, e) => { a[e.type] = (a[e.type] || 0) + 1; return a; }, {});
  assert.deepEqual(Object.keys(types).sort(), ['eave', 'hip', 'ridge'], JSON.stringify(types));
  assert.equal(types.ridge, 1); assert.equal(types.eave, 4);
  near(m.totals.ridge_ft, 10, 2.5, 'ridge'); near(m.totals.eave_ft, 140, 6, 'eaves'); near(m.totals.hip_ft, 4 * Math.hypot(15, 15, 7.5), 5, 'hips');
  assert.equal(m.totals.rake_ft, 0); assert.equal(m.totals.valley_ft, 0);
  assert.match(m.pitch_note, /^Auto measure: 4 facets, 4 planes, \d+ points · tile N113E313 · \d+\.\d s$/);
  assert.equal(m.pitch_job.state, 'done');
  const log = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='measure' ORDER BY id", [t.job.id])).map(r => r.said);
  assert.ok(log.some(l => /^Measure #\d+ started \(auto\)/.test(l)), JSON.stringify(log)); assert.match(log.at(-1), /^Measure #\d+: Auto measure: 4 facets/);
  // the editor keeps the source through a save (no silent downgrade to draw+lidar), and the gate counts it
  const saved = await M.saveMeasure(t.scope, { id: m.id, revision: m.revision, facets: m.facets, edges: m.edges });
  assert.equal(saved.source, 'auto'); assert.equal(saved.revision, 3);
  assert.ok(GATE_SOURCES.includes('auto'));
});

test('a second request on the same job makes a second draft (the first stays); the queue dedupes per measure, not per job', async () => {
  const t = await tenant('a2@example.com');
  J.measureAutoDeps.pointsInBox = async (key, box) => ({ crs: 'EPSG:3089', points: cloudFor(box), nodes: 1, decoded: 1, calls: 1, bytes: 1 });
  const a = await M.requestAuto(t.scope, { job_id: t.job.id }); const b = await M.requestAuto(t.scope, { job_id: t.job.id });
  assert.notEqual(a.measure_id, b.measure_id); assert.notEqual(a.job_id, b.job_id);
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/measure-auto'")).length, 2);
});

test('fixture that must fail: a timeout leaves an empty draft with the reason in the note, job done, no facets invented', async () => {
  const t = await tenant('a3@example.com');
  J.measureAutoDeps.pointsInBox = async () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; };
  const req = await M.requestAuto(t.scope, { job_id: t.job.id }); await runOnce();
  const m = await M.readMeasure(t.scope, req.measure_id);
  assert.equal(m.facets.length, 0); assert.equal(m.status, 'draft'); assert.equal(m.source, 'auto');
  assert.match(m.pitch_note, /^Auto measure failed: timeout/);
  const result = JSON.parse(JSON.stringify((await one('SELECT result FROM jobs WHERE id=?', [req.job_id])).result));
  assert.equal(result.reason, 'timeout'); assert.equal(result.facets, 0);
});

test('fixture that must fail: a pin on open ground → no_building, empty draft', async () => {
  const t = await tenant('a4@example.com');
  J.measureAutoDeps.pointsInBox = async (key, box) => ({ crs: 'EPSG:3089', points: cloudFor(box, { roof: false }), nodes: 1, decoded: 1, calls: 1, bytes: 1 });
  const req = await M.requestAuto(t.scope, { job_id: t.job.id }); await runOnce();
  const m = await M.readMeasure(t.scope, req.measure_id);
  assert.equal(m.facets.length, 0); assert.match(m.pitch_note, /^Auto measure failed: no_building/);
});

test('fixture that must fail: no LiDAR tile under the pin → 409 before any job', async () => {
  const t = await tenant('a5@example.com');
  M.measureDeps.tileFor = () => null;
  await assert.rejects(M.requestAuto(t.scope, { job_id: t.job.id }), e => e.statusCode === 409 && /No LiDAR tile/.test(e.message));
  assert.equal((await q('SELECT id FROM field_measures')).length, 0);
});

test('a final auto measure is left alone by a late job result', async () => {
  const t = await tenant('a6@example.com');
  J.measureAutoDeps.pointsInBox = async (key, box) => ({ crs: 'EPSG:3089', points: cloudFor(box), nodes: 1, decoded: 1, calls: 1, bytes: 1 });
  const req = await M.requestAuto(t.scope, { job_id: t.job.id });
  const out = await M.applyAutoResults({ measureId: req.measure_id, workspaceId: t.workspaceId, projectId: t.projectId }, { facets: [], edgeTypes: [], stats: {}, reason: null }, {});
  assert.ok(out.revision >= 1);
  await q("UPDATE field_measures SET status='final' WHERE id=?", [req.measure_id]);
  const late = await M.applyAutoResults({ measureId: req.measure_id, workspaceId: t.workspaceId, projectId: t.projectId }, { facets: [{ ring: [[-84.29, 37.75], [-84.2899, 37.75], [-84.2899, 37.7501]], pitch: 6, pitch_source: 'lidar' }], edgeTypes: [], stats: {}, reason: null }, {});
  assert.equal(late.applied, 0); assert.match(late.note, /final/);
});
