// test/field.measure.job.test.js — the field/measure-pitch job through the real tick(). LiDAR is replaced by fakes on
// measurePitchDeps (synthetic planes, a timeout, a wrong CRS); the tile index is the real one (the test roof at 37.75,-84.29
// is in N113E313). Fixtures that must fail: timeout → unverified, wrong CRS → unverified, no tile → 409 before any job.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool, withAdvisoryLock } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { enqueue, tick } = await import('../src/jobs.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');
const L = await import('../src/field/lidar.js');
const J = await import('../src/jobs/measure-pitch.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
const saved = { ...J.measurePitchDeps }; const savedTile = M.measureDeps.tileFor;
beforeEach(async () => { await resetTables(); Object.assign(J.measurePitchDeps, saved); M.measureDeps.tileFor = savedTile; });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Lidar Roof' });
  return { workspaceId, projectId: p.insertId, scope, job };
}
const O = [-84.29, 37.75]; const off = (e, n) => G.offsetLngLat(O, e, n);
const S = { id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), O], pitch: 5, pitch_source: 'drawn' };
const N = { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 5, pitch_source: 'drawn' };
function plane(a, b, { w = 40, h = 30, step = 1.5, z0 = 950, noise = 0.05, seed = 11 } = {}) {
  let s = seed; const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
  const pts = []; for (let x = 0; x <= w; x += step) for (let y = 0; y <= h; y += step) pts.push([5343300 + x, 3799900 + y, z0 + a * x + b * y + (rnd() * 2 - 1) * noise]);
  return pts;
}
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);
async function drawn(t, facets = [S, N]) {
  const made = await M.createMeasure(t.scope, { job_id: t.job.id });
  const row = await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets, edges: [] });
  return row;
}
async function runOnce() { const s = await tick({ budgetMs: 20000 }); return s; }

test('a fitted roof: both facets get LiDAR pitch, totals and by_pitch follow, source becomes draw+lidar, log and note written, result carries timing', async () => {
  const t = await tenant('j1@example.com'); const row = await drawn(t);
  const calls = [];
  J.measurePitchDeps.pointsInFacets = async (key, rings, opts) => { calls.push({ key, n: rings.length, hasSignal: !!opts.signal }); return { crs: 'EPSG:3089', points: [plane(0, 6 / 12), plane(0, -8 / 12)], nodes: 3, decoded: 1200, calls: 5, bytes: 1000 }; };
  const req = await M.requestPitch(t.scope, { id: row.id });
  const summary = await runOnce();
  assert.equal(summary.done, 1, JSON.stringify(summary));
  const jobRow = await one('SELECT state, result FROM jobs WHERE id=?', [req.job_id]);
  assert.equal(jobRow.state, 'done');
  const result = typeof jobRow.result === 'string' ? JSON.parse(jobRow.result) : jobRow.result;
  assert.equal(result.measure_id, row.id); assert.equal(result.fitted, 2); assert.equal(result.unverified, 0); assert.equal(result.tile, 'N113E313'); assert.equal(result.crs, 'EPSG:3089'); assert.equal(result.timeout, false);
  assert.ok(Number.isInteger(result.wall_ms) && result.wall_ms >= 0); assert.ok(result.rss_mb > 0); assert.equal(result.applied, 2); assert.equal(result.revision, 3);
  assert.deepEqual(calls, [{ key: 'elevation/PointCloud/Phase2/N113E313_LAS_Phase2.copc.laz', n: 2, hasSignal: true }]);
  const m = await M.readMeasure(t.scope, row.id);
  assert.equal(m.revision, 3); assert.equal(m.source, 'draw+lidar'); assert.equal(m.pdf_path, null);
  const [fS, fN] = m.facets;
  assert.equal(fS.pitch, 6); assert.equal(fS.pitch_source, 'lidar'); near(fS.azimuth_deg, 180, 3, 'south facet drains south'); assert.ok(fS.lidar.rms_ft <= 0.05); assert.equal(fS.lidar.points, 567); assert.equal(fS.lidar.tile, 'N113E313'); assert.equal(fS.lidar.crs, 'EPSG:3089'); near(fS.lidar.slope12, 6, 0.3);
  assert.equal(fN.pitch, 8); assert.equal(fN.pitch_source, 'lidar'); near(fN.azimuth_deg, 0, 3, 'north facet drains north');
  near(fS.area_sqft, 600 * Math.sqrt(1.25), 0.2); near(fN.area_sqft, 600 * Math.sqrt(1 + (8 / 12) ** 2), 0.2);
  assert.deepEqual(m.totals.by_pitch.map(b => b.pitch), [6, 8]); assert.equal(m.totals.predominant_pitch, '8/12');
  assert.match(m.pitch_note, /^LiDAR: 2 fitted, 0 unverified · tile N113E313 · \d+\.\d s$/);
  assert.equal(m.pitch_job.state, 'done');
  const log = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='measure' ORDER BY id", [t.job.id])).map(r => r.said);
  assert.match(log.at(-1), /^Measure #\d+: LiDAR: 2 fitted, 0 unverified/);
});

test('a locked facet keeps its drawn pitch; a facet LiDAR cannot fit stays drawn and is flagged unverified with the reason', async () => {
  const t = await tenant('j2@example.com'); const row = await drawn(t, [{ ...S, pitch: 4, pitch_locked: true }, N]);
  J.measurePitchDeps.pointsInFacets = async (key, rings) => { assert.equal(rings.length, 1, 'only the unlocked facet is sent'); return { crs: 'EPSG:3089', points: [plane(0, 0).slice(0, 12)], nodes: 1, decoded: 12, calls: 1, bytes: 10 }; };
  await M.requestPitch(t.scope, { id: row.id }); await runOnce();
  const m = await M.readMeasure(t.scope, row.id);
  const [fS, fN] = m.facets;
  assert.deepEqual([fS.pitch, fS.pitch_source, fS.pitch_locked, fS.lidar], [4, 'drawn', true, null]);
  assert.deepEqual([fN.pitch, fN.pitch_source], [5, 'unverified'], 'the drawn pitch stays'); assert.equal(fN.lidar.reason, 'too_few_points'); assert.equal(fN.lidar.points, 12);
  assert.equal(m.source, 'draw', 'no facet was fitted');
  assert.match(m.pitch_note, /^LiDAR: 0 fitted, 1 unverified \(too_few_points\)/);
});

test('fixture that must fail: LiDAR that never answers → timeout, every facet unverified, pitches kept, result.timeout true', async () => {
  const t = await tenant('j3@example.com'); const row = await drawn(t);
  J.measurePitchDeps.timeoutMs = 60;
  J.measurePitchDeps.pointsInFacets = (key, rings, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }));
  const req = await M.requestPitch(t.scope, { id: row.id }); await runOnce();
  const result = JSON.parse(JSON.stringify((await one('SELECT result FROM jobs WHERE id=?', [req.job_id])).result)); const r = typeof result === 'string' ? JSON.parse(result) : result;
  assert.equal(r.timeout, true); assert.equal(r.fitted, 0); assert.equal(r.unverified, 2); assert.deepEqual(r.reasons, ['timeout']);
  const m = await M.readMeasure(t.scope, row.id);
  for (const f of m.facets) { assert.equal(f.pitch, 5); assert.equal(f.pitch_source, 'unverified'); assert.equal(f.lidar.reason, 'timeout'); }
  near(m.totals.area_sqft, 1200 * Math.sqrt(1 + (5 / 12) ** 2), 0.3, 'totals still from the drawn pitch');
  assert.match(m.pitch_note, /1 unverified|2 unverified/); assert.match(m.pitch_note, /timeout/);
});

test('fixture that must fail: a tile that is not EPSG:3089 → crs_unsupported, nothing fitted; an S3 error → fetch_failed', async () => {
  const t = await tenant('j4@example.com'); const row = await drawn(t);
  J.measurePitchDeps.pointsInFacets = async () => { throw new L.CrsUnsupportedError('PROJCS["WGS 84 / Pseudo-Mercator"]'); };
  await M.requestPitch(t.scope, { id: row.id }); await runOnce();
  let m = await M.readMeasure(t.scope, row.id);
  assert.deepEqual(m.facets.map(f => f.lidar.reason), ['crs_unsupported', 'crs_unsupported']); assert.equal(m.facets[0].pitch, 5);
  J.measurePitchDeps.pointsInFacets = async () => { throw new Error('range read failed: HTTP 503'); };
  await M.requestPitch(t.scope, { id: row.id }); await runOnce();
  m = await M.readMeasure(t.scope, row.id);
  assert.match(m.facets[0].lidar.reason, /^fetch_failed: range read failed: HTTP 503/);
});

test('coverage guard: no tile → 409 before any job; a Phase 1 (non-COPC) tile → 409; the job itself marks no_tile / phase1_laz when reached directly', async () => {
  const t = await tenant('j5@example.com'); const row = await drawn(t);
  M.measureDeps.tileFor = () => null;
  await assert.rejects(M.requestPitch(t.scope, { id: row.id }), { statusCode: 409, message: /No LiDAR tile covers this roof/ });
  M.measureDeps.tileFor = () => ({ tilename: 'N032E282', key: 'elevation/PointCloud/Phase1/N032E282.laz', copc: 0 });
  await assert.rejects(M.requestPitch(t.scope, { id: row.id }), { statusCode: 409, message: /not range-readable yet \(Phase 1 file\)/ });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='field/measure-pitch'")).n), 0, 'nothing was queued');
  J.measurePitchDeps.tileFor = () => null;
  await enqueue('field/measure-pitch', { key: `measure-pitch:${row.id}`, measure_id: row.id, workspace_id: t.workspaceId, project_id: t.projectId }, { workspaceId: t.workspaceId, dedupe: true });
  await runOnce();
  let m = await M.readMeasure(t.scope, row.id);
  assert.deepEqual(m.facets.map(f => f.lidar.reason), ['no_tile', 'no_tile']);
  J.measurePitchDeps.tileFor = () => ({ tilename: 'N032E282', key: 'elevation/PointCloud/Phase1/N032E282.laz', copc: 0 });
  await enqueue('field/measure-pitch', { key: `measure-pitch:${row.id}:b`, measure_id: row.id, workspace_id: t.workspaceId, project_id: t.projectId }, { workspaceId: t.workspaceId });
  await runOnce();
  m = await M.readMeasure(t.scope, row.id);
  assert.deepEqual(m.facets.map(f => f.lidar.reason), ['phase1_laz', 'phase1_laz']);
});

test('concurrency 1: while another pitch job holds the advisory lock the job is requeued 15 s later, untouched', async () => {
  const t = await tenant('j6@example.com'); const row = await drawn(t);
  J.measurePitchDeps.pointsInFacets = async () => { throw new Error('must not run while the lock is held'); };
  const req = await M.requestPitch(t.scope, { id: row.id });
  const lock = await withAdvisoryLock(J.LOCK_NAME, async () => tick({ budgetMs: 20000 }), { waitSeconds: 0 });
  assert.equal(lock.acquired, true); assert.equal(lock.value.requeued, 1); assert.equal(lock.value.failed, 0);
  const j = await one('SELECT state, run_after > NOW() AS later, attempts FROM jobs WHERE id=?', [req.job_id]);
  assert.equal(j.state, 'queued'); assert.equal(Number(j.later), 1); assert.equal(Number(j.attempts), 1);
  assert.equal((await M.readMeasure(t.scope, row.id)).revision, 2, 'the measure was not touched');
});

test('a measure finalized (or deleted) before the job runs is skipped, not failed', async () => {
  const t = await tenant('j7@example.com'); const row = await drawn(t);
  const req = await M.requestPitch(t.scope, { id: row.id });
  await M.finalizeMeasure(t.scope, { id: row.id, revision: row.revision });
  J.measurePitchDeps.pointsInFacets = async () => { throw new Error('must not be called'); };
  await runOnce();
  const j = await one('SELECT state, result FROM jobs WHERE id=?', [req.job_id]);
  assert.equal(j.state, 'done'); const r = typeof j.result === 'string' ? JSON.parse(j.result) : j.result; assert.equal(r.skipped, 'measure is final');
});

test('fixture that must fail: a facet redrawn (same id) and saved while the job runs keeps its saved pitch and source → stale_ring', async () => {
  const t = await tenant('j8@example.com'); const row = await drawn(t);
  const moved = { ...S, ring: [off(5, 15), off(45, 15), off(45, 0), off(5, 0)] };
  J.measurePitchDeps.pointsInFacets = async () => {
    // The user moves facet S and saves while the LiDAR read is in flight.
    await M.saveMeasure(t.scope, { id: row.id, revision: 2, facets: [moved, N], edges: [] });
    return { crs: 'EPSG:3089', points: [plane(0, 6 / 12), plane(0, -8 / 12)], nodes: 3, decoded: 1200, calls: 5, bytes: 1000 };
  };
  const req = await M.requestPitch(t.scope, { id: row.id }); await runOnce();
  const m = await M.readMeasure(t.scope, row.id);
  const [fS, fN] = m.facets;
  assert.deepEqual(fS.ring.map(p => p.map(v => v.toFixed(7))), moved.ring.map(p => p.map(v => v.toFixed(7))), 'the saved (moved) ring stays');
  assert.deepEqual([fS.pitch, fS.pitch_source, fS.lidar], [5, 'drawn', null], 'the old ring\'s fit never lands on the new ring');
  assert.deepEqual([fN.pitch, fN.pitch_source], [8, 'lidar'], 'the untouched facet still gets its fit');
  assert.match(m.pitch_note, /^LiDAR: 1 fitted, 1 unverified \(stale_ring\)/);
  const r = (x => (typeof x === 'string' ? JSON.parse(x) : x))((await one('SELECT result FROM jobs WHERE id=?', [req.job_id])).result);
  assert.equal(r.fitted, 1); assert.equal(r.unverified, 1); assert.deepEqual(r.reasons, ['stale_ring']); assert.equal(r.stale, 1); assert.equal(r.applied, 1);
});

test('a re-run that comes back unverified restores the drawn pitch and azimuth instead of keeping the older LiDAR pitch', async () => {
  const t = await tenant('j9@example.com'); const row = await drawn(t);
  const drawnAz = row.facets.map(f => f.azimuth_deg);
  J.measurePitchDeps.pointsInFacets = async () => ({ crs: 'EPSG:3089', points: [plane(0, 6 / 12), plane(0, -8 / 12)], nodes: 3, decoded: 1200, calls: 5, bytes: 1000 });
  await M.requestPitch(t.scope, { id: row.id }); await runOnce();
  let m = await M.readMeasure(t.scope, row.id);
  assert.deepEqual(m.facets.map(f => [f.pitch, f.pitch_source, f.pitch_drawn]), [[6, 'lidar', 5], [8, 'lidar', 5]]);
  // The browser saves the LiDAR facets back unchanged: pitch_drawn survives the round trip through facetsOf.
  m = await M.saveMeasure(t.scope, { id: row.id, revision: m.revision, facets: m.facets, edges: [] });
  assert.deepEqual(m.facets.map(f => f.pitch_drawn), [5, 5]);
  J.measurePitchDeps.pointsInFacets = async () => { throw new Error('range read failed: HTTP 503'); };
  await M.requestPitch(t.scope, { id: row.id }); await runOnce();
  m = await M.readMeasure(t.scope, row.id);
  assert.deepEqual(m.facets.map(f => [f.pitch, f.pitch_source]), [[5, 'unverified'], [5, 'unverified']], 'the drawn 5/12 is back, flagged unverified');
  assert.deepEqual(m.facets.map(f => f.azimuth_deg), drawnAz, 'the drawn azimuth is back too');
  near(m.totals.area_sqft, 1200 * Math.sqrt(1 + (5 / 12) ** 2), 0.3, 'totals follow the restored pitch');
  assert.equal(m.source, 'draw');
});
