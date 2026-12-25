// Exterior plan: the page, a saved wall, and elevations built from the floor plan (and a typed roof-wall height).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-ext-'));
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
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
function room(id, pts, attrs = {}) {
  return { id, type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: pts.map(() => null), attrs: { kind: 'room', name: 'Room', ceiling_ft: 8, ...attrs } } };
}

async function tenant(email) {
  const t = await H.tenant(email);
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  t.call = async (name, args = {}) => {
    const c = toRestCall(name, { ...args, project: t.projectId });
    assert.ok(!c.local, `${name}: refused locally`);
    const r = await app.inject({ method: c.method, url: c.path, payload: c.body, headers: { authorization: `Bearer ${key}` } });
    return { status: r.statusCode, body: r.body, json: () => JSON.parse(r.body) };
  };
  return t;
}
async function start(t, f) {
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Exterior claim', kind: 'structure' });
  assert.equal(made.status, 200, made.body.slice(0, 300));
  return { id: made.json().result.id, revision: made.json().result.revision };
}

test('the exterior plan page has the plan link, the wall tools and the from-plans button', async () => {
  const t = await H.tenant('ext-page@example.com');
  const f = await seedRoofr(t);
  const made = await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Exterior claim', kind: 'structure' });
  const id = Number((String(made.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=sketch&kind=exterior`);
  for (const n of ['Exterior plan', 'id="sk-from-plans"', 'From floor and roof', 'data-sk-shape="rect"', 'data-sk-mode="door"', 'id="sk-use-foot"', 'kind=exterior']) assert.ok(html.includes(n), `page lacks ${n}`);
  assert.ok(!/id="sk-from-plans"[^>]*onclick/.test(html), 'the replace step is the button, not a native confirm');
  const data = JSON.parse(html.match(/id="sk-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(data.kind, 'exterior');
  const floor = await t.html(`/field/estimate?project=${t.projectId}&id=${id}&tab=sketch&kind=floor`);
  assert.ok(floor.includes('Exterior plan'));
  assert.ok(!floor.includes('id="sk-from-plans"'), 'the floor plan does not carry the exterior button');
});

test('a drawn wall saves as an exterior area, and the floor plan builds the elevations', async () => {
  const t = await tenant('ext-save@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const wall = { id: 'w1', type: 'area', vertices_pt: rect(0, 0, 10, 8), appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'wall', name: 'North', level: 'drawn', openings: [{ seg: 0, kind: 'window', w_ft: 3, h_ft: 4, count: 1 }] } } };
  const saved = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'exterior', data: { markups: [wall], props: { footprint_sf: 100, perimeter_ft: 40 } } });
  assert.equal(saved.status, 200, saved.body.slice(0, 400));
  const area = saved.json().result.areas[0];
  assert.equal(area.kind, 'exterior');
  assert.equal(area.quantities.Exterior, 80);
  assert.equal(area.quantities.ExteriorSubs, 68);
  assert.equal(area.quantities.Footprint, 100);
  assert.equal(area.quantities.BuildingPerimeter, 40);
  const floorDoc = { markups: [room('k', rect(0, 0, 20, 10), { name: 'Kitchen', openings: [{ seg: 0, kind: 'door', w_ft: 3, h_ft: 7, count: 1 }] })] };
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: saved.json().result.revision, kind: 'floor', data: floorDoc });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  const built = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: floor.json().result.revision, replace: true });
  assert.equal(built.status, 200, built.body.slice(0, 400));
  const walls = built.json().result.sketch.data.markups;
  assert.equal(walls.length, 4);
  assert.equal(built.json().result.sketch.data.props.perimeter_ft, 60);
  const ext = built.json().result.areas.filter((a) => a.kind === 'exterior');
  assert.equal(ext.length, 4, 'the wall drawn by hand is removed on replace');
  const door = ext.find((a) => a.quantities.Exterior === 160);
  assert.ok(door, 'the 20 ft wall at 8 ft is 160 SF');
  assert.equal(door.quantities.ExteriorSubs, 139);
  assert.equal(ext.filter((a) => a.quantities.BuildingPerimeter === 60).length, 1);
  const again = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: built.json().result.revision });
  assert.equal(again.status, 409);
  assert.match(again.json().flash || again.body, /replace/i);
  const other = await tenant('ext-other@example.com');
  const denied = await other.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: built.json().result.revision, replace: true });
  assert.equal(denied.status, 404);
  const empty = await start(t, f);
  const none = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: empty.id, revision: empty.revision });
  assert.equal(none.status, 400);
  assert.match(none.json().flash || none.body, /floor plan/i);
});

test('a line on an exterior wall keeps its quantity when the plan is replaced', async () => {
  const t = await tenant('ext-keep@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const floorDoc = { markups: [room('k', rect(0, 0, 20, 10), { name: 'Kitchen', openings: [{ seg: 0, kind: 'door', w_ft: 3, h_ft: 7, count: 1 }] })] };
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: floorDoc });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  const built = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: floor.json().result.revision });
  assert.equal(built.status, 200, built.body.slice(0, 400));
  const door = built.json().result.areas.find((a) => a.kind === 'exterior' && a.quantities.Exterior === 160);
  assert.ok(door, 'the 20 ft wall at 8 ft is 160 SF');
  const line = await t.call('field_estimate_items_save', { confirm: true, id: e.id, revision: built.json().result.revision, items: [{ area_id: door.id, description: 'Siding', unit: 'SF', quantity_source: 'Exterior', unit_labor_cents: 100 }] });
  assert.equal(line.status, 200, line.body.slice(0, 300));
  const readQty = async () => (await t.call('field_estimate', { id: e.id })).json().extra.items.find((l) => l.description === 'Siding').quantity;
  assert.equal(await readQty(), 160);
  const again = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: line.json().result.revision, replace: true });
  assert.equal(again.status, 200, again.body.slice(0, 400));
  const same = again.json().result.areas.find((a) => a.id === door.id);
  assert.ok(same, 'the wall keeps its area id');
  assert.equal(same.quantities.Exterior, 160);
  assert.equal(await readQty(), 160, 'the line still prices the same wall');
});

test('replacing the exterior plan leaves an exterior area that is not on that plan', async () => {
  const t = await tenant('ext-scope@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: { markups: [room('k', rect(0, 0, 10, 10), { name: 'Kitchen' })] } });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  const built = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: floor.json().result.revision });
  assert.equal(built.status, 200, built.body.slice(0, 400));
  const other = await t.call('field_estimate_area_save', { confirm: true, id: e.id, revision: built.json().result.revision, area: { kind: 'exterior', name: 'Other plan wall', geometry: { shape_id: 'other-plan', wall_area_sf: 40, openings: [] } } });
  assert.equal(other.status, 200, other.body.slice(0, 400));
  const otherId = other.json().result.area.id;
  assert.equal(other.json().result.area.quantities.Exterior, 40);
  const line = await t.call('field_estimate_items_save', { confirm: true, id: e.id, revision: other.json().result.revision, items: [{ area_id: otherId, description: 'Other siding', unit: 'SF', quantity_source: 'Exterior', unit_labor_cents: 100 }] });
  assert.equal(line.status, 200, line.body.slice(0, 300));
  const again = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: line.json().result.revision, replace: true });
  assert.equal(again.status, 200, again.body.slice(0, 400));
  const read = await t.call('field_estimate', { id: e.id });
  const kept = read.json().extra.areas.find((a) => a.id === otherId);
  assert.ok(kept, 'an area that was not on this plan stays');
  assert.equal(kept.quantities.Exterior, 40);
  const qty = read.json().extra.items.find((l) => l.description === 'Other siding').quantity;
  assert.equal(qty, 40);
});

test('two floor plans need a plan id, and replacing one exterior plan leaves the other', async () => {
  const t = await tenant('ext-two@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: { markups: [room('k', rect(0, 0, 20, 10), { name: 'Kitchen', openings: [{ seg: 0, kind: 'door', w_ft: 3, h_ft: 7, count: 1 }] })] } });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  const idx = await q("SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'field_estimate_sketches' AND INDEX_NAME = 'uq_field_estimate_sketch'");
  const had = Number(Object.values(idx[0])[0]) > 0;
  if (had) await q('ALTER TABLE field_estimate_sketches DROP INDEX uq_field_estimate_sketch');
  try {
    const first = await q('SELECT id FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=?', [e.id, 'floor', t.workspaceId]);
    const floorA = Number(first[0].id);
    const den = { markups: [room('d', rect(0, 0, 10, 10), { name: 'Den', ceiling_ft: 9 })], units: 'ftin', grid_ft: 0.5 };
    await q('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, data, revision) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, e.id, 'floor', JSON.stringify(den), 1]);
    const ambiguous = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: floor.json().result.revision });
    assert.equal(ambiguous.status, 400, ambiguous.body.slice(0, 400));
    assert.match(ambiguous.json().flash || ambiguous.body, /floor plan/);
    assert.match(ambiguous.json().flash || ambiguous.body, /plan_id/);
    const built = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: floor.json().result.revision, floor_plan_id: floorA });
    assert.equal(built.status, 200, built.body.slice(0, 400));
    assert.ok(built.json().result.areas.some((a) => a.quantities.Exterior === 160), 'the chosen floor plan is the 20 ft kitchen');
    const planA = built.json().result.sketch.id;
    const otherArea = await t.call('field_estimate_area_save', { confirm: true, id: e.id, revision: built.json().result.revision, area: { kind: 'exterior', name: 'Second plan wall', geometry: { shape_id: 'second-plan', wall_area_sf: 25, openings: [] } } });
    assert.equal(otherArea.status, 200, otherArea.body.slice(0, 300));
    const otherId = otherArea.json().result.area.id;
    const secondDoc = { markups: [{ id: 'second-plan', type: 'area', vertices_pt: [[0, 0], [5, 0], [5, 5], [0, 5]], appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'wall', name: 'Second', area_id: otherId } } }], units: 'ftin', grid_ft: 0.5 };
    await q('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, data, revision) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, e.id, 'exterior', JSON.stringify(secondDoc), 1]);
    const replaced = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: otherArea.json().result.revision, floor_plan_id: floorA, plan_id: planA, replace: true });
    assert.equal(replaced.status, 200, replaced.body.slice(0, 400));
    const read = await t.call('field_estimate', { id: e.id });
    const kept = read.json().extra.areas.find((a) => a.id === otherId);
    assert.ok(kept, 'the other exterior plan keeps its area');
    assert.equal(kept.quantities.Exterior, 25);
  } finally {
    await q('DELETE FROM field_estimate_sketches');
    if (had) await q('ALTER TABLE field_estimate_sketches ADD UNIQUE KEY uq_field_estimate_sketch (estimate_id, kind)');
  }
});

test('a viewer, a read-only key, and a locked estimate cannot build the exterior plan', async () => {
  const t = await tenant('ext-guard@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const floor = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: { markups: [room('k', rect(0, 0, 10, 10), { name: 'Kitchen' })] } });
  assert.equal(floor.status, 200, floor.body.slice(0, 300));
  const rev = floor.json().result.revision;
  const viewer = await H.login(t, 'ext-viewer@example.com', 'Vic Viewer', 'viewer');
  const asViewer = await viewer.act('estimate', { action: 'exterior-from-plans', id: e.id, revision: rev, project: t.projectId });
  assert.equal(asViewer.statusCode, 403, asViewer.body.slice(0, 300));
  assert.equal(asViewer.json().error, 'permission_denied');
  const mint = await t.b.post('/settings/api-keys', { name: 'look', scopes: ['read'], expires_days: '90' });
  const readKey = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(readKey, 'read-only key shown once');
  const ro = toRestCall('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: rev, project: t.projectId });
  const denied = await app.inject({ method: ro.method, url: ro.path, payload: ro.body, headers: { authorization: `Bearer ${readKey}` } });
  assert.equal(denied.statusCode, 403, denied.body.slice(0, 300));
  assert.equal(JSON.parse(denied.body).error, 'permission_denied');
  const locked = await t.call('field_estimate_lock', { confirm: true, id: e.id, revision: rev });
  assert.equal(locked.status, 200, locked.body);
  const refused = await t.call('field_estimate_exterior_from_plans', { confirm: true, id: e.id, revision: locked.json().result.revision });
  assert.equal(refused.status, 409, refused.body.slice(0, 300));
  assert.match(refused.json().flash || refused.body, /locked/i);
});
