// test/field.plan.fill.raster.test.js - BB-A13 magic fill against the REAL editor raster path: the fixture PDF rendered
// by renderPage (src/field/plan-raster.js, the server's own pipeline) to its JPEG, decoded back to pixels the way the
// browser editor reads them (public/field-plan.js pagePixels), then filled with public/field-plan-fill.js.
//
// The regression that matters: a degraded decode. If the browser hands the editor a bitmap that was decoded at half
// resolution and upscaled (a downscaled image decode reused for the same URL), the fixture's 1 pt grey diagonals blur
// into a soft band whose core sits ABOVE the ink threshold, and the shipped fill leaked across both diagonals and
// returned the whole rectangle (298,317 sq ft in the Dec 1 live acceptance, vs the ~74,800 sq ft triangle). The 2 pt
// black border survives the same blur, so the leak stops at the rectangle and looks like a plausible area. The fill's
// barrier therefore closes hairline gaps: a not-quite-paper pixel with linework support on BOTH sides of an axis is a
// barrier too (see floodRegion's gap closing in field-plan-fill.js).
import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { renderPage } from '../src/field/plan-raster.js';
import { floodRegion, floodMask } from '../public/field-plan-fill.js';
import { pxToPt } from '../public/field-plan-coords.js';

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
// Page 1 of the fixture: 2592x1728 pt, rectangle inset 72 pt, an X of 1 pt grey diagonals, scale 1 in = 20 ft.
// The top triangle's geometric area is (2448 x 1584 pt) / 4 x (20/72 ft/pt)^2 = 74,800 sq ft.
const PAGE = { crop_box: [0, 0, 2592, 1728], rotation: 0, raster_px_per_pt: 1.54321 };
const FT_PER_PT = 20 / 72;
const CENTROID = [2000, 518]; // top triangle centroid in raster px (4000x2667)
const shoelace = (ring) => Math.abs(ring.reduce((a, p, i) => { const q = ring[(i + 1) % ring.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
const ringSqft = (r) => shoelace(r.ringPx.map((p) => pxToPt(p, PAGE))) * FT_PER_PT * FT_PER_PT;

async function editorCanvas() {
  const r = await renderPage(TWO, 0);
  assert.equal(r.width, 4000); assert.equal(r.height, 2667);
  const img = await loadImage(r.jpeg);
  const c = createCanvas(r.width, r.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, r.width, r.height);
  return { canvas: c, width: r.width, height: r.height };
}
async function editorPixels() {
  const { canvas, width, height } = await editorCanvas();
  return { data: canvas.getContext('2d').getImageData(0, 0, width, height).data, width, height };
}

// The degraded decode: shrink the true raster to half size, then draw it back up to full size with smoothing on,
// exactly what an upscaled low-resolution decode puts under the editor's getImageData.
async function halfResolutionPixels() {
  const { canvas: src, width, height } = await editorCanvas();
  const small = createCanvas(width / 2, Math.floor(height / 2));
  small.getContext('2d').drawImage(src, 0, 0, small.width, small.height);
  const big = createCanvas(width, height);
  const bx = big.getContext('2d');
  bx.imageSmoothingEnabled = true;
  bx.drawImage(small, 0, 0, width, height);
  return { data: bx.getImageData(0, 0, width, height).data, width, height };
}

test('fill on the real editor raster: the top triangle of the fixture page', async () => {
  const px = await editorPixels();
  const r = floodRegion(px.data, px.width, px.height, CENTROID);
  assert.equal(r.ok, true);
  const sqft = ringSqft(r);
  assert.ok(sqft > 73500 && sqft < 76500, `ring area ${sqft.toFixed(0)} sq ft is the triangle (~74,800), not the rectangle (~299,200)`);
});

test('fill on a half-resolution decode: the diagonals still seal (live-acceptance regression)', async () => {
  const px = await halfResolutionPixels();
  const r = floodRegion(px.data, px.width, px.height, CENTROID);
  assert.equal(r.ok, true);
  const sqft = ringSqft(r);
  assert.ok(sqft > 70000 && sqft < 80000, `ring area ${sqft.toFixed(0)} sq ft is still the triangle, not the whole rectangle (~298,300)`);
  const m = floodMask(px.data, px.width, px.height, CENTROID);
  assert.ok(m, 'mask exists');
  assert.equal(m.mask[2148 * px.width + 2000], 0, 'bottom triangle not filled');
  assert.equal(m.mask[1333 * px.width + 740], 0, 'left triangle not filled');
  assert.equal(m.mask[1333 * px.width + 3260], 0, 'right triangle not filled');
});

test('fill refusals hold on both rasters: a click in the open margin is not a closed region', async () => {
  for (const px of [await editorPixels(), await halfResolutionPixels()]) {
    assert.deepEqual(floodRegion(px.data, px.width, px.height, [2000, 50]), { ok: false, reason: 'region-not-closed' });
  }
});
