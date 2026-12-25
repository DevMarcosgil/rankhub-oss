// Square footage (GLA) math, pure. Hand arithmetic: a 20 x 15 living room (300), a 10 x 12 kitchen (120), an L-shaped den, a 22 x 20 garage
// (440, non-living by name), a basement plan with a 25 x 20 rec room (500, finished below grade).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { glaReport, polygonArea, rectSize, defaultLiving, defaultBelow, unionArea, exteriorArea } from '../src/field/gla-math.js';
import { glaPdf } from '../src/field/gla-pdf.js';
import { PDFDocument } from '@cantoo/pdf-lib';
import { pageText } from '../src/field/plan-raster.js';

const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const L = [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]]; // 10x10 minus 6x6 = 64
const plans = [
  { id: '1', name: 'Main floor', rooms: [
    { area_id: '11', name: 'Living Room', vertices: rect(0, 0, 20, 15) },
    { area_id: '12', name: 'Kitchen', vertices: rect(20, 0, 10, 12) },
    { area_id: '13', name: 'Den', vertices: L },
    { area_id: '14', name: 'Garage', vertices: rect(30, 0, 22, 20) },
  ] },
  { id: '2', name: 'Basement', rooms: [{ area_id: '21', name: 'Rec room', vertices: rect(0, 0, 25, 20) }] },
];

test('defaults from the names: garage is not living, a plan called Basement is below grade', () => {
  assert.equal(defaultLiving('Garage'), false); assert.equal(defaultLiving('Front Porch'), false); assert.equal(defaultLiving('Kitchen'), true);
  assert.equal(defaultBelow('Basement'), true); assert.equal(defaultBelow('Main floor'), false);
  assert.equal(polygonArea(L), 64); assert.deepEqual(rectSize(rect(0, 0, 20, 15)), [20, 15]); assert.equal(rectSize(L), null);
  const r = glaReport(plans);
  assert.equal(r.gla_sf, 300 + 120 + 64);
  assert.equal(r.headline_sqft, r.gla_sf);
  assert.equal(r.headline_basis, 'inside_walls');
  assert.equal(r.gla_ext_sf, null);
  assert.ok(r.floors.every(f => f.ext_living_sf === null));
  assert.equal(r.below_living_sf, 500);
  assert.equal(r.non_living_sf, 440);
  assert.equal(r.total_sf, 300 + 120 + 64 + 440 + 500);
  assert.deepEqual(r.floors.map((f) => [f.name, f.below, f.living_sf]), [['Main floor', false, 484], ['Basement', true, 500]]);
});

test('the person\'s ticks win over the names', () => {
  const r = glaReport(plans, { rooms: { 13: false, 14: true }, plans: { 2: false } });
  assert.equal(r.gla_sf, 300 + 120 + 440 + 500, 'den out, garage in, basement counted above grade');
  assert.equal(r.below_living_sf, 0);
  assert.equal(r.non_living_sf, 64);
});

test('the PDF: a totals page and one page per floor', async () => {
  const buf = await glaPdf({ estimate: { name: 'Listing' }, job: { address: '1 Test Rd, Richmond KY' }, at: new Date(Date.UTC(2026, 10, 14)), report: glaReport(plans) });
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await PDFDocument.load(buf)).getPageCount(), 3);
  const inside = (await pageText(buf, 0)).text;
  assert.match(inside, /Inside the walls: 484 sq ft/);
  assert.doesNotMatch(inside, /Outside walls|6 in/);
  const explicit = glaReport(plans, { exterior_wall_in: 8 });
  const extPdf = await glaPdf({ report: explicit });
  assert.ok((await pageText(extPdf, 0)).text.includes(explicit.headline_label));
  assert.match((await pageText(extPdf, 1)).text, /outside of the walls \(8 in\)/);
});

test('outside the walls: rooms grown by the wall, interior walls filled, overlaps once (hand arithmetic)', () => {
  assert.equal(unionArea([rect(0, 0, 10, 10), rect(5, 0, 10, 10)]), 150, 'two overlapping squares count the overlap once');
  // 20 x 15 and 10 x 15 rooms with a 4 in wall between, exterior 6 in: one box 31 1/3 x 16 = 501.33
  const a = { name: 'Living', vertices: rect(0, 0, 20, 15) }; const b = { name: 'Bed', vertices: rect(20 + 1 / 3, 0, 10, 15) };
  assert.ok(Math.abs(exteriorArea([a, b], 6) - (31 + 1 / 3) * 16) < 0.05);
  // the same room drawn clockwise or counter-clockwise grows the same way
  assert.ok(Math.abs(exteriorArea([{ vertices: [...rect(0, 0, 20, 15)].reverse() }], 6) - 21 * 16) < 0.05);
  // L-shaped den 10 x 10 minus 6 x 6 (64) grown 6 in: 11 x 11 minus 6 x 6 = 85
  assert.ok(Math.abs(exteriorArea([{ vertices: L }], 6) - 85) < 0.05);
  // a 0 in wall gives the inside figure when rooms only touch (the fixture's den overlaps the living room, so use touching rooms here)
  assert.ok(Math.abs(exteriorArea([{ vertices: rect(0, 0, 20, 15) }, { vertices: rect(20, 0, 10, 12) }], 0) - 420) < 0.05);
  const overlapping = glaReport([{ id: '1', name: 'Main floor', rooms: [a, { ...a, name: 'Duplicate outline' }] }], { exterior_wall_in: 6 });
  assert.equal(overlapping.inside_sqft, 600, 'the established inside measure sums selected rooms');
  assert.equal(overlapping.headline_sqft, 336, 'the outside measure counts a repeated footprint only once');
  const six = glaReport(plans, { exterior_wall_in: 6 });
  assert.equal(six.headline_sqft, six.gla_ext_sf);
  assert.equal(six.headline_basis, 'outside_walls');
  assert.equal(six.exterior_wall_in, 6);
  assert.equal(six.below_living_ext_sf, 546, 'basement 25 x 20 grown 6 in = 26 x 21');
});

test('one far-away corner cannot stall the report: the strip count is bounded and a normal house is unchanged', () => {
  const far = [[0, 99999], [10, 99999], [10, 100000], [0, 100000]];
  const t0 = Date.now();
  const a = unionArea([rect(0, 0, 20, 15), far]);
  assert.ok(Date.now() - t0 < 1500, 'bounded work');
  assert.ok(Math.abs(a - 310) < 0.5, 'both rooms are counted exactly: only the heights a room reaches are swept');
  assert.ok(Number.isFinite(exteriorArea([{ vertices: rect(0, 0, 20, 15) }, { vertices: far }], 6)));
  assert.equal(unionArea([[[0, 0], [NaN, 5], [3, 3]]]), 0, 'a bad corner gives 0, not an endless loop');
  assert.equal(unionArea([rect(0, 0, 20, 15), rect(5, 0, 10, 10)]), 300, 'a normal house keeps the half-inch strip');
});
