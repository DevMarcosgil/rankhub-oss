// test/field.measure.store.test.js — field_measures (migration 091) and src/field/measure.js through the store. Same harness as
// test/field.checklists.test.js. The drawn roof is the 40 × 30 ft gable from test/field.geometry.test.js at 37.75,-84.29.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Test Roof' });
  return { workspaceId, userId, projectId: p.insertId, scope, job };
}
const O = [-84.29, 37.75];
const off = (e, n) => G.offsetLngLat(O, e, n);
const S = { id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), O], pitch: 6, pitch_source: 'drawn' };
const N = { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6, pitch_source: 'drawn' };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);
const rakeTags = (edges) => edges.filter(e => e.facet_ids.length === 1 && Math.abs(e.length_ft - 15) < 0.05).map(e => ({ id: e.id, type: 'rake' }));
const measureLog = jobId => q("SELECT said FROM field_log WHERE job_id=? AND kind='measure' ORDER BY id", [jobId]);

test('migration 091 creates field_measures with the contract columns, enums and JSON', async () => {
  const cols = await q("SELECT column_name AS c, is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_measures'");
  const by = Object.fromEntries(cols.map(r => [r.c, r]));
  for (const c of ['id', 'workspace_id', 'project_id', 'job_id', 'source', 'status', 'imagery_id', 'imagery_date', 'facets', 'edges', 'totals', 'accuracy', 'waste_pct_recommended', 'pdf_path', 'drive_file_id', 'pitch_job_id', 'pitch_note', 'revision', 'created_by', 'created_at', 'updated_at']) assert.ok(by[c], `column ${c}`);
  assert.match(by.source.ty, /^enum\('draw','draw\+lidar','manual'(,'import_gaf','import_eagleview'(,'auto'(,'plan'(,'import_hover')?)?)?)?\)$/i); // 259 adds the import sources, 321 adds auto, 335 adds plan, 517 adds import_hover; additive only
  assert.match(by.status.ty, /^enum\('draft','final'\)$/i);
  assert.match(by.accuracy.ty, /^enum\('unverified','verified'\)$/i);
  assert.match(String(by.accuracy.d), /unverified/);
  assert.match(by.facets.ty, /json|longtext/i, 'JSON on MySQL, LONGTEXT alias on MariaDB');
  assert.equal(by.imagery_date.n, 'YES'); assert.equal(by.drive_file_id.n, 'YES'); assert.equal(by.pitch_job_id.n, 'YES');
  assert.match(by.waste_pct_recommended.ty, /decimal\(5,2\)/i);
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name LIKE '091_field_measure%'"));
});

test('create → save a gable → totals, edges and log; list and read show it; CSV header is MEASURE_KEYS', async () => {
  const t = await tenant('m1@example.com');
  const made = await M.createMeasure(t.scope, { job_id: t.job.id, source: 'draw' });
  assert.deepEqual([made.revision, made.source, made.status], [1, 'draw', 'draft']);
  let row = await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [S, N], edges: [] });
  assert.equal(row.revision, 2); assert.equal(row.facets.length, 2); assert.equal(row.edges.length, 7);
  near(row.totals.area_sqft, 1341.64, 0.15); near(row.totals.squares, 13.42, 0.01); near(row.totals.ridge_ft, 40, 0.05); near(row.totals.eave_ft, 140, 0.1, 'all six untagged outer edges (40+15+15, twice) count as eave');
  assert.equal(row.totals.predominant_pitch, '6/12'); assert.equal(row.imagery_id, M.IMAGERY_ID); assert.equal(Number(row.waste_pct_recommended), 8);
  assert.equal(row.facets[0].pitch_source, 'drawn'); near(row.facets[0].area_plan_sqft, 600, 0.1); near(row.facets[0].area_sqft, 670.82, 0.1); assert.equal(typeof row.facets[0].azimuth_deg, 'number');
  // Tag the four 15 ft edges as rakes: eave drops to 80, rake rises to 67.08.
  row = await M.saveMeasure(t.scope, { id: made.id, revision: 2, facets: [S, N], edges: JSON.stringify(rakeTags(row.edges)) });
  near(row.totals.eave_ft, 80, 0.05); near(row.totals.rake_ft, 67.08, 0.1); assert.equal(row.revision, 3);
  const list = await M.listMeasures(t.scope, { job_id: t.job.id });
  assert.equal(list.length, 1); assert.equal(list[0].id, made.id); near(list[0].squares, 13.42, 0.01); assert.equal(list[0].predominant_pitch, '6/12'); assert.equal(list[0].facets, 2); assert.equal(list[0].accuracy, 'unverified');
  const read = await M.readMeasure(t.scope, made.id);
  assert.equal(read.job.id, t.job.id); assert.equal(read.job.job_code, t.job.job_code); assert.equal(read.pitch_job, null); assert.equal(read.pdf_path, null);
  const csv = await M.measureCsv(t.scope, made.id);
  const lines = csv.split('\n');
  assert.equal(lines[0], M.MEASURE_KEYS.join(','));
  assert.equal(lines[1].split(',').length, M.MEASURE_KEYS.length); assert.match(lines[1], /^134\d\.\d+,13\.4\d,(79\.9\d|80(\.0\d)?),/);
  assert.equal(lines[3], 'facet,pitch,pitch_source,area_plan_sqft,area_sqft,azimuth_deg'); assert.match(lines[4], /^1,6,drawn,(599\.9\d|600(\.0\d)?),/);
  const said = (await measureLog(t.job.id)).map(l => l.said);
  assert.match(said[0], /^Measure #\d+ started \(draw\)$/); assert.match(said[1], /^Measure #\d+ saved: 2 facets, 13\.4\d sq \(rev 2\)$/);
});

test('fixtures that must fail: stale revision 409 (first save stands), bow-tie 400, tiny facet 400, bad pitch 400, bad edge type 400', async () => {
  const t = await tenant('m2@example.com');
  const made = await M.createMeasure(t.scope, { job_id: t.job.id });
  await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [S], edges: [] });
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [S, N], edges: [] }), { statusCode: 409, message: /changed\. Reload/ });
  const after1 = await M.readMeasure(t.scope, made.id);
  assert.equal(after1.facets.length, 1); assert.equal(after1.revision, 2, 'the stale save wrote nothing');
  const bow = { ...S, id: 'f1e2d3c4-0000-4000-8000-00000000000b', ring: [O, off(40, 30), off(40, 0), off(0, 30)] };
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: 2, facets: [bow], edges: [] }), { statusCode: 400, message: /Facet 1 crosses itself/ });
  const tiny = { ...S, id: 'f1e2d3c4-0000-4000-8000-00000000000c', ring: [O, off(2, 0), off(2, 2), off(0, 2)] };
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: 2, facets: [S, tiny], edges: [] }), { statusCode: 400, message: /Facet 2 is smaller than 10 sq ft/ });
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: 2, facets: [{ ...S, pitch: 19 }], edges: [] }), { statusCode: 400, message: /pitch must be a whole number from 0 to 18/ });
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: 2, facets: [{ ...S, pitch: 6.5 }], edges: [] }), { statusCode: 400 });
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: 2, facets: [S], edges: [{ id: 'x', type: 'gutter' }] }), { statusCode: 400, message: /Edge type must be one of/ });
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: 2, facets: 'not json', edges: [] }), { statusCode: 400, message: /Facets is not valid JSON/ });
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: 2, facets: [{ ...S, ring: [O, off(10, 0)] }], edges: [] }), { statusCode: 400, message: /at least 3 corners/ });
  assert.equal((await M.readMeasure(t.scope, made.id)).revision, 2, 'none of the refused saves touched the row');
});

test('manual entry round-trips through totals; finalize refuses an empty measure, then makes it read-only', async () => {
  const t = await tenant('m3@example.com');
  const made = await M.createMeasure(t.scope, { job_id: t.job.id, source: 'manual' });
  assert.equal(made.source, 'manual');
  await assert.rejects(M.finalizeMeasure(t.scope, { id: made.id, revision: 1 }), { statusCode: 400, message: /Nothing to finalize/ });
  let row = await M.setManualTotals(t.scope, { id: made.id, revision: 1, totals: { area_sqft: '2500', eave_ft: '120', rake_ft: '60', ridge_ft: '40', pitch: '7' } });
  assert.equal(row.source, 'manual'); assert.equal(row.totals.squares, 25); assert.equal(row.totals.eave_ft, 120); assert.equal(row.totals.predominant_pitch, '7/12'); assert.deepEqual(row.facets, []); assert.equal(row.imagery_id, null);
  // Flat form fields work too (the HTML manual form posts them that way).
  row = await M.setManualTotals(t.scope, { id: made.id, revision: row.revision, squares: '18.5', eave_ft: '100' });
  assert.equal(row.totals.area_sqft, 1850); assert.equal(row.totals.predominant_pitch, null);
  await assert.rejects(M.setManualTotals(t.scope, { id: made.id, revision: row.revision, totals: { area_sqft: '-1' } }), { statusCode: 400, message: /area_sqft/ });
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: row.revision, facets: [S], edges: [] }), { statusCode: 400, message: /typed by hand/ });
  await assert.rejects(M.saveMeasure(t.scope, { id: made.id, revision: row.revision, facets: [], edges: [] }), { statusCode: 400, message: /typed by hand/ });
  const still = await M.readMeasure(t.scope, made.id);
  assert.equal(still.totals.area_sqft, 1850); assert.equal(still.revision, row.revision, 'refused save changed nothing');
  const fin = await M.finalizeMeasure(t.scope, { id: made.id, revision: row.revision });
  assert.equal(fin.status, 'final'); assert.equal(fin.accuracy, 'unverified', 'only the gate script verifies');
  await assert.rejects(M.setManualTotals(t.scope, { id: made.id, revision: fin.revision, squares: '1' }), { statusCode: 409, message: /final and read-only/ });
  await assert.rejects(M.finalizeMeasure(t.scope, { id: made.id, revision: fin.revision }), { statusCode: 409 });
  await assert.rejects(M.requestPitch(t.scope, { id: made.id }), { statusCode: 409, message: /final/ });
  const said = (await measureLog(t.job.id)).map(l => l.said);
  assert.match(said.at(-1), /^Measure #\d+ final: 18\.5 sq, pitch not set, unverified$/);
  const csv = await M.measureCsv(t.scope, made.id);
  assert.equal(csv.split('\n').length, 3, 'no facet block for a manual measure');
});

test('requestPitch enqueues one deduped field/measure-pitch job and records it on the row; a drawn-less measure is refused', async () => {
  const t = await tenant('m4@example.com');
  const made = await M.createMeasure(t.scope, { job_id: t.job.id });
  await assert.rejects(M.requestPitch(t.scope, { id: made.id }), { statusCode: 400, message: /Draw at least one facet/ });
  await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [S, N], edges: [] });
  const a = await M.requestPitch(t.scope, { id: made.id });
  const b = await M.requestPitch(t.scope, { id: made.id });
  assert.equal(a.job_id, b.job_id, 'dedupe on payload.key while queued');
  assert.equal(a.state, 'queued');
  const jobs = await q("SELECT id, type, state, payload, workspace_id FROM jobs WHERE type='field/measure-pitch'");
  assert.equal(jobs.length, 1);
  const payload = typeof jobs[0].payload === 'string' ? JSON.parse(jobs[0].payload) : jobs[0].payload;
  assert.deepEqual(payload, { key: `measure-pitch:${made.id}`, measure_id: made.id, workspace_id: t.workspaceId, project_id: t.projectId });
  assert.equal(Number(jobs[0].workspace_id), t.workspaceId);
  const read = await M.readMeasure(t.scope, made.id);
  assert.equal(Number(read.pitch_job_id), a.job_id); assert.equal(read.pitch_job.state, 'queued');
});

test('setJobLocation writes field_jobs.lat/lng (6 dp) and refuses junk; another tenant sees nothing', async () => {
  const a = await tenant('m5@example.com'); const b = await tenant('m6@example.com');
  const out = await M.setJobLocation(a.scope, { job_id: a.job.id, lat: '37.7479123456', lng: '-84.2947' });
  assert.deepEqual(out, { job_id: a.job.id, lat: 37.747912, lng: -84.2947 });
  const row = await one('SELECT lat, lng FROM field_jobs WHERE id=?', [a.job.id]);
  assert.equal(Number(row.lat), 37.747912); assert.equal(Number(row.lng), -84.2947);
  await assert.rejects(M.setJobLocation(a.scope, { job_id: a.job.id, lat: 'x', lng: 1 }), { statusCode: 400 });
  await assert.rejects(M.setJobLocation(a.scope, { job_id: a.job.id, lat: 91, lng: 1 }), { statusCode: 400 });
  const made = await M.createMeasure(a.scope, { job_id: a.job.id });
  await assert.rejects(M.readMeasure(b.scope, made.id), { statusCode: 404 });
  await assert.rejects(M.saveMeasure(b.scope, { id: made.id, revision: 1, facets: [S], edges: [] }), { statusCode: 404 });
  await assert.rejects(M.listMeasures(b.scope, { job_id: a.job.id }), { statusCode: 404 });
  await assert.rejects(M.createMeasure(b.scope, { job_id: a.job.id }), { statusCode: 404 });
  await assert.rejects(M.setJobLocation(b.scope, { job_id: a.job.id, lat: 1, lng: 1 }), { statusCode: 404 });
  await assert.rejects(M.measureCsv(b.scope, made.id), { statusCode: 404 });
});

// ---- Roofr lane 1 (migration 256): edit a final measure = a new draft copy ----
test('copyMeasure: a final measure becomes a new unverified draft with the same roof; the final one is untouched; a draft is refused', async () => {
  const t = await tenant('cp1@example.com');
  const made = await M.createMeasure(t.scope, { job_id: t.job.id });
  await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [S, N], edges: [] });
  await assert.rejects(M.copyMeasure(t.scope, { id: made.id }), { statusCode: 409, message: /Only a final measure/ }, 'a draft is edited directly');
  const fin = await M.finalizeMeasure(t.scope, { id: made.id, revision: 2 });
  assert.equal(fin.status, 'final');
  // As if the accuracy gate had passed on the original: the copy must still start unverified.
  await q("UPDATE field_measures SET accuracy='verified', aerial_jpeg=?, pitch_job_id=77, pitch_note='fit' WHERE id=?", [Buffer.from([0xff, 0xd8, 0xff, 0xd9]), made.id]);
  const src = await M.readMeasure(t.scope, made.id);
  const copy = await M.copyMeasure(t.scope, { id: made.id });
  assert.notEqual(copy.id, made.id);
  assert.deepEqual([copy.status, copy.accuracy, copy.revision, copy.job_id, copy.parent_measure_id], ['draft', 'unverified', 1, t.job.id, made.id]);
  const row = await M.readMeasure(t.scope, copy.id);
  assert.equal(row.status, 'draft'); assert.equal(row.accuracy, 'unverified', 'never inherits verified'); assert.equal(Number(row.parent_measure_id), made.id);
  assert.deepEqual(row.facets, src.facets); assert.deepEqual(row.edges, src.edges); assert.deepEqual(row.totals, src.totals);
  assert.equal(row.source, src.source); assert.equal(row.imagery_id, src.imagery_id); assert.equal(row.waste_pct_recommended, src.waste_pct_recommended);
  assert.equal(row.has_aerial, true, 'the aerial snapshot is copied');
  assert.equal(row.pdf_path, null); assert.equal(row.pitch_job_id, null); assert.equal(row.pitch_note, null);
  // The final measure is as it was.
  const after = await M.readMeasure(t.scope, made.id);
  assert.deepEqual([after.status, after.accuracy, after.revision, after.parent_measure_id ?? null], ['final', 'verified', fin.revision, null]);
  // The copy is a normal draft: it saves, and can be finalized and copied again.
  const edited = await M.saveMeasure(t.scope, { id: copy.id, revision: 1, facets: [S], edges: [] });
  assert.equal(edited.revision, 2); assert.equal(edited.facets.length, 1);
  assert.equal((await M.readMeasure(t.scope, made.id)).facets.length, 2, 'editing the copy does not touch the original');
  const list = await M.listMeasures(t.scope, { job_id: t.job.id });
  assert.deepEqual(list.map(m => [m.id, m.parent_measure_id ?? null]), [[copy.id, made.id], [made.id, null]]);
  const said = (await measureLog(t.job.id)).map(l => l.said);
  assert.ok(said.includes(`Measure #${copy.id} started as a copy of final measure #${made.id} (unverified)`));
});

test('copyMeasure refusals (fixtures that must fail): another workspace 404, an archived job 409, a typed (manual) final copies as a manual draft', async () => {
  const a = await tenant('cp2@example.com'); const b = await tenant('cp3@example.com');
  const man = await M.createMeasure(a.scope, { job_id: a.job.id, source: 'manual' });
  const typed = await M.setManualTotals(a.scope, { id: man.id, revision: 1, totals: { area_sqft: '2500', eave_ft: '120' } });
  await M.finalizeMeasure(a.scope, { id: man.id, revision: typed.revision });
  await assert.rejects(M.copyMeasure(b.scope, { id: man.id }), { statusCode: 404 });
  await assert.rejects(M.copyMeasure(a.scope, { id: 999999 }), { statusCode: 404 });
  const copy = await M.copyMeasure(a.scope, { id: man.id });
  assert.equal(copy.source, 'manual'); assert.equal((await M.readMeasure(a.scope, copy.id)).totals.area_sqft, 2500);
  const fin2 = await M.setManualTotals(a.scope, { id: copy.id, revision: 1, squares: '30' });
  assert.equal(fin2.totals.squares, 30);
  await M.finalizeMeasure(a.scope, { id: copy.id, revision: fin2.revision });
  await q('UPDATE field_jobs SET archived_at=NOW() WHERE id=?', [a.job.id]);
  await assert.rejects(M.copyMeasure(a.scope, { id: copy.id }), { statusCode: 409, message: /archived/ });
  assert.equal((await q('SELECT id FROM field_measures WHERE job_id=?', [a.job.id])).length, 2, 'the refused copy made no row');
});
