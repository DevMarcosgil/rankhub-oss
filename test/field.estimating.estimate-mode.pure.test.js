// Estimate mode copies a stored quantity. It does not compute one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quantityFromArea, confirmedQuantity } from '../src/field/estimate-mode.js';

test('a surface quantity is the number already stored, and a blank confirm stays empty', () => {
  const area = { name: 'Kitchen', quantities: { WallsSubs: 332, Floor: 120, Ceiling: null }, geometry: { blocks: [{ area_sf: 8 }, { h_ft: 2 }] } };
  assert.equal(quantityFromArea(area, 'WallsSubs').quantity, 332);
  assert.equal(quantityFromArea(area, 'Ceiling').quantity, null);
  assert.equal(quantityFromArea(area, 'block', 0).quantity, 8);
  assert.equal(quantityFromArea(area, 'block', 1).quantity, null);
  assert.equal(quantityFromArea(area, 'typed').ok, false);
  assert.equal(confirmedQuantity(undefined, 332), 332);
  assert.equal(confirmedQuantity('', 332), null);
  assert.equal(confirmedQuantity('blank', 332), null);
  assert.equal(confirmedQuantity('4.5', 332), 4.5);
  assert.equal(confirmedQuantity('0', 332), 0);
  assert.ok(confirmedQuantity('nope', 332).error);
});
