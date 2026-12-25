// test/estimate-sketch-ui.pure.test.js - the floor-plan sketch page's pure parts (PR B): grid background and growth, snapping, the undo / redo
// history around the reducer, and the wire document with its live Quantities. No DOM, no network, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reduce } from '../public/field-plan-state.js';
import * as M from '../public/field-sketch-model.js';
import { roomGeometry } from '../public/field-sketch-math.js';

let n = 0;
const idgen = () => `t${++n}`;
const fresh = () => M.loadState({ markups: [], units: 'ftin' }, { idgen });
// Draw a closed rectangle through the reducer exactly as the page does (add-point x4, close-shape), then settle defaults.
function drawRect(state, w, h, ox = 10, oy = 10) {
  let s = reduce(state, { type: 'select-tool', tool: 'area' });
  for (const p of [[ox, oy], [ox + w, oy], [ox + w, oy + h], [ox, oy + h]]) s = M.settle(reduce(s, { type: 'add-point', pt: p }), {});
  return M.settle(reduce(s, { type: 'close-shape' }), {});
}

test('grid background: a 120 x 120 ft world, identity coordinates, minor 0.5 ft and major 1 ft lines up close', () => {
  const bg = M.gridBackground(() => M.START_BOX);
  assert.deepEqual(bg.size(M.SKETCH_PAGE), { w: 120, h: 120 });
  assert.deepEqual(bg.toWorld([3, 4]), [3, 4]);
  assert.deepEqual(bg.fromWorld([3, 4]), [3, 4]);
  assert.deepEqual(M.gridSteps(20), { minor: 0.5, major: 1 });
  assert.deepEqual(M.gridSteps(12), { minor: 0.5, major: 1 });
  const far = M.gridSteps(3);
  assert.ok(far.major > 1 && far.major * 3 >= 10, 'wider steps when zoomed out');
});

test('grid background draws lines and the decorate hook through a canvas context', () => {
  const calls = [];
  const ctx = new Proxy({ getTransform: () => ({ a: 20 }), save() {}, restore() {} }, { get: (t, k) => (k in t ? t[k] : (...a) => calls.push([k, ...a])), set: () => true });
  let decorated = null;
  M.gridBackground(() => ({ w: 10, h: 10 }), { decorate: (c, px) => { decorated = px; } }).draw(ctx, M.SKETCH_PAGE, () => {});
  assert.equal(decorated, 20);
  assert.ok(calls.some((c) => c[0] === 'fillRect' && c[3] === 10), 'paper first');
  assert.ok(calls.filter((c) => c[0] === 'moveTo').length >= 2 * 21, 'a line per half foot');
});

test('the world box grows when a corner nears the edge, never shrinks, and keeps its object when nothing changed', () => {
  const box = { w: 120, h: 120 };
  assert.equal(M.growBox(box, [{ vertices_pt: [[10, 10], [100, 100]] }]), box);
  assert.deepEqual(M.growBox(box, [{ vertices_pt: [[115, 10]] }]), { w: 150, h: 120 });
  assert.deepEqual(M.growBox(box, [{ vertices_pt: [[10, 112], [200, 5]] }]), { w: 210, h: 150 });
  assert.deepEqual(M.growBox({ w: 150, h: 150 }, []), { w: 150, h: 150 });
});

test('snap: points land on the half-foot grid and never go below the origin', () => {
  assert.deepEqual(M.snapToGrid([3.2, 7.8]), [3, 8]);
  assert.deepEqual(M.snapToGrid([3.3, 7.74]), [3.5, 7.5]);
  assert.deepEqual(M.snapToGrid([1.13, 0.2], 1), [1, 0]);
  assert.deepEqual(M.clampPt([-2, 5]), [0, 5]);
  assert.equal(M.openingZoom(M.START_BOX, []), 2.5);
  assert.ok(M.openingZoom(M.START_BOX, [{ vertices_pt: [[55, 55], [65, 65]] }]) <= 4);
});

test('feet and inches round trip through the length box', () => {
  assert.equal(M.lengthInputText(12.5), "12' 6\"");
  assert.equal(M.lengthInputText(8), "8'");
  assert.equal(M.lengthInputText(0.5), '6"');
});

test('history: undo and redo walk the markup lists, a new edit clears redo', () => {
  let s = fresh();
  const h = M.createHistory();
  M.pushHistory(h, s.markups);
  s = drawRect(s, 12, 10);
  assert.equal(s.markups.length, 1);
  const after = s.markups;
  assert.ok(M.canUndo(h) && !M.canRedo(h));
  const back = M.undoHistory(h, after);
  assert.equal(back.length, 0);
  assert.ok(M.canRedo(h));
  assert.equal(M.redoHistory(h, back), after);
  M.undoHistory(h, after);
  M.pushHistory(h, []);
  assert.ok(!M.canRedo(h), 'a new edit drops the redo stack');
  assert.equal(M.undoHistory(M.createHistory(), []), null);
});

test('a reducer action that moves vertices leaves state.revision alone', () => {
  const s0 = drawRect(fresh(), 12, 10);
  const m = s0.markups[0];
  const s1 = reduce(s0, { type: 'move-point', id: m.id, index: 2, pt: [30, 30] });
  assert.equal(s1.revision, s0.revision);
  assert.deepEqual(s1.markups[0].vertices_pt[2], [30, 30]);
});

test('a drawn rectangle becomes a room with defaults; rooms get numbered names; a subroom joins its parent', () => {
  let s = drawRect(fresh(), 12, 10);
  assert.deepEqual([s.markups[0].attrs.kind, s.markups[0].attrs.name, s.markups[0].attrs.ceiling_ft], ['room', 'Room 1', 8]);
  s = drawRect(s, 4, 4, 40, 40);
  assert.equal(s.markups[1].attrs.name, 'Room 2');
  let t = reduce(s, { type: 'select-tool', tool: 'area' });
  for (const p of [[11, 11], [14, 11], [14, 14]]) t = M.settle(reduce(t, { type: 'add-point', pt: p }), { parentId: s.markups[0].id });
  t = M.settle(reduce(t, { type: 'close-shape' }), { parentId: s.markups[0].id });
  const sub = t.markups[2];
  assert.equal(sub.attrs.subroom_of, s.markups[0].id);
  assert.equal(sub.attrs.name, 'Room 1 subroom');
  const gone = M.settle(reduce(t, { type: 'delete-markup', id: s.markups[0].id }), {});
  assert.equal(gone.markups.find((m) => m.id === sub.id).attrs.subroom_of, undefined, 'the link dies with its room');
});

test('wire document: a 12 x 10 room with a 3 x 7 door on wall 0 and a 3 x 4 window on wall 2 -> openings rows and the Quantities', () => {
  let s = drawRect(fresh(), 12, 10, 0, 0);
  const m = s.markups[0];
  const door = M.makeOpening(m, 0, 'door', { w_ft: 3, h_ft: 7, id: 'o1' });
  const win = M.makeOpening(m, 2, 'window', { w_ft: 3, h_ft: 4, id: 'o2' });
  s = reduce(s, { type: 'set-attrs', id: m.id, attrs: { openings: [door, win], name: 'Kitchen' } });
  const doc = M.buildDocument(s);
  assert.equal(doc.units, 'ftin');
  assert.equal(doc.grid_ft, 0.5);
  assert.equal(doc.markups.length, 1);
  const row = doc.markups[0];
  assert.equal(row.type, 'area');
  assert.deepEqual(row.vertices_pt, [[0, 0], [12, 0], [12, 10], [0, 10]]);
  assert.equal(row.appearance.closed, true);
  assert.deepEqual(row.appearance.seg_tags, [null, null, null, null]);
  assert.equal(row.appearance.attrs.name, 'Kitchen');
  assert.deepEqual(row.appearance.attrs.openings.map((o) => [o.seg, o.kind, o.w_ft, o.h_ft, o.count]), [[0, 'door', 3, 7, 1], [2, 'window', 3, 4, 1]]);
  assert.deepEqual(roomGeometry(row).openings.map((o) => [o.kind, o.width_ft, o.height_ft]), [['door', 3, 7], ['window', 3, 4]]);
  const q = M.shapeQuantities(s.markups[0]);
  assert.equal(q.Walls, 352);
  assert.equal(q.WallsSubs, 319);
  assert.equal(q.Floor, 120);
  assert.equal(q.Doors, 21);
  assert.equal(q.Windows, 12);
  assert.equal(q.InsideCorners, 4);
  assert.deepEqual(M.floorTotal(s), { floor_sf: 120, rooms: 1 });
  assert.doesNotThrow(() => JSON.stringify(doc));
});

test('the shape still being drawn is not in the document; loading a saved document keeps shape ids and openings', () => {
  let s = reduce(fresh(), { type: 'select-tool', tool: 'area' });
  for (const p of [[0, 0], [5, 0], [5, 5]]) s = M.settle(reduce(s, { type: 'add-point', pt: p }), {});
  assert.equal(M.buildDocument(s).markups.length, 0);
  const done = drawRect(fresh(), 12, 10, 0, 0);
  const doc = M.buildDocument(done);
  const back = M.loadState(JSON.parse(JSON.stringify(doc)), { idgen });
  assert.equal(back.markups[0].id, doc.markups[0].id);
  assert.deepEqual(M.buildDocument(back), doc);
});

test('wall helpers: opening position stays on the wall, missing-wall tag counts, a typed length slides the end corner, openings re-index on a new corner', () => {
  let s = drawRect(fresh(), 12, 10, 0, 0);
  const m = s.markups[0];
  const o = M.makeOpening(m, 0, 'window', { centre: 11.5, w_ft: 3 });
  assert.equal(o.at_ft, 9, 'clamped to the wall end');
  assert.equal(M.makeOpening(m, 1, 'door', {}).at_ft, 3.5, 'centred by default (10 ft wall, 3 ft door)');
  assert.deepEqual(M.lengthenWall(m, 0, 14), [14, 0]);
  assert.equal(M.lengthenWall(m, 0, 0), null);
  assert.deepEqual(M.nextCorner({ vertices_pt: [[0, 0], [12, 0]] }, 10, 'right'), [12, 10]);
  assert.deepEqual(M.nextCorner({ vertices_pt: [[0, 0], [12, 0]] }, 10, 'left'), [12, -10]);
  s = reduce(s, { type: 'set-seg-tag', id: m.id, index: 1, tag: M.MISSING_TAG });
  assert.equal(M.shapeQuantities(s.markups[0]).MissingWalls, 80);
  s = reduce(s, { type: 'set-attrs', id: m.id, attrs: { openings: [{ id: 'a', seg: 2, kind: 'door', w_ft: 3, h_ft: 7, count: 1 }] } });
  s = reduce(s, { type: 'insert-point', id: m.id, index: 1, pt: [6, 0] });
  assert.equal(s.markups[0].attrs.openings[0].seg, 3, 'the door stays on its wall after a corner is added before it');
  assert.equal(s.revision, 0);
});

// ---------- roof plan (PR C) ----------
import { roofPreset, roofTotals } from '../public/field-sketch-math.js';

const ROOF = { sketch: 'roof' };
// A roof face drawn through the reducer exactly as the page does it (Draw face, four taps, Finish shape, settle as a roof).
function drawFace(state, w, h, ox = 10, oy = 10, mode = 'face') {
  let s = reduce(state, { type: 'select-tool', tool: 'area' });
  for (const p of [[ox, oy], [ox + w, oy], [ox + w, oy + h], [ox, oy + h]]) s = M.settle(reduce(s, { type: 'add-point', pt: p }), { ...ROOF, mode });
  return M.settle(reduce(s, { type: 'close-shape' }), { ...ROOF, mode });
}

test('roof settle: a finished shape becomes a face at 6/12; the one still being drawn is left alone; a floor settle is unchanged', () => {
  let s = reduce(fresh(), { type: 'select-tool', tool: 'area' });
  for (const p of [[10, 10], [20, 10], [20, 20]]) s = M.settle(reduce(s, { type: 'add-point', pt: p }), ROOF);
  assert.equal(s.markups[0].attrs.kind, undefined, 'still drawing: no kind yet');
  s = M.settle(reduce(s, { type: 'close-shape' }), ROOF);
  assert.deepEqual([s.markups[0].attrs.kind, s.markups[0].attrs.name, s.markups[0].attrs.pitch, s.markups[0].color], ['roof_face', 'Face 1', 6, M.FACE_COLOR]);
  const two = drawFace(s, 10, 10, 30, 10);
  assert.equal(two.markups[1].attrs.name, 'Face 2');
  assert.equal(M.settle(two, ROOF), two, 'nothing to change');
  const floor = drawRect(fresh(), 12, 10);
  assert.equal(floor.markups[0].attrs.kind, 'room', 'a floor sketch still makes rooms');
});

test('roof settle: a hole joins the face it sits in; one drawn on no face is dropped with a message; deleting the face takes its holes', () => {
  let s = drawFace(fresh(), 40, 30);
  const faceId = s.markups[0].id;
  s = drawFace(s, 2, 2, 20, 20, 'hole');
  const hole = s.markups[1];
  assert.deepEqual([hole.attrs.kind, hole.attrs.parent, hole.attrs.name, hole.color], ['hole', faceId, 'Hole 1', M.HOLE_COLOR]);
  const lost = drawFace(s, 2, 2, 80, 80, 'hole');
  assert.equal(lost.markups.length, 2, 'the stray hole is gone');
  assert.match(lost.message, /hole has to sit on a roof face/i);
  const gone = M.settle(reduce(s, { type: 'delete-markup', id: faceId }), ROOF);
  assert.equal(gone.markups.length, 0, 'a hole without its face goes too');
});

test('withShapes: a preset joins the sketch as faces with their tags, selected, dirty, ids kept; presetOrigin parks it right of the drawing', () => {
  const rows = roofPreset('gable', { width_ft: 30, length_ft: 40, pitch: 6, idgen: M.newId });
  const s = M.withShapes(fresh(), rows);
  assert.equal(s.markups.length, 2);
  assert.deepEqual(s.markups.map((m) => m.id), rows.map((r) => r.id));
  assert.deepEqual(s.markups.map((m) => m.seg_tags.join(',')), ['eave,rake,ridge,rake', 'ridge,rake,eave,rake']);
  assert.equal(s.selectedId, rows[0].id);
  assert.equal(s.dirty, true);
  assert.ok(M.isFace(s.markups[0]) && !M.isHole(s.markups[0]) && !M.isRoom(s.markups[0]));
  // what the page would save is what the server math reads
  assert.equal(roofTotals(M.buildDocument(s).markups).totals.area_sqft, 1341.64);
  assert.deepEqual(M.presetOrigin([]), [10, 10]);
  assert.deepEqual(M.presetOrigin(s.markups), [44, 0]);
});

test('nextShapeName: counts past "Gable 2 north" style names so a second preset is "Gable 3"', () => {
  assert.equal(M.nextShapeName([], 'Gable'), 'Gable 1');
  assert.equal(M.nextShapeName([{ attrs: { name: 'Gable 1 north' } }, { attrs: { name: 'Gable 2 south' } }], 'Gable'), 'Gable 3');
  assert.equal(M.nextShapeName([{ attrs: { name: 'Hip 1' } }], 'Gable'), 'Gable 1');
});

test('manualTag locks the edge; autoTagState retags the rest and leaves the locked one; releaseTag hands it back', () => {
  let s = M.withShapes(fresh(), roofPreset('gable', { width_ft: 30, length_ft: 40, idgen: M.newId }));
  const north = s.markups[0];
  // the user calls the north eave a step flashing: one history step is two reducer actions
  const acts = M.manualTag(north, 0, 'step');
  assert.equal(acts.length, 2);
  s = acts.reduce((st, a) => reduce(st, a), s);
  assert.deepEqual(s.markups[0].attrs.tag_locked, [0]);
  assert.equal(s.markups[0].seg_tags[0], 'step');
  const again = M.autoTagState(s);
  assert.equal(again.markups[0].seg_tags[0], 'step', 'a hand-set tag wins');
  // break an automatic tag and the tagger puts it back
  const broken = reduce(s, { type: 'set-seg-tag', id: north.id, index: 1, tag: 'wall' });
  assert.equal(M.autoTagState(broken).markups[0].seg_tags[1], 'rake');
  assert.equal(M.autoTagState(M.autoTagState(broken)).markups[0].seg_tags[1], 'rake');
  // releasing the lock lets the tagger decide the edge again
  const freed = M.releaseTag(s.markups[0], 0).reduce((st, a) => reduce(st, a), s);
  assert.deepEqual(freed.markups[0].attrs.tag_locked, []);
  assert.equal(M.autoTagState(freed).markups[0].seg_tags[0], 'eave');
  const empty = fresh();
  assert.equal(M.autoTagState(empty), empty, 'an empty roof stays as it is');
});

test('a roof face survives the wire round trip with its tags, pitch, hole link and locked edges', () => {
  let s = M.withShapes(fresh(), roofPreset('shed', { width_ft: 10, length_ft: 20, pitch: 3, idgen: M.newId }));
  const face = s.markups[0];
  s = reduce(s, { type: 'set-attrs', id: face.id, attrs: { tag_locked: [0] } });
  s = drawFace(s, 2, 2, 5, 3, 'hole');
  const doc = M.buildDocument(s);
  const back = M.loadState(JSON.parse(JSON.stringify(doc)));
  assert.deepEqual(back.markups.map((m) => m.attrs.kind), ['roof_face', 'hole']);
  assert.equal(back.markups[1].attrs.parent, face.id);
  assert.deepEqual([back.markups[0].attrs.pitch, back.markups[0].attrs.tag_locked, back.markups[0].seg_tags], [3, [0], ['ridge', 'rake', 'eave', 'rake']]);
  // 200 SF x f(3/12) = 1.030776, less the 4 SF hole, rounded: 196 x f
  assert.equal(roofTotals(doc.markups).totals.area_sqft, 202.03);
});
