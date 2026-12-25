// The estimate page drop (button facet-drop): two roof faces add, and a line whose unit does not match is a 409.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-facet-'));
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

const dataOf = (row) => (typeof row.data === 'string' ? JSON.parse(row.data) : row.data);

test('dropping two roof faces on the page adds their squares, and a linear line is refused', async () => {
  const t = await H.tenant('est-facet@example.com');
  const f = await seedRoofr(t);
  const made = await t.must('estimates', { action: 'create', job_id: f.job.id, name: 'Hail claim', kind: 'structure' });
  const id = made.id;
  let revision = made.revision;
  const north = await t.must('estimate', { action: 'area-save', id, revision, area: { kind: 'roof', name: 'North', geometry: { totals: { area_sqft: 1200, eave_ft: 40 } } } });
  revision = north.revision;
  const south = await t.must('estimate', { action: 'area-save', id, revision, area: { kind: 'roof', name: 'South', geometry: { totals: { area_sqft: 800 } } } });
  revision = south.revision;
  assert.equal(north.area.quantities.Squares, 12);
  assert.equal(north.area.quantities.RoofFloor, 1200);
  assert.equal(south.area.quantities.Squares, 8);
  const line = await t.must('estimate', {
    action: 'item-save', id, revision, item: { kind: 'item', description: 'Shingles', unit: 'SQ', quantity_source: 'typed', quantity: null, waste_pct: 10, unit_materials_cents: 100 },
  });
  revision = line.revision;
  const itemId = line.items[0].id;
  const drip = await t.must('estimate', {
    action: 'item-save', id, revision, item: { kind: 'item', description: 'Drip edge', unit: 'LF', quantity_source: 'typed', quantity: 1 },
  });
  revision = drip.revision;
  const dripId = drip.items.find((i) => i.description === 'Drip edge').id;

  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=estimate`);
  assert.match(html, /Drop this face/);
  assert.match(html, /name="action" value="facet-drop"/);

  const first = await t.must('estimate', { action: 'facet-drop', id, revision, item_id: itemId, area_id: north.area.id });
  revision = first.revision;
  assert.equal(first.quantity, 12);
  let row = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=? AND workspace_id=? AND project_id=?', [itemId, t.workspaceId, t.projectId]))[0]);
  assert.equal(row.quantity, 12);
  assert.equal(row.quantity_from_facets, true);
  assert.equal(row.waste_pct, 10);

  const second = await t.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'facet-drop', id, revision, item_id: itemId, area_id: south.area.id, tab: 'estimate' });
  assert.equal(second.statusCode, 302, second.body.slice(0, 300));
  row = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=? AND workspace_id=? AND project_id=?', [itemId, t.workspaceId, t.projectId]))[0]);
  assert.equal(row.quantity, 20);
  assert.equal(row.quantity_from_facets, true);
  assert.deepEqual(row.facet_drops.map((d) => d.area_id), [north.area.id, south.area.id]);

  const page = await t.html(second.headers.location);
  assert.match(page, /Roof face dropped on the line/);

  const again = await t.act('estimate', { action: 'facet-drop', id, revision: revision + 1, item_id: itemId, area_id: north.area.id });
  assert.equal(again.statusCode, 409);
  assert.match(again.body, /already on this line/);
  row = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [itemId]))[0]);
  assert.equal(row.quantity, 20);

  const refused = await t.act('estimate', { action: 'facet-drop', id, revision: revision + 1, item_id: dripId, area_id: north.area.id });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.body, /unit does not match/);
  const dripRow = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [dripId]))[0]);
  assert.equal(dripRow.quantity, 1);
  assert.deepEqual(dripRow.facet_drops || [], []);

  const other = await H.tenant('est-facet-other@example.com');
  const foreign = await other.act('estimate', { action: 'facet-drop', id, revision: revision + 1, item_id: itemId, area_id: south.area.id });
  assert.equal(foreign.statusCode, 404);
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [itemId]))[0]).quantity, 20);
});
