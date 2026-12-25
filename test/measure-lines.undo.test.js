// test/measure-lines.undo.test.js - no database, no browser. Undo in Draw lines mode takes back exactly one segment.
// Level tested: the page's snapshot stack (public/field-history.js, the stack public/field-measure.js commit/undo/redo run on)
// driven by the real segment code (public/field-topology.js addSegment). public/field-measure.js itself imports MapLibre and
// Terra Draw and reads the DOM, so the click-through (tap Undo in the browser) stays with test/measure-lines-touch.phone.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSegment } from '../public/field-topology.js';
import { commitSnapshot, undoSnapshot, redoSnapshot, MAX_HISTORY } from '../public/field-history.js';
import { offsetLngLat } from '../public/field-geometry.js';

const O = [-84.2947, 37.7479];
const P = (e, n) => offsetLngLat(O, e, n);
const serialize = (s) => JSON.stringify({ facets: s.facets, edgeTypes: s.edgeTypes, lines: s.lines }); // same shape as field-measure.js
const ids = (s) => s.lines.map((l) => l.id);

// A page state like field-measure.js: the committed JSON in `last`, earlier commits in `history`.
function page() {
  const s = { facets: [], edgeTypes: {}, lines: [], history: [], future: [], last: '' };
  s.last = serialize(s);
  const commit = () => commitSnapshot(s, serialize(s));
  const draw = (id, a, b) => { Object.assign(s, pick(addSegment(s, id, a, b))); commit(); }; // one tap pair = one commit
  const pick = (r) => ({ lines: r.lines, facets: r.facets, edgeTypes: r.edgeTypes });
  const restore = (json) => { if (json) Object.assign(s, JSON.parse(json)); };
  return { s, draw, undo: () => restore(undoSnapshot(s)), redo: () => restore(redoSnapshot(s)) };
}

test('add 3 segments, undo once: 2 segments remain, the same ids, the third is gone', () => {
  const p = page();
  p.draw('a', P(0, 0), P(40, 0));
  p.draw('b', P(40, 0), P(40, 30));
  p.draw('c', P(40, 30), P(0, 30));
  assert.deepEqual(ids(p.s), ['a', 'b', 'c']);
  const before = JSON.stringify(p.s.lines.slice(0, 2));
  p.undo();
  assert.equal(p.s.lines.length, 2);
  assert.deepEqual(ids(p.s), ['a', 'b']);
  assert.equal(JSON.stringify(p.s.lines), before, 'the two kept segments are untouched');
});

test('undo is one step at a time; redo brings the same segment back; a new segment clears redo', () => {
  const p = page();
  p.draw('a', P(0, 0), P(40, 0));
  p.draw('b', P(40, 0), P(40, 30));
  p.draw('c', P(40, 30), P(0, 30));
  p.undo(); p.undo();
  assert.deepEqual(ids(p.s), ['a']);
  p.redo();
  assert.deepEqual(ids(p.s), ['a', 'b']);
  p.draw('d', P(0, 0), P(0, 30)); // drawing after an undo drops the redo branch
  assert.deepEqual(ids(p.s), ['a', 'b', 'd']);
  assert.equal(p.s.future.length, 0);
  p.redo();
  assert.deepEqual(ids(p.s), ['a', 'b', 'd'], 'nothing to redo');
});

test('a segment that crosses another is split in two but is still ONE undo step', () => {
  const p = page();
  p.draw('a', P(0, 0), P(40, 0));
  p.draw('b', P(20, -10), P(20, 10)); // crosses a in the middle: a splits, b splits
  assert.ok(p.s.lines.length > 2, 'the crossing made extra pieces');
  p.undo();
  assert.deepEqual(ids(p.s), ['a'], 'one undo removes the whole tap pair and the split it caused');
  assert.equal(p.s.lines[0].b[0], P(40, 0)[0], 'a is whole again');
});

test('undo with nothing drawn does nothing; history is capped', () => {
  const p = page();
  p.undo();
  assert.deepEqual(ids(p.s), []);
  const h = { history: [], future: [], last: 'x' };
  for (let i = 0; i < MAX_HISTORY + 20; i++) commitSnapshot(h, `s${i}`);
  assert.equal(h.history.length, MAX_HISTORY);
  assert.equal(undoSnapshot(h), `s${MAX_HISTORY + 18}`);
});
