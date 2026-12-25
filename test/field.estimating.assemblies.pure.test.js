import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quantityFromAnswer } from '../src/field/assemblies.js';

test('a typed number is the quantity, and a blank or a word stays empty', () => {
  assert.equal(quantityFromAnswer(''), null);
  assert.equal(quantityFromAnswer('   '), null);
  assert.equal(quantityFromAnswer('twelve'), null);
  assert.equal(quantityFromAnswer('0'), 0);
  assert.equal(quantityFromAnswer('12.5'), 12.5);
  assert.equal(quantityFromAnswer('-3'), null);
});
