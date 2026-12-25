// test/r12-sales.measure-pdf.test.js — r12 BQ-26 (2026-10-06): the measure report PDF upgrade. A cover page (workspace
// logo + colour from the BUG-026 branding, address, date, the aerial snapshot when one is stored), one facet summary table
// (area, pitch, edges), the totals page and a material-estimate page from catalog quantities. Deterministic output for a
// fixed fixture. Synthetic coordinates and images only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r12-mpdf-'));
process.env.FILE_STORAGE_DIR = tmp;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');
const P = await import('../src/field/pdf.js');
const settings = await import('../src/field/settings.js');
const catalog = await import('../src/field/catalog.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(resetTables);

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const JPEG_1PX = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxD/2Q==';
const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
async function pageText(buf, i) {
  const d = await PDFDocument.load(buf); const page = d.getPage(i); const c = page.node.Contents();
  const refs = c instanceof PDFArray ? c.asArray() : [c];
  return refs.map(ref => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
}
async function imagesOn(buf, i) {
  const d = await PDFDocument.load(buf); const res = d.getPage(i).node.Resources();
  const xo = res && res.lookup(PDFName.of('XObject'));
  return xo ? xo.keys().length : 0;
}
const O = [-84.29, 37.75]; const off = (e, n) => G.offsetLngLat(O, e, n);
const S = { id: 'r12a0000-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), O], pitch: 6, pitch_source: 'drawn' };
const N = { id: 'r12a0000-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6, pitch_source: 'drawn' };
const E = { id: 'r12a0000-0000-4000-8000-000000000003', ring: [off(40, 30), off(55, 30), off(55, 0), off(40, 0)], pitch: 8, pitch_source: 'drawn' };
function threeFacets(extra = {}) {
  const r = M.recompute(M.facetsOf([S, N, E]), {});
  return { id: 21, job_id: 4, job: { job_code: '26-21-Three', address: '12 Example Ln, Richmond, KY' }, source: 'draw', status: 'draft', accuracy: 'unverified', imagery_id: M.IMAGERY_ID, imagery_date: null, updated_at: '2026-10-06 12:00:00', ...r, waste_pct_recommended: r.waste_pct_recommended, drive_file_id: null, ...extra };
}

test('BQ-26: a 3-facet fixture renders cover + diagram + facet summary + totals + materials; the logo is embedded on the cover; same input, same bytes', async () => {
  const m = threeFacets();
  const materials = M.materialEstimate(m.totals, m.waste_pct_recommended, []);
  const opts = { business: { name: 'Example Roofing' }, branding: { logo: PNG_1PX, color: '#0f6b5c' }, materials };
  const buf = await P.measureReportPdf(m, opts);
  const doc = await PDFDocument.load(buf);
  assert.ok(doc.getPageCount() >= 4); assert.equal(doc.getPageCount(), 5); // 2026-12-16: facets share one summary page, not a page each
  const cover = await pageText(buf, 0);
  assert.ok(cover.includes(hex('Roof measurement report'))); assert.ok(cover.includes(hex('12 Example Ln, Richmond, KY'))); assert.ok(cover.includes(hex('Date 2026-10-06')));
  assert.ok(cover.includes(hex('No aerial snapshot stored')), 'no aerial → an honest line, not a blank box');
  assert.equal(await imagesOn(buf, 0), 1, 'the workspace logo is embedded on the cover');
  const summary = await pageText(buf, 2);
  assert.ok(summary.includes(hex('Facet summary')), 'one facet summary page for all facets');
  assert.ok(summary.includes(hex('All 3 facets')), 'the summary lists every facet');
  assert.ok(summary.includes(hex('8/12')), 'facet pitches print in the summary rows');
  const totals = await pageText(buf, 3);
  assert.ok(totals.includes(hex('Roof area (sq ft)'))); assert.ok(totals.includes(hex('recommended')));
  const mat = await pageText(buf, 4);
  for (const w of ['Material estimate', 'Roof squares with waste', 'Underlayment rolls (10 sq a roll)', 'Drip edge', 'Starter strip', 'Hip and ridge cap', 'Catalog quantities']) assert.ok(mat.includes(hex(w)), w);
  for (let i = 0; i < 5; i++) assert.ok((await pageText(buf, i)).includes(hex(`page ${i + 1} of 5`)), `footer page ${i + 1}`);
  assert.equal(sha(await P.measureReportPdf(m, opts)), sha(buf), 'deterministic');
  const plain = await P.measureReportPdf(m, { business: { name: 'Example Roofing' }, materials });
  assert.equal(await imagesOn(plain, 0), 0, 'no branding → no image on the cover');
  assert.notEqual(sha(plain), sha(buf));
});

test('BQ-26: materialEstimate — squares with waste, bundles, underlayment rolls, starter, drip edge, cap, ice and water, and catalog quantities through qtyFor', () => {
  const t = { squares: 23.4, area_sqft: 2340, eave_ft: 100, rake_ft: 50, ridge_ft: 40, hip_ft: 12, valley_ft: 33 };
  const e = M.materialEstimate(t, 10, [
    { name: 'Synthetic underlayment', type: 'material', measure_key: 'squares', coverage: 10, waste_pct: 10, unit: 'roll', active: 1 },
    { name: 'Pipe boots', type: 'material', measure_key: 'each', coverage: 1, waste_pct: 0, unit: 'each', active: 1 },
    { name: 'Tear-off labor', type: 'labor', measure_key: 'squares', coverage: 1, waste_pct: 0, unit: 'sq', active: 1 },
  ]);
  const by = Object.fromEntries(e.rows.map(r => [r.name, r.qty]));
  assert.equal(e.squares_with_waste, 25.74);
  assert.equal(by['Roof squares with waste'], 25.74); assert.equal(by['Shingle bundles (3 a square)'], 78); assert.equal(by['Underlayment rolls (10 sq a roll)'], 3);
  assert.equal(by['Starter strip'], 150); assert.equal(by['Drip edge'], 15); assert.equal(by['Hip and ridge cap'], 52); assert.equal(by['Ice and water shield (valleys)'], 1);
  assert.deepEqual(e.catalog.map(c => [c.name, c.qty]), [['Synthetic underlayment', 3]], 'materials measured by a total only (no labor, no "each")');
  const none = M.materialEstimate({}, null, []);
  assert.equal(none.squares_with_waste, 0); assert.equal(none.rows.find(r => r.name === 'Drip edge').qty, 0);
});

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Cover Roof', address: '9 Sample Rd, Lexington, KY' });
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { workspaceId, scope, job, b, projectId: p.insertId };
}

test('BQ-26 over HTTP: the save stores a JPEG aerial (EXIF-stripped; a PNG or junk is ignored), views never carry the blob, the PDF cover embeds aerial + logo and the catalog rows', async () => {
  const a = await tenant('r12mpdf@example.com');
  await settings.saveBranding(a.workspaceId, { brand_color: '#0f6b5c', logo_data: PNG_1PX });
  await catalog.seedJumpstart(a.scope);
  const made = await M.createMeasure(a.scope, { job_id: a.job.id });
  let row = await M.saveMeasure(a.scope, { id: made.id, revision: 1, facets: [S, N, E], edges: [], aerial: PNG_1PX });
  assert.equal(row.has_aerial, false, 'a PNG is not taken as the aerial'); assert.equal('aerial_jpeg' in row, false);
  row = await M.saveMeasure(a.scope, { id: made.id, revision: row.revision, facets: [S, N, E], edges: [], aerial: 'data:image/jpeg;base64,AAAA' });
  assert.equal(row.has_aerial, false, 'bytes without the JPEG magic are ignored');
  row = await M.saveMeasure(a.scope, { id: made.id, revision: row.revision, facets: [S, N, E], edges: [], aerial: `data:image/jpeg;base64,${JPEG_1PX}` });
  assert.equal(row.has_aerial, true); assert.equal('aerial_jpeg' in row, false, 'the save result never carries the blob');
  const page = await a.b.get(`/field/measure?format=json&project=${a.projectId}&job=${a.job.id}`);
  assert.equal(page.statusCode, 200); assert.doesNotMatch(page.body, /aerial_jpeg/); assert.equal(page.json().extra.measure.has_aerial, true);
  const r = await a.b.get(`/field/measure/${made.id}.pdf?project=${a.projectId}`);
  assert.equal(r.statusCode, 200);
  const buf = r.rawPayload;
  const doc = await PDFDocument.load(buf);
  assert.equal(doc.getPageCount(), 5); // 2026-12-16: cover + diagram + facet summary + totals + materials (was 7 with a page per facet)
  assert.equal(await imagesOn(buf, 0), 2, 'logo + aerial on the cover');
  const cover = await pageText(buf, 0);
  assert.ok(cover.includes(hex('9 Sample Rd, Lexington, KY'))); assert.ok(cover.includes(hex('Aerial: the imagery under the drawing')));
  const mat = await pageText(buf, 4);
  assert.ok(mat.includes(hex('Architectural shingles')), 'catalog quantities from the project catalog'); assert.ok(mat.includes(hex('Starter strip')));
});
