// Pick a catalog price onto an estimate line (migration 420). Empty stays empty. The copy does not follow a later catalog edit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-picker-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const team = await import('../src/field/team.js');
const catalog = await import('../src/field/catalog.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const has = (html, ...needles) => { for (const n of needles) assert.ok(String(html).includes(n), `page lacks ${JSON.stringify(n)}`); };
const dataOf = (row) => (typeof row.data === 'string' ? JSON.parse(row.data) : row.data);
const estimateIdFrom = (res) => Number((String(res.headers?.location || '').match(/[?&]id=(\d+)/) || [])[1]);

async function estimateOf(t) {
  const f = await seedRoofr(t);
  const started = await t.b.post(`/field/estimates?project=${t.projectId}`, { action: 'create', job_id: f.job.id, name: 'Claim', kind: 'structure' });
  assert.equal(started.statusCode, 302, started.body.slice(0, 300));
  const id = estimateIdFrom(started);
  const rev = async () => (await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision;
  return { id, rev, job: f.job };
}

test('field_estimate_item_from_catalog and field_catalog_favourite refuse without confirm', () => {
  assert.ok(toRestCall('field_estimate_item_from_catalog', { id: 1, revision: 1, catalog_id: 2 }).local?.isError);
  assert.ok(toRestCall('field_catalog_favourite', { catalog_id: 2, favourite: true }).local?.isError);
  const pick = toRestCall('field_estimate_item_from_catalog', { confirm: true, id: 3, revision: 1, catalog_id: 4, price_id: 9 });
  assert.equal(pick.body.action, 'item-from-catalog');
  assert.equal(pick.body.params.catalog_id, 4);
  assert.equal(pick.body.params.price_id, 9);
  const star = toRestCall('field_catalog_favourite', { confirm: true, catalog_id: 4, favourite: true });
  assert.equal(star.body.action, 'catalog-favourite');
  assert.equal(star.body.params.favourite, '1');
  const cleared = toRestCall('field_catalog_favourite', { confirm: true, catalog_id: 4, favourite: false });
  assert.equal(cleared.body.action, 'catalog-favourite');
  assert.ok(!cleared.body.params.favourite, 'clearing a favourite does not send a mark');
});

test('an empty price stays empty through pick and a later line save, and a catalog edit does not move the line', async () => {
  const t = await H.tenant('picker-empty@example.com');
  const made = await t.must('catalog', { action: 'create', name: 'Cap', type: 'material', measure_key: 'ridge_ft', coverage: '1', unit: 'lf', cost: '3.10', category: 'Roofing / Caps', item_code: 'CAP-1', long_description: 'ridge cap' });
  assert.equal(made.cost_cents, 310);
  assert.equal(made.unit_materials_cents, null);
  assert.equal(made.unit_price_text, 'no price yet');
  const priced = await t.must('catalog', { action: 'price-save', catalog_id: made.id, revision: made.revision, default_action: 'replace', grade: '1', estimate_unit: 'LF', quantity_source: 'Ridge', unit_labor: '0', unit_market: '2.50' });
  assert.equal(priced.unit_labor_cents, 0);
  assert.equal(priced.unit_materials_cents, null);
  assert.equal(priced.unit_market_cents, 250);
  const child = await t.must('catalog', { action: 'price-save', catalog_id: made.id, revision: priced.revision, as_child: '1', default_action: 'remove', grade: '2', unit_labor: '4.00' });
  assert.equal(child.prices.length, 1);
  const est = await estimateOf(t);
  const qtyBefore = catalog.qtyFor(priced, { ridge_ft: 40 });
  const picked = await t.must('estimate', { action: 'item-from-catalog', id: est.id, revision: await est.rev(), catalog_id: made.id });
  const line = picked.items[0];
  assert.equal(line.catalog_id, made.id);
  assert.equal(line.unit_materials_cents, null);
  assert.equal(line.orig_unit_materials_cents, null);
  assert.equal(line.unit_labor_cents, 0);
  assert.equal(line.orig_unit_labor_cents, 0);
  assert.equal(line.unit_equipment_cents, null);
  assert.equal(line.unit_market_cents, 250);
  assert.equal(line.category, 'Roofing / Caps');
  assert.equal(line.description, 'Cap');
  assert.equal(line.quantity, 0);
  assert.equal(picked.totals.subtotal_cents, 0);
  const stored = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=? AND workspace_id=? AND project_id=?', [line.id, t.workspaceId, t.projectId]))[0]);
  assert.equal(stored.unit_materials_cents, null);
  assert.equal(stored.orig_unit_equipment_cents, null);

  const saved = await t.must('estimate', { action: 'item-save', id: est.id, revision: await est.rev(), item: JSON.stringify({ id: line.id, description: 'Cap', note: 'kept' }) });
  const again = saved.items[0];
  assert.equal(again.unit_materials_cents, null);
  assert.equal(again.unit_labor_cents, 0);
  assert.equal(again.unit_market_cents, 250);
  assert.equal(again.catalog_id, made.id);
  assert.equal(again.note, 'kept');

  const edited = await t.must('catalog', { action: 'price-save', catalog_id: made.id, revision: child.revision, unit_materials: '9.00' });
  assert.equal(edited.unit_materials_cents, 900);
  const still = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [line.id]))[0]);
  assert.equal(still.unit_materials_cents, null, 'a catalog edit does not change the line');
  assert.equal(still.unit_market_cents, 250);
  const after = await catalog.readCatalogItem(t.scope, made.id);
  assert.equal(after.cost_cents, 310);
  assert.equal(catalog.qtyFor(after, { ridge_ft: 40 }), qtyBefore);

  const childPick = await t.must('estimate', { action: 'item-from-catalog', id: est.id, revision: await est.rev(), catalog_id: made.id, price_id: child.prices[0].id });
  const removed = childPick.items[0];
  assert.equal(removed.catalog_price_id, child.prices[0].id);
  assert.equal(removed.action, 'remove');
  assert.equal(removed.grade, '2');
  assert.equal(removed.unit_labor_cents, 400);
  assert.equal(removed.unit_materials_cents, null);
  assert.equal(removed.catalog_id, made.id);

  const { catalogCsv } = await import('../src/field/settings-core.js');
  const csv = catalogCsv(await catalog.listCatalog(t.scope, { active: 'all' }));
  assert.match(csv, /Cap/);
  assert.doesNotMatch(csv, /favourite/);
  const round = await catalog.importCatalogCsv(t.scope, { text: csv, apply: false });
  assert.equal(round.rows.find((r) => r.name === 'Cap').disposition, 'same');

  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${est.id}&pick_q=ridge`);
  has(html, 'id="item-picker"', 'Cap', 'no price yet', 'Roofing / Caps', '>Pick<');
  const $ = load(html);
  const picker = $('#item-picker');
  assert.equal(picker.length, 1, 'one catalog item picker is rendered');
  assert.doesNotMatch($.html(picker), /Cotality|Symbility|Xactimate/);
  // The later XML compatibility preview has its own honest limitation notice.
  const warning = $('#est-xml-limit');
  assert.equal(warning.length, 1, 'the XML preview retains its compatibility warning');
  assert.equal(warning.closest('#item-picker').length, 0, 'the compatibility warning is outside the catalog picker');
  assert.match(warning.text(), /rejected a test import/);
  assert.match(warning.text(), /not ready for import/);
  assert.match(warning.text(), /does not carry the sketch drawing/);
  assert.match(warning.text(), /not Xactimate ESX or Cotality FML files/);
  const page = await t.read('estimate', `&id=${est.id}&pick_category=${encodeURIComponent('Roofing / Caps')}&pick_action=remove&pick_grade=2`);
  assert.equal(page.extra.picker.rows.length, 1);
  assert.equal(page.extra.picker.rows[0].action, 'remove');
  assert.equal(page.extra.picker.tree.some((n) => n.name === 'Roofing'), true);
});

test('a viewer and a low-scope key are refused, and another workspace or project cannot pick the row', async () => {
  const t = await H.tenant('picker-scope@example.com');
  const made = await t.must('catalog', { action: 'create', name: 'Vent', type: 'material', measure_key: 'each', coverage: '1', unit: 'each', cost: '' });
  const est = await estimateOf(t);
  const starred = await t.must('estimate', { action: 'catalog-favourite', id: est.id, revision: await est.rev(), catalog_id: made.id, favourite: '1' });
  assert.equal(starred.favourite, 1);
  const favs = await t.read('estimate', `&id=${est.id}&pick_fav=1`);
  assert.ok(favs.extra.picker.rows.some((r) => r.name === 'Vent' && r.favourite === 1));

  const viewer = await H.withRole(t, 'picker-viewer@example.com', ['jobs.view'], 'Val Viewer');
  const denied = await viewer.b.post(`/field/estimate?format=json&project=${t.projectId}`, { action: 'item-from-catalog', id: est.id, revision: await est.rev(), catalog_id: made.id });
  assert.equal(denied.statusCode, 403, denied.body.slice(0, 300));
  const deniedStar = await viewer.b.post(`/field/estimate?format=json&project=${t.projectId}`, { action: 'catalog-favourite', catalog_id: made.id, favourite: '' });
  assert.equal(deniedStar.statusCode, 403);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=?', [est.id]))[0].n), 0);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_catalog_favourites WHERE catalog_id=? AND user_id=?', [made.id, t.userId]))[0].n), 1);

  const readKey = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read', scopes: ['read'] })).raw;
  const low = await app.inject({ method: 'POST', url: '/api/v1/tools/field/estimate', headers: { authorization: `Bearer ${readKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'item-from-catalog', params: { id: est.id, revision: await est.rev(), catalog_id: made.id } } });
  assert.equal(low.statusCode, 403, low.body.slice(0, 300));
  const viewerKey = (await createKey({ workspaceId: t.workspaceId, userId: viewer.userId, name: 'viewer-write', scopes: ['read', 'write'] })).raw;
  const viewerWrite = await app.inject({ method: 'POST', url: '/api/v1/tools/field/estimate', headers: { authorization: `Bearer ${viewerKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'item-from-catalog', params: { id: est.id, revision: await est.rev(), catalog_id: made.id } } });
  assert.equal(viewerWrite.statusCode, 403, viewerWrite.body.slice(0, 300));

  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other', `other-pick-${Date.now()}.example`]);
  const other = { ...H.client(t.userId, t.workspaceId, p2.insertId), workspaceId: t.workspaceId, userId: t.userId, projectId: p2.insertId };
  const otherJob = await seedRoofr(other);
  const otherStarted = await other.b.post(`/field/estimates?project=${p2.insertId}`, { action: 'create', job_id: otherJob.job.id, name: 'Other', kind: 'structure' });
  const otherId = estimateIdFrom(otherStarted);
  const otherRev = (await q('SELECT revision FROM field_estimates WHERE id=?', [otherId]))[0].revision;
  const cross = await other.act('estimate', { action: 'item-from-catalog', id: otherId, revision: otherRev, catalog_id: made.id });
  assert.equal(cross.statusCode, 404);
  const otherList = await other.read('estimate', `&id=${otherId}&pick_q=Vent`);
  assert.equal(otherList.extra.picker.rows.some((r) => r.name === 'Vent'), false);
  const steal = await other.act('estimate', { action: 'item-from-catalog', id: est.id, revision: 1, catalog_id: made.id });
  assert.equal(steal.statusCode, 404);

  const stranger = await H.tenant('picker-stranger@example.com');
  const stolen = await stranger.act('estimate', { action: 'item-from-catalog', id: est.id, revision: 1, catalog_id: made.id });
  assert.equal(stolen.statusCode, 404);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_estimate_items WHERE catalog_id=?', [made.id]))[0].n), 0);
  const strangerStar = await stranger.act('estimate', { action: 'catalog-favourite', catalog_id: made.id, favourite: '' });
  assert.equal(strangerStar.statusCode, 404);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_catalog_favourites WHERE catalog_id=? AND user_id=?', [made.id, t.userId]))[0].n), 1);
});

test('catalog-favourite answers with the flag only: a role with money.edit and no money.view gets no catalog price', async () => {
  const t = await H.tenant('picker-fav-money@example.com');
  // Distinct cents canaries must not coincide with generated catalog IDs (e.g. 567).
  const made = await t.must('catalog', { action: 'create', name: 'Boot', type: 'material', measure_key: 'each', coverage: '1', unit: 'each', cost: '4.20', supplier: 'Acme Supply', sku: 'BT-1' });
  const priced = await t.must('catalog', { action: 'price-save', catalog_id: made.id, revision: made.revision, default_action: 'replace', grade: '1', unit_materials: '912.34' });
  await t.must('catalog', { action: 'price-save', catalog_id: made.id, revision: priced.revision, as_child: '1', default_action: 'remove', grade: '2', unit_labor: '805.67' });
  const est = await estimateOf(t);
  const editor = await H.withRole(t, 'picker-fav-editor@example.com', ['jobs.view', 'money.edit'], 'Ed Editor');
  const noLeak = (body) => { assert.doesNotMatch(body, /\$|912\.34|805\.67|91234|80567|unit_price_text":"|Acme Supply|BT-1/, body.slice(0, 600)); };

  const bare = await editor.act('estimate', { action: 'catalog-favourite', catalog_id: made.id, favourite: '1' });
  assert.equal(bare.statusCode, 200, bare.body.slice(0, 300));
  noLeak(bare.body);
  assert.deepEqual(bare.json().result, { id: made.id, catalog_id: made.id, favourite: 1 });
  const withId = await editor.act('estimate', { action: 'catalog-favourite', id: est.id, revision: await est.rev(), catalog_id: made.id, favourite: '' });
  assert.equal(withId.statusCode, 200, withId.body.slice(0, 300));
  noLeak(withId.body);
  assert.equal(withId.json().result.favourite, null);
  const editorKey = (await createKey({ workspaceId: t.workspaceId, userId: editor.userId, name: 'editor-write', scopes: ['read', 'write'] })).raw;
  const api = await app.inject({ method: 'POST', url: '/api/v1/tools/field/estimate', headers: { authorization: `Bearer ${editorKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'catalog-favourite', params: { catalog_id: made.id, favourite: '1' } } });
  assert.equal(api.statusCode, 200, api.body.slice(0, 300));
  noLeak(api.body);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_catalog_favourites WHERE catalog_id=? AND user_id=?', [made.id, editor.userId]))[0].n), 1);

  const { scrubWriteMoney } = await import('../src/tools/field-estimating.js');
  const { scrubFieldMoney } = await import('../src/field/money-scrub.js');
  const full = await catalog.readCatalogItem(t.scope, made.id);
  assert.match(JSON.stringify(full), /\$912\.34/, 'the owner read still carries the price text');
  const scrubbed = JSON.stringify(scrubWriteMoney(full));
  assert.doesNotMatch(scrubbed, /\$|unit_price_text|_cents/, scrubbed.slice(0, 600));
  const net = scrubFieldMoney({ result: structuredClone(full) }, { moneyView: false });
  assert.equal(net.result.unit_price_text, null);
  assert.equal(net.result.prices[0].unit_price_text, null);
});

test('a favourite belongs to the user who marked it, not to the whole project', async () => {
  const t = await H.tenant('picker-fav-user@example.com');
  const made = await t.must('catalog', { action: 'create', name: 'Starred cap', type: 'material', measure_key: 'ridge_ft', coverage: '1', unit: 'lf' });
  const est = await estimateOf(t);
  await t.must('estimate', { action: 'catalog-favourite', id: est.id, revision: await est.rev(), catalog_id: made.id, favourite: '1' });
  const mine = await t.read('estimate', `&id=${est.id}&pick_fav=1`);
  assert.ok(mine.extra.picker.rows.some((r) => r.name === 'Starred cap' && r.favourite === 1));
  const other = await H.withRole(t, 'picker-fav-other@example.com', ['jobs.view', 'money.edit', 'money.view'], 'Other Editor');
  const theirs = await other.read('estimate', `&id=${est.id}&pick_fav=1`);
  assert.equal((theirs.extra.picker.rows || []).some((r) => r.name === 'Starred cap' && r.favourite === 1), false);
  await other.must('estimate', { action: 'catalog-favourite', id: est.id, revision: await est.rev(), catalog_id: made.id, favourite: '1' });
  const after = await other.read('estimate', `&id=${est.id}&pick_fav=1`);
  assert.ok(after.extra.picker.rows.some((r) => r.name === 'Starred cap' && r.favourite === 1));
  await t.must('estimate', { action: 'catalog-favourite', catalog_id: made.id, favourite: '' });
  const cleared = await t.read('estimate', `&id=${est.id}&pick_fav=1`);
  assert.equal((cleared.extra.picker.rows || []).some((r) => r.name === 'Starred cap'), false);
  const still = await other.read('estimate', `&id=${est.id}&pick_fav=1`);
  assert.ok(still.extra.picker.rows.some((r) => r.name === 'Starred cap' && r.favourite === 1));
});
