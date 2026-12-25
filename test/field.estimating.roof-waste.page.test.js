// The line roof-waste table on the estimate page and the roof-waste action (the same one field_estimate_roof_waste presses).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-rw-'));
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
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const has = (html, ...needles) => { for (const n of needles) assert.ok(String(html).includes(n), `missing ${JSON.stringify(n)}`); };
const dataOf = (row) => (typeof row.data === 'string' ? JSON.parse(row.data) : row.data);
const totalsOf = (row) => (typeof row.totals === 'string' ? JSON.parse(row.totals) : row.totals);

test('the line form shows an empty roof waste table, and Use this copies only a typed percent', async () => {
  const t = await H.tenant('est-rw@example.com');
  const f = await seedRoofr(t);
  const made = await t.must('estimates', { action: 'create', job_id: f.job.id, name: 'Hail claim', kind: 'structure' });
  const id = made.id;
  let revision = made.revision;
  const area = await t.must('estimate', { action: 'area-save', id, revision, a_form: 1, a_kind: 'roof', a_name: 'Main roof', a_measure_id: f.measure_id });
  revision = area.revision;
  const roofId = area.area.id;
  const line = await t.must('estimate', {
    action: 'item-save', id, revision, i_form: 1, i_kind: 'item', i_area_id: roofId, i_description: 'Shingles', i_unit: 'SQ',
    i_quantity_source: 'typed', i_quantity: '100', i_waste_pct: '10', i_unit_materials: '1.00',
  });
  revision = line.revision;
  const itemId = line.items[0].id;
  assert.equal(line.roof_waste_asked, false);

  let html = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&edit_item=${itemId}`);
  has(html, '<summary>Roof waste</summary>', 'name="i_rw_use"', 'name="i_rw_valley_type"', 'name="i_rw_eave"', 'name="i_rw_rake"', 'Use this', 'id="rw-waste"', 'Measured on this roof');
  has(html, 'id="rw-coef-valley" value=""', 'id="rw-amt-valley" value=""', 'id="rw-waste" name="i_rw_waste" value=""', 'name="i_waste_pct" value="10"');
  assert.equal(html.includes('0.276'), false, 'no coefficient is suggested');

  const table = {
    i_form: 1, i_id: itemId, i_kind: 'item', i_area_id: roofId, i_description: 'Shingles', i_unit: 'SQ', i_quantity_source: 'typed', i_quantity: '100', i_waste_pct: '10', i_unit_materials: '1.00',
    i_rw_use: '1', i_rw_valley_type: 'open', i_rw_eave: '1', i_rw_rake: '0', i_rw_len: ['40', '12', ''], i_rw_coef: ['0.276', '', ''], i_rw_amt: ['', '', ''], i_rw_waste: '15',
  };
  let saved = await t.must('estimate', { action: 'item-save', id, revision, ...table });
  revision = saved.revision;
  assert.equal(saved.roof_waste_applied, false, 'the Use switch and a typed percent do not apply themselves');
  let row = (await q('SELECT data, totals FROM field_estimate_items WHERE id=? AND workspace_id=? AND project_id=?', [itemId, t.workspaceId, t.projectId]))[0];
  let data = dataOf(row);
  assert.equal(data.waste_pct, 10);
  assert.equal(data.roof_waste.use, true);
  assert.equal(data.roof_waste.valley_type, 'open');
  assert.equal(data.roof_waste.eave_starter, true);
  assert.equal(data.roof_waste.rake_starter, false);
  assert.equal(data.roof_waste.rows[0].coefficient, 0.276);
  assert.equal(data.roof_waste.rows[0].amount, 11.04);
  assert.equal(data.roof_waste.waste_pct, 15);
  assert.equal(totalsOf(row).materials_cents, 11000, '10% of $1 x 100, not a computed valley percent');

  const blank = await t.must('estimate', { action: 'item-save', id, revision, ...table, i_rw_waste: '', i_rw_apply: '1' });
  revision = blank.revision;
  assert.equal(blank.roof_waste_applied, false);
  data = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [itemId]))[0]);
  assert.equal(data.waste_pct, 10, 'Use this with an empty percent does not write 0');
  assert.equal(data.roof_waste.waste_pct, null);

  const used = await t.must('estimate', { action: 'item-save', id, revision, ...table, i_rw_use: '0', i_rw_waste: '15', i_rw_apply: '1' });
  revision = used.revision;
  assert.equal(used.roof_waste_applied, true);
  assert.equal(used.roof_waste_item_id, itemId);
  row = (await q('SELECT data, totals FROM field_estimate_items WHERE id=?', [itemId]))[0];
  data = dataOf(row);
  assert.equal(data.waste_pct, 15);
  assert.equal(data.roof_waste.use, true);
  assert.equal(totalsOf(row).materials_cents, 11500);

  const page = await t.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'item-save', id, revision, ...table, i_rw_waste: '18', i_rw_apply: '1' });
  assert.equal(page.statusCode, 302, page.body.slice(0, 300));
  assert.match(page.headers.location, /saved=roof-waste/);
  assert.match(page.headers.location, new RegExp(`edit_item=${itemId}`));
  html = await t.html(page.headers.location);
  has(html, 'Waste % filled from the percent you typed. Nothing was calculated.', 'name="i_waste_pct" value="18"', 'id="rw-waste" name="i_rw_waste" value="18"', 'id="rw-coef-valley" value="0.276"');

  const nasty = await t.must('estimate', { action: 'roof-waste', id, revision: used.revision + 1, item_id: itemId, apply: '0', roof_waste: JSON.stringify({ valley_type: '"><img src=x onerror=alert(1)>', waste_pct: 40, rows: [{ key: 'valley', length: 3, coefficient: 0.276 }] }) });
  assert.equal(nasty.roof_waste_applied, false);
  assert.equal(nasty.waste_pct, 18, 'storing the table does not copy its percent');
  html = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&edit_item=${itemId}`);
  const valley = (html.match(/name="i_rw_valley_type"[^>]*>/) || [''])[0];
  assert.equal(valley.includes('<img'), false);
  assert.match(valley, /&lt;img|&quot;&gt;&lt;img|&#34;&gt;&lt;img/);
  data = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [itemId]))[0]);
  assert.equal(data.waste_pct, 18);
  assert.equal(data.roof_waste.rows[0].amount, 0.828);
  assert.equal(data.roof_waste.waste_pct, 40);

  const tool = await t.must('estimate', { action: 'roof-waste', id, revision: nasty.revision, item_id: itemId, apply: '1', roof_waste: JSON.stringify({ valley_type: 'open', waste_pct: null, use: true, eave_starter: false, rake_starter: true, rows: [{ key: 'rake_starter', length: 9 }] }) });
  assert.equal(tool.roof_waste_applied, false);
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [itemId]))[0]).waste_pct, 18);
  const copied = await t.must('estimate', { action: 'roof-waste', id, revision: tool.revision, item_id: itemId, apply: '1', roof_waste: { valley_type: 'open', waste_pct: 8, rows: [{ key: 'valley', coefficient: 2, length: 10 }] } });
  assert.equal(copied.roof_waste_applied, true);
  assert.equal(copied.waste_pct, 8);
  data = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [itemId]))[0]);
  assert.equal(data.roof_waste.rows[0].amount, 20);
  assert.equal(data.roof_waste.rows[0].coefficient, 2);

  const bad = await t.act('estimate', { action: 'roof-waste', id, revision: copied.revision, item_id: itemId, apply: '1', roof_waste: { waste_pct: 'nope' } });
  assert.equal(bad.statusCode, 400);
  has(bad.body, 'plain number');
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [itemId]))[0]).waste_pct, 8);

  const stale = await t.act('estimate', { action: 'roof-waste', id, revision: 1, item_id: itemId, apply: '1', roof_waste: { waste_pct: 4 } });
  assert.equal(stale.statusCode, 409);

  const other = await H.tenant('est-rw-other@example.com');
  const foreign = await other.act('estimate', { action: 'roof-waste', id, revision: copied.revision, item_id: itemId, apply: '1', roof_waste: { waste_pct: 4 } });
  assert.equal(foreign.statusCode, 404);
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [itemId]))[0]).waste_pct, 8);
});
