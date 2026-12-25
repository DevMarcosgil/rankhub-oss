// test/field.measure.import.test.js - Roofr lane 4 (migration 259): a GAF QuickMeasure XML file becomes a measure with its OWN source
// ('import_gaf'). Rules proven here: it is never 'draw' or 'draw+lidar'; nothing can edit it; the accuracy gate ignores it, it never
// counts toward the gate and never gets accuracy='verified'; the report and CSV say where the figures came from; the upload route
// refuses malformed, DTD and oversized files with a clear 400/413. Fixtures are SYNTHETIC (a 40 x 30 ft gable at 6/12 at a generic
// Kentucky coordinate); nothing here reads or copies the real benchmark file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r4-import-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');
const Gate = await import('../src/field/measure-gate.js');
const { MAX_IMPORT_BYTES } = await import('../src/field/measure-import.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload, headers) => b.post(url(tool), payload, headers);
  const must = async (tool, payload, headers) => { const r = await act(tool, payload, headers); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
function multipart(fields, files) {
  const boundary = `----r4imp${Date.now().toString(16)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
async function pdfText(file) {
  const d = await PDFDocument.load(fs.readFileSync(file));
  return d.getPages().map((page) => { const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map((ref) => { const st = d.context.lookup(ref); const raw = Buffer.from(st.contents); return (String(st.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n'); }).join('\n');
}
const hex = (s) => Buffer.from(s, 'latin1').toString('hex').toUpperCase();

const POINTS = { 1: '0,0,0', 2: '40,0,0', 3: '40,15,7.5', 4: '0,15,7.5', 5: '40,30,0', 6: '0,30,0' };
const LINES = [[1, 1, 2, 'EAVE'], [2, 2, 3, 'RAKE'], [3, 3, 4, 'RIDGE'], [4, 4, 1, 'RAKE'], [5, 3, 5, 'RAKE'], [6, 5, 6, 'EAVE'], [7, 6, 4, 'RAKE']];
const gableXml = (lat = 37.75, lng = -84.29) => `<?xml version="1.0" encoding="UTF-8"?>
<QM_EXPORT><LOCATION lat="${lat}" long="${lng}"/><POINTS>${Object.entries(POINTS).map(([id, d]) => `<POINT id="${id}" data="${d}"/>`).join('')}</POINTS>
<LINES>${LINES.map(([id, a, b, type]) => `<LINE id="${id}" path="${a},${b}" type="${type}"/>`).join('')}</LINES>
<FACES><FACE id="A"><POLYGON path="1,2,3,4" pitch="6" size="670.82"/></FACE><FACE id="B"><POLYGON path="3,7,6,5" pitch="6" size="670.82"/></FACE></FACES></QM_EXPORT>`;
const upload = (a, jobId, xml, { filename = 'synthetic-gable.xml', vendor = 'gaf' } = {}) => {
  const up = multipart({ action: 'import-xml', project: String(a.projectId), job_id: String(jobId), vendor }, [{ name: 'file', filename, type: 'text/xml', data: Buffer.isBuffer(xml) ? xml : Buffer.from(xml) }]);
  return a.act('measure', up.payload, up.headers);
};

test('migration 259: source gains import_gaf and import_eagleview; import_meta, report_options and report_pages exist and are nullable', async () => {
  const col = async (t, c) => one('SELECT column_type AS ty, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?', [t, c]);
  const src = await col('field_measures', 'source');
  for (const v of ['draw', 'draw+lidar', 'manual', 'import_gaf', 'import_eagleview']) assert.ok(src.ty.includes(`'${v}'`), v);
  for (const [t, c] of [['field_measures', 'import_meta'], ['field_measures', 'report_options'], ['field_proposals', 'report_pages']]) assert.equal((await col(t, c))?.n, 'YES', `${t}.${c}`);
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name='259_roofr_report_import.sql'"));
});

test('upload a GAF XML file: a draft measure with source import_gaf, accuracy unverified, the file\'s own figures, import_meta kept, a log line written', async () => {
  const a = await tenant('imp-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ana Ruiz', address: '3 Plan St, Richmond KY' });
  const made = await a.must('measure', ...Object.values(multipart({ action: 'import-xml', project: String(a.projectId), job_id: String(job.id), vendor: 'gaf' }, [{ name: 'file', filename: 'synthetic-gable.xml', type: 'text/xml', data: Buffer.from(gableXml()) }])));
  assert.equal(made.source, 'import_gaf'); assert.equal(made.accuracy, 'unverified'); assert.equal(made.status, 'draft'); assert.equal(made.facets, 2);
  const row = await M.readMeasure(a.scope, made.id);
  assert.equal(row.source, 'import_gaf'); assert.equal(row.accuracy, 'unverified'); assert.equal(row.imagery_id, null);
  assert.equal(row.totals.area_sqft, 1341.64); assert.equal(row.totals.eave_ft, 80); assert.equal(row.totals.ridge_ft, 40);
  assert.equal(row.import_meta.vendor, 'gaf'); assert.equal(row.import_meta.filename, 'synthetic-gable.xml'); assert.match(row.import_meta.sha256, /^[0-9a-f]{64}$/);
  assert.equal(row.import_meta.counts.facets, 2);
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND kind='measure'", [job.id]);
  assert.ok(log.some((l) => /imported from a GAF QuickMeasure file/.test(l.said)));
  assert.equal((await M.listMeasures(a.scope, { job_id: job.id }))[0].source, 'import_gaf');
});

test('an imported measure is read-only everywhere: save, typed totals, image save, LiDAR pitch, autosave draft and copy are refused; finalize works', async () => {
  const a = await tenant('imp-ro@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ana Ruiz', address: '3 Plan St, Richmond KY' });
  const made = await M.importMeasure(a.scope, { job_id: job.id, file: Buffer.from(gableXml()) });
  const facets = (await M.readMeasure(a.scope, made.id)).facets;
  await assert.rejects(M.saveMeasure(a.scope, { id: made.id, revision: 1, facets, edges: [] }), { statusCode: 400, message: /imported from a GAF QuickMeasure file/ });
  await assert.rejects(M.setManualTotals(a.scope, { id: made.id, revision: 1, totals: { area_sqft: 1 } }), { statusCode: 400 });
  await assert.rejects(M.saveImageMeasure(a.scope, { id: made.id, revision: 1, p1: [0, 0], p2: [200, 0], ref_len: 10, facets: [] }), { statusCode: 400 });
  await assert.rejects(M.requestPitch(a.scope, { id: made.id }), { statusCode: 400 });
  await assert.rejects(M.saveDraft(a.scope, { id: made.id, facets, edges: [] }), { statusCode: 400 });
  const applied = await M.applyPitchResults({ measureId: made.id, workspaceId: a.workspaceId, projectId: a.projectId }, new Map([[facets[0].id, { pitch: 9, pitch_source: 'lidar', lidar: {} }]]));
  assert.equal(applied.applied, 0, 'a late LiDAR job never rewrites an import');
  const after = await M.readMeasure(a.scope, made.id);
  assert.equal(after.source, 'import_gaf'); assert.equal(after.totals.area_sqft, 1341.64); assert.deepEqual(after.facets.map((f) => f.pitch), [6, 6]);
  const fin = await M.finalizeMeasure(a.scope, { id: made.id, revision: 1 });
  assert.equal(fin.status, 'final'); assert.equal(fin.source, 'import_gaf'); assert.equal(fin.accuracy, 'unverified'); assert.equal(fin.pdf_error, undefined);
  await assert.rejects(M.copyMeasure(a.scope, { id: made.id }), { statusCode: 400 });
});

test('the report, CSV and measure page say the figures are imported; the report has no UNVERIFIED stamp and never credits KyFromAbove', async () => {
  const a = await tenant('imp-pdf@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ana Ruiz', address: '3 Plan St, Richmond KY' });
  const made = await M.importMeasure(a.scope, { job_id: job.id, file: { buffer: Buffer.from(gableXml()), filename: 'x.xml' } });
  await M.finalizeMeasure(a.scope, { id: made.id, revision: 1 });
  const txt = await pdfText((await M.writeMeasurePdf(a.scope, made.id)).abs);
  assert.ok(txt.includes(hex('Imported from a GAF QuickMeasure report')));
  assert.ok(!txt.includes(hex('UNVERIFIED'))); assert.ok(!txt.includes(hex('Imagery: KyFromAbove')));
  assert.match(await M.measureCsv(a.scope, made.id), /Imported from a GAF QuickMeasure report/);
  const page = await a.b.get(`/field/measure?project=${a.projectId}&job=${job.id}&measure=${made.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Imported from a GAF QuickMeasure file \(x\.xml\)/); assert.match(page.body, /never counted by the accuracy check/);
  assert.doesNotMatch(page.body, /maplibre-gl\.css/, 'no map for an imported measure');
});

test('upload refusals: DTD/entity, malformed, empty, EagleView, wrong job, other tenant, oversized', async () => {
  const a = await tenant('imp-bad@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ana Ruiz', address: '3 Plan St, Richmond KY' });
  const xxe = gableXml().replace('<QM_EXPORT>', '<!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><QM_EXPORT>');
  let r = await upload(a, job.id, xxe); assert.equal(r.statusCode, 400); assert.match(r.json().error, /DTD or entity/);
  r = await upload(a, job.id, '<QM><POINTS>'); assert.equal(r.statusCode, 400); assert.match(r.json().error, /Not a readable GAF QuickMeasure XML file/);
  r = await upload(a, job.id, 'not xml at all'); assert.equal(r.statusCode, 400);
  r = await upload(a, job.id, gableXml(), { vendor: 'eagleview' }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /not an EagleView export/);
  r = await upload(a, job.id, gableXml(), { vendor: 'other' }); assert.equal(r.statusCode, 400);
  r = await upload(a, 999999, gableXml()); assert.equal(r.statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_measures')).n), 0, 'nothing was written by any refusal');
  await assert.rejects(M.importMeasure(a.scope, { job_id: job.id, file: Buffer.alloc(MAX_IMPORT_BYTES + 1, 0x20) }), { statusCode: 413 });
  await assert.rejects(M.importMeasure(a.scope, { job_id: job.id }), { statusCode: 400, message: /Choose a GAF/ });
  const b = await tenant('imp-other@example.com');
  await assert.rejects(M.importMeasure(b.scope, { job_id: job.id, file: Buffer.from(gableXml()) }), { statusCode: 404 });
});

// ---- the gate ----
const O = [-84.29, 37.75];
async function located(t, i, name) {
  const origin = G.offsetLngLat(O, i * 1000, 0);
  const job = await field.createJobTx(t.scope, { customer_name: `${name} ${i}` });
  const loc = await M.setJobLocation(t.scope, { job_id: job.id, lat: origin[1], lng: origin[0] });
  return { job, origin, lat: loc.lat, lng: loc.lng };
}
const bench = (r, i) => ({ id: `T${i + 1}`, lat: r.lat + 0.00005, lng: r.lng, area_sqft: 1341.64, by_pitch: { 6: 1341.64 }, lines_ft: { EAVE: 80, RIDGE: 40 }, faces: 2 });

test('the gate ignores imports: four imported roofs that match their benchmarks exactly never pass, never verify, and accuracy stays unverified', async () => {
  const t = await tenant('gate-imp@example.com');
  const roofs = [];
  for (let i = 0; i < 4; i++) {
    const r = await located(t, i, 'Import Roof');
    const made = await M.importMeasure(t.scope, { job_id: r.job.id, file: Buffer.from(gableXml(r.lat, r.lng)) });
    await M.finalizeMeasure(t.scope, { id: made.id, revision: 1 });
    roofs.push({ ...r, imported: made.id });
  }
  const outDir = fs.mkdtempSync(path.join(process.env.FILE_STORAGE_DIR, 'out-'));
  const benchmarks = Gate.parseBenchmarks(roofs.map(bench));
  // The same totals would pass if they counted: prove the benchmark itself is satisfiable by these numbers.
  for (const r of roofs) assert.equal(Gate.compareToBenchmark((await M.readMeasure(t.scope, r.imported)).totals, benchmarks[0]).pass, true, 'the imported numbers match the benchmark');
  const res = await Gate.runGate({ benchmarks, workspaceId: t.workspaceId, date: '2026-10-17', outDir });
  assert.equal(res.pass, false); assert.deepEqual(res.verified, []);
  assert.ok(res.roofs.every((r) => r.measure_id === null && r.reason === 'no final drawn measure on the matched job'), JSON.stringify(res.roofs.map((r) => [r.id, r.reason])));
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_measures WHERE accuracy='verified'")).n), 0);
  assert.match(res.report, /Result: FAIL \(0 of 4 benchmark roofs pass\)/);
  assert.deepEqual(Gate.GATE_SOURCES, ['draw', 'draw+lidar', 'auto']); // 2026-10-30: 'auto' is measured (LiDAR), never imported
});

test('control: the same roofs drawn by hand pass and verify only the drawn measures, never the imports beside them', async () => {
  const t = await tenant('gate-ctl@example.com');
  const roofs = [];
  for (let i = 0; i < 4; i++) {
    const r = await located(t, i, 'Mixed Roof');
    const imp = await M.importMeasure(t.scope, { job_id: r.job.id, file: Buffer.from(gableXml(r.lat, r.lng)) });
    await M.finalizeMeasure(t.scope, { id: imp.id, revision: 1 });
    const off = (e, n) => G.offsetLngLat(r.origin, e, n);
    const made = await M.createMeasure(t.scope, { job_id: r.job.id });
    const saved = await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [
      { id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), r.origin], pitch: 6 },
      { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6 }], edges: [] });
    await M.finalizeMeasure(t.scope, { id: made.id, revision: saved.revision });
    roofs.push({ ...r, imported: imp.id, drawn: made.id });
  }
  const outDir = fs.mkdtempSync(path.join(process.env.FILE_STORAGE_DIR, 'out-'));
  const res = await Gate.runGate({ benchmarks: Gate.parseBenchmarks(roofs.map(bench)), workspaceId: t.workspaceId, date: '2026-10-17', outDir });
  assert.equal(res.pass, true, JSON.stringify(res.roofs.map((r) => [r.id, r.reason])));
  assert.deepEqual(res.verified.sort((x, y) => x - y), roofs.map((r) => r.drawn).sort((x, y) => x - y));
  const imported = await q("SELECT id, accuracy FROM field_measures WHERE source='import_gaf'");
  assert.equal(imported.length, 4); assert.ok(imported.every((r) => r.accuracy === 'unverified'), 'imports stay unverified even when the gate passes');
});
