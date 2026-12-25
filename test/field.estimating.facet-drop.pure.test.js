// One roof face dropped onto one line. A typed quantity wins. Waste percent is not invented.
// A line whose unit is not the face measure's unit is refused. Valley and starter coefficients are not used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFacetDrop, itemTotals, normalizeItem, prepareLineSave } from '../src/field/estimating-math.js';

const face = (squares, floor, extra = {}) => ({ Squares: squares, RoofFloor: floor, ...extra });

test('two faces add, a typed quantity stays, and a missing face number stays empty', () => {
  const first = applyFacetDrop(normalizeItem({ description: 'Shingles', unit: 'SQ', quantity: null, waste_pct: 10 }), { areaId: 1, faceQuantities: face(12, 1200) });
  assert.equal(first.error, undefined);
  assert.equal(first.item.quantity, 12);
  assert.equal(first.item.quantity_from_facets, true);
  assert.equal(first.item.waste_pct, 10);
  const second = applyFacetDrop(first.item, { areaId: 2, faceQuantities: face(8, 800) });
  assert.equal(second.item.quantity, 20);
  assert.equal(second.item.waste_pct, 10);
  const again = applyFacetDrop(second.item, { areaId: 1, faceQuantities: face(12, 1200) });
  assert.equal(again.error, 'This roof face is already on this line.');
  const typed = applyFacetDrop(normalizeItem({ description: 'Shingles', unit: 'SQ', quantity: 3, quantity_source: 'typed' }), { areaId: 9, faceQuantities: face(12, 1200) });
  assert.equal(typed.item.quantity, 3);
  assert.equal(typed.quantity_changed, false);
  const zero = applyFacetDrop(normalizeItem({ description: 'Shingles', unit: 'SQ', quantity: 0, quantity_source: 'typed' }), { areaId: 9, faceQuantities: face(12, 1200) });
  assert.equal(zero.item.quantity, 0);
  const empty = applyFacetDrop(normalizeItem({ description: 'Shingles', unit: 'SQ', quantity: null }), { areaId: 4, faceQuantities: {} });
  assert.equal(empty.item.quantity, null);
  assert.equal(empty.quantity_changed, false);
});

test('a line is dropped only when its unit matches the roof measure', () => {
  const mismatch = applyFacetDrop(normalizeItem({ description: 'Drip edge', unit: 'LF', quantity: null }), { areaId: 1, faceQuantities: face(12, 1200, { Eaves: 40 }) });
  assert.equal(mismatch.error, "This line's unit does not match the roof face.");
  assert.equal(mismatch.item, undefined);
  const eaves = applyFacetDrop(normalizeItem({ description: 'Drip edge', unit: 'LF', quantity_source: 'Eaves', quantity: null }), { areaId: 1, faceQuantities: face(12, 1200, { Eaves: 40 }) });
  assert.equal(eaves.error, undefined);
  assert.equal(eaves.item.quantity, 40);
  const sqOnFloor = applyFacetDrop(normalizeItem({ description: 'Shingles', unit: 'SQ', quantity_source: 'RoofFloor', quantity: null }), { areaId: 1, faceQuantities: face(12, 1200) });
  assert.equal(sqOnFloor.error, "This line's unit does not match the roof face.");
  const area = applyFacetDrop(normalizeItem({ description: 'Underlayment', unit: 'SF', quantity: null }), { areaId: 1, faceQuantities: face(12, 1200) });
  assert.equal(area.item.quantity, 1200);
});

test('editing the quantity clears the face mark, and a later face does not add', () => {
  const dropped = applyFacetDrop(normalizeItem({ description: 'Shingles', unit: 'SQ', quantity: null }), { areaId: 1, faceQuantities: face(12, 1200) });
  const edited = prepareLineSave(dropped.item, { ...dropped.item, quantity: 15 }, {});
  assert.equal(edited.item.quantity, 15);
  assert.equal(edited.item.quantity_from_facets, false);
  const next = applyFacetDrop(edited.item, { areaId: 2, faceQuantities: face(8, 800) });
  assert.equal(next.item.quantity, 15);
  assert.equal(next.quantity_changed, false);
});

test('waste dollars follow the merged quantity and the percent already on the line', () => {
  const merged = applyFacetDrop(normalizeItem({ description: 'Shingles', unit: 'SQ', quantity: null, waste_pct: 10, unit_materials_cents: 100 }), { areaId: 1, faceQuantities: face(10, 1000) });
  const totals = itemTotals(merged.item, {}, { waste_mode: 'materials_price' });
  assert.equal(totals.quantity, 10);
  assert.equal(totals.materials_cents, 1100);
});
