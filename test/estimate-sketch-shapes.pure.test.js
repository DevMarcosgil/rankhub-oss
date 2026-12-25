// test/estimate-sketch-shapes.pure.test.js - the floor plan's gallery, move and transform tools and the room painter. No DOM, no network, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as S from '../public/field-sketch-shapes.js';
import { drawRoom, drawSuperimposed } from '../public/field-sketch-draw.js';
import * as M from '../public/field-sketch-model.js';

const room = (id, vertices_pt, attrs = {}) => ({ id, type: 'area', vertices_pt, seg_tags: vertices_pt.map(() => null), attrs: { kind: 'room', name: id, ...attrs } });
const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const shoelace = (v) => Math.abs(S.signedArea(v));

test('gallery: each shape fills the dragged box, in any drag direction, and clean inner corners land on the half foot', () => {
  for (const kind of Object.keys(S.ROOM_SHAPES)) {
    const a = S.shapeOutline(kind, [10, 10], [22, 20]);
    const b = S.shapeOutline(kind, [22, 20], [10, 10]);
    assert.deepEqual(a, b, `${kind}: direction does not matter`);
    const box = S.boxOf(a.vertices);
    assert.deepEqual([box.x0, box.y0, box.x1, box.y1], [10, 10, 22, 20], kind);
    assert.equal(a.seg_tags.length, a.vertices.length, kind);
  }
  const l = S.shapeOutline('l', [0, 0], [12, 10]);
  assert.equal(l.vertices.length, 6);
  for (const p of l.vertices) { assert.equal(p[0] * 2 % 1, 0); assert.equal(p[1] * 2 % 1, 0); }
  assert.equal(S.shapeOutline('nope', [0, 0], [1, 1]), null);
});

test('gallery: bay and alcove open on the top wall as a missing wall; a tiny drag still makes a usable room', () => {
  assert.equal(S.shapeOutline('bay', [0, 0], [10, 8]).seg_tags[0], M.MISSING_TAG);
  assert.equal(S.shapeOutline('alcove', [0, 0], [10, 8]).seg_tags[0], M.MISSING_TAG);
  assert.equal(S.shapeOutline('rect', [0, 0], [10, 8]).seg_tags[0], null);
  const box = S.boxOf(S.shapeOutline('rect', [5, 5], [5.1, 5.1]).vertices);
  assert.equal(box.x1 - box.x0, S.MIN_ROOM_FT);
});

test('a new room row loads into the sketch as a room with the usual 8 ft ceiling and the live numbers of its outline', () => {
  const row = S.roomRow(S.shapeOutline('rect', [10, 10], [22, 20]), { id: 'r1', name: 'Kitchen' });
  const st = M.withShapes(M.loadState({ markups: [] }), [row]);
  const m = st.markups[0];
  assert.equal(M.isRoom(m), true);
  assert.equal(m.color, M.ROOM_COLOR);
  assert.equal(st.selectedId, 'r1');
  const q = M.shapeQuantities(m);
  assert.equal(q.Floor, 120);
  assert.equal(q.PerimeterFloor, 44);
  assert.equal(q.Walls, 352);
});

test('the wall band goes outward whichever way the corners wind, and leaves the room inside untouched', () => {
  const cw = rect(10, 10, 12, 10);
  const o = S.offsetPolygon(cw, 1);
  assert.deepEqual(S.boxOf(o).x0, 9);
  assert.deepEqual(S.boxOf(o).y1, 21);
  const ccw = [...cw].reverse();
  const b = S.boxOf(S.offsetPolygon(ccw, 1));
  assert.deepEqual([b.x0, b.y0, b.x1, b.y1], [9, 9, 23, 21]);
  assert.equal(S.wallBands(cw, 1).length, 4);
  assert.equal(S.wallThicknessFt({}), 4 / 12);
  assert.equal(S.wallThicknessFt({ wall_in: 6 }), 0.5);
});

test('a label lands on the floor of an L room, not on its inside corner', () => {
  const v = S.shapeOutline('l', [0, 0], [24, 20]).vertices;
  const [x, y] = S.labelPoint(v);
  assert.ok(y > 2 && y < 7.5, 'in the middle of the wide part');
  assert.ok(Math.abs(x - 12) < 0.01);
  assert.deepEqual(S.labelPoint(rect(0, 0, 10, 10)).map(Math.round), [5, 5]);
});

test('a very sharp corner stops short of a long spike', () => {
  const o = S.offsetPolygon([[0, 0], [100, 0], [0, 1]], 1);
  for (let i = 0; i < 3; i++) assert.ok(Math.hypot(o[i][0] - [[0, 0], [100, 0], [0, 1]][i][0], o[i][1] - [[0, 0], [100, 0], [0, 1]][i][1]) <= 4.0001);
});

const stateOf = (...markups) => ({ markups, selectedId: null, dirty: false });

test('a room moves with its subrooms, and only them', () => {
  const st = stateOf(room('a', rect(10, 10, 10, 10)), room('b', rect(12, 12, 2, 2), { subroom_of: 'a' }), room('c', rect(40, 40, 5, 5)));
  const next = S.moveGroup(st, 'a', 3, 4);
  assert.deepEqual(next.markups[0].vertices_pt[0], [13, 14]);
  assert.deepEqual(next.markups[1].vertices_pt[0], [15, 16]);
  assert.deepEqual(next.markups[2].vertices_pt[0], [40, 40]);
  assert.equal(next.dirty, true);
  assert.deepEqual(S.moveGroup(st, 'b', 1, 0).markups[0].vertices_pt[0], [11, 10], 'moving a subroom moves its parent too');
  assert.deepEqual(S.groupIds(st.markups, 'zzz'), []);
});

test('moving past the top or left edge keeps the room on the sheet', () => {
  const next = S.moveGroup(stateOf(room('a', rect(2, 2, 10, 10))), 'a', -5, -1);
  const b = S.boxOf(next.markups[0].vertices_pt);
  assert.equal(b.x0, 0);
  assert.equal(b.y0, 1);
});

test('mirror, flip and rotate keep the floor area and the box centre', () => {
  const v = S.shapeOutline('l', [10, 10], [22, 20]).vertices;
  const st = stateOf(room('a', v));
  const area = shoelace(v);
  for (const fn of [S.mirrorGroup, S.flipGroup, S.rotateGroup]) {
    const out = fn(st, 'a').markups[0].vertices_pt;
    assert.equal(shoelace(out), area);
    const b = S.boxOf(out);
    assert.equal(b.cx, 16);
    assert.equal(b.cy, 15);
  }
  const m = S.mirrorGroup(st, 'a').markups[0].vertices_pt;
  assert.deepEqual(m[0], [22, 10], 'mirror swaps left and right');
  const f = S.flipGroup(st, 'a').markups[0].vertices_pt;
  assert.deepEqual(f[0], [10, 20], 'flip swaps top and bottom');
  const r = S.rotateGroup(stateOf(room('a', rect(10, 10, 12, 10))), 'a', 90).markups[0].vertices_pt;
  const b = S.boxOf(r);
  assert.equal(b.x1 - b.x0, 10, 'a quarter turn swaps width and height');
  assert.equal(b.y1 - b.y0, 12);
  assert.deepEqual(S.rotateGroup(stateOf(room('a', r)), 'a', -90).markups[0].vertices_pt, rect(10, 10, 12, 10), 'left undoes right');
});

test('a mirrored room keeps its doors on the same wall numbers and its numbers unchanged', () => {
  const r0 = room('a', rect(10, 10, 12, 10), { ceiling_ft: 8, ceiling_type: 'flat', openings: [{ id: 'o', seg: 0, kind: 'door', w_ft: 3, h_ft: 6.67, at_ft: 2, count: 1 }] });
  const out = S.mirrorGroup(stateOf(r0), 'a').markups[0];
  const before = M.shapeQuantities(r0); const after = M.shapeQuantities(out);
  for (const k of ['Floor', 'Walls', 'WallsSubs', 'Doors', 'PerimeterFloor']) assert.equal(after[k], before[k], k);
});

test('sliding a wall keeps its neighbours\' directions and refuses to turn the room inside out', () => {
  const v = rect(10, 10, 12, 10);
  const pushed = S.moveWall(v, 1, [25, 15]); // the right wall out by 3 ft
  assert.deepEqual(pushed, [[10, 10], [25, 10], [25, 20], [10, 20]]);
  assert.equal(S.moveWall(v, 1, [5, 15]), null, 'past the far wall');
  assert.equal(S.moveWall(v, 1, [10, 15]), null, 'onto the far wall');
  const slanted = S.moveWall([[0, 0], [10, 0], [6, 10], [4, 10]], 2, [5, 5]);
  assert.deepEqual(slanted, [[0, 0], [10, 0], [8, 5], [2, 5]], 'the slanted walls stay on their lines');
  assert.deepEqual(S.wallMidpoints(rect(0, 0, 4, 2))[0], [2, 0]);
});

test('a moved room lines up with its neighbour, inside face or wall against wall, within half a foot', () => {
  const moving = rect(0, 0, 10, 10); const others = rect(20.33, 30, 10, 10);
  assert.deepEqual(S.snapMove(moving, others, 10.2, 0, { wallFt: 1 / 3 }), [10.33, 0], 'right wall to its inside face');
  assert.deepEqual(S.snapMove(moving, others, 5, 0), [5, 0], 'far away: nothing snaps');
  const [x] = S.snapMove(moving, rect(20, 30, 10, 10), 9.7, 0, { wallFt: 1 / 3 });
  assert.ok(Math.abs(x - (10 - 1 / 3)) < 1e-5, 'walls touch, one thickness apart');
});

test('paste: new ids, new area, names not taken, subroom link stays inside the copy', () => {
  let n = 0;
  const idgen = () => `n${++n}`;
  const rows = [
    M.wireOf(room('a', rect(10, 10, 10, 10), { area_id: 7, name: 'Kitchen', openings: [{ id: 'o1', seg: 0, kind: 'door', w_ft: 3, h_ft: 7, at_ft: 1, count: 1 }] })),
    M.wireOf(room('b', rect(12, 12, 2, 2), { area_id: 8, name: 'Pantry', subroom_of: 'a' })),
  ];
  const out = S.pasteRows(rows, { idgen, taken: ['Kitchen', 'Kitchen 2', 'Pantry'] });
  assert.equal(out[0].appearance.attrs.name, 'Kitchen 3');
  assert.equal(out[1].appearance.attrs.name, 'Pantry 2');
  assert.notEqual(out[0].id, 'a');
  assert.equal(out[1].appearance.attrs.subroom_of, out[0].id);
  assert.equal(out[0].appearance.attrs.area_id, undefined, 'a paste makes a new area on save');
  assert.notEqual(out[0].appearance.attrs.openings[0].id, 'o1');
  assert.deepEqual(out[0].vertices_pt[0], [12, 12]);
  assert.equal(S.pasteRows([M.wireOf(room('b', rect(0, 0, 2, 2), { subroom_of: 'gone' }))], { idgen })[0].appearance.attrs.subroom_of, undefined);
  assert.equal(S.copyName('Kitchen 2', ['Kitchen 2']), 'Kitchen 3');
});

test('a selection moves and turns as one, around its shared middle', () => {
  const st = stateOf(room('a', rect(0, 0, 10, 10)), room('b', rect(20, 0, 10, 10)), room('c', rect(50, 50, 5, 5)));
  const moved = S.moveGroup(st, ['a', 'b'], 1, 2);
  assert.deepEqual(moved.markups[1].vertices_pt[0], [21, 2]);
  assert.deepEqual(moved.markups[2].vertices_pt[0], [50, 50]);
  const m = S.mirrorGroup(st, ['a', 'b']).markups;
  assert.equal(S.boxOf(m[0].vertices_pt).x0, 20, 'the rooms swap sides');
  assert.equal(S.boxOf(m[1].vertices_pt).x0, 0);
});

test('grouped rooms select together; ungroup frees them; one room cannot be a group', () => {
  const st = stateOf(room('a', rect(0, 0, 10, 10)), room('b', rect(20, 0, 10, 10)), room('s', rect(1, 1, 2, 2), { subroom_of: 'a' }), room('c', rect(50, 50, 5, 5)));
  assert.equal(S.groupRooms(st, ['a'], 'g'), st);
  const g = S.groupRooms(st, ['a', 'b'], 'g');
  assert.equal(g.dirty, true);
  assert.deepEqual(S.groupIds(g.markups, 'b').sort(), ['a', 'b', 's']);
  assert.deepEqual(S.groupIds(g.markups, 's').sort(), ['a', 'b', 's'], 'a subroom brings its whole group');
  assert.deepEqual(S.groupIds(g.markups, 'c'), ['c']);
  const u = S.ungroupRooms(g, ['b']);
  assert.deepEqual(S.groupIds(u.markups, 'b'), ['b']);
  assert.equal(u.markups[0].attrs.group_id, undefined);
  assert.equal(S.ungroupRooms(st, ['c']), st, 'not in a group: nothing changes');
});

test('join subrooms: the first pick stays a room, the rest and their own subrooms hang under it', () => {
  const st = stateOf(room('a', rect(0, 0, 10, 10)), room('b', rect(10, 0, 4, 4), { group_id: 'g' }), room('s', rect(11, 1, 1, 1), { subroom_of: 'b' }));
  const j = S.joinSubrooms(st, ['a', 'b']);
  assert.equal(j.markups[0].attrs.subroom_of, undefined);
  assert.equal(j.markups[1].attrs.subroom_of, 'a');
  assert.equal(j.markups[1].attrs.group_id, undefined);
  assert.equal(j.markups[2].attrs.subroom_of, 'a');
  assert.equal(S.joinSubrooms(st, ['a']), st);
  assert.deepEqual(S.groupIds(j.markups, 'b').sort(), ['a', 'b', 's']);
});

test('a box picks only the rooms wholly inside it, in either drag direction', () => {
  const ms = [room('a', rect(0, 0, 10, 10)), room('b', rect(20, 0, 10, 10)), { ...room('h', rect(1, 1, 1, 1)), attrs: { kind: 'hole' } }];
  assert.deepEqual(S.roomsInBox(ms, [-1, -1], [11, 11]), ['a']);
  assert.deepEqual(S.roomsInBox(ms, [31, 11], [-1, -1]), ['a', 'b']);
  assert.deepEqual(S.roomsInBox(ms, [0, 0], [5, 5]), []);
});

test('pasting a group makes a new group, not a member of the old one', () => {
  let n = 0;
  const rows = [M.wireOf(room('a', rect(0, 0, 4, 4), { group_id: 'g' })), M.wireOf(room('b', rect(9, 0, 4, 4), { group_id: 'g' }))];
  const out = S.pasteRows(rows, { idgen: () => `n${++n}` });
  assert.equal(out[0].appearance.attrs.group_id, out[1].appearance.attrs.group_id);
  assert.notEqual(out[0].appearance.attrs.group_id, 'g');
});

test('corner angles read 90 on a rectangle, 270 on the inside corner of an L, whichever way it winds', () => {
  assert.deepEqual(S.cornerAngles(rect(0, 0, 10, 8)), [90, 90, 90, 90]);
  const l = S.shapeOutline('l', [0, 0], [10, 10]).vertices;
  assert.deepEqual(S.cornerAngles(l), [90, 90, 90, 270, 90, 90]);
  assert.deepEqual(S.cornerAngles([...l].reverse()), [90, 90, 270, 90, 90, 90]);
});

test('vertex mode turns a wall in whole steps and keeps its length', () => {
  const v = rect(0, 0, 10, 10);
  assert.deepEqual(S.snapCornerAngle(v, 1, [10, 0.2], 5), [10.002, 0]);
  const [x, y] = S.snapCornerAngle(v, 1, [8, 5.2], 5);
  assert.ok(Math.abs(Math.atan2(y, x) * 180 / Math.PI - 35) < 1e-3, 'nearest 5 degree step');
  assert.ok(Math.abs(Math.hypot(x, y) - Math.hypot(8, 5.2)) < 1e-4);
  assert.deepEqual(S.snapCornerAngle(v, 1, [0, 0], 5), [0, 0], 'on the previous corner: nothing to turn');
});

test('build out pushes the middle third, adds side walls, and doors stay on their pieces', () => {
  const m = room('a', rect(10, 10, 12, 9), { openings: [{ id: 'd1', seg: 0, kind: 'door', w_ft: 3, h_ft: 7, at_ft: 0.5 }, { id: 'd2', seg: 0, kind: 'door', w_ft: 2, h_ft: 7, at_ft: 5 }, { id: 'w', seg: 2, kind: 'window', w_ft: 3, h_ft: 4, at_ft: 1 }] });
  m.seg_tags = [S.MISSING, null, null, null];
  const out = S.buildOut(m, 0, [16, 7]);
  assert.deepEqual(out.vertices_pt.slice(0, 6), [[10, 10], [14, 10], [14, 7], [18, 7], [18, 10], [22, 10]]);
  assert.deepEqual(out.seg_tags, [S.MISSING, null, S.MISSING, null, S.MISSING, null, null, null]);
  assert.deepEqual(out.attrs.openings.map((o) => [o.id, o.seg, o.at_ft]), [['d1', 0, 0.5], ['d2', 2, 1], ['w', 6, 1]]);
  assert.equal(shoelace(out.vertices_pt), 12 * 9 + 4 * 3, 'floor grows by the bump');
  assert.equal(shoelace(S.buildOut(m, 0, [16, 13]).vertices_pt), 12 * 9 - 4 * 3, 'dragged inward it is a recess');
  assert.equal(S.buildOut(m, 0, [16, 10.2]), null, 'too small a push');
  assert.equal(S.buildOut(room('b', rect(0, 0, 2, 9)), 0, [1, -5]), null, 'too short a wall');
});

test('a block starts 3 by 3 by 3, resizes about its middle, and is found under a point', () => {
  const b = S.makeBlock([10, 10], { id: 'b1' });
  assert.deepEqual(S.blockSize(b), { w: 3, d: 3 });
  assert.equal(b.h_ft, 3);
  const r = S.resizeBlock(b, { w: 5 });
  assert.deepEqual(S.blockSize(r), { w: 5, d: 3 });
  assert.deepEqual(S.boxOf(r.pts).cx, 10);
  const m = room('a', rect(0, 0, 20, 20), { blocks: [b] });
  assert.equal(S.blockAt([m], [10, 10]).block.id, 'b1');
  assert.equal(S.blockAt([m], [1, 1]), null);
});

test('a block goes with its room through move, mirror, rotate and paste', () => {
  const b = S.makeBlock([5, 5], { id: 'b1' });
  const st = stateOf(room('a', rect(0, 0, 20, 10), { blocks: [b] }));
  assert.deepEqual(S.moveGroup(st, 'a', 2, 3).markups[0].attrs.blocks[0].pts[0], [5.5, 6.5]);
  assert.equal(S.boxOf(S.mirrorGroup(st, 'a').markups[0].attrs.blocks[0].pts).cx, 15);
  const turned = S.rotateGroup(st, 'a', 90).markups[0];
  assert.ok(S.insidePolygon(S.labelPoint(turned.attrs.blocks[0].pts), turned.vertices_pt));
  let n = 0;
  const [copy] = S.pasteRows([M.wireOf(st.markups[0])], { idgen: () => `n${++n}` });
  assert.notEqual(copy.appearance.attrs.blocks[0].id, 'b1');
  assert.deepEqual(copy.appearance.attrs.blocks[0].pts[0], [5.5, 5.5]);
});

test('painter: a block is green with its size and height', () => {
  const calls = paint(room('A', rect(10, 10, 12, 10), { blocks: [S.makeBlock([16, 15], { id: 'b', h: 4 })] }));
  assert.ok(calls.some((c) => c[0] === '=fillStyle' && c[1] === '#a9e79a'));
  assert.ok(calls.some((c) => c[0] === 'fillText' && c[1] === 'H4ft'));
});

test('the name list on the page is the one in the shape file: the app\'s 43 room names', () => {
  assert.equal(S.ROOM_NAMES.length, 43);
  assert.equal(new Set(S.ROOM_NAMES).size, 43);
  const ejs = readFileSync(new URL('../views/partials/est-sketch.ejs', import.meta.url), 'utf8');
  const list = ejs.match(/const ROOM_NAMES = (\[[^\]]+\]);/)[1];
  assert.deepEqual(JSON.parse(list.replace(/'/g, '"')), S.ROOM_NAMES);
});

// A context that records every call and property set.
function recorder() {
  const calls = [];
  const target = { measureText: (t) => ({ width: String(t).length * 7 }), getTransform: () => ({ a: 20, b: 0, c: 0, d: 20, e: 0, f: 0 }), canvas: { width: 800, height: 600 }, save() {}, restore() {} };
  const ctx = new Proxy(target, {
    get: (t, k) => (k in t ? t[k] : (...a) => { calls.push([k, ...a]); }),
    set: (t, k, v) => { calls.push([`=${String(k)}`, v]); return true; },
  });
  return { ctx, calls };
}
const paint = (m, extra = {}) => {
  const { ctx, calls } = recorder();
  drawRoom(ctx, m, { toScreen: (p) => [p[0] * 20, p[1] * 20], scale: 20, text: (ft) => `${ft}ft`, ...extra });
  return calls;
};

test('painter: dimensions on every wall, the name, the ceiling box and the grey wall', () => {
  const calls = paint(room('Kitchen', rect(10, 10, 12, 10), { ceiling_ft: 9 }));
  const texts = calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  assert.equal(texts.filter((t) => t === '12ft').length, 2);
  assert.equal(texts.filter((t) => t === '10ft').length, 2);
  assert.ok(texts.includes('Kitchen'));
  assert.ok(texts.includes('9ft'), 'ceiling box');
  assert.ok(calls.some((c) => c[0] === '=fillStyle' && c[1] === '#bdbdbd'), 'wall colour');
});

test('painter: View switches hide dimensions and names; selected shows eight handles', () => {
  const m = room('Kitchen', rect(10, 10, 12, 10));
  const off = paint(m, { showDims: false, showNames: false }).filter((c) => c[0] === 'fillText');
  assert.equal(off.length, 0);
  const on = paint(m, { selected: true }).filter((c) => c[0] === 'fillRect' && c[3] === 7);
  assert.equal(on.length, 8);
  assert.equal(paint(m).filter((c) => c[0] === 'fillRect' && c[3] === 7).length, 0);
});

test('painter: a missing wall leaves its band out and dashes across; openings draw their own symbols', () => {
  const m = room('A', rect(10, 10, 12, 10));
  const solid = paint(m).filter((c) => c[0] === '=fillStyle' && c[1] === '#bdbdbd').length;
  const open = paint({ ...m, seg_tags: [S.MISSING, null, null, null] });
  assert.equal(open.filter((c) => c[0] === '=fillStyle' && c[1] === '#bdbdbd').length, solid - 1);
  assert.ok(open.some((c) => c[0] === 'setLineDash' && c[1].length));
  const door = paint({ ...m, attrs: { ...m.attrs, openings: [{ id: 'o', seg: 0, kind: 'door', w_ft: 3, h_ft: 7, at_ft: 2, count: 1 }] } });
  assert.ok(door.filter((c) => c[0] === 'lineTo').length > paint(m).filter((c) => c[0] === 'lineTo').length, 'door leaf');
  const win = paint({ ...m, attrs: { ...m.attrs, openings: [{ id: 'o', seg: 0, kind: 'window', w_ft: 3, h_ft: 4, at_ft: 2, count: 1 }] } });
  assert.ok(!win.some((c) => c[0] === 'quadraticCurveTo'), 'no swing on a window');
  assert.doesNotThrow(() => paint({ ...m, attrs: { ...m.attrs, openings: [{ id: 'o', seg: 99, kind: 'door', w_ft: 3 }] } }), 'a bad wall number is ignored');
});

test('painter: a two-corner shape paints nothing and does not throw', () => {
  assert.equal(paint(room('x', [[0, 0], [1, 1]])).length, 0);
});

test('grid background: the View switch turns the graph paper off without touching the sheet', () => {
  const { ctx, calls } = recorder();
  M.gridBackground(() => ({ w: 10, h: 10 }), { showGrid: () => false }).draw(ctx, M.SKETCH_PAGE, () => {});
  assert.equal(calls.filter((c) => c[0] === 'moveTo').length, 0);
  assert.ok(calls.some((c) => c[0] === 'fillRect'));
});

// ---------- doors, windows, openings (master list S4) ----------
const withDoor = () => room('r', rect(0, 0, 20, 10), { openings: [{ id: 'd', seg: 0, kind: 'door', w_ft: 3, h_ft: 6.67, at_ft: 5, count: 1 }] });

test('openingAt finds the door under a point on its wall and nothing beside it', () => {
  const m = withDoor();
  assert.equal(S.openingAt([m], [6, 0]).opening.id, 'd');
  assert.equal(S.openingAt([m], [6, -0.3]).opening.id, 'd', 'inside the wall band, outside the room');
  assert.equal(S.openingAt([m], [12, 0]), null, 'same wall, past the door');
  assert.equal(S.openingAt([m], [6, 5]), null, 'middle of the room');
});

test('a door dragged along its wall stays on the wall and rounds to the step', () => {
  const v = rect(0, 0, 20, 10); const o = withDoor().attrs.openings[0];
  assert.equal(S.slideOpening(v, o, [10.2, 3], { grab: 1 }).at_ft, 9.2, 'follows the pointer, ignoring how far off the wall it is');
  assert.equal(S.slideOpening(v, o, [10.2, 0], { grab: 1, step: 0.5 }).at_ft, 9);
  assert.equal(S.slideOpening(v, o, [-50, 0]).at_ft, 0, 'stops at the first corner');
  assert.equal(S.slideOpening(v, o, [90, 0]).at_ft, 17, 'stops with its far edge on the second corner');
});

test('openingEnds reads the wall left each side', () => {
  assert.deepEqual(S.openingEnds(rect(0, 0, 20, 10), withDoor().attrs.openings[0]), { before: 5, after: 12, len: 20 });
});

test('a typed width keeps the near edge unless it would run off the wall', () => {
  const v = rect(0, 0, 20, 10); const o = withDoor().attrs.openings[0];
  assert.equal(S.patchOpening(v, o, { w_ft: 4 }).at_ft, 5);
  assert.equal(S.patchOpening(v, { ...o, at_ft: 16 }, { w_ft: 6 }).at_ft, 14);
  assert.equal(S.patchOpening(v, o, { w_ft: 50 }).w_ft, 20, 'no wider than the wall');
  assert.equal(S.patchOpening(v, o, { from_floor_ft: 2 }).from_floor_ft, 2);
});

test('the two door switches flip and flip back', () => {
  const o = withDoor().attrs.openings[0];
  assert.equal(S.switchHinge(o).hinge, 'b');
  assert.equal(S.switchHinge(S.switchHinge(o)).hinge, 'a');
  assert.equal(S.switchSwing(o).swing, 'out');
  assert.equal(S.switchSwing(S.switchSwing(o)).swing, 'in');
});

test('Set as Default keeps sizes and types, not where this one sits', () => {
  const d = S.openingDefaultsOf({ id: 'x', seg: 2, kind: 'window', at_ft: 3, w_ft: 4, h_ft: 4, casing_in: 3.5, from_floor_ft: 2, type: 'Picture', material: 'Vinyl window', count: 1 });
  assert.deepEqual(d, { w_ft: 4, h_ft: 4, casing_in: 3.5, from_floor_ft: 2, type: 'Picture', material: 'Vinyl window' });
});

test('the door leaf changes with the hinge and the swing', () => {
  const lines = (o) => {
    const segs = [];
    const ctx = new Proxy({ measureText: () => ({ width: 10 }), moveTo(x, y) { this.p = [x, y]; }, lineTo(x, y) { segs.push([...this.p, x, y].map((n) => Math.round(n))); this.p = [x, y]; } }, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
    drawRoom(ctx, room('r', rect(0, 0, 20, 10), { openings: [{ id: 'd', seg: 0, kind: 'door', w_ft: 3, h_ft: 6.67, at_ft: 5, ...o }] }), { toScreen: (p) => [p[0] * 10 + 100, p[1] * 10 + 100], scale: 10, selected: false, showDims: false, showNames: false, paper: '#fff', text: String });
    return JSON.stringify(segs);
  };
  const base = lines({});
  assert.notEqual(lines({ hinge: 'b' }), base);
  assert.notEqual(lines({ swing: 'out' }), base);
});

// ---------- plan properties (master list S5) ----------
test('plan defaults are the ones the app dialog shows, and a typed value wins', () => {
  assert.equal(S.planValue({}, 'ceiling_ft'), 8);
  assert.equal(S.planValue(undefined, 'base_in'), 3.5);
  assert.equal(S.planValue({}, 'int_wall_in'), 4);
  assert.equal(Math.round(S.planValue({}, 'door_h_ft') * 12), 80);
  assert.equal(S.planValue({ ceiling_ft: 9 }, 'ceiling_ft'), 9);
});

test('Reset all puts the value on every room, and only doors and openings take the door height', () => {
  const rooms = [room('a', rect(0, 0, 10, 10), { kind: 'room', ceiling_ft: 8, wall_base: { 0: 5 }, openings: [{ id: 'd', seg: 0, kind: 'door', w_ft: 3, h_ft: 7 }, { id: 'w', seg: 1, kind: 'window', w_ft: 3, h_ft: 4 }] }), room('b', rect(20, 0, 10, 10), { kind: 'room', ceiling_ft: 10 })];
  assert.deepEqual(S.resetAllRooms(rooms, { ceiling_ft: 9 }, 'ceiling_ft').map((m) => m.attrs.ceiling_ft), [9, 9]);
  const doors = S.resetAllRooms(rooms, { door_h_ft: 6.5 }, 'door_h_ft')[0].attrs.openings;
  assert.deepEqual(doors.map((o) => o.h_ft), [6.5, 4]);
  const base = S.resetAllRooms(rooms, { base_in: 5.5 }, 'base_in')[0].attrs;
  assert.equal(base.base_in, 5.5);
  assert.equal(base.wall_base, undefined, 'a wall of its own goes back to the room');
});

test('a locked row changes nothing on Reset all, and the lock toggles', () => {
  const rooms = [room('a', rect(0, 0, 10, 10), { kind: 'room', ceiling_ft: 8 })];
  const locked = S.togglePlanLock({ ceiling_ft: 9 }, 'ceiling_ft');
  assert.equal(S.isPlanLocked(locked, 'ceiling_ft'), true);
  assert.equal(S.resetAllRooms(rooms, locked, 'ceiling_ft')[0].attrs.ceiling_ft, 8);
  assert.equal(S.isPlanLocked(S.togglePlanLock(locked, 'ceiling_ft'), 'ceiling_ft'), false);
});

test('a wall takes its own base molding, else the room, else the plan', () => {
  assert.equal(S.wallBaseIn({ wall_base: { 2: 6 }, base_in: 5 }, 2, {}), 6);
  assert.equal(S.wallBaseIn({ wall_base: { 2: 6 }, base_in: 5 }, 1, {}), 5);
  assert.equal(S.wallBaseIn({}, 1, { base_in: 4 }), 4);
  assert.equal(S.wallBaseIn({}, 1, {}), 3.5);
});

test('plan properties survive the document round trip', () => {
  const s = { ...M.loadState({ markups: [], props: { name: 'Main', ceiling_ft: 9 } }) };
  assert.equal(s.props.ceiling_ft, 9);
  assert.deepEqual(M.buildDocument(s).props, { name: 'Main', ceiling_ft: 9 });
  assert.equal(M.buildDocument(M.loadState({ markups: [] })).props, undefined, 'nothing typed, nothing stored');
});

test('view: exterior dimensions add outside lengths longer than the inside ones', () => {
  const r = room('r', rect(0, 0, 20, 10), {});
  const labels = (extra) => paint(r, extra).filter((c) => c[0] === 'fillText').map((c) => c[1]);
  const inside = labels({});
  assert.ok(inside.includes('20ft') && inside.includes('10ft'));
  const both = labels({ showExterior: true });
  const extra = both.filter((t) => /ft$/.test(t) && !inside.includes(t)).map((t) => parseFloat(t));
  assert.ok(extra.length >= 2, `outside lengths: ${both}`);
  assert.ok(extra.every((n) => n > 10), `each outside length runs past the inside one: ${extra}`);
  assert.ok(extra.some((n) => n > 20));
  const onlyOutside = labels({ showDims: false, showExterior: true });
  assert.ok(!onlyOutside.includes('20ft'), 'interior can be off while exterior is on');
});

test('view: dimension arrows can be turned off, the lengths stay', () => {
  const r = room('r', rect(0, 0, 20, 10), {});
  const on = paint(r, {});
  const off = paint(r, { showArrows: false });
  const count = (calls, k) => calls.filter((c) => c[0] === k).length;
  assert.ok(count(off, 'lineTo') < count(on, 'lineTo'), 'fewer strokes without arrows');
  assert.equal(off.filter((c) => c[0] === 'fillText').length, on.filter((c) => c[0] === 'fillText').length);
});

test('view: superimpose draws each closed shape and its name, skips anything too short', () => {
  const { ctx, calls } = recorder();
  drawSuperimposed(ctx, [{ vertices_pt: rect(0, 0, 10, 10), name: 'Main roof' }, { vertices_pt: [[0, 0], [1, 1]], name: 'bad' }, { vertices_pt: null }], (p) => [p[0] * 10, p[1] * 10]);
  const names = calls.filter((c) => c[0] === 'fillText');
  assert.deepEqual(names.map((c) => [c[1], c[2], c[3]]), [['Main roof', 50, 50]]);
  assert.equal(calls.filter((c) => c[0] === 'stroke').length, 1);
});

test('blueprint: lands 40 ft wide at its own aspect; scale keeps the first tapped point in place', () => {
  assert.deepEqual(S.placeBlueprint(7, 1000, 500, [50, 60]), { doc_id: 7, x_ft: 30, y_ft: 50, w_ft: 40, h_ft: 20 }, 'centred on the view');
  const bp = S.placeBlueprint(7, 1000, 500, [20, 10]);
  assert.deepEqual(bp, { doc_id: 7, x_ft: 0, y_ft: 0, w_ft: 40, h_ft: 20 });
  const a = [10, 5]; const b = [20, 5]; // the line reads 10 ft on the sheet, really 25 ft
  const next = S.scaleBlueprint(bp, a, b, 25);
  assert.deepEqual([next.w_ft, next.h_ft], [100, 50]);
  // The image point under the first tap has not moved: it was a quarter of the way across and still is.
  assert.equal((a[0] - next.x_ft) / next.w_ft, (a[0] - bp.x_ft) / bp.w_ft);
  assert.equal((a[1] - next.y_ft) / next.h_ft, (a[1] - bp.y_ft) / bp.h_ft);
  assert.equal(S.scaleBlueprint(bp, a, a, 25), null, 'both taps on one spot');
  assert.equal(S.scaleBlueprint(bp, a, b, 0), null, 'no length');
});

test('blueprint: transparent rooms leave the floor unfilled', () => {
  const r = room('r', rect(0, 0, 20, 10), {});
  const fills = (extra) => paint(r, extra).filter((c) => c[0] === 'fill').length;
  assert.equal(fills({ transparent: true }), fills({}) - 1);
});
