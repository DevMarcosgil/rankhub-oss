// test/estimate-sketch.pure.test.js - the estimate sketch's engine (PR A): the reducer's move-point and insert-point re-index, the
// canvas's pure hit-test helpers, and the sketch math with the hand-worked fixtures from the spec. No DOM, no network, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlanState, reduce, serializePage } from '../public/field-plan-state.js';
import { vertexHit, segmentHit } from '../public/field-plan-canvas.js';
import * as sketch from '../src/field/sketch-math.js';
import { roomQuantities, roofQuantities } from '../src/field/estimating-math.js';

let n = 0;
const idgen = () => `v${++n}`;
// The sketch's synthetic page: one unit per foot.
const PAGE = { id: 1, status: 'ready', scale: { ft_per_pt: 1 } };
const room = (attrs = {}, tags) => ({ id: null, page_id: 1, type: 'area', vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]], appearance: { closed: true, seg_tags: tags || [null, null, null, null], attrs } });
const stateWith = (...rows) => createPlanState({ pages: [PAGE], markups: rows }, { idgen });
const only = (s) => s.markups[0];

// ---------- reducer ----------
test('move-point replaces one vertex and keeps ids, tags and the other corners', () => {
  const s0 = stateWith(room({}, ['wall', null, 'eave', null]));
  const m0 = only(s0);
  const s1 = reduce(s0, { type: 'move-point', id: m0.id, index: 2, pt: [14, 11] });
  const m1 = only(s1);
  assert.deepEqual(m1.vertices_pt, [[0, 0], [12, 0], [14, 11], [0, 10]]);
  assert.deepEqual(m1.vertex_ids, m0.vertex_ids);
  assert.deepEqual(m1.seg_tags, ['wall', null, 'eave', null]);
  assert.equal(s1.dirty, true);
  assert.deepEqual(s1.dirtyPages, { 1: true });
  assert.equal(m1.closed, true);
});

test('move-point refuses a bad index, a bad point, an unknown id and a no-op', () => {
  const s0 = stateWith(room());
  const id = only(s0).id;
  assert.equal(reduce(s0, { type: 'move-point', id, index: 4, pt: [1, 1] }), s0);
  assert.equal(reduce(s0, { type: 'move-point', id, index: -1, pt: [1, 1] }), s0);
  assert.equal(reduce(s0, { type: 'move-point', id, index: 1, pt: ['x', 1] }), s0);
  assert.equal(reduce(s0, { type: 'move-point', id: 'nope', index: 1, pt: [1, 1] }), s0);
  assert.equal(reduce(s0, { type: 'move-point', id, index: 1, pt: [12, 0] }), s0, 'same place changes nothing');
});

test('insert-point re-indexes attrs.openings by segment', () => {
  const openings = [{ id: 'a', seg: 0, kind: 'door' }, { id: 'b', seg: 1, kind: 'window' }, { id: 'c', seg: 3, kind: 'window' }];
  const s0 = stateWith(room({ openings, name: 'Den' }));
  const id = only(s0).id;
  // A vertex at index 2 splits segment 1: the opening on 1 stays on its first half, later ones move up by one, earlier ones stay.
  const s1 = reduce(s0, { type: 'insert-point', id, index: 2, pt: [12, 5] });
  assert.deepEqual(only(s1).attrs.openings.map((o) => [o.id, o.seg]), [['a', 0], ['b', 1], ['c', 4]]);
  assert.equal(only(s1).attrs.name, 'Den');
  assert.equal(only(s1).vertices_pt.length, 5);
  // At index 0 every segment moves up.
  const s2 = reduce(s0, { type: 'insert-point', id, index: 0, pt: [-2, 0] });
  assert.deepEqual(only(s2).attrs.openings.map((o) => o.seg), [1, 2, 4]);
  // The state it came from is untouched.
  assert.deepEqual(only(s0).attrs.openings.map((o) => o.seg), [0, 1, 3]);
});

test('insert-point without openings leaves attrs alone, and the wire format carries moved points', () => {
  const s0 = stateWith(room({ name: 'Den' }));
  const id = only(s0).id;
  const s1 = reduce(s0, { type: 'insert-point', id, index: 1, pt: [6, 0] });
  assert.deepEqual(only(s1).attrs, { name: 'Den' });
  const s2 = reduce(s1, { type: 'move-point', id, index: 1, pt: [6, -1] });
  const wire = serializePage(s2, 1).markups[0];
  assert.deepEqual(wire.vertices_pt[1], [6, -1]);
  assert.equal(wire.appearance.closed, true);
  assert.equal(wire.appearance.seg_tags.length, 5);
});

// ---------- canvas hit-tests ----------
const ident = (p) => p;
const sq = { id: 's', type: 'area', vertices_pt: [[0, 0], [100, 0], [100, 100], [0, 100]] };
const line = { id: 'l', type: 'length', vertices_pt: [[200, 0], [300, 0]] };
const dots = { id: 'c', type: 'count', vertices_pt: [[400, 400]] };

test('vertexHit finds the nearest corner within the radius, the topmost markup first, and honours onlyId', () => {
  assert.deepEqual(vertexHit([sq], ident, [101, 3]), { id: 's', index: 1 });
  assert.equal(vertexHit([sq], ident, [50, 50]), null);
  assert.equal(vertexHit([sq], ident, [100, 20]), null, '20 px away is outside the 14 px radius');
  const over = { id: 'top', type: 'area', vertices_pt: [[100, 0], [200, 0], [200, 50]] };
  assert.equal(vertexHit([sq, over], ident, [100, 0]).id, 'top');
  assert.equal(vertexHit([sq, over], ident, [100, 0], 14, 's').id, 's');
  assert.deepEqual(vertexHit([dots], ident, [405, 400]), { id: 'c', index: 0 });
  assert.deepEqual(vertexHit([sq], (p) => [p[0] * 2, p[1] * 2], [200, 200]), { id: 's', index: 2 }, 'projection is applied');
});

test('segmentHit names the segment, the closing one included, and the nearest point on it', () => {
  assert.deepEqual(segmentHit([sq], ident, [50, 4]), { id: 's', index: 0, pt: [50, 0] });
  assert.equal(segmentHit([sq], ident, [3, 50]).index, 3, 'the closing segment runs from the last corner back to the first');
  assert.equal(segmentHit([sq], ident, [50, 50]), null);
  assert.deepEqual(segmentHit([line], ident, [250, -5]), { id: 'l', index: 0, pt: [250, 0] });
  assert.equal(segmentHit([line], ident, [150, 0]), null);
  assert.equal(segmentHit([dots], ident, [400, 400]), null, 'a count marker has no segments');
  assert.deepEqual(segmentHit([sq], ident, [50, 4], 14, null, (p) => [p[0] / 10, p[1] / 10]).pt, [5, 0], 'unproject maps the point back');
  assert.equal(segmentHit([sq, { ...sq, id: 'other' }], ident, [50, 0], 14, 's').id, 's');
});

// ---------- math ----------
test('polygon area, perimeter and corners', () => {
  const rect = [[0, 0], [12, 0], [12, 10], [0, 10]];
  assert.equal(sketch.polygonArea(rect), 120);
  assert.equal(sketch.polygonArea([...rect].reverse()), 120, 'orientation does not matter');
  assert.equal(sketch.perimeter(rect), 44);
  assert.deepEqual(sketch.segmentLengths([[0, 0], [3, 4], [3, 10]]), [5, 6, Math.hypot(3, 10)]);
  assert.deepEqual(sketch.cornerCounts(rect), { inside: 4, outside: 0 });
  const ell = [[0, 0], [20, 0], [20, 10], [10, 10], [10, 20], [0, 20]];
  assert.equal(sketch.polygonArea(ell), 300);
  assert.deepEqual(sketch.cornerCounts(ell), { inside: 5, outside: 1 });
  assert.equal(sketch.polygonArea([[0, 0], [1, 1]]), 0);
});

test('fixture: a 12 x 10 room, 8 ft ceiling, a 3 x 7 door and a 3 x 4 window', () => {
  const shape = { id: 'r1', type: 'area', vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]], appearance: { closed: true, seg_tags: [], attrs: { kind: 'room', ceiling_ft: 8, openings: [{ seg: 0, kind: 'door', w_ft: 3, h_ft: 7 }, { seg: 1, kind: 'window', w_ft: 3, h_ft: 4 }] } } };
  const geo = sketch.roomGeometry(shape);
  assert.equal(geo.floor_sf, 120);
  assert.equal(geo.perimeter_ft, 44);
  assert.equal(geo.openings.length, 2);
  const q = roomQuantities(geo);
  assert.equal(q.Floor, 120);
  assert.equal(q.Walls, 352);
  assert.equal(q.WallsSubs, 319);
  assert.equal(q.Doors, 21);
  assert.equal(q.Windows, 12);
  assert.equal(q.Volume, 960);
  assert.equal(q.InsideCorners, 4);
  assert.equal(q.OutsideCorners, 0);
  assert.equal(q.PerimeterCeiling, 44);
  assert.equal(q.PerimeterFloor, 41, 'the door reaches the floor, the window does not');
});

test('a room with a missing wall, typed lengths and a non-flat ceiling', () => {
  const shape = { id: 'r2', type: 'area', vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]], appearance: { closed: true, seg_tags: [null, 'missing_wall', null, null], attrs: { kind: 'room', ceiling_ft: "9'", ceiling_type: 'sloped', ceiling_area_sf: 140, openings: [{ seg: 0, kind: 'window', w_ft: "2'6\"", h_ft: '3', count: 2 }] } } };
  const geo = sketch.roomGeometry(shape);
  assert.deepEqual(geo.missing_walls, [{ seg: 1, width_ft: 10 }]);
  assert.equal(geo.height_ft, 9);
  const q = roomQuantities(geo);
  assert.equal(q.MissingWalls, 90);
  assert.equal(q.Walls, 396 - 90);
  assert.equal(q.Windows, 15);
  assert.equal(q.PerimeterCeiling, 34);
  assert.equal(q.Ceiling, 140);
});

test('roomQuantities without a polygon behaves as before', () => {
  const q = roomQuantities({ length_ft: 12, width_ft: 10, height_ft: 8, openings: [{ kind: 'door' }] });
  assert.equal(q.Floor, 120);
  assert.equal(q.InsideCorners, 4);
  assert.equal(roomQuantities({ floor_sf: 100, perimeter_ft: 40, height_ft: 8 }).Walls, 320);
});

const face = (id, pts, tags, attrs = {}) => ({ id, type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: tags, attrs: { kind: 'roof_face', pitch: 6, ...attrs } } });
const GABLE = [
  face('north', [[0, 0], [40, 0], [40, 15], [0, 15]], ['eave', 'rake', 'ridge', 'rake']),
  face('south', [[0, 15], [40, 15], [40, 30], [0, 30]], ['ridge', 'rake', 'eave', 'rake']),
];

test('fixture: a 40 x 30 gable at 6/12', () => {
  assert.ok(Math.abs(sketch.slopeFactor(6) - 1.118034) < 1e-6);
  const { totals, perFace } = sketch.roofTotals(GABLE);
  assert.equal(totals.area_sqft, 1341.64);
  assert.equal(totals.squares, 13.42);
  assert.equal(totals.ridge_ft, 40, 'the ridge the two faces share counts once');
  assert.equal(totals.eave_ft, 80);
  assert.equal(totals.rake_ft, 67.08, 'rakes take the slope factor: 60 x 1.118034');
  assert.equal(totals.hip_ft, 0);
  assert.equal(totals.facets, 2);
  assert.equal(totals.predominant_pitch, '6/12');
  assert.deepEqual(totals.by_pitch, [{ pitch: 6, area_sqft: 1341.64, squares: 13.42 }]);
  assert.ok(Array.isArray(totals.waste) && totals.waste.some((w) => w.recommended));
  // The faces add up to the roof.
  const a = perFace.get('north'); const b = perFace.get('south');
  assert.equal(Math.round((a.area_sqft + b.area_sqft) * 100) / 100, 1341.64);
  assert.equal(a.ridge_ft + b.ridge_ft, 40);
  assert.equal(a.eave_ft + b.eave_ft, 80);
  // And roofQuantities reads the same object as it reads an imported measure.
  const q = roofQuantities(totals, {});
  assert.equal(q.Squares, 13.42); assert.equal(q.Ridge, 40); assert.equal(q.Eaves, 80); assert.equal(q.Rakes, 67.08); assert.equal(q.RoofFloor, 1341.64);
});

test('roof: pitches group, holes come out of the face at the slope, hip and valley are sloped, step and wall are plan lengths', () => {
  const flat = face('flat', [[100, 0], [120, 0], [120, 10], [100, 10]], ['eave', 'wall', 'step', 'valley'], { pitch: 0 });
  const steep = face('steep', [[0, 0], [10, 0], [10, 10], [0, 10]], ['hip', 'eave', 'step', 'wall'], { pitch: 12 });
  const sky = { id: 'sky', type: 'area', vertices_pt: [[2, 2], [4, 2], [4, 4], [2, 4]], appearance: { closed: true, seg_tags: [], attrs: { kind: 'hole', parent: 'steep' } } };
  const { totals } = sketch.roofTotals([flat, steep, sky]);
  const f = Math.SQRT2;
  assert.equal(totals.area_sqft, Math.round((200 + 96 * f) * 100) / 100);
  assert.equal(totals.hip_ft, Math.round(10 * f * 100) / 100);
  assert.equal(totals.valley_ft, 10, 'valley on a flat face: factor 1');
  assert.equal(totals.step_ft, 30);
  assert.equal(totals.wall_ft, 20);
  assert.equal(totals.facets, 2);
  assert.deepEqual(totals.by_pitch.map((p) => p.pitch), [0, 12]);
  assert.equal(totals.predominant_pitch, '0/12', 'the flat face is the larger one (200 against 135.8 sq ft)');
  assert.equal(sketch.roofTotals([]).totals.area_sqft, 0);
  assert.equal(sketch.roofTotals([]).totals.predominant_pitch, null);
});

test('sketchAreas: one area per room or face, subrooms point at their room, geometry feeds the quantities', () => {
  const a = sketch.sketchAreas('roof', GABLE);
  assert.equal(a.areas.length, 2);
  assert.equal(a.areas[0].geometry.shape_id, 'north');
  assert.equal(roofQuantities(a.areas[0].geometry.sketch_totals, {}).Squares, 6.71);
  const rooms = sketch.sketchAreas('floor', [
    { id: 'r', type: 'area', vertices_pt: [[0, 0], [10, 0], [10, 10], [0, 10]], appearance: { attrs: { kind: 'room', name: 'Den' } } },
    { id: 'closet', type: 'area', vertices_pt: [[0, 0], [3, 0], [3, 3], [0, 3]], appearance: { attrs: { kind: 'room', subroom_of: 'r' } } },
    { id: 'pier', type: 'area', vertices_pt: [[5, 5], [6, 5], [6, 6], [5, 6]], appearance: { attrs: { kind: 'block' } } },
  ]);
  assert.deepEqual(rooms.areas.map((x) => [x.shape_id, x.name, x.parent_shape]), [['r', 'Den', null], ['closet', '', 'r']]);
  assert.equal(roomQuantities(rooms.areas[0].geometry).Floor, 100);
});

// ---------- roof plan (PR C): presets, edge tags, holes, the rail's face report ----------
const RM = sketch;
const tagsOfRows = (rows) => rows.map((r) => r.appearance.seg_tags.join(','));
const stripTags = (rows) => rows.map((r) => ({ ...r, appearance: { ...r.appearance, seg_tags: r.appearance.seg_tags.map(() => null) } }));
const totalsOf = (rows) => { const { waste: _w, by_pitch: _b, ...rest } = RM.roofTotals(rows).totals; return rest; };

test('gable preset: 40 x 30 at 6/12 is two tagged faces whose totals are the hand-worked 40 x 30 gable', () => {
  const rows = RM.roofPreset('gable', { width_ft: 30, length_ft: 40, pitch: 6, name: 'Gable 1' });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.appearance.attrs.name), ['Gable 1 north', 'Gable 1 south']);
  assert.deepEqual(tagsOfRows(rows), ['eave,rake,ridge,rake', 'ridge,rake,eave,rake']);
  assert.deepEqual(rows.map((r) => r.appearance.attrs.pitch), [6, 6]);
  // plan 1,200 SF x f 1.118034 = 1,341.64; ridge 40 once; eaves 2 x 40; rakes 4 x 15 x f = 67.08
  assert.deepEqual(totalsOf(rows), { area_sqft: 1341.64, squares: 13.42, eave_ft: 80, rake_ft: 67.08, ridge_ft: 40, hip_ft: 0, valley_ft: 0, step_ft: 0, wall_ft: 0, facets: 2, predominant_pitch: '6/12' });
});

test('hip preset: 40 x 30 at 6/12 is four faces; the ridge is 40 - 30 and the four hips run 15 x sqrt(2) x f each', () => {
  const rows = RM.roofPreset('hip', { width_ft: 30, length_ft: 40, pitch: 6 });
  assert.equal(rows.length, 4);
  assert.deepEqual(tagsOfRows(rows), ['eave,hip,ridge,hip', 'eave,hip,hip', 'eave,hip,ridge,hip', 'eave,hip,hip']);
  // plan: 2 trapezoids of (40 + 10) / 2 x 15 = 375 and 2 triangles of 30 x 15 / 2 = 225 = 1,200; eaves 40 + 30 + 40 + 30 = 140
  // hips: 4 x 15 x sqrt(2) x sqrt(1.25) = 60 x sqrt(2.5) = 94.868
  assert.deepEqual(totalsOf(rows), { area_sqft: 1341.64, squares: 13.42, eave_ft: 140, rake_ft: 0, ridge_ft: 10, hip_ft: 94.87, valley_ft: 0, step_ft: 0, wall_ft: 0, facets: 4, predominant_pitch: '6/12' });
  const { perFace } = RM.roofTotals(rows);
  assert.deepEqual(rows.map((r) => perFace.get(r.id).area_sqft), [419.26, 251.56, 419.26, 251.56]);
});

test('hip preset: the longer side carries the ridge whichever way the sizes are typed; a square is a pyramid with no ridge', () => {
  const a = RM.roofPreset('hip', { width_ft: 40, length_ft: 30, pitch: 6 });
  assert.equal(totalsOf(a).ridge_ft, 10);
  const sq = RM.roofPreset('hip', { width_ft: 30, length_ft: 30, pitch: 6 });
  assert.equal(sq.length, 4);
  assert.ok(sq.every((r) => r.vertices_pt.length === 3));
  // plan 900 x 1.118034 = 1,006.23; eaves 120; hips 4 x 15 x sqrt(2) x f = 94.87
  assert.deepEqual(totalsOf(sq), { area_sqft: 1006.23, squares: 10.06, eave_ft: 120, rake_ft: 0, ridge_ft: 0, hip_ft: 94.87, valley_ft: 0, step_ft: 0, wall_ft: 0, facets: 4, predominant_pitch: '6/12' });
});

test('shed preset: one face, 20 ft long and 10 ft down the slope at 4/12', () => {
  const rows = RM.roofPreset('shed', { width_ft: 10, length_ft: 20, pitch: 4 });
  assert.equal(rows.length, 1);
  assert.deepEqual(tagsOfRows(rows), ['ridge,rake,eave,rake']);
  // f = sqrt(1 + 1/9) = 1.054093: 200 x f = 210.82; eave 20; ridge 20; rakes 2 x 10 x f = 21.08
  assert.deepEqual(totalsOf(rows), { area_sqft: 210.82, squares: 2.11, eave_ft: 20, rake_ft: 21.08, ridge_ft: 20, hip_ft: 0, valley_ft: 0, step_ft: 0, wall_ft: 0, facets: 1, predominant_pitch: '4/12' });
});

test('presets: bad sizes make nothing; the origin moves the corners; pitch is clamped and whole; unknown kinds make nothing', () => {
  assert.deepEqual(RM.roofPreset('gable', { width_ft: 0, length_ft: 40 }), []);
  assert.deepEqual(RM.roofPreset('gable', { width_ft: 30, length_ft: -4 }), []);
  assert.deepEqual(RM.roofPreset('dome', { width_ft: 30, length_ft: 40 }), []);
  const moved = RM.roofPreset('shed', { width_ft: 10, length_ft: 20, x0: 5, y0: 7, pitch: 99 });
  assert.deepEqual(moved[0].vertices_pt, [[5, 7], [25, 7], [25, 17], [5, 17]]);
  assert.equal(moved[0].appearance.attrs.pitch, 18);
});

test('auto-tag: bare faces with only their slope direction get the tags the presets carry (gable, hip, pyramid, shed)', () => {
  for (const [kind, w, l] of [['gable', 30, 40], ['hip', 30, 40], ['hip', 30, 30], ['shed', 10, 20]]) {
    const rows = RM.roofPreset(kind, { width_ft: w, length_ft: l });
    const want = tagsOfRows(rows);
    const bare = stripTags(rows);
    const changed = RM.autoTagRoof(bare);
    assert.deepEqual(bare.map((r) => (changed[r.id] || r.appearance.seg_tags).join(',')), want, `${kind} ${w} x ${l}`);
    // and a tagged roof is already settled
    assert.deepEqual(RM.autoTagRoof(rows), {}, `${kind} is idempotent`);
  }
});

test('auto-tag: one edge set by hand tells a free-drawn pair of faces which way they slope', () => {
  // two 20 x 10 faces drawn by hand, nothing tagged; the south face's bottom edge is marked eave by hand
  const north = { id: 'n', type: 'area', vertices_pt: [[0, 0], [20, 0], [20, 10], [0, 10]], appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'roof_face', pitch: 6 } } };
  const south = { id: 's', type: 'area', vertices_pt: [[0, 10], [20, 10], [20, 20], [0, 20]], appearance: { closed: true, seg_tags: [null, null, 'eave', null], attrs: { kind: 'roof_face', pitch: 6, tag_locked: [2] } } };
  assert.deepEqual(RM.autoTagRoof([north, { ...south, appearance: { ...south.appearance, seg_tags: [null, null, null, null], attrs: { kind: 'roof_face', pitch: 6 } } }]), {}, 'nothing known: nothing tagged');
  const r = RM.autoTagRoof([north, south]);
  // the south face drains down (+y) through its eave, so its sides are rakes; the shared top edge stays open because the north face has no
  // direction of its own yet, and a face that tells nothing is left alone
  assert.deepEqual(r.s, [null, 'rake', 'eave', 'rake']);
  assert.equal(r.n, undefined);
});

test('auto-tag: a shared edge is a ridge when both faces run off it level, a hip when it is inclined, a valley when both run toward it', () => {
  const f = (id, pts, tags, locked) => ({ id, type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: tags, attrs: { kind: 'roof_face', pitch: 6, tag_locked: locked } } });
  // ridges set by hand on the two outer sides: both faces then run toward the shared edge = valley
  const a = f('a', [[0, 0], [10, 0], [10, 10], [0, 10]], ['rake', null, 'rake', 'ridge'], [3]);
  const b = f('b', [[10, 0], [20, 0], [20, 10], [10, 10]], [null, 'ridge', null, null], [1]);
  const r = RM.autoTagRoof([a, b]);
  assert.deepEqual(r.a, ['rake', 'valley', 'rake', 'ridge']);
  assert.deepEqual(r.b, ['rake', 'ridge', 'rake', 'valley']);
  // eaves set by hand on the two outer sides: both faces run off the shared edge, level = ridge
  const c = f('c', [[0, 0], [10, 0], [10, 10], [0, 10]], [null, null, null, 'eave'], [3]);
  const d = f('d', [[10, 0], [20, 0], [20, 10], [10, 10]], [null, 'eave', null, null], [1]);
  const g = RM.autoTagRoof([c, d]);
  assert.equal(g.c[1], 'ridge'); assert.equal(g.d[3], 'ridge');
  // the hip's diagonal: both faces run off it but it is inclined, so it is a hip
  const hip = RM.roofPreset('hip', { width_ft: 30, length_ft: 40 });
  assert.equal(hip[0].appearance.seg_tags[1], 'hip');
});

test('auto-tag: tags set by hand (attrs.tag_locked) are never overwritten and win over the slope the presets carry', () => {
  const rows = RM.roofPreset('gable', { width_ft: 30, length_ft: 40 });
  const edited = rows.map((r, i) => (i === 0 ? { ...r, appearance: { ...r.appearance, seg_tags: ['eave', 'step', 'ridge', 'rake'], attrs: { ...r.appearance.attrs, tag_locked: [1] } } } : r));
  const changed = RM.autoTagRoof(edited);
  assert.equal(changed[edited[0].id], undefined, 'the locked step edge stays, the rest already agree');
  const wrong = edited.map((r, i) => (i === 0 ? { ...r, appearance: { ...r.appearance, seg_tags: ['eave', 'step', 'ridge', 'wall'], attrs: { ...r.appearance.attrs, tag_locked: [1] } } } : r));
  assert.deepEqual(RM.autoTagRoof(wrong)[wrong[0].id], ['eave', 'step', 'ridge', 'rake'], 'the unlocked wall edge is fixed, the locked one is kept');
  // a locked ridge beats a stale auto eave when the direction is worked out: the face turns around
  const turned = rows.map((r, i) => (i === 0 ? { ...r, appearance: { ...r.appearance, seg_tags: ['ridge', 'rake', 'eave', 'rake'], attrs: { ...r.appearance.attrs, tag_locked: [0] } } } : r));
  assert.deepEqual(RM.slopeDirection(turned[0]), [0, 1]);
});

test('slope direction: from the ridge or eave tags, else the preset direction, else nothing', () => {
  const rows = RM.roofPreset('gable', { width_ft: 30, length_ft: 40 });
  assert.deepEqual(RM.slopeDirection(rows[0]), [0, -1]);
  assert.deepEqual(RM.slopeDirection(rows[1]), [0, 1]);
  const bare = stripTags(rows)[0];
  assert.deepEqual(RM.slopeDirection(bare), [0, -1], 'the preset direction');
  const free = { ...bare, appearance: { ...bare.appearance, attrs: { kind: 'roof_face', pitch: 6 } } };
  assert.equal(RM.slopeDirection(free), null);
});

test('holes: the face a hole sits in is found by its centre; a hole in the open belongs to nobody', () => {
  const rows = RM.roofPreset('gable', { width_ft: 30, length_ft: 40, x0: 10, y0: 10 });
  const hole = (x, y) => ({ id: 'h', type: 'area', vertices_pt: [[x, y], [x + 2, y], [x + 2, y + 2], [x, y + 2]], appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'hole', name: 'Skylight' } } });
  assert.equal(RM.holeParent(rows, hole(20, 12)), rows[0].id);
  assert.equal(RM.holeParent(rows, hole(20, 30)), rows[1].id);
  assert.equal(RM.holeParent(rows, hole(80, 80)), null);
  assert.equal(RM.pointInPolygon([1, 1], [[0, 0], [4, 0], [4, 4], [0, 4]]), true);
  assert.equal(RM.pointInPolygon([5, 1], [[0, 0], [4, 0], [4, 4], [0, 4]]), false);
  assert.deepEqual(RM.centroid([[0, 0], [4, 0], [4, 2], [0, 2]]), [2, 1]);
});

test('face report: plan and sloped area, squares and every edge as roofed; a 2 x 2 skylight comes off the plan area', () => {
  const rows = RM.roofPreset('gable', { width_ft: 30, length_ft: 40, x0: 10, y0: 10 });
  const rep = RM.faceReport(rows, rows[0].id);
  assert.deepEqual([rep.plan_sf, rep.sloped_sf, rep.squares, rep.pitch, rep.slope_factor], [600, 670.82, 6.71, 6, 1.118034]);
  assert.deepEqual(rep.edges.map((e) => [e.tag, e.plan_ft, e.ft]), [['eave', 40, 40], ['rake', 15, 16.77], ['ridge', 40, 40], ['rake', 15, 16.77]]);
  const hole = { id: 'h', type: 'area', vertices_pt: [[20, 12], [22, 12], [22, 14], [20, 14]], appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'hole', parent: rows[0].id } } };
  const cut = RM.faceReport([...rows, hole], rows[0].id);
  assert.deepEqual([cut.plan_sf, cut.sloped_sf, cut.holes], [596, 666.35, 1]);
  assert.equal(RM.faceReport(rows, 'nope'), null);
  // the whole roof agrees with the faces: (1,200 - 4) x f
  assert.equal(RM.roofTotals([...rows, hole]).totals.area_sqft, 1337.17);
});

test('the sketch totals feed roofQuantities like an imported measure, and the waste table has its recommended row', () => {
  const rows = RM.roofPreset('gable', { width_ft: 30, length_ft: 40, pitch: 6 });
  const { totals } = RM.roofTotals(rows);
  const q = roofQuantities(totals);
  assert.equal(q.Squares, 13.42);
  assert.equal(q.Ridge, 40);
  const rec = totals.waste.filter((w) => w.recommended);
  assert.equal(rec.length, 1);
  assert.deepEqual(totals.waste.find((w) => w.pct === 0), { pct: 0, recommended: false, area_sqft: 1341.64, squares: 13.42 });
  assert.equal(totals.waste.find((w) => w.pct === 10).squares, 14.76);
});
