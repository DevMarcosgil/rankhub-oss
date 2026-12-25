// Suggested roof waste from the recorded rake formula. Valley and starter coefficients are not guessed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rakeWastePercent, RAKE_WASTE_FACTOR, BREAKAGE_FRACTION } from '../public/field-roof-waste.js';

test('the Kathy roof rake term is 2.20 percent before valley and starter', () => {
  // 111 Bob O Link: 2,817 sq ft, rake 122.8 ft. The walk's 2.30 percent included valley and starter.
  assert.equal(RAKE_WASTE_FACTOR, 0.276);
  assert.equal(BREAKAGE_FRACTION, 0.01);
  assert.equal(rakeWastePercent(2817, 122.8), 2.2);
});

test('breakage alone is 1 percent, and a typed extra amount is added as square feet', () => {
  assert.equal(rakeWastePercent(2817, 0), 1);
  // 10 ft of rake on 100 sq ft is 2.76 + 1, plus 0.276 sq ft typed on a row -> 4.04 percent.
  assert.equal(rakeWastePercent(100, 10, 0.276), 4.04);
});

test('a missing area or a bad rake is not a number', () => {
  assert.equal(rakeWastePercent(0, 10), null);
  assert.equal(rakeWastePercent(-5, 10), null);
  assert.equal(rakeWastePercent(100, -1), null);
  assert.equal(rakeWastePercent('nope', 10), null);
  assert.equal(rakeWastePercent(100, 10, -4), rakeWastePercent(100, 10, 0));
});
