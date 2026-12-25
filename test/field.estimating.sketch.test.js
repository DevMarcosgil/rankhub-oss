// Estimate sketch save (PR A): sketch-save upserts one area per closed room or roof face with the quantities the drawing gives, a stale
// revision is 409, sketch-delete removes the document and leaves the areas, and a roof area with a measure keeps the measure's numbers
// until geometry.quantities_from says sketch. Each call goes through the named MCP tool and its REST route with a real API key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-sketch-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';
import { jsonOf } from '../src/field/measure.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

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
  const made = await t.call('field_estimate_create', { confirm: true, job_id: f.job.id, name: 'Sketch claim', kind: 'structure' });
  assert.equal(made.status, 200, made.body);
  return { id: made.json().result.id, revision: made.json().result.revision };
}
const roomShape = (id, over = {}, pts = [[0, 0], [12, 0], [12, 10], [0, 10]]) => ({
  id, type: 'area', vertices_pt: pts,
  appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Kitchen', ceiling_ft: 8, openings: [{ id: 'o1', seg: 0, kind: 'door', w_ft: 3, h_ft: 7, count: 1 }, { id: 'o2', seg: 1, kind: 'window', w_ft: 3, h_ft: 4, count: 1 }], ...over },
  },
});
const face = (id, pts, tags, attrs = {}) => ({ id, type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: tags, attrs: { kind: 'roof_face', pitch: 6, ...attrs } } });
const GABLE = () => [
  face('north', [[0, 0], [40, 0], [40, 15], [0, 15]], ['eave', 'rake', 'ridge', 'rake']),
  face('south', [[0, 15], [40, 15], [40, 30], [0, 30]], ['ridge', 'rake', 'eave', 'rake']),
];
const areaRows = (id) => q('SELECT * FROM field_estimate_areas WHERE estimate_id=? ORDER BY id', [id]);

test('sketch-save: a drawn room becomes an area with the quantities the drawing gives; saving again updates it; a stale revision is 409', async () => {
  const t = await tenant('sketch-room@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  let revision = e.revision;

  const saved = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'floor', data: { markups: [roomShape('r1')], units: 'ftin', grid_ft: 0.5 } });
  assert.equal(saved.status, 200, saved.body);
  const out = saved.json().result;
  assert.equal(out.areas.length, 1);
  const kitchen = out.areas[0];
  assert.equal(kitchen.name, 'Kitchen');
  for (const [k, v] of Object.entries({ Floor: 120, Walls: 352, WallsSubs: 319, Doors: 21, Windows: 12, Volume: 960, InsideCorners: 4 })) assert.equal(kitchen.quantities[k], v, k);
  assert.equal(out.revision, revision + 1, 'the estimate revision moves once');
  assert.equal(out.sketch.revision, 1);
  assert.equal(out.sketch.data.markups[0].appearance.attrs.area_id, kitchen.id, 'the area id is written back into the shape');
  revision = out.revision;

  const rows = await areaRows(e.id);
  assert.equal(rows.length, 1);
  const geo = jsonOf(rows[0].geometry, {});
  assert.equal(geo.shape_id, 'r1'); assert.equal(geo.quantities_from, 'sketch'); assert.equal(geo.floor_sf, 120); assert.equal(rows[0].kind, 'room');
  assert.equal(jsonOf(rows[0].quantities, {}).WallsSubs, 319);
  const stored = await one('SELECT * FROM field_estimate_sketches WHERE estimate_id=? AND kind=?', [e.id, 'floor']);
  assert.equal(Number(stored.revision), 1);

  // The total includes the area: a line on WallsSubs prices from the drawing.
  const line = await t.call('field_estimate_items_save', { confirm: true, id: e.id, revision, items: [{ area_id: kitchen.id, description: 'Paint walls', unit: 'SF', quantity_source: 'WallsSubs', unit_labor_cents: 100 }] });
  assert.equal(line.status, 200, line.body);
  revision = line.json().result.revision;
  const lineQty = async () => (await t.call('field_estimate', { id: e.id })).json().extra.items.find((l) => l.description === 'Paint walls').quantity;
  assert.equal(await lineQty(), 319);

  // Save again from the returned document: the same area, a bigger room, the line follows.
  const doc = out.sketch.data;
  doc.markups[0].vertices_pt = [[0, 0], [14, 0], [14, 10], [0, 10]];
  const again = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'floor', data: doc });
  assert.equal(again.status, 200, again.body);
  assert.equal(again.json().result.areas[0].id, kitchen.id);
  assert.equal(again.json().result.areas[0].quantities.Floor, 140);
  assert.equal(again.json().result.sketch.revision, 2);
  assert.equal((await areaRows(e.id)).length, 1, 'no second area');
  assert.equal(await lineQty(), 2 * (14 + 10) * 8 - 33, 'the line recomputed from the new walls');
  const staleRev = revision;
  revision = again.json().result.revision;

  const stale = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: staleRev, kind: 'floor', data: doc });
  assert.equal(stale.status, 409, 'a stale revision is refused');
  assert.equal(jsonOf((await areaRows(e.id))[0].quantities, {}).Floor, 140, 'and changes nothing');
});

test('sketch-save: subroom link, a missing wall, bad documents are 400, a locked estimate is 409', async () => {
  const t = await tenant('sketch-bad@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const call = (data, over = {}) => t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data, ...over });

  const closet = roomShape('c1', { name: 'Closet', subroom_of: 'r1', openings: [] }, [[0, 0], [3, 0], [3, 3], [0, 3]]);
  const wall = roomShape('r1', { openings: [] });
  wall.appearance.seg_tags = [null, 'missing_wall', null, null];
  const ok1 = await call({ markups: [closet, wall] });
  assert.equal(ok1.status, 200, ok1.body);
  const areas = ok1.json().result.areas;
  const main = areas.find((a) => a.name === 'Kitchen'); const sub = areas.find((a) => a.name === 'Closet');
  assert.equal(sub.parent_id, main.id, 'a subroom hangs under its room');
  assert.equal(main.quantities.MissingWalls, 80);

  const bad = [
    [{ markups: [{ id: 'x', type: 'length', vertices_pt: [[0, 0], [1, 1]] }] }, 'only closed shapes'],
    [{ markups: [{ id: 'x', type: 'area', vertices_pt: [[0, 0], [1, 1]] }] }, 'two corners'],
    [{ markups: [roomShape('d'), roomShape('d')] }, 'duplicate ids'],
    [{ markups: [roomShape('x', { kind: 'roof_face' })] }, 'roof face on a floor sketch'],
    [{ markups: [roomShape('x', { openings: [{ seg: 9, kind: 'door' }] })] }, 'opening on a wall that is not there'],
    [{ markups: [roomShape('x', { ceiling_type: 'domed' })] }, 'unknown ceiling'],
    [{ markups: [roomShape('x', {}, [[0, 0], [1e9, 0], [1, 1]])] }, 'corner out of range'],
    [{ nothing: true }, 'no markups'],
  ];
  for (const [data, why] of bad) assert.equal((await call(data)).status, 400, why);
  assert.equal((await call({ markups: [] }, { kind: 'attic' })).status, 400, 'unknown kind');
  assert.equal((await q('SELECT id FROM field_estimate_areas WHERE estimate_id=?', [e.id])).length, 2, 'bad documents change nothing');

  const rev = ok1.json().result.revision;
  const locked = await t.call('field_estimate_lock', { confirm: true, id: e.id, revision: rev });
  assert.equal(locked.status, 200, locked.body);
  assert.equal((await call({ markups: [wall] }, { revision: locked.json().result.revision })).status, 409, 'a locked estimate is read-only');
});

test('sketch-delete: the document goes, the areas and their lines stay', async () => {
  const t = await tenant('sketch-delete@example.com');
  const f = await seedRoofr(t);
  const e = await start(t, f);
  const saved = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision: e.revision, kind: 'floor', data: { markups: [roomShape('r1')] } });
  assert.equal(saved.status, 200, saved.body);
  const revision = saved.json().result.revision;

  const read = await t.call('field_estimate', { id: e.id, kind: 'floor' });
  assert.equal(read.status, 200, read.body);
  assert.equal(read.json().extra.sketch.data.markups.length, 1, 'extra.sketch carries the saved document');
  assert.equal((await t.call('field_estimate', { id: e.id, kind: 'roof' })).json().extra.sketch, null);

  const gone = await t.call('field_estimate_sketch_delete', { confirm: true, id: e.id, revision, kind: 'floor' });
  assert.equal(gone.status, 200, gone.body);
  assert.equal(gone.json().result.deleted, true);
  assert.equal((await q('SELECT id FROM field_estimate_sketches WHERE estimate_id=?', [e.id])).length, 0);
  const rows = await areaRows(e.id);
  assert.equal(rows.length, 1, 'the area stays');
  assert.equal(jsonOf(rows[0].quantities, {}).WallsSubs, 319);
  assert.equal((await t.call('field_estimate', { id: e.id, kind: 'floor' })).json().extra.sketch, null);

  assert.equal((await t.call('field_estimate_sketch_delete', { confirm: true, id: e.id, revision: gone.json().result.revision, kind: 'floor' })).status, 404, 'nothing left to delete');
  assert.equal((await t.call('field_estimate_sketch_delete', { confirm: true, id: e.id, revision, kind: 'floor' })).status, 409, 'a stale revision is refused');
});

test('quantities_from: a roof area with a measure keeps the measure numbers until it is set to sketch; a roof without one uses the sketch', async () => {
  const t = await tenant('sketch-roof@example.com');
  const f = await seedRoofr(t);
  const measureTotals = jsonOf((await one('SELECT totals FROM field_measures WHERE id=?', [f.measure_id])).totals, {});
  const e = await start(t, f);
  let revision = e.revision;

  // A roof area linked to the job's measure.
  const roof = await t.call('field_estimate_area_save', { confirm: true, id: e.id, revision, area: { kind: 'roof', name: 'Main roof', measure_id: f.measure_id, geometry: {} } });
  assert.equal(roof.status, 200, roof.body);
  const roofId = roof.json().result.area.id; revision = roof.json().result.revision;
  const measureArea = Math.round(Number(measureTotals.area_sqft) * 100) / 100;
  assert.equal(roof.json().result.area.quantities.RoofFloor, measureArea);

  // Draw a gable; the north face is the measured roof area, the south face is new.
  const markups = GABLE();
  markups[0].appearance.attrs.area_id = roofId;
  markups[0].appearance.attrs.name = 'Main roof';
  const saved = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'roof', data: { markups } });
  assert.equal(saved.status, 200, saved.body);
  const res = saved.json().result; revision = res.revision;
  const north = res.areas.find((a) => a.shape_id === 'north'); const south = res.areas.find((a) => a.shape_id === 'south');
  assert.equal(north.id, roofId, 'attrs.area_id links the existing area');
  assert.equal(north.geometry.quantities_from, 'measure'); assert.equal(north.quantities.RoofFloor, measureArea, 'the measure keeps its numbers');
  assert.equal(north.measure_id, f.measure_id, 'and its link');
  assert.equal(south.geometry.quantities_from, 'sketch'); assert.equal(south.quantities.RoofFloor, 670.82); assert.equal(south.quantities.Eaves, 40);
  assert.equal(res.sketch.totals.area_sqft, 1341.64); assert.equal(res.sketch.totals.rake_ft, 67.08); assert.equal(res.sketch.totals.ridge_ft, 40);
  assert.equal(north.geometry.sketch_totals.area_sqft, 670.82, 'the sketch totals ride along');

  // Flip the switch: the same area now reads the sketch.
  const flipped = await t.call('field_estimate_area_save', { confirm: true, id: e.id, revision, area: { id: roofId, kind: 'roof', name: 'Main roof', measure_id: f.measure_id, geometry: { quantities_from: 'sketch' } } });
  assert.equal(flipped.status, 200, flipped.body);
  assert.equal(flipped.json().result.area.quantities.RoofFloor, 670.82);
  assert.equal(flipped.json().result.area.quantities.Squares, 6.71);
  assert.equal(flipped.json().result.area.measure_id, f.measure_id, 'the measure link stays');
  revision = flipped.json().result.revision;

  // Re-saving the sketch keeps the switch where the user left it.
  const doc = res.sketch.data;
  const resaved = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'roof', data: doc });
  assert.equal(resaved.status, 200, resaved.body);
  assert.equal(resaved.json().result.areas.find((a) => a.id === roofId).geometry.quantities_from, 'sketch');
  revision = resaved.json().result.revision;

  // And back to the measure.
  const back = await t.call('field_estimate_area_save', { confirm: true, id: e.id, revision, area: { id: roofId, kind: 'roof', name: 'Main roof', measure_id: f.measure_id, geometry: { quantities_from: 'measure' } } });
  assert.equal(back.status, 200, back.body);
  assert.equal(back.json().result.area.quantities.RoofFloor, measureArea);

  // A bad value is dropped, not stored.
  const junk = await t.call('field_estimate_area_save', { confirm: true, id: e.id, revision: back.json().result.revision, area: { id: south.id, kind: 'roof', name: 'South', geometry: { quantities_from: 'guess' } } });
  assert.equal(junk.status, 200, junk.body);
  assert.equal(junk.json().result.area.geometry.quantities_from, undefined);
  assert.equal(junk.json().result.area.quantities.RoofFloor, 670.82, 'still the sketch: it is all the area has');
});

test('field_estimate_area_quantities_from: flips a roof area between its measure and its sketch without sending geometry; refuses what it cannot do', async () => {
  const t = await tenant('sketch-qf@example.com');
  const f = await seedRoofr(t);
  const measureTotals = jsonOf((await one('SELECT totals FROM field_measures WHERE id=?', [f.measure_id])).totals, {});
  const measureArea = Math.round(Number(measureTotals.area_sqft) * 100) / 100;
  const e = await start(t, f);
  let revision = e.revision;
  const roof = await t.call('field_estimate_area_save', { confirm: true, id: e.id, revision, area: { kind: 'roof', name: 'Main roof', measure_id: f.measure_id, geometry: { soffit_width_ft: 1.5 } } });
  const roofId = roof.json().result.area.id; revision = roof.json().result.revision;
  const flip = (to, rev, areaId = roofId) => t.call('field_estimate_area_quantities_from', { confirm: true, id: e.id, revision: rev, area_id: areaId, quantities_from: to });

  // no sketch numbers yet: refused, nothing changes
  const early = await flip('sketch', revision);
  assert.equal(early.status, 409); assert.match(early.json().flash || early.body, /no sketch numbers/i);

  // draw the gable on the measured roof area, then flip
  const markups = GABLE();
  markups[0].appearance.attrs.area_id = roofId;
  const saved = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'roof', data: { markups } });
  revision = saved.json().result.revision;
  const toSketch = await flip('sketch', revision);
  assert.equal(toSketch.status, 200, toSketch.body);
  const a = toSketch.json().result.area;
  assert.equal(a.geometry.quantities_from, 'sketch'); assert.equal(a.quantities.RoofFloor, 670.82); assert.equal(a.quantities.Squares, 6.71);
  assert.equal(a.measure_id, f.measure_id, 'the measure link stays'); assert.equal(a.geometry.soffit_width_ft, 1.5, 'the other geometry is kept');
  assert.equal(toSketch.json().result.revision, revision + 1);
  revision = toSketch.json().result.revision;
  const row = (await areaRows(e.id)).find((r) => r.id === roofId);
  assert.equal(jsonOf(row.geometry, {}).quantities_from, 'sketch');

  // and back
  const toMeasure = await flip('measure', revision);
  assert.equal(toMeasure.status, 200, toMeasure.body);
  assert.equal(toMeasure.json().result.area.quantities.RoofFloor, measureArea);
  revision = toMeasure.json().result.revision;

  // a stale revision, a bad value, a missing area, an area that is not a roof, a roof without a measure
  assert.equal((await flip('sketch', revision - 1)).status, 409);
  assert.equal((await flip('guess', revision)).status, 400);
  assert.equal((await flip('sketch', revision, 999999)).status, 404);
  const south = saved.json().result.areas.find((x) => x.shape_id === 'south');
  assert.equal((await flip('measure', revision, south.id)).status, 400, 'the south face has no measure');
  const kitchen = await t.call('field_estimate_sketch_save', { confirm: true, id: e.id, revision, kind: 'floor', data: { markups: [roomShape('r1')] } });
  assert.equal(kitchen.status, 200, kitchen.body);
  assert.equal((await flip('sketch', kitchen.json().result.revision, kitchen.json().result.areas[0].id)).status, 400, 'a room has no such choice');
  // writes need the confirm flag like every other write tool
  assert.ok(toRestCall('field_estimate_area_quantities_from', { id: e.id, revision: 1, area_id: roofId, quantities_from: 'sketch', project: t.projectId }).local, 'refused without confirm=true');
});
