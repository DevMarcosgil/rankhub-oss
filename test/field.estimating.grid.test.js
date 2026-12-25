// Line grid on the estimate page: photo rows, copy, bulk edit, find and replace, paid when incurred, two-step delete.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-grid-'));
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

const post = (t, fields) => t.b.post(`/field/estimate?project=${t.projectId}`, fields);
const page = (t, id, extra = '') => t.html(`/field/estimate?project=${t.projectId}&id=${id}${extra}`);
const revOf = async (id) => Number((await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision);
const dataOf = (r) => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data);
const start = async (t, jobId, name) => {
  const r = await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: jobId, name, kind: 'structure' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  return Number((String(r.headers.location).match(/[?&]id=(\d+)/) || [])[1]);
};
const save = (t, id, rev, fields) => post(t, { project: t.projectId, action: 'item-save', id, revision: rev, i_form: 1, i_kind: 'item', i_description: 'Shingles', i_unit: 'SQ', i_quantity: '10', i_unit_materials: '5.00', i_unit_labor: '2.00', ...fields });

test('the grid is on the page, a delete asks twice, and a price edit keeps the original', async () => {
  const t = await H.tenant('est-grid-page@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  let r = await save(t, id, await revOf(id), {});
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  let html = await page(t, id);
  assert.match(html, /id="est-grid"/);
  assert.match(html, /name="sort3"/);
  assert.match(html, /Separate column/);
  assert.match(html, /Short form/);
  assert.match(html, /Before the item/);
  assert.match(html, /id="est-find"/);
  assert.match(html, /id="est-bulk"/);
  assert.match(html, /id="est-import"/);
  const linesHtml = html.slice(html.indexOf('id="lines"'));
  assert.ok(!linesHtml.includes('window.confirm'), 'the line grid does not use the browser confirm');
  assert.match(html, /value="item-delete"/);
  const item = (await q('SELECT id, data FROM field_estimate_items WHERE estimate_id=?', [id]))[0];
  assert.equal(dataOf(item).orig_unit_materials_cents, 500);
  r = await save(t, id, await revOf(id), { i_id: item.id, i_unit_materials: '8.00' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const edited = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [item.id]))[0]);
  assert.equal(edited.unit_materials_cents, 800);
  assert.equal(edited.orig_unit_materials_cents, 500);

  r = await post(t, { project: t.projectId, action: 'item-delete', id, revision: await revOf(id), item_id: item.id, from_page: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.match(r.body, /Press again to remove this line/);
  assert.match(r.body, /page_confirm/);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=?', [id]))[0].n, 1);
  r = await post(t, { project: t.projectId, action: 'item-delete', id, revision: await revOf(id), item_id: item.id, from_page: '1', page_confirm: '1' });
  assert.equal(r.statusCode, 302);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=?', [id]))[0].n, 0);
});

test('copy, bulk edit, find and replace, a photo row, and paid when incurred', async () => {
  const t = await H.tenant('est-grid-write@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  const other = await start(t, f.job.id, 'Other');
  const area = await post(t, { project: t.projectId, action: 'area-save', id, revision: await revOf(id), area: JSON.stringify({ kind: 'room', name: 'Kitchen', geometry: { length_ft: 10, width_ft: 10, height_ft: 8 } }) });
  assert.equal(area.statusCode, 302, area.body.slice(0, 200));
  const areaId = Number((await q('SELECT id FROM field_estimate_areas WHERE estimate_id=?', [id]))[0].id);
  let r = await save(t, id, await revOf(id), { i_area_id: areaId, i_description: 'Shingles', i_category: 'Roofing', i_lock_materials: '1' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  r = await save(t, id, await revOf(id), { i_area_id: areaId, i_description: 'Felt', i_category: 'Roofing', i_unit_materials: '1.00' });
  assert.equal(r.statusCode, 302);
  const rows = await q('SELECT id, data FROM field_estimate_items WHERE estimate_id=? ORDER BY id', [id]);
  assert.equal(dataOf(rows[0]).price_lock.materials, true);

  r = await post(t, { project: t.projectId, action: 'lines-import', id: other, revision: await revOf(other), from_id: id, area_id: '' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const copied = await q('SELECT area_id, data FROM field_estimate_items WHERE estimate_id=? ORDER BY id', [other]);
  assert.equal(copied.length, 2);
  assert.equal(copied[0].area_id, null);
  assert.equal(dataOf(copied[0]).description, 'Shingles');
  assert.equal(dataOf(copied[0]).orig_unit_materials_cents, 500);

  r = await post(t, { project: t.projectId, action: 'lines-bulk', id, revision: await revOf(id), from_page: '1', line_id: rows.map((x) => x.id), b_unit_materials: '9.00', b_unit_labor: '3.00' });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Press Apply to save/);
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [rows[0].id]))[0]).unit_materials_cents, 500);
  r = await post(t, { project: t.projectId, action: 'lines-bulk', id, revision: await revOf(id), from_page: '1', apply: '1', line_id: rows.map((x) => x.id), patch: JSON.stringify({ unit_materials_cents: 900, unit_labor_cents: 300 }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const after = await q('SELECT id, data FROM field_estimate_items WHERE estimate_id=? ORDER BY id', [id]);
  assert.equal(dataOf(after[0]).unit_materials_cents, 500, 'locked materials stay');
  assert.equal(dataOf(after[0]).unit_labor_cents, 300);
  assert.equal(dataOf(after[1]).unit_materials_cents, 900);

  r = await post(t, { project: t.projectId, action: 'lines-replace', id, revision: await revOf(id), from_page: '1', q_description: 'Felt', b_unit_labor: '4.00' });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /1 line matches/);
  r = await post(t, { project: t.projectId, action: 'lines-replace', id, revision: await revOf(id), apply: '1', criteria: JSON.stringify({ description: 'Felt' }), patch: JSON.stringify({ unit_labor_cents: 400 }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [rows[1].id]))[0]).unit_labor_cents, 400);
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [rows[0].id]))[0]).unit_labor_cents, 300);

  const photo = Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,'image/jpeg',10,?,?,'team')", [t.workspaceId, t.projectId, f.job.id, 'north.jpg', 'd'.repeat(64), `fixture/${t.projectId}/north.jpg`])).insertId);
  r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ kind: 'photo', description: 'North wall', doc_id: photo, area_id: areaId }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ kind: 'photo', description: 'Missing', doc_id: 999999 }) });
  assert.equal(r.statusCode, 404);
  const html = await page(t, id, '&add_line=1');
  assert.match(html, /<option value="photo">/);
  assert.match(html, /north.jpg/);
  assert.match(html, /name="i_paid_when"/);
  assert.match(html, /Lock materials/);

  r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ description: 'Overlap felt', area_id: areaId, quantity: 1, unit: 'EA', paid_when_incurred: true, pwi_relation: 'overlaps', pwi_item_id: rows[1].id }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const room2 = await post(t, { project: t.projectId, action: 'area-save', id, revision: await revOf(id), area: JSON.stringify({ kind: 'room', name: 'Bath', geometry: { length_ft: 8, width_ft: 8, height_ft: 8 } }) });
  assert.equal(room2.statusCode, 302, room2.body.slice(0, 200));
  const bath = Number((await q("SELECT id FROM field_estimate_areas WHERE estimate_id=? AND name='Bath'", [id]))[0].id);
  r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ description: 'Wrong room', area_id: bath, quantity: 1, unit: 'EA', paid_when_incurred: true, pwi_relation: 'replaces', pwi_item_id: rows[1].id }) });
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /same area/);
});

test('a line saved without depreciation stores the layout cap and recoverable flag', async () => {
  const t = await H.tenant('est-grid-dep@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  let r = await post(t, { project: t.projectId, action: 'layout', id, revision: await revOf(id), layout: JSON.stringify({ depreciation: { max_pct: 80, recoverable: false } }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ description: 'Shingle', quantity: 1, unit: 'EA', unit_materials_cents: 100 }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const dep = dataOf((await q('SELECT data FROM field_estimate_items WHERE estimate_id=?', [id]))[0]).depreciation;
  assert.equal(dep.max_pct, 80);
  assert.equal(dep.recoverable, false);
});

test('an API save that omits the lock, the trade rate and incidentals keeps them', async () => {
  const t = await H.tenant('est-grid-partial@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  let r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({
    description: 'Nail', quantity: 1, unit: 'EA', unit_materials_cents: 180, unit_labor_cents: 40,
    price_lock: { materials: true }, trade_rate_cents: 4500, incidental_pct: 10, incidental_hours_per_unit: 0.25, productive_hours_per_unit: 1.5,
    paid_when_incurred: false,
  }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const item = (await q('SELECT id, data FROM field_estimate_items WHERE estimate_id=?', [id]))[0];
  r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ id: item.id, description: 'Nail', quantity: 1, unit: 'EA', unit_materials_cents: 999, unit_labor_cents: 40 }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const kept = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [item.id]))[0]);
  assert.equal(kept.price_lock.materials, true);
  assert.equal(kept.unit_materials_cents, 180);
  assert.equal(kept.trade_rate_cents, 4500);
  assert.equal(kept.incidental_pct, 10);
  assert.equal(kept.incidental_hours_per_unit, 0.25);
  assert.equal(kept.productive_hours_per_unit, 1.5);
});

test('a viewer is refused, hidden money stays hidden, a lock and a stale revision are refused, and another job cannot be copied', async () => {
  const t = await H.tenant('est-grid-guard@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  let r = await save(t, id, await revOf(id), {});
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));

  const viewer = await H.withRole(t, 'viewer-grid@example.com', ['jobs.view', 'money.view'], 'View Only');
  r = await viewer.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ description: 'Nope', quantity: 1, unit: 'EA', unit_materials_cents: 1 }) });
  assert.equal(r.statusCode, 403, r.body.slice(0, 300));
  assert.match(r.body, /money\.edit/);
  r = await viewer.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'lines-import', id, revision: await revOf(id), from_id: id });
  assert.equal(r.statusCode, 403, r.body.slice(0, 200));

  const blind = await H.withRole(t, 'nomoney-grid@example.com', ['jobs.view', 'jobs.edit'], 'No Money');
  const seen = await blind.b.get(`/field/estimate?project=${t.projectId}&id=${id}`);
  assert.equal(seen.statusCode, 200, seen.body.slice(0, 200));
  assert.match(seen.body, /Amounts are hidden for your role/);
  assert.ok(!/\$\s?\d/.test(seen.body), 'no dollar amount on the page');
  assert.ok(!seen.body.includes('Unit price') && !seen.body.includes('Original materials') && !seen.body.includes('id="est-bulk"'));
  const js = await blind.b.get(`/field/estimate?format=json&project=${t.projectId}&id=${id}`);
  assert.equal(js.statusCode, 200, js.body.slice(0, 200));
  assert.ok(!/"[a-z_]*cents":\s*[1-9]/.test(js.body), 'json carries no amount');

  r = await post(t, { project: t.projectId, action: 'lines-import', id, revision: 1, from_id: id });
  assert.equal(r.statusCode, 409, r.body.slice(0, 200));
  assert.match(r.body, /This estimate changed/);

  const otherJob = await t.must('board', { action: 'create', customer_name: 'Other Person', customer_email: 'other@example.com', address: '9 Other St, Richmond KY', squares: '10' });
  const elsewhere = await start(t, otherJob.id, 'Elsewhere');
  r = await save(t, elsewhere, await revOf(elsewhere), { i_description: 'Other job line' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  r = await post(t, { project: t.projectId, action: 'lines-import', id, revision: await revOf(id), from_id: elsewhere });
  assert.equal(r.statusCode, 404, r.body.slice(0, 300));
  assert.match(r.body, /not on this job/);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=?', [id]))[0].n), 1);

  r = await post(t, { project: t.projectId, action: 'lock', id, revision: await revOf(id) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ description: 'Late', quantity: 1, unit: 'EA' }) });
  assert.equal(r.statusCode, 409, r.body.slice(0, 300));
  assert.match(r.body, /locked/);
  r = await post(t, { project: t.projectId, action: 'lines-bulk', id, revision: await revOf(id), apply: '1', line_id: 1, patch: JSON.stringify({ unit_labor_cents: 1 }) });
  assert.equal(r.statusCode, 409, r.body.slice(0, 300));
  assert.match(r.body, /locked/);
});

test('copying a Walls line onto no area keeps the computed quantity as typed', async () => {
  const t = await H.tenant('est-grid-copy@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  const other = await start(t, f.job.id, 'Other');
  const area = await post(t, { project: t.projectId, action: 'area-save', id, revision: await revOf(id), area: JSON.stringify({ kind: 'room', name: 'Kitchen', geometry: { length_ft: 10, width_ft: 10, height_ft: 8 } }) });
  assert.equal(area.statusCode, 302, area.body.slice(0, 200));
  const areaId = Number((await q('SELECT id FROM field_estimate_areas WHERE estimate_id=?', [id]))[0].id);
  const rawQ = (await q('SELECT quantities FROM field_estimate_areas WHERE id=?', [areaId]))[0].quantities;
  const walls = (typeof rawQ === 'string' ? JSON.parse(rawQ) : rawQ).Walls;
  assert.ok(walls > 0);
  let r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ description: 'Paint walls', area_id: areaId, unit: 'SF', quantity_source: 'Walls', quantity: 0, unit_materials_cents: 50, unit_labor_cents: 100 }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  r = await post(t, { project: t.projectId, action: 'lines-import', id: other, revision: await revOf(other), from_id: id, area_id: '' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const row = (await q('SELECT data, totals FROM field_estimate_items WHERE estimate_id=?', [other]))[0];
  const copied = dataOf(row);
  const totals = typeof row.totals === 'string' ? JSON.parse(row.totals) : row.totals;
  assert.equal(copied.quantity_source, 'typed');
  assert.equal(copied.quantity, walls);
  assert.ok(Number(totals?.total_cents) > 0, 'the copied line is priced from the source quantity');
});

test('a caller without money.view gets the same line order with or without an amount sort', async () => {
  const t = await H.tenant('est-grid-sortleak@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  let r = await save(t, id, await revOf(id), { i_description: 'Premium shingle', i_unit_materials: '90.00' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  r = await save(t, id, await revOf(id), { i_description: 'Budget shingle', i_unit_materials: '1.00' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  const order = async (who, extra) => {
    const js = await who.b.get(`/field/estimate?format=json&project=${t.projectId}&id=${id}${extra}`);
    assert.equal(js.statusCode, 200, js.body.slice(0, 200));
    return js.json().extra.grid.groups.flatMap((g) => g.lines.map((l) => l.id));
  };
  const blind = await H.withRole(t, 'sortleak-blind@example.com', ['jobs.view', 'jobs.edit'], 'Blind Sort');
  const plain = await order(blind, '');
  assert.equal(plain.length, 2);
  assert.deepEqual(await order(blind, '&sort=total'), plain, 'sort=total does not reorder for a caller without money.view');
  assert.deepEqual(await order(blind, '&sort=unit_price'), plain, 'sort=unit_price does not reorder for a caller without money.view');
  assert.deepEqual(await order(blind, '&sort=unit_price&sort2=total&sort3=total'), plain);
  const seesMoney = await H.withRole(t, 'sortleak-money@example.com', ['jobs.view', 'money.view'], 'Money Sort');
  assert.deepEqual(await order(seesMoney, '&sort=total'), [plain[1], plain[0]], 'a caller with money.view still gets the amount order');
  const js = await blind.b.get(`/field/estimate?format=json&project=${t.projectId}&id=${id}&sort=total`);
  assert.ok(!js.json().extra.grid.sort && !js.json().extra.grid.sort2, 'the echoed sort is empty');
  assert.ok(!js.json().extra.sort_keys.includes('total') && !js.json().extra.sort_keys.includes('unit_price'));
});

test('photos need documents.view, and an owner-only photo is hidden from and cannot be attached by a non-owner', async () => {
  const t = await H.tenant('est-grid-docs@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  const doc = async (name, access) => Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,'image/jpeg',10,?,?,?)", [t.workspaceId, t.projectId, f.job.id, name, 'c'.repeat(64), `fixture/${t.projectId}/${name}.jpg`, access])).insertId);
  const shared = await doc('Roof front', 'team');
  const ownerOnly = await doc('Owner note', 'owner');
  const photoLine = async (docId) => ({ project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ kind: 'photo', description: 'Photo', doc_id: docId }) });
  const noDocs = await H.withRole(t, 'nodocs-grid@example.com', ['jobs.view', 'jobs.edit', 'money.view', 'money.edit'], 'No Docs');
  let js = await noDocs.b.get(`/field/estimate?format=json&project=${t.projectId}&id=${id}`);
  assert.deepEqual(js.json().extra.job_photos, [], 'no documents.view, no photo list');
  let r = await noDocs.b.post(`/field/estimate?project=${t.projectId}`, await photoLine(shared));
  assert.equal(r.statusCode, 403, r.body.slice(0, 300));
  assert.match(r.body, /documents\.view/);

  const docsOnly = await H.withRole(t, 'docs-grid@example.com', ['jobs.view', 'jobs.edit', 'money.view', 'money.edit', 'documents.view'], 'Docs Only');
  js = await docsOnly.b.get(`/field/estimate?format=json&project=${t.projectId}&id=${id}`);
  assert.deepEqual(js.json().extra.job_photos.map((p) => p.name), ['Roof front'], 'the owner-only photo is not listed');
  r = await docsOnly.b.post(`/field/estimate?project=${t.projectId}`, await photoLine(ownerOnly));
  assert.equal(r.statusCode, 404, r.body.slice(0, 300));
  assert.match(r.body, /Photo not found on this job/);
  r = await docsOnly.b.post(`/field/estimate?project=${t.projectId}`, await photoLine(shared));
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  r = await docsOnly.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'annotations-save', id, kind: 'roof', revision: await revOf(id), annotations: JSON.stringify([{ id: 'ph', kind: 'photo', x: 2, y: 2, w: 10, h: 6, doc_id: ownerOnly }]) });
  assert.equal(r.statusCode, 400, r.body.slice(0, 300));
  assert.match(r.body, /not a document on this job/);

  js = await t.b.get(`/field/estimate?format=json&project=${t.projectId}&id=${id}`);
  assert.deepEqual(js.json().extra.job_photos.map((p) => p.name).sort(), ['Owner note', 'Roof front'], 'the owner sees both');
});

test('lines-bulk, lines-replace and lines-import refuse another workspace, another project, and a viewer without money.edit', async () => {
  const t = await H.tenant('est-grid-scope@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  let r = await save(t, id, await revOf(id), {});
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  const lineId = Number((await q('SELECT id FROM field_estimate_items WHERE estimate_id=?', [id]))[0].id);
  const snapshot = async () => JSON.stringify((await q('SELECT data FROM field_estimate_items WHERE estimate_id=?', [id])).map((x) => dataOf(x)));
  const before = await snapshot();
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `r13-second-${Date.now()}.example`]);
  const sameWsOtherProject = H.client(t.userId, t.workspaceId, p2.insertId);
  const outsider = await H.tenant('est-grid-scope-out@example.com');
  const viewer = await H.withRole(t, 'scope-viewer@example.com', ['jobs.view', 'money.view'], 'Scope Viewer');
  const bodyFor = async (action) => {
    const rev = await revOf(id);
    if (action === 'lines-bulk') return { id, revision: rev, line_id: lineId, apply: '1', patch: JSON.stringify({ unit_labor_cents: 1 }) };
    if (action === 'lines-replace') return { id, revision: rev, criteria: JSON.stringify({ description: 'Shingles' }), apply: '1', patch: JSON.stringify({ unit_labor_cents: 1 }) };
    return { id, revision: rev, from_id: id };
  };
  for (const action of ['lines-bulk', 'lines-replace', 'lines-import']) {
    const otherWs = await outsider.b.post(`/field/estimate?project=${outsider.projectId}`, { project: outsider.projectId, action, ...(await bodyFor(action)) });
    assert.equal(otherWs.statusCode, 404, `${action} another workspace: ${otherWs.body.slice(0, 200)}`);
    const otherPr = await sameWsOtherProject.b.post(`/field/estimate?project=${p2.insertId}`, { project: p2.insertId, action, ...(await bodyFor(action)) });
    assert.equal(otherPr.statusCode, 404, `${action} another project: ${otherPr.body.slice(0, 200)}`);
    const noEdit = await viewer.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action, ...(await bodyFor(action)) });
    assert.equal(noEdit.statusCode, 403, `${action} viewer: ${noEdit.body.slice(0, 200)}`);
    assert.match(noEdit.body, /money\.edit/);
  }
  assert.equal(await snapshot(), before, 'no line changed');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=?', [id]))[0].n), 1);
});

test('the grid keeps its query values as escaped hidden fields, never as markup', async () => {
  const t = await H.tenant('est-grid-escape@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  const html = await page(t, id, '&group=' + encodeURIComponent('"><script>x</script>'));
  assert.ok(!html.includes('<script>x</script>'), 'the query value is not written as markup');
  assert.match(html, /name="group" value="[^"]*&lt;script&gt;|name="group" value="[^"]*&#34;&gt;/);
});

test('bulk edit and replace leave trade_id and labor hours alone; a copy keeps the trade only inside this project', async () => {
  const t = await H.tenant('est-grid-trade@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id, 'Main');
  const tradeRow = async (name, client, project) => {
    await client.b.post(`/field/trades?project=${project}`, { project, action: 'save', name, rate: '45.00' });
    return Number((await q('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=? AND name=?', [t.workspaceId, project, name]))[0].id);
  };
  const roofer = await tradeRow('Roofer', t, t.projectId);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Trades Second', `r13-trade-${Date.now()}.example`])).insertId);
  const other = await tradeRow('Painter', H.client(t.userId, t.workspaceId, p2), p2);
  let r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ description: 'Shingles', unit: 'SQ', quantity: 10, unit_materials_cents: 500, labor_hours_per_unit: 2, trade_id: roofer }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const lineId = Number((await q('SELECT id FROM field_estimate_items WHERE estimate_id=?', [id]))[0].id);
  const snap = async (lid) => { const row = (await q('SELECT trade_id, data FROM field_estimate_items WHERE id=?', [lid]))[0]; const d = dataOf(row); return { trade: Number(row.trade_id), hours: Number(d.labor_hours_per_unit) }; };
  assert.deepEqual(await snap(lineId), { trade: roofer, hours: 2 });

  r = await post(t, { project: t.projectId, action: 'lines-bulk', id, revision: await revOf(id), line_id: lineId, apply: '1', patch: JSON.stringify({ unit_labor_cents: 900, trade_id: other, labor_hours_per_unit: 9 }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.deepEqual(await snap(lineId), { trade: roofer, hours: 2 }, 'bulk edit: trade and hours untouched');

  r = await post(t, { project: t.projectId, action: 'lines-replace', id, revision: await revOf(id), criteria: JSON.stringify({ description: 'Shingles' }), apply: '1', patch: JSON.stringify({ unit_labor_cents: 700, trade_id: other, labor_hours_per_unit: 9 }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.deepEqual(await snap(lineId), { trade: roofer, hours: 2 }, 'replace: trade and hours untouched');

  const target = await start(t, f.job.id, 'Copy target');
  r = await post(t, { project: t.projectId, action: 'lines-import', id: target, revision: await revOf(target), from_id: id });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const copied = Number((await q('SELECT id FROM field_estimate_items WHERE estimate_id=?', [target]))[0].id);
  assert.deepEqual(await snap(copied), { trade: roofer, hours: 2 }, 'copy within the project keeps the trade');

  r = await post(t, { project: t.projectId, action: 'item-save', id, revision: await revOf(id), item: JSON.stringify({ id: lineId, description: 'Shingles', unit: 'SQ', quantity: 10, unit_materials_cents: 500, labor_hours_per_unit: 2, trade_id: other }) });
  assert.equal(r.statusCode, 404, 'a trade of another project is refused on a save');
});
