// Marks on an estimate plan. No database: the cleaner, the hit test, the lasso, the eraser and a move.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../public/field-sketch-annotations.js';

const fmt = { color: '#112233', stroke_px: 4 };
const text = { id: 't', kind: 'text', x: 0, y: 0, w: 4, h: 2, text: 'Note', ...fmt, font_px: 18, bold: true };
const line = { id: 'l', kind: 'line', x: 0, y: 0, x2: 10, y2: 0, ...fmt };
const pen = { id: 'p', kind: 'pen', points: [[0, 0], [1, 0], [2, 0]], ...fmt };
const hi = { id: 'h', kind: 'highlighter', points: [[20, 20], [22, 20]], ...fmt };
const rect = { id: 'r', kind: 'rect', x: 0, y: 0, w: 4, h: 4, ...fmt, fill: '#ffffff' };

test('clean keeps one of each kind, fills defaults, and drops a key it does not know', () => {
  const callout = { id: 'c', kind: 'callout', x: 1, y: 1, w: 6, h: 2, leader_x: 0, leader_y: 0, text: 'Look', font_px: 12, italic: true, extra: 'no' };
  const arrow = { id: 'a', kind: 'arrow', x: 0, y: 0, x2: 3, y2: 4 };
  const ellipse = { id: 'e', kind: 'ellipse', x: 2, y: 2, w: 5, h: 3, fill: '#abcdef' };
  const photo = { id: 'ph', kind: 'photo', x: 8, y: 8, w: 10, h: 6, doc_id: 15, color: '#AABBCC' };
  const cleaned = A.cleanAnnotationList([text, callout, line, arrow, rect, ellipse, pen, hi, photo]);
  assert.equal(cleaned.error, undefined);
  assert.equal(cleaned.annotations.length, 9);
  assert.equal(cleaned.annotations[0].bold, true);
  assert.equal(cleaned.annotations[0].font_px, 18);
  assert.equal(cleaned.annotations[1].extra, undefined);
  assert.equal(cleaned.annotations[1].leader_x, 0);
  assert.equal(cleaned.annotations[1].italic, true);
  assert.equal(cleaned.annotations[3].stroke_px, A.DEFAULT_STROKE_PX, 'a missing stroke becomes the format default');
  assert.equal(cleaned.annotations[3].color, A.DEFAULT_COLOR);
  assert.equal(cleaned.annotations[8].color, '#aabbcc');
  assert.equal(cleaned.annotations[8].doc_id, 15);
  assert.deepEqual(A.cleanAnnotationList([]).annotations, []);
});

test('clean rejects a mark that is not one of the kinds, or a format value outside the lists', () => {
  const bad = (row, needle) => {
    const out = A.cleanAnnotationList([row]);
    assert.match(out.error, needle, JSON.stringify(row));
  };
  bad({ id: 'x', kind: 'cloud', x: 0, y: 0, w: 2, h: 2 }, /kind/);
  bad({ id: 'x', kind: 'line', x: 0, y: 0, x2: 10, y2: 0, color: 'red' }, /color/);
  bad({ id: 'x', kind: 'line', x: 0, y: 0, x2: 10, y2: 0, stroke_px: 3 }, /stroke/);
  bad({ id: 'x', kind: 'line', x: 0, y: 0, x2: 0.1, y2: 0 }, /too short/);
  bad({ id: 'x', kind: 'text', x: 0, y: 0, w: 0.1, h: 2, text: 'A' }, /width/);
  bad({ id: 'x', kind: 'text', x: 0, y: 0, w: 4, h: 2, text: 'A', font_px: 11 }, /font/);
  bad({ id: 'x', kind: 'pen', points: [[0, 0]] }, /points/);
  bad({ id: 'x', kind: 'photo', x: 0, y: 0, w: 4, h: 4 }, /document/);
  bad({ id: 'x', kind: 'callout', x: 0, y: 0, w: 4, h: 2, text: 'A' }, /leader/);
  const dup = A.cleanAnnotationList([line, { ...line }]);
  assert.match(dup.error, /used twice/);
  const many = A.cleanAnnotationList(Array.from({ length: A.MAX_ANNOTATIONS + 1 }, (_, i) => ({ ...line, id: `n${i}`, y: i })));
  assert.match(many.error, /at most/);
  assert.match(A.cleanAnnotationList({}).error, /list/);
});

test('hit testing picks the top mark, a line by its segment, and an ellipse by its interior', () => {
  const under = { ...rect, id: 'under' };
  const over = { ...rect, id: 'over', x: 1, y: 1 };
  const rows = [under, line, over, { id: 'o', kind: 'ellipse', x: 20, y: 0, w: 4, h: 2, color: '#112233', stroke_px: 2 }];
  assert.equal(A.hitAnnotation(rows, [2, 2], 0), 'over');
  assert.equal(A.hitAnnotation(rows, [0.2, 0.2], 0), 'under');
  assert.equal(A.hitAnnotation(rows, [5, 0.2], 0.25), 'l');
  assert.equal(A.hitAnnotation(rows, [5, -1], 0.25), null);
  assert.equal(A.hitAnnotation(rows, [22, 1], 0), 'o');
  assert.equal(A.hitAnnotation(rows, [20, 0], 0), null, 'the corner of the ellipse box is outside the ellipse');
});

test('a lasso selects the mark whose center is inside it and leaves the one outside', () => {
  const square = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const inside = { ...text, id: 'in', x: 2, y: 2 };
  const outside = { ...text, id: 'out', x: 30, y: 30 };
  assert.deepEqual(A.lassoHits([outside, inside, line], square), ['in', 'l']);
  assert.deepEqual(A.lassoHits([inside], [[0, 0], [1, 0]]), [], 'two points are not a lasso');
});

test('the eraser removes the pen and the highlighter it touches and leaves the rectangle and the far stroke', () => {
  const next = A.eraseInk([pen, hi, rect], [[1, 0]], 0.2);
  assert.deepEqual(next.map((a) => a.id), ['h', 'r']);
  assert.deepEqual(A.eraseInk([pen, rect], [[50, 50]], 0.2).map((a) => a.id), ['p', 'r']);
});

test('a move shifts a line, a callout leader and a pen point by the same amount', () => {
  const moved = A.translateAnnotation({ ...line }, 2, -1);
  assert.deepEqual([moved.x, moved.y, moved.x2, moved.y2], [2, -1, 12, -1]);
  const call = A.translateAnnotation({ id: 'c', kind: 'callout', x: 1, y: 1, w: 4, h: 2, leader_x: 0, leader_y: 8, text: 'A' }, 1, 1);
  assert.deepEqual([call.x, call.y, call.leader_x, call.leader_y], [2, 2, 1, 9]);
  assert.deepEqual(A.translateAnnotation(pen, 3, 4).points, [[3, 4], [4, 4], [5, 4]]);
});
