// test/field.measure.pdf.test.js — the report (r12 BQ-26: cover, diagram, one facet summary table, totals, materials; the
// diagram is page index 1 and the totals page sits after the facet summary). pdf-lib flate-compresses content streams and writes text as hex strings,
// so assertions inflate each page's streams and look for the hex of the expected words. Determinism: fixed creation/modification
// dates → identical bytes for identical input. The HTTP part renders through the real app into a temp FILE_STORAGE_DIR.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-pdf-'));
process.env.FILE_STORAGE_DIR = tmp;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');
const P = await import('../src/field/pdf.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(resetTables);

const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
async function pageText(buf, i) {
  const d = await PDFDocument.load(buf); const page = d.getPage(i); const c = page.node.Contents();
  const refs = c instanceof PDFArray ? c.asArray() : [c];
  return refs.map(ref => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
}
const O = [-84.29, 37.75]; const off = (e, n) => G.offsetLngLat(O, e, n);
const S = { id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), O], pitch: 6, pitch_source: 'drawn' };
const N = { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6, pitch_source: 'lidar', azimuth_deg: 0, lidar: { rms_ft: 0.04, points: 512, inliers: 500, tile: 'N113E313', crs: 'EPSG:3089' } };
function gable(extra = {}) {
  const facets = M.facetsOf([S, N]);
  const r0 = M.recompute(facets, {});
  const types = Object.fromEntries(r0.edges.filter(e => e.facet_ids.length === 1 && Math.abs(e.length_ft - 15) < 0.05).map(e => [e.id, 'rake']));
  const r = M.recompute(facets, types);
  return { id: 7, job_id: 3, job: { job_code: '26-07-Test' }, source: 'draw+lidar', status: 'final', accuracy: 'unverified', imagery_id: M.IMAGERY_ID, imagery_date: null, ...r, drive_file_id: null, ...extra };
}

test('cover + diagram + facet summary + totals + materials, PDF header, no UNVERIFIED stamp or note, imagery footer on every page, totals and waste formula on the totals page', async () => {
  const buf = await P.measureReportPdf(gable(), { business: { name: 'Example Roofing' } });
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await PDFDocument.load(buf)).getPageCount(), 5);
  const p1 = await pageText(buf, 1), p2 = await pageText(buf, 3);
  for (const p of [p1, p2]) { assert.ok(!p.includes(hex('UNVERIFIED')), 'no stamp'); assert.ok(!p.includes(hex('Accuracy not yet verified')), 'no note'); assert.ok(p.includes(hex('Imagery: KyFromAbove')), 'footer'); assert.ok(p.includes(hex('Phase 3 (2022')), 'no date → program range'); }
  assert.ok(p1.includes(hex('Roof measure #7'))); assert.ok(p1.includes(hex('Example Roofing'))); assert.ok(p1.includes(hex('6/12'))); assert.ok(p1.includes(hex('Eave')) && p1.includes(hex('Ridge')) && p1.includes(hex('Rake')), 'legend');
  assert.ok(p2.includes(hex('Roof area (sq ft)'))); assert.ok(p2.includes(hex('1,342')) || p2.includes(hex('1,341')), 'area'); assert.ok(p2.includes(hex('13.42')), 'squares');
  assert.ok(p2.includes(hex('recommended'))); assert.ok(p2.includes(hex('Recommended waste = clamp(5 + 0.6'))); assert.ok(p2.includes(hex('Not mirrored to Drive yet')));
  assert.ok(p2.includes(hex('Facet 2: 6/12 lidar')) && p2.includes(hex('rms 0.04 ft')));
  assert.equal(P.imageryLine('2024-03-02'), 'Imagery: KyFromAbove · 2024-03-02');
});

test('deterministic bytes for identical input; different input, different bytes; a verified measure carries no stamp', async () => {
  const a = await P.measureReportPdf(gable()), b = await P.measureReportPdf(gable());
  assert.equal(sha(a), sha(b));
  const c = await P.measureReportPdf(gable({ ...M.recompute(M.facetsOf([{ ...S, pitch: 8 }, N]), {}) }));
  assert.notEqual(sha(a), sha(c));
  const v = await P.measureReportPdf(gable({ accuracy: 'verified' }));
  assert.ok(!(await pageText(v, 1)).includes(hex('UNVERIFIED'))); assert.ok(!(await pageText(v, 3)).includes(hex('UNVERIFIED')));
  assert.ok((await pageText(v, 1)).includes(hex('Imagery: KyFromAbove')), 'attribution stays');
  const dated = await P.measureReportPdf(gable({ imagery_date: '2023-04-11' }));
  assert.ok((await pageText(dated, 1)).includes(hex('Imagery: KyFromAbove · 2023-04-11')) || (await pageText(dated, 1)).includes(hex('2023-04-11')));
});

test('a manual measure renders without a diagram and with its typed totals', async () => {
  const totals = G.manualTotals({ area_sqft: 2500, eave_ft: 120, pitch: 7 });
  const buf = await P.measureReportPdf({ id: 9, job: { job_code: '26-09-Typed' }, source: 'manual', status: 'draft', accuracy: 'unverified', facets: [], edges: [], totals, waste_pct_recommended: 8, drive_file_id: null });
  const p1 = await pageText(buf, 1), p2 = await pageText(buf, 2);
  assert.ok(p1.includes(hex('Typed totals'))); assert.ok(p2.includes(hex('2,500'))); assert.ok(p2.includes(hex('7/12'))); assert.ok(p2.includes(hex('typed totals')));
});

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Pdf Roof' });
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { workspaceId, scope, job, b };
}

test('HTTP: /field/measure/:id.pdf renders on demand into FILE_STORAGE_DIR, caches until the next save, finalize pre-renders, scope is enforced', async () => {
  const a = await tenant('pdf-a@example.com'); const o = await tenant('pdf-b@example.com');
  const made = await M.createMeasure(a.scope, { job_id: a.job.id });
  let row = await M.saveMeasure(a.scope, { id: made.id, revision: 1, facets: [S, N], edges: [] });
  assert.equal(row.pdf_path, null);
  assert.equal((await app.inject({ url: `/field/measure/${made.id}.pdf` })).statusCode, 302, 'anonymous browser: app-level redirect to /login');
  assert.equal((await app.inject({ url: `/field/measure/${made.id}.pdf`, headers: { accept: 'application/json' } })).statusCode, 401);
  assert.equal((await o.b.get(`/field/measure/${made.id}.pdf`)).statusCode, 404, 'another workspace');
  assert.equal((await a.b.get('/field/measure/999999.pdf')).statusCode, 404);
  const r1 = await a.b.get(`/field/measure/${made.id}.pdf`);
  assert.equal(r1.statusCode, 200); assert.equal(r1.headers['content-type'], 'application/pdf'); assert.equal(r1.headers['content-disposition'], `inline; filename="Measure-${made.id}.pdf"`); assert.equal(r1.headers['x-cache'], 'miss');
  assert.equal(r1.rawPayload.subarray(0, 5).toString(), '%PDF-');
  const rel = `${a.workspaceId}/${a.job.job_code}/Measure-${made.id}.pdf`;
  assert.equal((await one('SELECT pdf_path FROM field_measures WHERE id=?', [made.id])).pdf_path, rel);
  assert.ok(fs.existsSync(path.join(tmp, rel)));
  const r2 = await a.b.get(`/field/measure/${made.id}.pdf`); assert.equal(r2.headers['x-cache'], 'hit');
  row = await M.saveMeasure(a.scope, { id: made.id, revision: row.revision, facets: [S], edges: [] });
  assert.equal(row.pdf_path, null, 'a save invalidates the report');
  assert.equal((await a.b.get(`/field/measure/${made.id}.pdf`)).headers['x-cache'], 'miss');
  const fin = await M.finalizeMeasure(a.scope, { id: made.id, revision: row.revision });
  assert.equal(fin.pdf_path, rel); assert.equal(fin.pdf_error, undefined);
  const stat = fs.statSync(path.join(tmp, rel)); assert.ok(stat.size > 1000);
  const log = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='measure' ORDER BY id", [a.job.id])).map(l => l.said);
  assert.match(log.at(-1), /^Measure #\d+ final:/);
});

// ---- Task 7 fix round ----
test('safeName (fixture that must fail): a job code made only of dots never becomes a path segment', () => {
  for (const bad of ['.', '..', '...', '', null]) { const n = M.safeName(bad); assert.ok(!/^\.+$/.test(n) && n.length > 0, `${bad} → ${n}`); }
  assert.equal(M.safeName('26-07-Test'), '26-07-Test');
  assert.equal(M.safeName('../etc'), '.._etc');
  assert.ok(!M.safeName('..').includes('..'));
});

test('a measure with more facets than page 2 holds says "… and N more facets" and keeps the Drive note clear of the last line', async () => {
  const list = [];
  for (let i = 0; i < 60; i++) { const e = (i % 10) * 12, n = Math.floor(i / 10) * 12; list.push({ id: `f${i}`, ring: [off(e, n + 10), off(e + 10, n + 10), off(e + 10, n), off(e, n)], pitch: 6 }); }
  const r = M.recompute(M.facetsOf(list), {});
  const buf = await P.measureReportPdf({ id: 11, job: { job_code: '26-11-Many' }, source: 'draw', status: 'draft', accuracy: 'unverified', ...r, drive_file_id: null });
  const p2 = await pageText(buf, 4); // 2026-12-16: cover, diagram, 2 facet-summary pages (60 facets at 48 a page), then totals — was page 62 when every facet had its own page
  assert.ok(p2.includes(hex(' more facets')), 'the overflow line is printed');
  assert.ok(p2.includes(hex('Not mirrored to Drive yet.')));
  assert.ok(!p2.includes(hex('Facet 60:')), 'the last facet line is cut, not overprinted');
});

// ---- final-review fix wave ----
test('text outside WinAnsi (fixture that must not throw): job code "26-01 Nguyễn" and workspace "Roofing ✓" render, folded', async () => {
  const buf = await P.measureReportPdf(gable({ job: { job_code: '26-01 Nguyễn' } }), { business: { name: 'Roofing ✓' } });
  const p1 = await pageText(buf, 1), p2 = await pageText(buf, 3);
  for (const p of [p1, p2]) { assert.ok(p.includes(hex('Job 26-01 Nguyen')), 'diacritics folded'); assert.ok(p.includes(hex('Roofing ?')), 'unknown glyph becomes ?'); }
  assert.equal(P.winAnsi('Nguyễn · 6/12 — ✓'), 'Nguyen · 6/12 — ?');
});
