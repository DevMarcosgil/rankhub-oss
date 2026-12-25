// Exterior plan: elevations are rectangles, and the quantities are the ones exteriorQuantities already returns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exteriorFromPlans, exteriorGeometry, sketchAreas, polygonArea } from '../public/field-sketch-math.js';
import { exteriorQuantities } from '../public/field-estimating-math.js';

const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
function room(id, pts, attrs = {}, tags = null) {
  return {
    id, type: 'area', vertices_pt: pts,
    appearance: { closed: true, seg_tags: tags || pts.map(() => null), attrs: { kind: 'room', name: 'Room', ceiling_ft: 8, ...attrs } },
  };
}
const floor = (markups, props) => ({ markups, ...(props ? { props } : {}) });
const wallsOf = (out) => out.data.markups.filter((m) => m.appearance.attrs.kind === 'wall');
const width = (m) => m.vertices_pt[1][0] - m.vertices_pt[0][0];
const height = (m) => m.vertices_pt[0][1] - m.vertices_pt[2][1];

test('a 20 by 10 room at 8 ft becomes four elevations, and a door comes off that wall only', () => {
  const kitchen = room('k', rect(0, 0, 20, 10), {
    name: 'Kitchen',
    openings: [{ id: 'd', seg: 0, kind: 'door', w_ft: 3, h_ft: 7, count: 1 }],
  });
  const out = exteriorFromPlans({ floor: floor([kitchen]) });
  assert.equal(out.ok, true);
  const walls = wallsOf(out);
  assert.deepEqual(walls.map((m) => [width(m), height(m)]), [[20, 8], [10, 8], [20, 8], [10, 8]]);
  assert.equal(out.data.props.perimeter_ft, 60);
  assert.equal(out.data.props.footprint_suggest_sf, 200);
  assert.equal(out.data.props.footprint_sf, undefined, 'the inside floor is a suggestion until Use');
  assert.deepEqual(out.data.props.levels, ['floor']);
  const door = walls[0].appearance.attrs.openings;
  assert.equal(door.length, 1);
  assert.equal(door[0].seg, 0);
  assert.deepEqual([door[0].kind, door[0].w_ft, door[0].h_ft], ['door', 3, 7]);
  const areas = sketchAreas('exterior', walls, out.data.props);
  assert.equal(areas.areas.length, 4);
  assert.equal(areas.areas[0].kind, 'exterior');
  assert.equal(areas.areas[0].geometry.perimeter_ft, 60);
  assert.equal(areas.areas[1].geometry.perimeter_ft, 0, 'the perimeter is on the first wall only');
  assert.equal(areas.areas[1].geometry.footprint_sf, 0);
  const qty = exteriorQuantities(areas.areas[0].geometry);
  assert.equal(qty.Exterior, 160);
  assert.equal(qty.ExteriorSubs, 139);
  assert.equal(qty.BuildingPerimeter, 60);
  assert.equal(qty.Footprint, 0);
  assert.equal(polygonArea(walls[0].vertices_pt), 160);
});

test('a wall shared by two rooms is not drawn, and a subroom does not add walls', () => {
  const a = room('a', rect(0, 0, 10, 10), { name: 'A' });
  const b = room('b', rect(10, 0, 10, 10), { name: 'B' });
  const sub = room('s', rect(1, 1, 4, 4), { name: 'Closet', subroom_of: 'a' });
  const out = exteriorFromPlans({ floor: floor([a, b, sub]) });
  const walls = wallsOf(out);
  assert.equal(walls.length, 6);
  assert.ok(walls.every((m) => m.appearance.attrs.name.startsWith('A') || m.appearance.attrs.name.startsWith('B')));
  assert.equal(out.data.props.perimeter_ft, 60);
  assert.equal(out.data.props.footprint_suggest_sf, 200, 'the subroom is inside A, so it is not added again');
});

test('a subroom flush with an outside wall does not hide that wall', () => {
  const a = room('a', rect(0, 0, 10, 10), { name: 'A' });
  const flush = room('s', [[10, 0], [10, 10], [6, 10], [6, 0]], { name: 'Closet', subroom_of: 'a' });
  const out = exteriorFromPlans({ floor: floor([a, flush]) });
  assert.equal(out.ok, true, out.error);
  const walls = wallsOf(out);
  assert.equal(walls.length, 4, 'the shared outside edge is still one exterior wall');
  assert.equal(out.data.props.perimeter_ft, 40);
  assert.ok(walls.every((m) => m.appearance.attrs.name.startsWith('A')));
});

test('a missing wall is not an elevation', () => {
  const tags = ['missing_wall', null, null, null];
  const out = exteriorFromPlans({ floor: floor([room('k', rect(0, 0, 20, 10), { name: 'Kitchen' }, tags)]) });
  const walls = wallsOf(out);
  assert.equal(walls.length, 3);
  assert.equal(out.data.props.perimeter_ft, 40);
});

test('a room with no stored ceiling is named and left out', () => {
  const bare = room('d', rect(0, 0, 12, 10), { name: 'Den', ceiling_ft: '' });
  const none = exteriorFromPlans({ floor: floor([bare]) });
  assert.equal(none.ok, false);
  assert.match(none.error, /Den/);
  const fromPlan = exteriorFromPlans({ floor: floor([bare], { ceiling_ft: 9 }) });
  assert.equal(fromPlan.ok, true);
  assert.ok(wallsOf(fromPlan).every((m) => height(m) === 9));
});

test('a roof edge tagged wall is drawn only when a height is typed', () => {
  const kitchen = room('k', rect(0, 0, 10, 10), { name: 'Kitchen' });
  const face = {
    id: 'f', type: 'area', vertices_pt: rect(0, 0, 30, 12),
    appearance: { closed: true, seg_tags: ['eave', 'wall', 'ridge', 'rake'], attrs: { kind: 'roof_face', name: 'Main', pitch: 6 } },
  };
  const skipped = exteriorFromPlans({ floor: floor([kitchen]), roof: { markups: [face] } });
  assert.equal(skipped.ok, true);
  assert.equal(wallsOf(skipped).length, 4);
  assert.match(skipped.note, /no roof wall height/i);
  assert.deepEqual(skipped.data.props.levels, ['floor', 'roof']);
  const drawn = exteriorFromPlans({ floor: floor([kitchen]), roof: { markups: [face] } }, { roof_wall_height_ft: 4 });
  const walls = wallsOf(drawn);
  assert.equal(walls.length, 5);
  const roofWall = walls[4];
  assert.equal(roofWall.appearance.attrs.level, 'roof');
  assert.deepEqual([width(roofWall), height(roofWall)], [12, 4]);
  assert.equal(drawn.data.props.perimeter_ft, 40, 'the roof wall is not part of the building perimeter');
  assert.match(drawn.note, /1 roof wall/);
});

test('a second build waits for replace, and a bad roof height is refused', () => {
  const kitchen = room('k', rect(0, 0, 10, 10));
  const first = exteriorFromPlans({ floor: floor([kitchen]) });
  const again = exteriorFromPlans({ floor: floor([kitchen]), existing: first.data });
  assert.equal(again.ok, false);
  assert.equal(again.status, 409);
  assert.match(again.error, /replace/);
  const replaced = exteriorFromPlans({ floor: floor([kitchen]), existing: first.data }, { replace: true });
  assert.equal(replaced.ok, true);
  assert.equal(wallsOf(replaced).length, 4);
  const bad = exteriorFromPlans({ floor: floor([kitchen]) }, { roof_wall_height_ft: '70' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /60/);
});

test('a drawn wall feeds exteriorQuantities and does not invent a second formula', () => {
  const wall = {
    id: 'w', type: 'area', vertices_pt: rect(0, 0, 10, 8),
    appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'wall', name: 'North', level: 'drawn', openings: [{ seg: 0, kind: 'window', w_ft: 3, h_ft: 4, count: 1 }] } },
  };
  const props = { footprint_sf: 100, perimeter_ft: 40 };
  const geo = exteriorGeometry(wall, props, { footprint: true });
  assert.deepEqual(exteriorQuantities(geo), { Exterior: 80, ExteriorSubs: 68, Footprint: 100, BuildingPerimeter: 40 });
});

test('a replace keeps a typed footprint and never fills one in', () => {
  const kitchen = room('k', rect(0, 0, 10, 10));
  const first = exteriorFromPlans({ floor: floor([kitchen]) });
  assert.equal(Object.prototype.hasOwnProperty.call(first.data.props, 'footprint_sf'), false, 'nothing typed, nothing stored');
  const typed = { ...first.data, props: { ...first.data.props, footprint_sf: 1800 } };
  const replaced = exteriorFromPlans({ floor: floor([kitchen]), existing: typed }, { replace: true });
  assert.equal(replaced.data.props.footprint_sf, 1800);
  for (const blank of ['', null, undefined, 'abc', -4]) {
    const r = exteriorFromPlans({ floor: floor([kitchen]), existing: { ...first.data, props: { footprint_sf: blank } } }, { replace: true });
    assert.equal(Object.prototype.hasOwnProperty.call(r.data.props, 'footprint_sf'), false, `${String(blank)} is not carried over`);
  }
});
