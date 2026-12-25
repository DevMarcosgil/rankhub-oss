// Sheet image crop (src/field/plan-sheet-image.js): region parsing, clamping, rotation mapping, output size. DB-free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { cutSheet, regionToPixels, parseRegion, parseMaxEdge, SheetImageError, DEFAULT_MAX_EDGE } from '../src/field/plan-sheet-image.js';

// A raster like the job writes: crop box 200 x 100 pt at 2 px/pt. Rotation 0 -> 400 x 200 px; 90/270 -> 200 x 400 px.
const BOX = [0, 0, 200, 100];
const PXPT = 2;
const page = (rotation, crop_box = BOX) => ({ crop_box, rotation, raster_px_per_pt: PXPT });
async function raster(w, h, paint) {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  paint(ctx, w, h);
  return c.encode('jpeg', 95);
}
const centerRgb = async (jpeg) => {
  const img = await loadImage(jpeg);
  const c = createCanvas(img.width, img.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(Math.floor(img.width / 2), Math.floor(img.height / 2), 1, 1).data;
  return d[0] > 150 && d[1] < 100 && d[2] < 100 ? 'red' : d[2] > 150 && d[0] < 100 ? 'blue' : `other(${d[0]},${d[1]},${d[2]})`;
};

test('parseRegion: four numbers in an array or a comma string; everything else is bad_region', () => {
  assert.deepEqual(parseRegion('10,20,110,120'), [10, 20, 110, 120]);
  assert.deepEqual(parseRegion([1, 2, 3.5, 4.5]), [1, 2, 3.5, 4.5]);
  assert.equal(parseRegion(undefined), null);
  assert.equal(parseRegion(''), null);
  for (const bad of ['1,2,3', '1,2,3,4,5', 'a,b,c,d', '1,2,3,', ',,,', '5,5,5,9', '5,5,9,5', '9,0,1,5', '0,9,5,1', 'NaN,0,1,1', 'Infinity,0,1,1', [1, 2, 3], [1, 2, 3, null]]) {
    assert.throws(() => parseRegion(bad), (e) => e instanceof SheetImageError && e.code === 'bad_region' && e.statusCode === 400, JSON.stringify(bad));
  }
});

test('parseMaxEdge: default 1568, whole numbers 64 to 4000', () => {
  assert.equal(DEFAULT_MAX_EDGE, 1568);
  assert.equal(parseMaxEdge(undefined), 1568);
  assert.equal(parseMaxEdge('800'), 800);
  assert.equal(parseMaxEdge(4000), 4000);
  for (const bad of [63, 4001, 'abc', 1.5, -5, 0]) assert.throws(() => parseMaxEdge(bad), (e) => e.code === 'bad_max_edge' && e.statusCode === 400, String(bad));
});

test('regionToPixels: whole sheet, a crop, clamping and empty regions (displayed coordinates)', () => {
  const whole = regionToPixels(page(0), null);
  assert.deepEqual(whole.rect, { x: 0, y: 0, w: 400, h: 200 });
  assert.deepEqual(whole.region_pt, [0, 0, 200, 100]);
  assert.deepEqual(whole.sheet_size_pt, [200, 100]);
  // displayed space: origin top-left, x right, y down, points; pixels = points * 2
  assert.deepEqual(regionToPixels(page(0), [20, 10, 70, 60]).rect, { x: 40, y: 20, w: 100, h: 100 });
  const clamped = regionToPixels(page(0), [-50, -50, 1000, 1000]);
  assert.deepEqual(clamped.region_pt, [0, 0, 200, 100]);
  assert.deepEqual(clamped.rect, { x: 0, y: 0, w: 400, h: 200 });
  for (const out of [[300, 0, 400, 50], [0, 200, 50, 300], [-20, -20, 0, 10]]) assert.throws(() => regionToPixels(page(0), out), (e) => e.code === 'empty_region' && e.statusCode === 400, JSON.stringify(out));
});

test('regionToPixels: on a rotated sheet the region is in the displayed (rotated) sheet, with swapped size', () => {
  for (const rot of [90, 270]) {
    assert.deepEqual(regionToPixels(page(rot), null).sheet_size_pt, [100, 200], `rot ${rot}`);
    assert.deepEqual(regionToPixels(page(rot), null).rect, { x: 0, y: 0, w: 200, h: 400 });
    assert.deepEqual(regionToPixels(page(rot), [20, 10, 70, 60]).rect, { x: 40, y: 20, w: 100, h: 100 }, `rot ${rot}`);
    assert.throws(() => regionToPixels(page(rot), [150, 0, 190, 50]), (e) => e.code === 'empty_region', `rot ${rot}: x beyond the displayed width of 100`);
  }
  assert.deepEqual(regionToPixels(page(180), null).sheet_size_pt, [200, 100]);
  // CropBox lower-left is not 0,0: only its size matters
  assert.deepEqual(regionToPixels(page(0, [30, 40, 230, 140]), [20, 10, 70, 60]).rect, { x: 40, y: 20, w: 100, h: 100 });
});
test('cutSheet output size: crop dimensions, max_edge scaling, never enlarged', async () => {
  const jpeg = await raster(400, 200, (ctx) => { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 400, 200); });
  const whole = await cutSheet(jpeg, page(0), {});
  assert.deepEqual([whole.width, whole.height], [400, 200]); // smaller than 1568: not enlarged
  const crop = await cutSheet(jpeg, page(0), { region: [20, 10, 70, 60] });
  assert.deepEqual([crop.width, crop.height], [100, 100]);
  const small = await cutSheet(jpeg, page(0), { maxEdge: 100 });
  assert.deepEqual([small.width, small.height], [100, 50]); // long edge 100, aspect kept
  const cropSmall = await cutSheet(jpeg, page(0), { region: [0, 0, 100, 100], maxEdge: 64 });
  assert.deepEqual([cropSmall.width, cropSmall.height], [64, 64]);
  const big = await raster(4000, 2000, (ctx) => { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 4000, 2000); });
  const bigPage = { crop_box: [0, 0, 2000, 1000], rotation: 0, raster_px_per_pt: 2 };
  const dflt = await cutSheet(big, bigPage, {});
  assert.deepEqual([dflt.width, dflt.height], [1568, 784]); // the default long edge
  const wide = await cutSheet(big, bigPage, { maxEdge: 4000 });
  assert.deepEqual([wide.width, wide.height], [4000, 2000]);
  assert.equal(dflt.jpeg.subarray(0, 2).toString('hex'), 'ffd8');
});

test('cutSheet: region is what the picture shows, at rotation 0, 90, 180 and 270', async () => {
  // The raster is the displayed sheet. Rotation 0 and 180 rasters are 400 x 200 (displayed 200 x 100 pt): left half red, right half blue.
  const lr = await raster(400, 200, (ctx) => { ctx.fillStyle = '#f00'; ctx.fillRect(0, 0, 200, 200); ctx.fillStyle = '#00f'; ctx.fillRect(200, 0, 200, 200); });
  // Rotation 90 and 270 rasters are 200 x 400 (displayed 100 x 200 pt): top half red, bottom half blue.
  const tb = await raster(200, 400, (ctx) => { ctx.fillStyle = '#f00'; ctx.fillRect(0, 0, 200, 200); ctx.fillStyle = '#00f'; ctx.fillRect(0, 200, 200, 200); });
  for (const rot of [0, 180]) {
    assert.equal(await centerRgb((await cutSheet(lr, page(rot), { region: [0, 0, 90, 100] })).jpeg), 'red', `rot ${rot} left`);
    assert.equal(await centerRgb((await cutSheet(lr, page(rot), { region: [110, 0, 200, 100] })).jpeg), 'blue', `rot ${rot} right`);
  }
  for (const rot of [90, 270]) {
    assert.equal(await centerRgb((await cutSheet(tb, page(rot), { region: [0, 0, 100, 90] })).jpeg), 'red', `rot ${rot} top`);
    assert.equal(await centerRgb((await cutSheet(tb, page(rot), { region: [0, 110, 100, 200] })).jpeg), 'blue', `rot ${rot} bottom`);
    const c = await cutSheet(tb, page(rot), { region: [0, 0, 50, 100] }); // 50 x 100 pt shown = 100 x 200 px
    assert.deepEqual([c.width, c.height], [100, 200], `rot ${rot} dimensions`);
  }
});

test('N1: pixel to point uses region_pt and image_px of the reply, so a downscaled image maps back to the right detail', async () => {
  // A 2592 x 1728 pt style sheet in miniature: 1000 x 600 pt at 1.5 px/pt = 1500 x 900 px, a blue mark at point (700, 400), shown at max_edge 500.
  const pg = { crop_box: [0, 0, 1000, 600], rotation: 0, raster_px_per_pt: 1.5 };
  const src = await raster(1500, 900, (ctx) => { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1500, 900); ctx.fillStyle = '#00f'; ctx.fillRect(1050 - 30, 600 - 30, 60, 60); });
  const shown = await cutSheet(src, pg, { maxEdge: 500 });
  assert.deepEqual([shown.width, shown.height], [500, 300]);
  // find the mark in the picture the AI sees
  const img = await loadImage(shown.jpeg);
  const c = createCanvas(img.width, img.height); const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, img.width, img.height).data;
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) { const i = (y * img.width + x) * 4; if (d[i + 2] > 150 && d[i] < 100) { sx += x; sy += y; n++; } }
  assert.ok(n > 20);
  const px = sx / n, py = sy / n;
  // the documented formula, with the names the reply carries: image_px and region_pt
  const image_px = [shown.width, shown.height], region_pt = shown.region_pt;
  const x = region_pt[0] + px * (region_pt[2] - region_pt[0]) / image_px[0];
  const y = region_pt[1] + py * (region_pt[3] - region_pt[1]) / image_px[1];
  assert.ok(Math.abs(x - 700) < 4 && Math.abs(y - 400) < 4, `maps to ${x.toFixed(1)}, ${y.toFixed(1)}`);
  assert.ok(Math.abs(px / pg.raster_px_per_pt - 700) > 100, 'dividing by raster_px_per_pt would have missed by a long way');
  const zoom = await cutSheet(src, pg, { region: [x - 10, y - 10, x + 10, y + 10], maxEdge: 4000 });
  assert.equal(await centerRgb(zoom.jpeg), 'blue');
});
