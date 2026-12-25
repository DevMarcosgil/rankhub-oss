// Replace with: swap the catalog item or grade and keep quantity, area and coverage. A locked part stays locked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-replace-'));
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
const { createKey } = await import('../src/api/keys.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const dataOf = (row) => (typeof row.data === 'string' ? JSON.parse(row.data) : row.data);
const estimateIdFrom = (res) => Number((String(res.headers?.location || '').match(/[?&]id=(\d+)/) || [])[1]);

async function estimateOf(t) {
  const f = await seedRoofr(t);
  const started = await t.b.post(`/field/estimates?project=${t.projectId}`, { action: 'create', job_id: f.job.id, name: 'Claim', kind: 'structure' });
  assert.equal(started.statusCode, 302, started.body.slice(0, 300));
  const id = estimateIdFrom(started);
  const area = await t.must('estimate', { action: 'area-save', id, revision: 1, area: JSON.stringify({ kind: 'room', name: 'Kitchen', geometry: { length_ft: 10, width_ft: 12, height_ft: 8 } }) });
  const rev = async () => (await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision;
  return { id, rev, areaId: area.areas ? area.areas.find((a) => a.name === 'Kitchen')?.id : (await q('SELECT id FROM field_estimate_areas WHERE estimate_id=? AND name=?', [id, 'Kitchen']))[0].id };
}

test('field_estimate_item_replace_with refuses without confirm and names the page button', () => {
  assert.ok(toRestCall('field_estimate_item_replace_with', { id: 1, revision: 1, item_id: 2, catalog_id: 3 }).local?.isError);
  const call = toRestCall('field_estimate_item_replace_with', { confirm: true, id: 1, revision: 2, item_id: 8, catalog_id: 4, price_id: 9 });
  assert.equal(call.body.action, 'item-replace-with');
  assert.equal(call.body.params.item_id, 8);
  assert.equal(call.body.params.catalog_id, 4);
  assert.equal(call.body.params.price_id, 9);
});

test('replace with keeps quantity, area and coverage, leaves a locked part, and keeps an empty price empty', async () => {
  const t = await H.tenant('replace-keep@example.com');
  const cap = await t.must('catalog', { action: 'create', name: 'Cap', type: 'material', measure_key: 'ridge_ft', coverage: '1', unit: 'lf', cost: '1.00', category: 'Roofing', item_code: 'CAP' });
  await t.must('catalog', { action: 'price-save', catalog_id: cap.id, revision: cap.revision, default_action: 'replace', grade: '1', estimate_unit: 'LF', unit_materials: '8.00', unit_labor: '' });
  const vent = await t.must('catalog', { action: 'create', name: 'Vent', type: 'material', measure_key: 'each', coverage: '1', unit: 'each', cost: '2.00', category: 'Roofing', item_code: 'VNT' });
  const ventPriced = await t.must('catalog', { action: 'price-save', catalog_id: vent.id, revision: vent.revision, default_action: 'install', grade: '3', estimate_unit: 'EA', unit_materials: '', unit_labor: '5.00' });
  assert.equal(ventPriced.unit_materials_cents, null);
  assert.equal(ventPriced.unit_labor_cents, 500);
  const est = await estimateOf(t);
  const made = await t.must('estimate', { action: 'item-save', id: est.id, revision: await est.rev(), item: JSON.stringify({ description: 'Old cap', area_id: est.areaId, quantity: 12, quantity_source: 'typed', coverage_key: 'A', unit: 'LF', unit_materials_cents: 100, unit_labor_cents: 40, price_lock: { materials: true, labor: false, equipment: false, market: false } }) });
  const line = made.items[0];
  assert.equal(line.quantity, 12);
  const replaced = await t.must('estimate', { action: 'item-replace-with', id: est.id, revision: await est.rev(), item_id: line.id, catalog_id: vent.id });
  const next = replaced.items[0];
  assert.equal(next.description, 'Vent');
  assert.equal(next.action, 'install');
  assert.equal(next.grade, '3');
  assert.equal(next.catalog_id, vent.id);
  assert.equal(next.quantity, 12);
  assert.equal(next.quantity_source, 'typed');
  assert.equal(next.coverage_key, 'A');
  assert.equal(next.area_id, est.areaId);
  assert.equal(next.unit_materials_cents, 100, 'the locked materials part stays');
  assert.equal(next.unit_labor_cents, 500);
  assert.equal(next.unit_equipment_cents, null);
  assert.equal(next.orig_unit_equipment_cents, null);
  assert.equal(next.price_lock.materials, true);
  const row = (await q('SELECT area_id, data FROM field_estimate_items WHERE id=? AND workspace_id=? AND project_id=?', [line.id, t.workspaceId, t.projectId]))[0];
  assert.equal(Number(row.area_id), est.areaId);
  assert.equal(dataOf(row).quantity, 12);

  await t.must('catalog', { action: 'price-save', catalog_id: vent.id, revision: ventPriced.revision, unit_labor: '9.00' });
  const still = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [line.id]))[0]);
  assert.equal(still.unit_labor_cents, 500, 'a later catalog edit does not change the replaced line');

  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${est.id}&replace_item=${line.id}`);
  assert.ok(html.includes('Replace with'));
  assert.ok(html.includes('id="replace-with"'));
  assert.doesNotMatch(html, /related item/i);

  const viewer = await H.withRole(t, 'replace-viewer@example.com', ['jobs.view'], 'Val Viewer');
  const denied = await viewer.b.post(`/field/estimate?format=json&project=${t.projectId}`, { action: 'item-replace-with', id: est.id, revision: await est.rev(), item_id: line.id, catalog_id: cap.id });
  assert.equal(denied.statusCode, 403, denied.body.slice(0, 300));
  const readKey = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read', scopes: ['read'] })).raw;
  const low = await app.inject({ method: 'POST', url: '/api/v1/tools/field/estimate', headers: { authorization: `Bearer ${readKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'item-replace-with', params: { id: est.id, revision: await est.rev(), item_id: line.id, catalog_id: cap.id } } });
  assert.equal(low.statusCode, 403, low.body.slice(0, 300));
  const viewerKey = (await createKey({ workspaceId: t.workspaceId, userId: viewer.userId, name: 'viewer-write', scopes: ['read', 'write'] })).raw;
  const viewerWrite = await app.inject({ method: 'POST', url: '/api/v1/tools/field/estimate', headers: { authorization: `Bearer ${viewerKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'item-replace-with', params: { id: est.id, revision: await est.rev(), item_id: line.id, catalog_id: cap.id } } });
  assert.equal(viewerWrite.statusCode, 403, viewerWrite.body.slice(0, 200));

  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other', `other-rep-${Date.now()}.example`]);
  const other = { ...H.client(t.userId, t.workspaceId, p2.insertId), workspaceId: t.workspaceId, userId: t.userId, projectId: p2.insertId };
  const cross = await other.act('estimate', { action: 'item-replace-with', id: est.id, revision: 1, item_id: line.id, catalog_id: vent.id });
  assert.equal(cross.statusCode, 404);
  const stranger = await H.tenant('replace-stranger@example.com');
  const stolen = await stranger.act('estimate', { action: 'item-replace-with', id: est.id, revision: 1, item_id: line.id, catalog_id: vent.id });
  assert.equal(stolen.statusCode, 404);
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [line.id]))[0]).description, 'Vent');
});

test('replace with takes the minimum charge and debris from the new row: an empty one does not keep the old item\'s', async () => {
  const t = await H.tenant('replace-min@example.com');
  const flat = await t.must('catalog', { action: 'create', name: 'Flashing', type: 'material', measure_key: 'each', coverage: '1', unit: 'each', cost: '1.00', category: 'Roofing', item_code: 'FLS' });
  await t.must('catalog', { action: 'price-save', catalog_id: flat.id, revision: flat.revision, default_action: 'replace', grade: '1', estimate_unit: 'EA', unit_labor: '1.00', min_charge_group: 'Sheet metal', min_charge: '150.00', debris_volume: '2' });
  const boot = await t.must('catalog', { action: 'create', name: 'Boot', type: 'material', measure_key: 'each', coverage: '1', unit: 'each', cost: '1.00', category: 'Roofing', item_code: 'BOT' });
  const bootPriced = await t.must('catalog', { action: 'price-save', catalog_id: boot.id, revision: boot.revision, default_action: 'replace', grade: '1', estimate_unit: 'EA', unit_labor: '2.00', min_charge_group: 'Plumbing', min_charge: '' });
  assert.equal(bootPriced.min_charge_cents, null);
  assert.equal(bootPriced.min_charge_group, 'Plumbing');
  const est = await estimateOf(t);
  const picked = await t.must('estimate', { action: 'item-from-catalog', id: est.id, revision: await est.rev(), catalog_id: flat.id });
  const line = picked.items[0];
  const before = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [line.id]))[0]);
  assert.equal(before.min_charge_cents, 15000);
  assert.equal(before.debris_qty, 2);

  const replaced = await t.must('estimate', { action: 'item-replace-with', id: est.id, revision: await est.rev(), item_id: line.id, catalog_id: boot.id });
  const stored = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [line.id]))[0]);
  assert.equal(stored.min_charge_group, 'Plumbing');
  assert.equal(stored.min_charge_cents, 0, 'the replaced item\'s $150 minimum is not kept');
  assert.equal(stored.debris_qty, null);
  assert.equal(JSON.stringify(replaced).includes('Minimum charge adjustment'), false, JSON.stringify(replaced).slice(0, 300));

  const fresh = await t.must('estimate', { action: 'item-from-catalog', id: est.id, revision: await est.rev(), catalog_id: boot.id });
  const freshRow = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [fresh.items[0].id]))[0]);
  assert.equal(freshRow.min_charge_cents, stored.min_charge_cents, 'pick and replace agree for the same row');
  assert.equal(freshRow.debris_qty, stored.debris_qty);
});
