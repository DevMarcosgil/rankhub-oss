// test/estimate-sketch-walls.pure.test.js - partition walls drawn inside a room (Missing Features Register row 907):
// the pure geometry (a segment's length x height), the room quantities it feeds (both faces of the partition count as
// wall), the page model's partition helpers and hit test, and the stale-save conflict decision the sketch page uses to
// recover from a 409 without losing the drawing. No DOM, no network, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roomGeometry, pointInPolygon } from '../public/field-sketch-math.js';
import { roomQuantities } from '../public/field-estimating-math.js';
import * as M from '../public/field-sketch-model.js';
import * as S from '../public/field-sketch-shapes.js';

const room = (attrs = {}, w = 20, h = 10) => ({
  id: 'r1', type: 'area',
  vertices_pt: [[0, 0], [w, 0], [w, h], [0, h]],
  appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Living', ceiling_ft: 8, ...attrs } },
});

test('roomGeometry reads partitions: length from the segment, height, one-face area', () => {
  const geo = roomGeometry(room({ partitions: [{ id: 'w1', a: [5, 0], b: [5, 10], height_ft: 8 }] }));
  assert.equal(geo.partitions.length, 1);
  assert.equal(geo.partitions[0].length_ft, 10);
  assert.equal(geo.partitions[0].height_ft, 8);
  assert.equal(geo.partitions[0].area_sf, 80);
  assert.equal(geo.partitions_sf, 80);
});

test('roomGeometry: a partition with no height uses the 8 ft default; junk rows are dropped', () => {
  const geo = roomGeometry(room({ partitions: [{ id: 'w1', a: [0, 5], b: [20, 5] }, { id: 'bad', a: [1, 1] }, null, { a: [0, 0], b: [1, 1], height_ft: 'x' }] }));
  assert.equal(geo.partitions.length, 2);
  assert.equal(geo.partitions[0].height_ft, 8);
  assert.equal(geo.partitions[0].length_ft, 20);
  assert.equal(geo.partitions[1].height_ft, 8);
});

test('roomQuantities: a partition adds both faces to the wall measures and reports Partitions', () => {
  const base = roomQuantities(roomGeometry(room()));
  assert.equal(base.Walls, 480); // 60 ft perimeter x 8 ft
  assert.equal(base.Partitions, 0);
  const withWall = roomQuantities(roomGeometry(room({ partitions: [{ id: 'w1', a: [5, 0], b: [5, 10], height_ft: 8 }] })));
  assert.equal(withWall.Partitions, 160); // 10 x 8, two faces
  assert.equal(withWall.Walls, 640);
  assert.equal(withWall.WallsSubs, 640);
  assert.equal(withWall.WallsSubsCasBsbd - base.WallsSubsCasBsbd, 160); // base/casing still come off the room's own walls only
  assert.equal(withWall.Floor, 200); // the floor itself does not move
});

test('model partition helpers round-trip through the wire document', () => {
  const m = { id: 'r1', type: 'area', vertices_pt: [[0, 0], [20, 0], [20, 10], [0, 10]], seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Living' } };
  assert.deepEqual(M.partitionsOf(m), []);
  const row = M.partitionRow([5, 0], [5, 10], { id: 'w1', height_ft: 8 });
  const next = { ...m, attrs: { ...m.attrs, partitions: M.withPartition(m, row) } };
  assert.deepEqual(M.partitionsOf(next), [row]);
  const wire = M.wireOf(next);
  assert.deepEqual(wire.appearance.attrs.partitions, [row]);
  const cleared = { ...next, attrs: { ...next.attrs, partitions: M.withoutPartition(next, 'w1') } };
  assert.deepEqual(M.partitionsOf(cleared), []);
});

test('partitionAt finds the partition near a tap and misses far taps', () => {
  const markups = [{ id: 'r1', type: 'area', vertices_pt: [[0, 0], [20, 0], [20, 10], [0, 10]], attrs: { kind: 'room', partitions: [{ id: 'w1', a: [5, 0], b: [5, 10], height_ft: 8 }] } }];
  const hit = S.partitionAt(markups, [5.2, 5], 0.5);
  assert.equal(hit.partition.id, 'w1');
  assert.equal(hit.room.id, 'r1');
  assert.equal(S.partitionAt(markups, [9, 5], 0.5), null);
});

test('sketchSaveConflict: same drawing means adopt the new revision; a different drawing means ask', () => {
  const doc = { markups: [{ id: 'r1', type: 'area', vertices_pt: [[0, 0], [1, 0], [1, 1]], appearance: { attrs: { kind: 'room' } } }] };
  assert.equal(M.sketchSaveConflict(null, null), 'same');
  assert.equal(M.sketchSaveConflict(null, { markups: [] }), 'same');
  assert.equal(M.sketchSaveConflict(doc, JSON.parse(JSON.stringify(doc))), 'same');
  const moved = JSON.parse(JSON.stringify(doc));
  moved.markups[0].vertices_pt[0] = [0, 1];
  assert.equal(M.sketchSaveConflict(doc, moved), 'changed');
  assert.equal(M.sketchSaveConflict(null, doc), 'changed');
  assert.equal(M.sketchSaveConflict(doc, null), 'changed');
});

test('pointInPolygon still reads a room outline (partition host lookup)', () => {
  assert.equal(pointInPolygon([5, 5], [[0, 0], [20, 0], [20, 10], [0, 10]]), true);
  assert.equal(pointInPolygon([25, 5], [[0, 0], [20, 0], [20, 10], [0, 10]]), false);
});
