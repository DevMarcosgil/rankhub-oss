// The estimate editor pages (Cotality parity lane 2): every form is a plain POST to the same tool action the MCP tools use,
// sent here through the real handler against the test database, and the rendered HTML must carry the form and its fields.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-page-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  H = harness(app, {
    q, signSession, hashPassword, team,
    createWorkspaceWithOwner: (values) => createWorkspaceWithOwner({ ...values, plan: 'pro' }),
  });
});
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const has = (html, ...needles) => { for (const n of needles) assert.ok(html.includes(n), `page lacks ${JSON.stringify(n)}`); };
const hasField = (html, name) => assert.ok(new RegExp(`name="${name}"`).test(html), `form lacks field ${name}`);
// POST a form to a tool page as the browser does (urlencoded body, no ?format=json) and follow nothing: the status and Location tell what happened.
const post = (t, tool, fields) => t.b.post(`/field/${tool}?project=${t.projectId}`, fields);
async function start(t, jobId, over = {}) {
  const r = await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: jobId, name: 'Hail claim', kind: 'structure', ...over });
  assert.ok([200, 302].includes(r.statusCode), `create: ${r.statusCode} ${r.body.slice(0, 300)}`);
  const id = Number((String(r.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
  assert.ok(id, `create redirects to the new estimate: ${r.headers.location}`);
  return id;
}

test('step 1: Start estimate is a form on the job page and on /field/estimates, and posts through create', async () => {
  const t = await H.tenant('est-page-1@example.com');
  const f = await seedRoofr(t);
  const job = await t.html(`/field/job?project=${t.projectId}&job=${f.job.id}&tab=estimates`);
  has(job, 'class="inputs est-start"', 'action="/field/estimates"', 'value="create"', `name="job_id" value="${f.job.id}"`, 'Start estimate');
  for (const n of ['name', 'kind']) hasField(job, n);
  const list = await t.html(`/field/estimates?project=${t.projectId}`);
  has(list, 'est-start', 'Start estimate'); hasField(list, 'job_id'); has(list, '<option value="structure">', '<option value="emergency">', '<option value="contents">');
  const id = await start(t, f.job.id, { name: 'Roof claim', kind: 'emergency' });
  const row = await q('SELECT name, kind, status FROM field_estimates WHERE id=?', [id]);
  assert.deepEqual([row[0].name, row[0].kind, row[0].status], ['Roof claim', 'emergency', 'draft']);
  const after_ = await t.html(`/field/job?project=${t.projectId}&job=${f.job.id}&tab=estimates`);
  has(after_, `id=${id}`, 'Roof claim');
});

const page = (t, id, extra = '') => t.html(`/field/estimate?project=${t.projectId}&id=${id}${extra}`);
const row = async (id) => (await q('SELECT * FROM field_estimates WHERE id=?', [id]))[0];

test('step 2: header actions are POST forms (rename, lock, unlock, delete); a stale revision is a flash with a reload link', async () => {
  const t = await H.tenant('est-page-2@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let html = await page(t, id);
  has(html, 'action="/field/estimate"', 'value="rename"', 'value="lock"', 'value="delete"', 'Download XML', `/field/estimate/${id}.xml`);
  for (const n of ['name', 'kind', 'revision']) hasField(html, n);
  assert.ok(!html.includes('value="unlock"'));

  let r = await post(t, 'estimate', { project: t.projectId, action: 'rename', id, revision: 1, name: 'Wind claim', kind: 'contents' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.deepEqual([(await row(id)).name, (await row(id)).kind, (await row(id)).revision], ['Wind claim', 'contents', 2]);

  // a second tab still holding revision 1: 409, the estimate page again with the message and a reload link, not a crash
  r = await post(t, 'estimate', { project: t.projectId, action: 'rename', id, revision: 1, name: 'Stale', kind: 'structure' });
  assert.equal(r.statusCode, 409);
  has(r.body, 'This estimate changed. Reload before saving.', 'Reload the estimate', `id=${id}`);
  assert.equal((await row(id)).name, 'Wind claim');

  r = await post(t, 'estimate', { project: t.projectId, action: 'lock', id, revision: 2 });
  assert.equal(r.statusCode, 302);
  html = await page(t, id);
  has(html, 'value="unlock"', 'Locked and read-only'); assert.ok(!html.includes('value="delete"'), 'a locked estimate offers no delete');
  assert.equal((await row(id)).status, 'locked');
  r = await post(t, 'estimate', { project: t.projectId, action: 'unlock', id, revision: 3 });
  assert.equal(r.statusCode, 302); assert.equal((await row(id)).status, 'draft');

  html = await page(t, id);
  has(html, 'data-rh-confirm="Delete this estimate');
  r = await post(t, 'estimate', { project: t.projectId, action: 'delete', id, revision: 1 });
  assert.equal(r.statusCode, 409, 'a stale tab cannot delete'); has(r.body, 'This estimate changed. Reload before saving.');
  assert.equal((await q('SELECT id FROM field_estimates WHERE id=? AND deleted_at IS NULL', [id])).length, 1, 'still there after a stale delete');
  r = await post(t, 'estimate', { project: t.projectId, action: 'delete', id, revision: await (async () => (await row(id)).revision)() });
  assert.equal(r.statusCode, 302); assert.match(String(r.headers.location), /\/field\/estimates/);
  assert.equal((await q('SELECT id FROM field_estimates WHERE id=? AND deleted_at IS NULL', [id])).length, 0, 'the estimate is gone');
});

const KITCHEN = { a_form: 1, a_kind: 'room', a_name: 'Kitchen', a_length: '10', a_width: '12', a_height: '8', a_ceiling_type: 'flat',
  a_op_kind: ['door', 'window', '', ''], a_op_w: ['3', '3', '', ''], a_op_h: ['6.67', '4', '', ''], a_op_qty: ['1', '1', '', ''], a_op_floor: ['', '', '', ''], a_op_wall: ['', '', '', ''] };
const revOf = async (id) => (await row(id)).revision;
const areasOf = (id) => q('SELECT id, kind, name, measure_id FROM field_estimate_areas WHERE estimate_id=? ORDER BY id', [id]);

test('step 3: area forms (room with openings, roof from a measure, exterior, general) add, edit and delete through area-save/area-delete', async () => {
  const t = await H.tenant('est-page-3@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let html = await page(t, id);
  has(html, 'add_area=room', 'add_area=roof', 'add_area=exterior', 'add_area=general', 'No areas yet');

  html = await page(t, id, '&add_area=room');
  has(html, 'id="area-form"', 'value="area-save"', 'name="a_form"', 'data-for-kind="room"', 'data-for-kind="roof"', 'data-for-kind="exterior"');
  for (const n of ['a_kind', 'a_name', 'a_length', 'a_width', 'a_height', 'a_ceiling_type', 'a_ceiling_area', 'a_op_kind', 'a_op_w', 'a_op_h', 'a_op_qty', 'a_measure_id', 'a_soffit_width', 'a_wall_area']) hasField(html, n);
  has(html, '<option value="door">', '<option value="window">', '<option value="opening">', '<option value="missing_wall">', '<option value="peaked">');
  has(html, `<option value="${f.measure_id}"`);

  let r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), ...KITCHEN });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  const kitchen = (await areasOf(id))[0];
  assert.equal(kitchen.name, 'Kitchen');
  html = await page(t, id);
  has(html, 'Kitchen', 'Walls (net of openings)', 'Perimeter (floor)');
  assert.match(html, /Floor<\/span> 120 SF/);

  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), a_form: 1, a_kind: 'roof', a_name: 'Main roof', a_measure_id: f.measure_id, a_soffit_width: '1' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  html = await page(t, id);
  has(html, 'Main roof', 'Squares</span> 24.6 SQ', 'Roof area</span> 2,460 SF', 'Eaves</span> 120 LF', 'Rakes</span> 80 LF', 'Ridge</span> 40 LF');

  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), a_form: 1, a_kind: 'exterior', a_name: 'North wall', a_wall_area: '400', a_op_kind: ['window'], a_op_w: ['3'], a_op_h: ['4'], a_op_qty: ['2'] });
  assert.equal(r.statusCode, 302);
  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), a_form: 1, a_kind: 'general', a_name: 'Debris' });
  assert.equal(r.statusCode, 302);
  assert.deepEqual((await areasOf(id)).map((a) => a.kind), ['room', 'roof', 'exterior', 'general']);
  html = await page(t, id);
  has(html, 'Exterior walls (net)</span> 376 SF'); // 400 less two windows of 12 SF

  // edit: the form is prefilled and the save keeps the area id
  html = await page(t, id, `&edit_area=${kitchen.id}`);
  has(html, 'Edit area', `name="a_id" value="${kitchen.id}"`, 'value="Kitchen"', 'value="10"', 'value="12"');
  assert.ok(/<option value="door" selected>/.test(html), 'the door row is shown');
  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), ...KITCHEN, a_id: kitchen.id, a_name: 'Kitchen (renamed)', a_length: '11' });
  assert.equal(r.statusCode, 302);
  assert.equal((await areasOf(id)).find((a) => a.id === kitchen.id).name, 'Kitchen (renamed)');
  assert.equal((await areasOf(id)).length, 4, 'an edit does not add an area');
  // an edit through the form keeps what the form does not carry: sort order, parent and extra geometry set over the API (review finding)
  const debris = (await areasOf(id))[3];
  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), area: JSON.stringify({ id: kitchen.id, kind: 'room', name: 'Kitchen (renamed)', parent_id: debris.id, sort_order: 7, geometry: { length_ft: 11, width_ft: 12, height_ft: 8, ceiling_type: 'flat', openings: [], tag: 'api' } }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  html = await page(t, id, `&edit_area=${kitchen.id}`);
  has(html, `name="a_parent_id" value="${debris.id}"`, 'name="a_sort_order" value="7"');
  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), ...KITCHEN, a_id: kitchen.id, a_length: '11', a_parent_id: String(debris.id), a_sort_order: '7' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const kept = (await q('SELECT parent_id, sort_order, geometry FROM field_estimate_areas WHERE id=?', [kitchen.id]))[0];
  assert.deepEqual([Number(kept.parent_id), Number(kept.sort_order), (typeof kept.geometry === 'string' ? JSON.parse(kept.geometry) : kept.geometry).tag], [debris.id, 7, 'api']);
  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), area: JSON.stringify({ id: kitchen.id, kind: 'room', name: 'Kitchen (renamed)', parent_id: null, geometry: { length_ft: 11, width_ft: 12, height_ft: 8 } }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));

  r = await post(t, 'estimate', { project: t.projectId, action: 'area-delete', id, revision: await revOf(id), area_id: kitchen.id });
  assert.equal(r.statusCode, 302);
  assert.equal((await areasOf(id)).length, 3);

  // a roof area on a measure that is not this job's is refused with the action's own message, shown as a flash
  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), a_form: 1, a_kind: 'roof', a_name: 'Wrong', a_measure_id: 999999 });
  assert.equal(r.statusCode, 404); has(r.body, 'Measure not found');
});

const LAYOUT = { l_form: 1, l_overhead: '10', l_profit: '10', l_tax1_name: 'KY sales tax', l_tax1_rate: '6', l_tax1_on_materials: '1',
  l_cov_key: ['A', ''], l_cov_name: ['Dwelling', ''], l_cov_type: ['dwelling', ''], l_cov_limit: ['250000', ''], l_cov_ded: ['1000', ''], l_cov_reserve: ['', ''], l_ded_mode: 'auto' };
async function seeded(t, f) {
  const id = await start(t, f.job.id);
  let r = await post(t, 'estimate', { project: t.projectId, action: 'layout', id, revision: await revOf(id), ...LAYOUT });
  assert.equal(r.statusCode, 302, r.body.slice(0, 500));
  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), ...KITCHEN });
  assert.equal(r.statusCode, 302);
  r = await post(t, 'estimate', { project: t.projectId, action: 'area-save', id, revision: await revOf(id), a_form: 1, a_kind: 'roof', a_name: 'Main roof', a_measure_id: f.measure_id });
  assert.equal(r.statusCode, 302);
  const [kitchen, roof] = await areasOf(id);
  return { id, kitchen: kitchen.id, roof: roof.id };
}
const LINE = (area, over = {}) => ({ i_form: 1, i_kind: 'item', i_area_id: area, i_description: 'Paint walls', i_action: 'paint', i_unit: 'SF', i_quantity_source: 'WallsSubs', i_waste_pct: '10',
  i_apply_op: '1', i_include_subtractions: '1', i_unit_materials: '0.50', i_unit_labor: '1.00', i_labor_hours_per_unit: '0.02', i_trade: 'PAINTER', i_tax1: '1', i_coverage_key: 'A',
  i_dep_type: 'pct', i_dep_pct: '20', i_dep_recoverable: '1', i_note: 'Two coats', i_min_charge_group: 'Paint', i_min_charge: '75.00', ...over });
const saveLine = (t, id, rev, fields) => post(t, 'estimate', { project: t.projectId, action: 'item-save', id, revision: rev, ...fields });
const dataOf = (r) => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data);

test('step 4: lines group under their area with its strip, number per group, and the one line form saves through item-save', async () => {
  const t = await H.tenant('est-page-4@example.com');
  const f = await seedRoofr(t);
  const { id, kitchen, roof } = await seeded(t, f);
  let html = await page(t, id, `&add_line=1&area=${kitchen}`);
  has(html, 'id="line-form"', 'value="item-save"', 'name="i_form"', 'name="revision"');
  for (const s of ['General', 'Unit price', 'Coverage', 'Depreciation', 'Comment', 'Minimum charge', 'Image', 'Roof waste']) has(html, `<summary>${s}</summary>`);
  for (const n of ['i_description', 'i_action', 'i_grade', 'i_category', 'i_unit', 'i_quantity_source', 'i_quantity', 'i_quantity_multiplier', 'i_waste_pct', 'i_credit', 'i_include_subtractions', 'i_apply_op', 'i_provisional',
    'i_unit_materials', 'i_unit_labor', 'i_unit_equipment', 'i_unit_market', 'i_labor_hours_per_unit', 'i_trade', 'i_tax1', 'i_cm_desc', 'i_cl_work', 'i_ce_desc', 'i_coverage_key',
    'i_dep_type', 'i_dep_age', 'i_dep_first_year_pct', 'i_dep_additional_year_pct', 'i_dep_max_pct', 'i_dep_useful_life', 'i_dep_condition', 'i_dep_pct', 'i_dep_flat', 'i_dep_recoverable', 'i_note', 'i_min_charge_group', 'i_min_charge']) hasField(html, n);
  has(html, '<option value="WallsSubs"', '<option value="Squares"', '<option value="typed"', `<option value="${kitchen}" selected>`, '<option value="A"');

  let r = await saveLine(t, id, await revOf(id), LINE(kitchen));
  assert.equal(r.statusCode, 302, r.body.slice(0, 500));
  r = await saveLine(t, id, await revOf(id), LINE(kitchen, { i_description: 'Paint ceiling', i_quantity_source: 'Ceiling' }));
  assert.equal(r.statusCode, 302);
  r = await saveLine(t, id, await revOf(id), LINE(roof, { i_description: 'Tear off shingles', i_action: 'remove', i_unit: 'SQ', i_quantity_source: 'Squares', i_unit_materials: '', i_unit_labor: '50.00', i_dep_type: 'none', i_min_charge: '', i_min_charge_group: '' }));
  assert.equal(r.statusCode, 302);
  r = await saveLine(t, id, await revOf(id), { i_form: 1, i_kind: 'note', i_area_id: roof, i_description: 'Hail on both slopes' });
  assert.equal(r.statusCode, 302);

  const stored = await q('SELECT id, kind, data FROM field_estimate_items WHERE estimate_id=? ORDER BY id', [id]);
  assert.equal(stored.length, 4);
  const d0 = dataOf(stored[0]);
  assert.equal(d0.unit_materials_cents, 50); assert.equal(d0.unit_labor_cents, 100); assert.equal(d0.min_charge_cents, 7500); assert.equal(d0.coverage_key, 'A');
  assert.deepEqual([d0.depreciation.type, d0.depreciation.pct, d0.apply_op, d0.trade], ['pct', 20, true, 'PAINTER']);

  html = await page(t, id);
  const kitchenAt = html.indexOf('<strong>Kitchen</strong>', html.indexOf('est-lines-table')); const roofAt = html.indexOf('<strong>Main roof</strong>', kitchenAt);
  assert.ok(kitchenAt > 0 && roofAt > kitchenAt, 'groups in area order');
  const kitchenBlock = html.slice(kitchenAt, roofAt);
  assert.match(kitchenBlock, /Walls \(net of openings\)/); assert.match(kitchenBlock, /data-col="0">1<\/td>/); assert.match(kitchenBlock, /data-col="0">2<\/td>/);
  const roofBlock = html.slice(roofAt);
  assert.match(roofBlock, /Tear off shingles/); assert.match(roofBlock, /data-col="0">1<\/td>/, 'numbering restarts per group'); assert.ok(!/data-col="0">3<\/td>/.test(roofBlock));
  assert.match(roofBlock, /\[note\] Hail on both slopes/);
  has(html, 'edit_item=', 'value="item-delete"', 'name="item_id"');

  const first = stored[0].id;
  html = await page(t, id, `&edit_item=${first}`);
  has(html, 'Edit line', `name="i_id" value="${first}"`, 'value="Paint walls"', 'value="0.50"', 'value="75.00"', 'Two coats');
  r = await saveLine(t, id, await revOf(id), LINE(kitchen, { i_id: first, i_description: 'Paint walls (2 coats)' }));
  assert.equal(r.statusCode, 302);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=?', [id]))[0].n, 4, 'an edit does not add a line');
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [first]))[0]).description, 'Paint walls (2 coats)');

  // a stale revision on a line save: 409, a flash with the reload link, nothing saved
  r = await saveLine(t, id, 1, LINE(kitchen, { i_description: 'Stale line' }));
  assert.equal(r.statusCode, 409); has(r.body, 'This estimate changed. Reload before saving.', 'Reload the estimate');
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=?', [id]))[0].n, 4);

  r = await post(t, 'estimate', { project: t.projectId, action: 'item-delete', id, revision: await revOf(id), item_id: first });
  assert.equal(r.statusCode, 302);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=?', [id]))[0].n, 3);
});

test('step 5: Manage columns carries every component column the API returns', async () => {
  const t = await H.tenant('est-page-5@example.com');
  const f = await seedRoofr(t);
  const { id, kitchen } = await seeded(t, f);
  await saveLine(t, id, await revOf(id), LINE(kitchen));
  const html = await page(t, id);
  has(html, 'data-table-key="estimate-lines"', 'Manage columns', 'data-col-toggle="0"');
  for (const label of ['Coverage', 'Minimum charge', 'Unit materials', 'Unit labor', 'Unit equipment', 'Unit market conditions', 'Hours', 'Waste', 'O&amp;P', 'Taxes', 'Depreciation %', 'ACV', 'RCV', 'Total', 'Unit price', 'Total materials', 'Total labor', 'Total equipment', 'Total market conditions']) {
    assert.ok(html.includes(`> ${label}</label>`), `Manage columns lists ${label}`);
  }
  // the cells carry the values, hidden until switched on in the menu: unit materials $0.50, minimum charge Paint $75.00, waste 10 %
  has(html, 'Paint $75.00', '10 %', '20 %');
  assert.match(html, /class="num mono col-hidden" data-col="\d+">\$0\.50<\/td>/);  // RCV (line total after O&P and taxes) is a default column next to Total, so ACV never reads larger than the number beside it
  assert.match(html, /<th class="num" data-col="\d+">RCV<\/th>/, 'RCV column visible by default');
});

async function priced(t, f) {
  const s = await seeded(t, f);
  await saveLine(t, s.id, await revOf(s.id), LINE(s.kitchen));
  await saveLine(t, s.id, await revOf(s.id), LINE(s.roof, { i_description: 'Tear off shingles', i_action: 'remove', i_unit: 'SQ', i_quantity_source: 'Squares', i_unit_materials: '', i_unit_labor: '50.00', i_trade: 'ROOFER', i_dep_type: 'none', i_min_charge: '', i_min_charge_group: '', i_tax1: '' }));
  return s;
}

test('step 6: Recap shows every view with a Percentage column, Summary shows materials and labor by trade, Totals shows the table and the full layout form', async () => {
  const t = await H.tenant('est-page-6@example.com');
  const f = await seedRoofr(t);
  const { id } = await priced(t, f);

  let html = await page(t, id, '&tab=recap');
  for (const by of ['area', 'category', 'coverage', 'action', 'trade']) has(html, `id="recap-${by}"`, `Recap by ${by}`);
  has(html, 'Percentage', '100.0 %', 'Main roof', 'Kitchen', 'ROOFER', 'PAINTER');
  // the percentages of one view add up to 100
  const area = html.slice(html.indexOf('id="recap-area"'), html.indexOf('id="recap-category"'));
  const shares = [...area.matchAll(/<td class="num mono">(\d+\.\d) %<\/td>/g)].map((m) => Number(m[1]));
  assert.ok(shares.length >= 2); assert.ok(Math.abs(shares.reduce((a, b) => a + b, 0) - 100) < 0.2, `shares ${shares}`);

  html = await page(t, id, '&tab=summary');
  has(html, 'id="summary-materials"', 'id="summary-labor"', 'Labor by trade', 'PAINTER', 'ROOFER', 'Total labor', 'Total materials');

  html = await page(t, id, '&tab=totals');
  has(html, 'Replacement cost value (RCV)', 'Actual cash value (ACV)', 'Net claim', 'Overhead 10 %', 'KY sales tax 6 %', 'By coverage', 'Dwelling');
  has(html, 'id="layout-form"', 'value="layout"', 'name="l_form"', 'Totals page layout', 'Save totals page');
  for (const n of ['l_overhead', 'l_profit', 'l_cumulative_op', 'l_op_on_taxes', 'l_cumulative_taxes', 'l_factor_materials', 'l_factor_labor', 'l_factor_equipment', 'l_factor_market', 'l_waste_mode',
    'l_db_desc', 'l_db_flat', 'l_db_pct', 'l_db_persist', 'l_da_desc', 'l_da_flat', 'l_da_pct', 'l_da_persist', 'l_mc_use', 'l_mc_mode', 'l_mc_op', 'l_cov_key', 'l_cov_name', 'l_cov_type', 'l_cov_parent', 'l_cov_limit', 'l_cov_ded', 'l_cov_reserve',
    'l_apply_limits', 'l_ded_mode', 'l_ded_flat', 'l_dm_key', 'l_dm_amt', 'l_dep_max', 'l_dep_recoverable', 'l_dep_hide_recoverable', 'l_fin_mode', 'l_fin_reference', 'l_fin_date']) hasField(html, n);
  for (let n = 1; n <= 4; n++) { hasField(html, `l_tax${n}_name`); hasField(html, `l_tax${n}_rate`); for (const k of ['materials', 'labor', 'equipment', 'market', 'op']) hasField(html, `l_tax${n}_on_${k}`); }

  // every layout field through the form
  const r = await post(t, 'estimate', { project: t.projectId, action: 'layout', id, revision: await revOf(id), l_form: 1, tab: 'totals',
    l_overhead: '12', l_profit: '8', l_cumulative_op: '1', l_op_on_taxes: '1', l_cumulative_taxes: '1',
    l_tax1_name: 'State', l_tax1_rate: '6', l_tax1_on_materials: '1', l_tax1_on_op: '1', l_tax2_name: '', l_tax2_rate: '', l_tax3_name: 'City', l_tax3_rate: '1.5', l_tax3_on_labor: '1',
    l_factor_materials: '102', l_factor_labor: '98', l_factor_equipment: '100', l_factor_market: '101', l_waste_mode: 'quantity',
    l_db_desc: ['Loyalty', ''], l_db_flat: ['50', ''], l_db_pct: ['', ''], l_da_desc: ['Prompt pay', ''], l_da_flat: ['', ''], l_da_pct: ['2', ''],
    l_mc_use: '1', l_mc_mode: 'component', l_mc_op: '1',
    l_cov_key: ['A', 'B', ''], l_cov_name: ['Dwelling', 'Other structures', ''], l_cov_type: ['dwelling', 'other', ''], l_cov_limit: ['250000', '', ''], l_cov_ded: ['1000', '500', ''], l_cov_reserve: ['', '1200.50', ''],
    l_apply_limits: '1', l_ded_mode: 'manual', l_ded_flat: '750', l_dm_key: ['A', ''], l_dm_amt: ['900', ''],
    l_dep_max: '80', l_dep_recoverable: '1', l_dep_hide_recoverable: '1', l_fin_mode: 'invoiced', l_fin_reference: 'INV-9', l_fin_date: '2026-11-02' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 600));
  assert.match(String(r.headers.location), /tab=totals/);
  const raw = (await row(id)).layout; const lay = typeof raw === 'string' ? JSON.parse(raw) : raw;
  assert.deepEqual([lay.overhead_pct, lay.profit_pct, lay.cumulative_op, lay.op_on_taxes, lay.cumulative_taxes], [12, 8, true, true, true]);
  assert.equal(lay.taxes.length, 3); assert.deepEqual(lay.taxes.map((x) => [x.name, x.rate_pct]), [['State', 6], ['Tax', 0], ['City', 1.5]]);
  assert.deepEqual([lay.taxes[0].on.materials, lay.taxes[0].on.op, lay.taxes[2].on.labor, lay.taxes[2].on.materials], [true, true, true, false]);
  assert.deepEqual(lay.factors, { materials: 102, labor: 98, equipment: 100, market: 101 }); assert.equal(lay.waste_mode, 'quantity');
  assert.deepEqual(lay.discounts.before_tax, [{ description: 'Loyalty', flat_cents: 5000, pct: 0, persist: false }]); assert.deepEqual(lay.discounts.after_tax, [{ description: 'Prompt pay', flat_cents: 0, pct: 2, persist: false }]);
  assert.deepEqual(lay.min_charges, { use: true, mode: 'component', apply_op: true });
  assert.deepEqual(lay.coverages.map((c) => [c.key, c.limit_cents, c.deductible_cents, c.reserve_cents]), [['A', 25000000, 100000, null], ['B', null, 50000, 120050]]);
  assert.equal(lay.apply_limits, true); assert.deepEqual([lay.deductible.mode, lay.deductible.flat_cents, lay.deductible.manual], ['manual', 75000, [{ coverage_key: 'A', amount_cents: 90000 }]]);
  assert.deepEqual(lay.depreciation, { max_pct: 80, recoverable: true, hide_recoverable_when_unused: true });
  assert.deepEqual(lay.finalization, { mode: 'invoiced', reference: 'INV-9', date: '2026-11-02' });
  html = await page(t, id, '&tab=totals');
  has(html, 'Overhead 12 %', 'Profit 8 %', 'value="INV-9"', 'value="2026-11-02"', 'value="1500"'.replace('1500', '1.5'));
});

test('step 7: the Audit tab is the plain audit table, and a stale save anywhere is a flash with a reload link', async () => {
  const t = await H.tenant('est-page-7@example.com');
  const f = await seedRoofr(t);
  const { id, kitchen } = await seeded(t, f);
  await saveLine(t, id, await revOf(id), { i_form: 1, i_kind: 'item', i_area_id: kitchen, i_description: 'Zero quantity line', i_unit: 'SF', i_quantity: '0' });
  let html = await page(t, id, '&tab=audit');
  has(html, 'Audit', 'item_zero_quantity', 'Zero quantity line');
  assert.ok(!html.includes('id="line-form"'));
  const stale = await post(t, 'estimate', { project: t.projectId, action: 'layout', id, revision: 1, l_form: 1, tab: 'totals', l_overhead: '5' });
  assert.equal(stale.statusCode, 409); has(stale.body, 'This estimate changed. Reload before saving.', 'Reload the estimate', 'tab=totals');
  const gone = await post(t, 'estimate', { project: t.projectId, action: 'area-delete', id, revision: 1, area_id: kitchen });
  assert.equal(gone.statusCode, 409); has(gone.body, 'Reload the estimate');
});

test('money.view redaction: a role without it sees the structure and no amount on the page, and no form that would overwrite a price', async () => {
  const t = await H.tenant('est-page-r@example.com');
  const f = await seedRoofr(t);
  const { id, kitchen } = await priced(t, f);
  const rep = await H.withRole(t, 'viewer-r@example.com', ['jobs.view', 'jobs.edit'], 'Vic Viewer');
  let html = (await rep.b.get(`/field/estimate?project=${t.projectId}&id=${id}`));
  assert.equal(html.statusCode, 200, html.body.slice(0, 300)); html = html.body;
  has(html, 'Kitchen', 'Main roof', 'Paint walls', 'Tear off shingles', 'Amounts are hidden for your role');
  assert.ok(!/\$\s?\d/.test(html), 'no dollar amount anywhere on the page');
  assert.ok(!html.includes('Unit price') && !html.includes('Depreciation') && !html.includes('ACV') && !html.includes('Net claim'), 'no money column or total');
  assert.ok(!html.includes('tab=recap') && !html.includes('tab=totals') && !html.includes('tab=summary'), 'no money tab');
  assert.ok(!html.includes('/field/estimate/') || !html.includes('.xml'), 'no XML link');
  assert.ok(!html.includes('value="item-save"') && !html.includes('id="layout-form"'), 'no price-bearing form');
  for (const tab of ['recap', 'summary', 'totals']) {
    const r = await rep.b.get(`/field/estimate?project=${t.projectId}&id=${id}&tab=${tab}`);
    assert.equal(r.statusCode, 200); assert.ok(!/\$\s?\d/.test(r.body) && !r.body.includes('id="layout-form"'), `${tab}: nothing`);
  }
});
