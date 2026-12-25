// Saved-shape placement and the plan-name / tray rules (S9). No database: the numbers are the ones the page and the server share.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../public/field-sketch-shapes.js';
import { nextPlanName, planLabel, splitShapeTray, SHAPE_TRAY } from '../src/field/estimating.js';

const row = (id, name, pts, attrs = {}) => ({ id, type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: [], attrs: { name, ...attrs } } });

test('a saved shape keeps its name on an empty plan, parks at the given corner, and a hole stays on its face', () => {
  let n = 0;
  const rows = [
    row('f', 'Main', [[0, 0], [10, 0], [10, 8], [0, 8]], { kind: 'roof_face', area_id: 3 }),
    row('h', 'Sky', [[1, 1], [3, 1], [3, 2], [1, 2]], { kind: 'hole', parent: 'f', area_id: 4 }),
  ];
  const out = S.placeSaved(rows, [], { idgen: () => `n${++n}`, origin: [24, 5] });
  assert.equal(out[0].appearance.attrs.name, 'Main');
  assert.equal(out[0].appearance.attrs.area_id, undefined, 'a placed shape makes a new area on save');
  assert.deepEqual(out[0].vertices_pt[0], [24, 5]);
  assert.deepEqual(out[1].vertices_pt[0], [25, 6]);
  assert.equal(out[1].appearance.attrs.parent, out[0].id);
  assert.notEqual(out[1].id, 'h');
});

test('a saved shape whose name is already on the plan gets the next free name', () => {
  let n = 0;
  const rows = [row('a', 'Kitchen', [[0, 0], [4, 0], [4, 4], [0, 4]], { kind: 'room' })];
  const existing = [{ attrs: { name: 'Kitchen' }, vertices_pt: [[0, 0], [4, 0], [4, 4], [0, 4]] }];
  const out = S.placeSaved(rows, existing, { idgen: () => `n${++n}`, origin: [10, 10] });
  assert.equal(out[0].appearance.attrs.name, 'Kitchen 2');
});

test('the tray is the first 8 names and the drop-down is the rest', () => {
  const shapes = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, name: `Shape ${String(i + 1).padStart(2, '0')}` }));
  const split = splitShapeTray(shapes);
  assert.equal(SHAPE_TRAY, 8);
  assert.deepEqual(split.tray.map((s) => s.name), shapes.slice(0, 8).map((s) => s.name));
  assert.deepEqual(split.more.map((s) => s.id), [9]);
  assert.deepEqual(splitShapeTray(shapes.slice(0, 3)).more, []);
  assert.deepEqual(splitShapeTray(null), { tray: [], more: [] });
});

test('a new plan is named Floor plan, then Floor plan 2, and a blank name counts as the first', () => {
  assert.equal(planLabel('floor', ''), 'Floor plan');
  assert.equal(planLabel('roof', 'Upper'), 'Upper');
  assert.equal(nextPlanName('floor', []), 'Floor plan');
  assert.equal(nextPlanName('floor', ['']), 'Floor plan 2');
  assert.equal(nextPlanName('roof', ['Roof plan', 'Roof plan 2']), 'Roof plan 3');
});
