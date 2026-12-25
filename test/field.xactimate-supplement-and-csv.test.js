// Supplement / Revision Line-Diff Comparison + Carrier Scope CSV/TSV Importer tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-supp-csv-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';
import { zipEntries } from '../src/util/zip.js';
import { pageText } from '../src/field/plan-raster.js';
import { compareEstimateDocs, parseCarrierScopeCsv } from '../src/field/estimate-compare.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
let H;
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team });
});
after(async () => {
  await app?.close();
  await closePool();
  fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true });
});
beforeEach(resetTables);

test('parseCarrierScopeCsv parses CSV and TSV carrier scopes, maps R&R shorthand, and leaves blank prices null', () => {
  const tsv = [
    'Area\tCAT\tSEL\tACT\tDescription\tQty\tUnit\tUnit Price\tDepreciation\tRecoverable\tNote',
    'Dwelling Roof\tRFG\t300S\t&\tLaminated architectural comp. shingle rfg.\t28.33\tSQ\t$385.00\t20%\tyes\tCarrier baseline',
    'Dwelling Roof\tRFG\tFELT15\t+\tRoofing felt - 15 lb.\t28.33\tSQ\t$42.50\t0%\tyes\t',
    'Interior Kitchen\tDRY\t1/2\tR&R\t1/2" drywall - hung, taped, floated\t64\tSF\t\t\t\tUnpriced carrier note',
  ].join('\n');
  const parsed = parseCarrierScopeCsv(tsv);
  assert.equal(parsed.lines.length, 3);
  assert.deepEqual(parsed.areas, ['Dwelling Roof', 'Interior Kitchen']);
  assert.equal(parsed.lines[0].action, 'remove_replace');
  assert.equal(parsed.lines[0].unit, 'SQ');
  assert.equal(parsed.lines[0].quantity, 28.33);
  assert.equal(parsed.lines[0].unit_labor_cents, 38500);
  assert.equal(parsed.lines[0].depreciation.type, 'pct');
  assert.equal(parsed.lines[0].depreciation.pct, 20);
  assert.equal(parsed.lines[0].depreciation.recoverable, true);
  // Blank price stays null, never invented $0
  assert.equal(parsed.lines[2].action, 'remove_replace');
  assert.equal(parsed.lines[2].unit_materials_cents, null);
  assert.equal(parsed.lines[2].unit_labor_cents, null);
  assert.equal(parsed.lines[2].unit_equipment_cents, null);
  assert.equal(parsed.lines[2].unit_market_cents, null);
});

test('MCP field_estimate_compare and field_estimate_lines_import_csv wire cleanly', () => {
  const cmp = toRestCall('field_estimate_compare', { id: 12, compare_id: 10 });
  assert.equal(cmp.method, 'POST');
  assert.equal(cmp.path, '/api/v1/tools/field/estimate');
  assert.deepEqual(cmp.body, { params: { id: 12, compare: 10, compare_strict: '1' } });

  assert.ok(toRestCall('field_estimate_lines_import_csv', { id: 12, revision: 1, csv_text: 'Description,Qty\nShingles,10' }).local?.isError);
  const imp = toRestCall('field_estimate_lines_import_csv', {
    confirm: true,
    id: 12,
    revision: 3,
    csv_text: 'Description,Qty\nShingles,10',
  });
  assert.equal(imp.path, '/api/v1/tools/field/estimate');
  assert.equal(imp.body.action, 'lines-import-csv');
  assert.equal(imp.body.params.apply, '1');
});

test('Carrier CSV preview + import, revision supplement line-diff, XLSX/PDF delta outputs, and money.view redaction', async () => {
  const t = await H.tenant('supp-owner@example.com');
  const f = await seedRoofr(t);
  const baseEst = await t.must('estimates', { action: 'create', job_id: f.job.id, name: 'Carrier Initial Scope', kind: 'structure' });

  const csvText = [
    'Area,CAT,SEL,ACT,Description,Qty,Unit,Unit Price,Depreciation,Recoverable',
    'Main Roof,RFG,300S,&,Architectural laminated shingles,25,SQ,380.00,10%,yes',
    'Main Roof,RFG,STRT,+,Universal starter course,180,LF,2.20,0%,yes',
    'Main Roof,RFG,VENT,-,Turtle roof vents,4,EA,35.00,0%,yes',
  ].join('\n');

  let doc = await t.read('estimate', `&id=${baseEst.id}`);
  // 1. Preview mode does not insert lines
  const prev = await t.must('estimate', {
    id: baseEst.id,
    revision: doc.extra.estimate.revision,
    action: 'lines-import-csv',
    csv_text: csvText,
  });
  assert.equal(prev.preview, true);
  assert.equal(prev.count, 3);
  doc = await t.read('estimate', `&id=${baseEst.id}`);
  assert.equal(doc.extra.items.length, 0);

  // 2. Apply mode creates Main Roof area + 3 lines and recomputes totals
  const applied = await t.must('estimate', {
    id: baseEst.id,
    revision: doc.extra.estimate.revision,
    action: 'lines-import-csv',
    csv_text: csvText,
    apply: '1',
  });
  assert.equal(applied.imported, 3);
  assert.equal(applied.created_areas.length, 1);

  doc = await t.read('estimate', `&id=${baseEst.id}`);
  assert.equal(doc.extra.items.length, 3);
  const baseRcv = doc.extra.totals.rcv_cents;
  assert.ok(baseRcv > 0);

  // 3. Lock baseline and create supplement revision
  await t.must('estimate', { id: baseEst.id, revision: doc.extra.estimate.revision, action: 'lock' });
  doc = await t.read('estimate', `&id=${baseEst.id}`);
  const revCreated = await t.must('estimate', { id: baseEst.id, revision: doc.extra.estimate.revision, action: 'revision-create' });
  const revId = revCreated.id;

  let revDoc = await t.read('estimate', `&id=${revId}`);
  const roofArea = revDoc.extra.areas[0];
  const shingleLine = revDoc.extra.items.find((l) => l.description.includes('Architectural'));
  const ventLine = revDoc.extra.items.find((l) => l.description.includes('Turtle'));

  // Edit shingle line qty 25 -> 28.5 (copied_from must survive partial item-save!)
  await t.must('estimate', {
    id: revId,
    revision: revDoc.extra.estimate.revision,
    action: 'item-save',
    item: JSON.stringify({ id: shingleLine.id, area_id: roofArea.id, description: shingleLine.description, action: shingleLine.action, unit: shingleLine.unit, quantity: 28.5 }),
  });
  // Delete vent line
  revDoc = await t.read('estimate', `&id=${revId}`);
  await t.must('estimate', { id: revId, revision: revDoc.extra.estimate.revision, action: 'item-delete', item_id: ventLine.id });
  // Add code-required drip edge supplement line
  revDoc = await t.read('estimate', `&id=${revId}`);
  await t.must('estimate', {
    id: revId,
    revision: revDoc.extra.estimate.revision,
    action: 'quick-add',
    q_item: 'Code drip edge metal',
    q_area_id: roofArea.id,
    q_action: '+',
    q_qty_expr: '210',
    q_unit: 'LF',
    q_unit_price: '3.75',
  });

  // 4. Compare supplement against locked carrier baseline
  const compared = await t.read('estimate', `&id=${revId}&compare=${baseEst.id}`);
  const cmp = compared.extra.compare;
  assert.ok(cmp, 'compare payload must be present');
  assert.deepEqual(cmp.counts, { added: 1, changed: 1, removed: 1, unchanged: 1 });
  assert.equal(cmp.summary.base_rcv_cents, baseRcv);
  assert.equal(cmp.summary.target_rcv_cents, compared.extra.totals.rcv_cents);
  assert.equal(cmp.summary.delta_rcv_cents, compared.extra.totals.rcv_cents - baseRcv);
  assert.ok(cmp.summary.delta_rcv_cents > 0);
  // Direct pure check
  const pureCmp = compareEstimateDocs(await t.read('estimate', `&id=${baseEst.id}`).then((r) => r.extra), compared.extra);
  assert.equal(pureCmp.summary.delta_rcv_cents, cmp.summary.delta_rcv_cents);

  // HTML renders #estimate-compare
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${revId}&compare=${baseEst.id}`);
  assert.ok(html.includes('id="estimate-compare"'));
  assert.ok(html.includes('Supplement comparison'));

  // XLSX with ?compare= includes Supplement Delta worksheet
  const xlsx = await t.b.get(`/field/estimate/${revId}.xlsx?project=${t.projectId}&compare=${baseEst.id}`);
  assert.equal(xlsx.statusCode, 200);
  const wbXml = zipEntries(xlsx.rawPayload).find((e) => e.name === 'xl/workbook.xml').data.toString('utf8');
  assert.match(wbXml, /Supplement Delta/);

  // PDF with ?compare= renders Supplement comparison section
  const pdf = await t.b.get(`/field/estimate/${revId}.pdf?project=${t.projectId}&compare=${baseEst.id}`);
  assert.equal(pdf.statusCode, 200);
  const pdfPages = [0, 1].map((i) => pageText(pdf.rawPayload, i).catch(() => ({ text: '' })));
  const allPdfText = (await Promise.all(pdfPages)).map((p) => p.text).join('\n');
  assert.match(allPdfText, /Supplement comparison/);

  // 5. Role without money.view never sees compare figures
  const viewer = await H.withRole(t, 'supp-viewer@example.com', ['jobs.view'], 'Crew Viewer');
  const redactedJson = JSON.parse((await viewer.b.get(`/field/estimate?format=json&project=${t.projectId}&id=${revId}&compare=${baseEst.id}`)).body);
  assert.equal(redactedJson.extra.compare, undefined);
  const redactedHtml = (await viewer.b.get(`/field/estimate?project=${t.projectId}&id=${revId}&compare=${baseEst.id}`)).body;
  assert.ok(!redactedHtml.includes('id="estimate-compare"'));

  // 6. Cross-tenant compare is rejected
  const stranger = await H.tenant('supp-stranger@example.com');
  const sf = await seedRoofr(stranger);
  const sEst = await stranger.must('estimates', { action: 'create', job_id: sf.job.id, name: 'Other', kind: 'structure' });
  const crossRes = await t.b.get(`/field/estimate?format=json&project=${t.projectId}&id=${revId}&compare=${sEst.id}&compare_strict=1`);
  assert.equal(crossRes.statusCode, 404);
});
