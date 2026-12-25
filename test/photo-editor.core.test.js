// test/photo-editor.core.test.js — lane 4: pure geometry + undo/redo helpers of the annotation editor
// (public/photo-editor-core.js). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../public/photo-editor-core.js';

test('normalize / denormalize round-trip on any size, clamped to 0..1', () => {
  assert.deepEqual(core.normalize([200, 150], 400, 300), [0.5, 0.5]);
  assert.deepEqual(core.denormalize([0.5, 0.5], 1600, 1200), [800, 600]);
  const p = core.normalize([123, 77], 640, 480);
  const back = core.denormalize(p, 640, 480);
  assert.ok(Math.abs(back[0] - 123) < 0.1 && Math.abs(back[1] - 77) < 0.1);
  // Same shape re-renders at another size proportionally.
  assert.deepEqual(core.denormalizeAll(core.normalizeAll([[100, 100], [300, 200]], 400, 400), 800, 800), [[200, 200], [600, 400]]);
  assert.deepEqual(core.normalize([-20, 999], 400, 300), [0, 1], 'outside the image clamps to the edge');
  assert.throws(() => core.normalize([1, 1], 0, 10));
});

test('History: push, undo, redo, push clears redo, clear is undoable', () => {
  const h = new core.History();
  assert.equal(h.canUndo, false);
  assert.equal(h.undo(), null);
  h.push({ id: 1 }).push({ id: 2 });
  assert.deepEqual(h.undo(), { id: 2 });
  assert.deepEqual(h.toJSON(), [{ id: 1 }]);
  assert.equal(h.canRedo, true);
  assert.deepEqual(h.redo(), { id: 2 });
  assert.deepEqual(h.toJSON(), [{ id: 1 }, { id: 2 }]);
  h.undo(); h.push({ id: 3 });
  assert.equal(h.canRedo, false, 'a new op drops the redo stack');
  assert.deepEqual(h.toJSON(), [{ id: 1 }, { id: 3 }]);
  h.clear();
  assert.deepEqual(h.toJSON(), []);
  h.redo(); h.redo();
  assert.deepEqual(h.toJSON(), [{ id: 1 }, { id: 3 }], 'clear can be redone back op by op');
  const seeded = new core.History([{ id: 9 }]);
  assert.equal(seeded.canUndo, true);
});

test('shapes: rect from corners, arrow head, meaningful ops, rotation, crop, filters, stamp, data URL size', () => {
  assert.deepEqual(core.rectFrom([0.8, 0.9], [0.2, 0.1]), { x: 0.2, y: 0.1, w: 0.6000000000000001, h: 0.8 });
  const [l, r] = core.arrowHead([0, 0], [10, 0], 5);
  assert.ok(l[0] < 10 && r[0] < 10 && l[1] * r[1] < 0, 'head points back on both sides of the shaft');
  assert.equal(core.isMeaningful({ type: 'rect', points: [[0.1, 0.1], [0.1, 0.1]] }), false, 'a click is not a box');
  assert.equal(core.isMeaningful({ type: 'rect', points: [[0.1, 0.1], [0.3, 0.3]] }), true);
  assert.equal(core.isMeaningful({ type: 'text', points: [[0.1, 0.1]], text: ' ' }), false);
  assert.equal(core.isMeaningful({ type: 'bogus', points: [] }), false);
  assert.deepEqual(core.rotatedSize(400, 300, 90), { w: 300, h: 400 });
  assert.deepEqual(core.rotatedSize(400, 300, 180), { w: 400, h: 300 });
  assert.deepEqual(core.rotatedSize(400, 300, -90), { w: 300, h: 400 });
  assert.deepEqual(core.cropPixels({ x: 0.5, y: 0.5, w: 0.9, h: 0.9 }, 400, 300), { x: 200, y: 150, w: 200, h: 150 }, 'crop clamps to the image');
  assert.equal(core.filterString({ brightness: 120, contrast: 90, saturation: 0 }), 'brightness(120%) contrast(90%) saturate(0%)');
  assert.equal(core.filterString(), 'brightness(100%) contrast(100%) saturate(100%)');
  assert.equal(core.stampText(new Date(2026, 9, 4, 9, 5)), '2026-10-04 09:05');
  assert.equal(core.dataUrlBytes(`data:image/jpeg;base64,${Buffer.from('hello!!').toString('base64')}`), 7);
  assert.equal(core.strokePx(core.SIZES.thick, 1000), 16);
  assert.equal(core.strokePx(0.0001, 100), 1, 'never thinner than 1 px');
});

test('renderOps draws every tool through the 2D context API (recorded)', () => {
  const calls = [];
  const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : (k === 'measureText' ? () => ({ width: 40 }) : (...a) => calls.push([k, ...a]))), set: (t, k, v) => { t[k] = v; return true; } });
  const ops = core.TOOLS.map((type) => ({ type, color: 'red', size: core.SIZES.medium, points: ['text', 'stamp', 'logo'].includes(type) ? [[0.5, 0.5]] : [[0.1, 0.1], [0.4, 0.4]], text: 'Hi' }));
  core.renderOps(ctx, ops, 200, 100);
  const names = calls.map((c) => c[0]);
  for (const n of ['lineTo', 'arc', 'strokeRect', 'fillText', 'fillRect']) assert.ok(names.includes(n), `${n} was drawn`);
  const rect = calls.find((c) => c[0] === 'strokeRect');
  assert.deepEqual(rect.slice(1).map(Math.round), [20, 10, 60, 30], 'relative coords scaled to the surface');
});
