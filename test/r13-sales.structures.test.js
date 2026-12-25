// test/r13-sales.structures.test.js — r13 Roofr #23 (2026-10-06): multi-building measures. A facet names its structure;
// the measure page, the CSV and the report PDF give per-structure subtotals that add up to the whole roof. The PDF stays
// deterministic (same bytes twice). Synthetic geometry only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-struct-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const measure = await import('../src/field/measure.js');
const { offsetLngLat, totalsOf, MEASURE_KEYS } = await import('../src/field/geometry.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');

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
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, must };
}
const O = [-84.2947, 37.7479];
const rect = (e0, n0, w, h) => [[0, 0], [w, 0], [w, h], [0, h]].map(([e, n]) => offsetLngLat(O, e0 + e, n0 + n)).map(p => [Math.round(p[0] * 1e9) / 1e9, Math.round(p[1] * 1e9) / 1e9]);
// A house (two planes sharing a ridge) and a detached garage 120 ft east.
const FACETS = [
  { id: 'h1', ring: rect(0, 0, 40, 15), pitch: 6, structure: 'House' },
  { id: 'h2', ring: rect(0, 15, 40, 15), pitch: 6, structure: 'House' },
  { id: 'g1', ring: rect(120, 0, 20, 20), pitch: 4, structure: 'Garage' },
];

test('structureTotals (pure): one row per structure, in drawing order; the rows add up to the whole roof; blank structure is Main', () => {
  const r = measure.recompute(measure.facetsOf(FACETS), {});
  const per = measure.structureTotals(r.facets, r.edges);
  assert.deepEqual(per.map(s => [s.name, s.facets]), [['House', 2], ['Garage', 1]]);
  for (const k of MEASURE_KEYS) {
    const sum = Math.round(per.reduce((a, s) => a + Number(s.totals[k] || 0), 0) * 100) / 100;
    assert.ok(Math.abs(sum - Number(r.totals[k] || 0)) <= 0.02, `${k}: ${sum} vs ${r.totals[k]}`);
  }
  assert.equal(per[0].totals.ridge_ft > 0, true, 'the shared house edge is a ridge of the house');
  assert.equal(per[1].totals.ridge_ft, 0);
  const plain = measure.facetsOf(FACETS.map(({ structure, ...f }) => f));
  assert.deepEqual(measure.structureTotals(plain, measure.recompute(plain, {}).edges).map(s => s.name), ['Main']);
  assert.deepEqual(measure.structureField(' main '), {}, '"Main" is the default, never stored');
  assert.equal(totalsOf([], []).squares, 0);
});

test('save keeps each facet\'s structure; page, CSV and PDF show per-structure subtotals; the PDF is byte-identical twice and one page longer than a single-building report', async () => {
  const a = await tenant('struct-owner@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Sam Lee', address: '5 Barn Rd, Richmond KY' });
  const m = await measure.createMeasure(a.scope, { job_id: job.id });
  const saved = await a.must('measure', { action: 'save', job_id: job.id, measure_id: m.id, revision: 1, facets: JSON.stringify(FACETS), edges: '[]' });
  const read = await measure.readMeasure(a.scope, m.id);
  assert.deepEqual(read.facets.map(f => f.structure || 'Main'), ['House', 'House', 'Garage']); // ids are normalized to UUIDs on save
  assert.equal(saved.revision, 2);

  const page = await a.b.get(`/field/measure?project=${a.projectId}&job=${job.id}&measure=${m.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<h3>Per structure<\/h3>/); assert.match(page.body, /<td>House<\/td><td class="num">2<\/td>/); assert.match(page.body, /<td>Garage<\/td><td class="num">1<\/td>/);
  const json = (await a.b.get(`/field/measure?format=json&project=${a.projectId}&job=${job.id}&measure=${m.id}`)).json();
  assert.deepEqual(json.extra.structures.map(s => s.name), ['House', 'Garage']);

  const csv = await measure.measureCsv(a.scope, m.id);
  assert.match(csv, /\nstructure,facets,area_sqft,squares,/);
  const per = measure.structureTotals(read.facets, read.edges);
  assert.ok(csv.includes(`\nHouse,2,${per[0].totals.area_sqft},${per[0].totals.squares},`));
  assert.ok(csv.includes(`\nGarage,1,${per[1].totals.area_sqft},${per[1].totals.squares},`));

  const one = await measure.writeMeasurePdf(a.scope, m.id);
  const bytes1 = fs.readFileSync(one.abs);
  const two = await measure.writeMeasurePdf(a.scope, m.id);
  assert.equal(Buffer.compare(bytes1, fs.readFileSync(two.abs)), 0, 'deterministic bytes');
  const pages = (await PDFDocument.load(bytes1)).getPageCount();
  // cover + diagram + one per facet + totals + per structure + materials
  assert.equal(pages, 2 + FACETS.length + 1 + 1 + 1);
  // The same roof with no structures has no Per structure page.
  const m2 = await measure.createMeasure(a.scope, { job_id: job.id });
  await measure.saveMeasure(a.scope, { id: m2.id, revision: 1, facets: FACETS.map(({ structure, ...f }) => f), edges: [] });
  const single = fs.readFileSync((await measure.writeMeasurePdf(a.scope, m2.id)).abs);
  assert.equal((await PDFDocument.load(single)).getPageCount(), pages - 1);
  assert.doesNotMatch(await measure.measureCsv(a.scope, m2.id), /structure,facets/);
});
