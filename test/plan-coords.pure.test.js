// test/plan-coords.pure.test.js - raster pixel <-> PDF point helper for plan takeoff (pure, no DOM).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rasterSize, ptToPx, pxToPt, normalizeRotation } from '../public/field-plan-coords.js';

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${a} is not within ${tol} of ${b}`);
const closePt = (a, b) => { close(a[0], b[0]); close(a[1], b[1]); };

const page = (rotation, crop_box = [0, 0, 100, 50], raster_px_per_pt = 2) => ({ width_pt: 100, height_pt: 50, rotation, crop_box, raster_px_per_pt });

test('rotation 0: rasterSize and corners (y flips)', () => {
  const p = page(0);
  assert.deepEqual(rasterSize(p, 2), { w: 200, h: 100 });
  closePt(ptToPx([0, 0], p), [0, 100]);
  closePt(ptToPx([100, 50], p), [200, 0]);
});

test('rotation 90: sizes swap, bottom-left goes to top-left', () => {
  const p = page(90);
  assert.deepEqual(rasterSize(p, 2), { w: 100, h: 200 });
  closePt(ptToPx([0, 0], p), [0, 0]);
  closePt(ptToPx([100, 0], p), [0, 200]);
});

test('rotation 180: bottom-left goes to top-right', () => {
  const p = page(180);
  assert.deepEqual(rasterSize(p, 2), { w: 200, h: 100 });
  closePt(ptToPx([0, 0], p), [200, 0]);
  closePt(ptToPx([100, 50], p), [0, 100]);
});

test('rotation 270: sizes swap, bottom-left goes to bottom-right', () => {
  const p = page(270);
  assert.deepEqual(rasterSize(p, 2), { w: 100, h: 200 });
  closePt(ptToPx([0, 0], p), [100, 200]);
  closePt(ptToPx([100, 0], p), [100, 0]);
});

test('crop offset: pt origin is the CropBox lower-left', () => {
  const p = page(0, [100, 100, 200, 150]);
  closePt(ptToPx([0, 0], p), [0, 100]);
});

test('rotation is normalised (-90, 450, 360)', () => {
  assert.equal(normalizeRotation(-90), 270);
  assert.equal(normalizeRotation(450), 90);
  assert.equal(normalizeRotation(360), 0);
  closePt(ptToPx([100, 0], page(-90)), ptToPx([100, 0], page(270)));
  closePt(ptToPx([100, 0], page(450)), ptToPx([100, 0], page(90)));
  assert.deepEqual(rasterSize(page(-90), 2), rasterSize(page(270), 2));
});

test('rasterSize rounds with Math.round', () => {
  assert.deepEqual(rasterSize(page(0, [0, 0, 100.3, 50.2]), 1), { w: 100, h: 50 });
  assert.deepEqual(rasterSize(page(0, [0, 0, 100.5, 50.5]), 1), { w: 101, h: 51 });
});

test('pxToPt(ptToPx(p)) round-trips 20 fixed points at all four rotations', () => {
  const pts = [];
  for (let i = 0; i < 20; i++) pts.push([(i * 37.3) % 612, (i * 53.9 + 11) % 792]); // deterministic spread
  for (const rotation of [0, 90, 180, 270]) {
    const p = { width_pt: 712, height_pt: 892, rotation, crop_box: [100, 100, 712, 892], raster_px_per_pt: 1.75 };
    for (const pt of pts) {
      closePt(pxToPt(ptToPx(pt, p), p), pt);
      closePt(ptToPx(pxToPt(pt, p), p), pt);
    }
  }
});

test('stored raster_w/raster_h are accepted and absent ones are computed', () => {
  const p = { ...page(90), raster_w: 100, raster_h: 200 };
  closePt(ptToPx([100, 0], p), [0, 200]);
});
