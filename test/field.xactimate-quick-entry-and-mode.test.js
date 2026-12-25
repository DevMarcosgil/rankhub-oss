// Sketch Estimate Mode (S12) CSP/state/multi-room repairs + Xactimate Quick-Entry Bar & MCP parity tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-quick-mode-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';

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

test('est-estimate-mode.ejs has zero inline <script> blocks and loads external CSP-safe module', () => {
  const ejs = fs.readFileSync(new URL('../views/partials/est-estimate-mode.ejs', import.meta.url), 'utf8');
  // Must not contain any inline <script> without a src= attribute
  assert.doesNotMatch(ejs, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.match(ejs, /field-estimate-mode\.js/);
  assert.ok(fs.existsSync(new URL('../public/field-estimate-mode.js', import.meta.url)));
});

test('MCP field_estimate_quick_add requires confirm=true and routes to action=quick-add', () => {
  assert.ok(toRestCall('field_estimate_quick_add', { id: 1, revision: 1, item: 'RFG-HDZ' }).local?.isError);
  const call = toRestCall('field_estimate_quick_add', {
    confirm: true,
    id: 7,
    revision: 2,
    item: 'RFG-HDZ',
    area_id: 3,
    action: '&',
    qty_expr: 'SQ',
  });
  assert.equal(call.path, '/api/v1/tools/field/estimate');
  assert.equal(call.body.action, 'quick-add');
  assert.equal(call.body.params.q_item, 'RFG-HDZ');
  assert.equal(call.body.params.q_action, '&');
  assert.equal(call.body.params.q_qty_expr, 'SQ');
});

test('Quick-Entry adds catalog-code lines, formula lines (WC / EAVE+RAKE), R&R shorthand, and leaves blank free-text prices null', async () => {
  const t = await H.tenant('qe-owner@example.com');
  const f = await seedRoofr(t);
  const est = await t.must('estimates', { action: 'create', job_id: f.job.id, name: 'Quick Entry Claim', kind: 'structure' });
  await t.must('estimate', { id: est.id, action: 'load-starter-pricebook' });

  let doc = await t.read('estimate', `&id=${est.id}`);
  const roomRes = await t.must('estimate', {
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'area-save',
    area: JSON.stringify({ kind: 'room', name: 'Living Room', geometry: { length_ft: 15, width_ft: 12, height_ft: 8 } }),
  });
  const roomId = roomRes.area.id; // Walls = 54*8 = 432, Ceiling = 180 -> WC = 612

  // 1. Quick-add by catalog code + algebraic formula WC + action '&' (R&R / paint)
  doc = await t.read('estimate', `&id=${est.id}`);
  const added1 = await t.must('estimate', {
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'quick-add',
    q_item: 'PNT-WALL2',
    q_area_id: roomId,
    q_action: 'paint',
    q_qty_expr: 'WC',
  });
  assert.equal(added1.item.quantity_source, 'formula');
  assert.equal(added1.item.quantity_formula, 'WC');

  doc = await t.read('estimate', `&id=${est.id}`);
  const pntLine = doc.extra.items.find((l) => l.id === added1.item.id);
  assert.equal(pntLine.quantity, 612);
  assert.ok(pntLine.total_cents > 0);

  // 2. Quick-add free-text item with '&' (remove_replace), numeric qty, and blank price -> price stays null (never $0)
  const added2 = await t.must('estimate', {
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'quick-add',
    q_item: 'Custom copper bay window roof apron',
    q_area_id: roomId,
    q_action: '&',
    q_qty_expr: '14.5',
    q_unit: 'LF',
    q_unit_price: '',
  });
  assert.equal(added2.item.action, 'remove_replace');
  assert.equal(added2.item.quantity_source, 'typed');
  assert.equal(added2.item.quantity, 14.5);
  assert.equal(added2.item.unit_materials_cents, null);
  assert.equal(added2.item.unit_labor_cents, null);

  // 3. Invalid formula is rejected with 400
  doc = await t.read('estimate', `&id=${est.id}`);
  const bad = await t.act('estimate', {
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'quick-add',
    q_item: 'PNT-SEAL',
    q_area_id: roomId,
    q_qty_expr: 'BOGUS_VAR / 0',
  });
  assert.equal(bad.statusCode, 400);

  // HTML renders Quick-Entry bar on Estimate tab
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${est.id}&tab=estimate`);
  assert.ok(html.includes('id="est-quick-entry"'));
  assert.ok(html.includes('Remove and replace'));
});

test('Sketch Estimate Mode preserves kind/plan/estimate_mode on redirects, supports two-step item-delete, and applies multi-room on same plan', async () => {
  const t = await H.tenant('em-fix-owner@example.com');
  const f = await seedRoofr(t);
  const est = await t.must('estimates', { action: 'create', job_id: f.job.id, name: 'Sketch Mode Claim', kind: 'structure' });
  const cat = await t.must('catalog', {
    action: 'create', name: 'Interior wall paint 2 coats', type: 'material', measure_key: 'each',
    coverage: '1', unit: 'each', estimate_unit: 'SF', unit_materials: '0.35', unit_labor: '0.90',
  });

  let doc = await t.read('estimate', `&id=${est.id}`);
  const r1 = (await t.must('estimate', { id: est.id, revision: doc.extra.estimate.revision, action: 'area-save', area: JSON.stringify({ kind: 'room', name: 'Kitchen', geometry: { length_ft: 10, width_ft: 12, height_ft: 8 } }) })).area;
  doc = await t.read('estimate', `&id=${est.id}`);
  const r2 = (await t.must('estimate', { id: est.id, revision: doc.extra.estimate.revision, action: 'area-save', area: JSON.stringify({ kind: 'room', name: 'Dining', geometry: { length_ft: 14, width_ft: 12, height_ft: 8 } }) })).area;

  doc = await t.read('estimate', `&id=${est.id}`);
  const planRes = await t.must('estimate', {
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'sketch-save',
    kind: 'floor',
    data: JSON.stringify({
      units: 'ftin',
      markups: [
        { id: 'sh-k', type: 'area', vertices_pt: [[0, 0], [10, 0], [10, 12], [0, 12]], appearance: { closed: true, attrs: { kind: 'room', area_id: r1.id, name: 'Kitchen', ceiling_ft: 8 } } },
        { id: 'sh-d', type: 'area', vertices_pt: [[12, 0], [26, 0], [26, 12], [12, 12]], appearance: { closed: true, attrs: { kind: 'room', area_id: r2.id, name: 'Dining', ceiling_ft: 8 } } },
      ],
    }),
  });
  const planId = planRes.sketch.id;
  const planRev = planRes.sketch.revision;

  // Multi-room plan-scoped apply across Kitchen + Dining on the same floor plan
  doc = await t.read('estimate', `&id=${est.id}`);
  const applied = await t.must('estimate', {
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'estimate-mode-apply',
    catalog_id: cat.id,
    area_id: r1.id,
    area_ids: [r2.id],
    surface: 'Floor',
    apply_plan_id: planId,
    apply_plan_kind: 'floor',
    apply_plan_revision: planRev,
    apply_shape_id: 'sh-k',
    apply_quantity_mode: 'saved',
  });
  assert.equal(applied.items.length, 2);
  assert.equal(applied.items.find((i) => i.area_id === r1.id).quantity, 120);
  assert.equal(applied.items.find((i) => i.area_id === r2.id).quantity, 168);

  const lineId = applied.items[0].id;
  doc = await t.read('estimate', `&id=${est.id}`);

  // Browser form POST for estimate-mode-wall-height preserves tab=sketch&kind=floor&plan=<planId>&estimate_mode=1
  const whRes = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId,
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'estimate-mode-wall-height',
    tab: 'sketch',
    kind: 'floor',
    plan: planId,
    estimate_mode: '1',
    item_id: lineId,
    wall_height_ft: '9',
  });
  assert.equal(whRes.statusCode, 302);
  assert.match(String(whRes.headers.location), /tab=sketch/);
  assert.match(String(whRes.headers.location), /kind=floor/);
  assert.match(String(whRes.headers.location), new RegExp(`plan=${planId}`));
  assert.match(String(whRes.headers.location), /estimate_mode=1/);

  // Two-step Applied-Items delete from page (arm first, confirm second) preserves sketch state
  doc = await t.read('estimate', `&id=${est.id}`);
  const armRes = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId,
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'item-delete',
    tab: 'sketch',
    kind: 'floor',
    plan: planId,
    estimate_mode: '1',
    item_id: lineId,
    from_page: '1',
  });
  assert.equal(armRes.statusCode, 200);
  assert.ok(armRes.body.includes('Confirm delete'));

  const delRes = await t.b.post(`/field/estimate?project=${t.projectId}`, {
    project: t.projectId,
    id: est.id,
    revision: doc.extra.estimate.revision,
    action: 'item-delete',
    tab: 'sketch',
    kind: 'floor',
    plan: planId,
    estimate_mode: '1',
    item_id: lineId,
    from_page: '1',
    page_confirm: '1',
  });
  assert.equal(delRes.statusCode, 302);
  assert.match(String(delRes.headers.location), /estimate_mode=1/);
  doc = await t.read('estimate', `&id=${est.id}`);
  assert.equal(doc.extra.items.length, 1);
});
