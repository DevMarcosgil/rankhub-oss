// test/field.plan.fill.pure.test.js - Bluebeam BB-A13 magic fill: the pure flood fill on a synthetic bitmap
// (public/field-plan-fill.js) and the reducer's fill-area action (public/field-plan-state.js). No DOM, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { floodRegion, floodMask, simplifyRing } from '../public/field-plan-fill.js';
import { createPlanState, reduce, serializePage, sheetTotals } from '../public/field-plan-state.js';

// ---------- synthetic bitmaps: white paper, black linework drawn pixel by pixel ----------
function bitmap(w, h) {
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  const set = (x, y) => { const i = (y * w + x) * 4; rgba[i] = rgba[i + 1] = rgba[i + 2] = 0; };
  const line = (x0, y0, x1, y1) => { // Bresenham, 1 px
    const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx - dy;
    for (;;) { set(x0, y0); if (x0 === x1 && y0 === y1) break; const e2 = 2 * err; if (e2 > -dy) { err -= dy; x0 += sx; } if (e2 < dx) { err += dx; y0 += sy; } }
  };
  const rect = (x0, y0, x1, y1) => { line(x0, y0, x1, y0); line(x1, y0, x1, y1); line(x1, y1, x0, y1); line(x0, y1, x0, y0); };
  return { rgba, line, rect };
}
const shoelace = (ring) => Math.abs(ring.reduce((a, p, i) => { const q = ring[(i + 1) % ring.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;

test('fill: a click inside the triangle a diagonal cuts across a rectangle fills that triangle', () => {
  const b = bitmap(100, 80);
  b.rect(10, 10, 90, 60);
  b.line(10, 10, 90, 60); // the diagonal: two triangles of 80 x 50 px, 2000 px^2 each
  const r = floodRegion(b.rgba, 100, 80, [60, 25]); // above the diagonal
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.pixelArea - 2000) / 2000 < 0.1, `pixelArea ${r.pixelArea} within 10% of 2000`);
  assert.ok(r.ringPx.length >= 3 && r.ringPx.length <= 6, `simplified ring is the triangle, got ${r.ringPx.length} points`);
  assert.ok(Math.abs(shoelace(r.ringPx) - 2000) / 2000 < 0.1, 'ring area tracks the triangle');
  assert.deepEqual(r.cutoutsPx, []);
});

test('fill: a click in the open margin outside the rectangle is not a closed region', () => {
  const b = bitmap(100, 80);
  b.rect(10, 10, 90, 60);
  assert.deepEqual(floodRegion(b.rgba, 100, 80, [2, 2]), { ok: false, reason: 'region-not-closed' });
});

test('fill: a seed exactly on a line is nudged to the nearest fillable pixel', () => {
  const b = bitmap(100, 80);
  b.rect(10, 10, 90, 60);
  const m = floodMask(b.rgba, 100, 80, [50, 10]); // (50, 10) is the rectangle's top edge
  assert.ok(m, 'a fillable pixel exists within the search radius');
  assert.notDeepEqual(m.seed, [50, 10]);
  // The nudge lands one pixel above the line here, on the open side, so the region reads as not closed.
  assert.deepEqual(floodRegion(b.rgba, 100, 80, [50, 10]), { ok: false, reason: 'region-not-closed' });
  // A seed on a line with no fillable pixel nearby at all reports seed-on-linework.
  const solid = new Uint8ClampedArray(20 * 20 * 4).fill(0);
  for (let i = 3; i < solid.length; i += 4) solid[i] = 255; // opaque black everywhere: no fillable pixel exists
  assert.deepEqual(floodRegion(solid, 20, 20, [10, 10]), { ok: false, reason: 'seed-on-linework' });
});

test('fill: a rectangle drawn inside a rectangle comes back as one cutout', () => {
  const b = bitmap(100, 80);
  b.rect(10, 10, 90, 70);
  b.rect(40, 30, 60, 50); // an ink island (a column in the room)
  const r = floodRegion(b.rgba, 100, 80, [20, 20]);
  assert.equal(r.ok, true);
  assert.equal(r.pixelArea, 4220); // 79 x 59 interior minus the island's 21 x 21 footprint
  assert.equal(r.cutoutsPx.length, 1);
  assert.ok(Math.abs(shoelace(r.cutoutsPx[0]) - 21 * 21) <= 21 * 21 * 0.15, 'cutout covers the island');
  assert.ok(Math.abs(shoelace(r.ringPx) - 80 * 60) <= 80 * 60 * 0.05, 'outer ring covers the room outline');
});

test('simplifyRing: collinear points drop and a noisy outline collapses under the vertex cap', () => {
  const straight = simplifyRing([[0, 0], [5, 0], [10, 0], [10, 10], [0, 10]], 1.5);
  assert.deepEqual(straight, [[0, 0], [10, 0], [10, 10], [0, 10]]);
  const noisy = [];
  for (let i = 0; i < 720; i++) { const t = (i / 720) * Math.PI * 2; noisy.push([50 + 40 * Math.cos(t) + (i % 2), 50 + 40 * Math.sin(t)]); }
  const r = floodRegion(new Uint8ClampedArray(0), 0, 0, [0, 0]); // guard: a bad bitmap never throws
  assert.equal(r.ok, false);
  const simple = simplifyRing(noisy, 1.5);
  assert.ok(simple.length >= 8 && simple.length < 60, `circle simplified to ${simple.length} points`);
});

// ---------- the reducer's fill-area action ----------
let n = 0;
const idgen = () => `id${++n}`;
// Same fixture page as test/measure-plan-editor.pure.test.js: 100 x 50 pt, 0.5 ft per pt.
const PAGE = { id: 7, page_no: 1, status: 'ready', crop_box: [0, 0, 100, 50], width_pt: 100, height_pt: 50, rotation: 0, raster_px_per_pt: 2, scale: { ft_per_pt: 0.5, ratio_text: '1 in = 36 ft' } };
const fresh = () => createPlanState({ measure: { id: 3, revision: 4 }, pages: [PAGE], markups: [] }, { idgen });

test('fill-area: a traced square becomes a closed area markup and totals read its square feet', () => {
  let s = reduce(fresh(), { type: 'select-tool', tool: 'fill' });
  assert.equal(s.tool, 'fill');
  s = reduce(s, { type: 'fill-area', vertices_pt: [[10, 10], [30, 10], [30, 30], [10, 30]] }); // 20 pt side = 10 ft
  assert.equal(s.markups.length, 1);
  const m = s.markups[0];
  assert.equal(m.type, 'area');
  assert.equal(m.closed, true);
  assert.equal(m.subject, 'Area');
  assert.equal(m.vertex_ids.length, 4);
  assert.equal(m.seg_tags.length, 4);
  assert.equal(m.attrs.cutouts, undefined);
  assert.equal(s.dirty, true);
  const wire = serializePage(s, 7);
  assert.equal(wire.markups.length, 1);
  assert.equal(wire.markups[0].type, 'area');
  assert.equal(wire.markups[0].appearance.closed, true);
  const totals = sheetTotals(s);
  assert.equal(totals.area_sqft, 100); // (20 pt x 0.5 ft/pt)^2
  assert.deepEqual(totals.by_subject, [{ subject: 'Area', length_ft: 0, area_sqft: 100, count: 0 }]);
});

test('fill-area: valid cutouts ride along and subtract; invalid cutouts are omitted, not fatal', () => {
  const ring = [[0, 0], [40, 0], [40, 40], [0, 40]];
  const hole = [[10, 10], [20, 10], [20, 20], [10, 20]];
  let s = reduce(fresh(), { type: 'fill-area', vertices_pt: ring, cutouts_pt: [hole] });
  assert.deepEqual(s.markups[0].attrs.cutouts, [hole]);
  assert.equal(sheetTotals(s).area_sqft, (40 * 40 - 10 * 10) * 0.25);
  const outside = [[60, 60], [70, 60], [70, 70], [60, 70]]; // not inside the ring: cutoutError refuses it
  s = reduce(fresh(), { type: 'fill-area', vertices_pt: ring, cutouts_pt: [outside] });
  assert.equal(s.markups.length, 1);
  assert.equal(s.markups[0].attrs.cutouts, undefined);
});

test('fill-area: a self-crossing or degenerate ring leaves the state unchanged', () => {
  const s0 = fresh();
  const bowtie = reduce(s0, { type: 'fill-area', vertices_pt: [[0, 0], [20, 20], [20, 0], [0, 20]] });
  assert.equal(bowtie, s0);
  const two = reduce(s0, { type: 'fill-area', vertices_pt: [[0, 0], [10, 10]] });
  assert.equal(two, s0);
  const flat = reduce(s0, { type: 'fill-area', vertices_pt: [[0, 0], [10, 0], [20, 0]] });
  assert.equal(flat, s0);
});
