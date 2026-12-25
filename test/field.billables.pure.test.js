import test from 'node:test';
import assert from 'node:assert/strict';
import { costChargeCents, customerTimeQuantityMilli } from '../src/field/billables.js';

test('billable time converts minutes to thousandths of an hour', () => {
  assert.equal(customerTimeQuantityMilli(120), 2000n);
  assert.equal(customerTimeQuantityMilli(1), 17n);
  assert.throws(() => customerTimeQuantityMilli(0), e => e.statusCode === 400);
  assert.throws(() => customerTimeQuantityMilli(1.5), e => e.statusCode === 400);
});

test('cost markup stays in integer cents and rejects out-of-range rates', () => {
  assert.equal(costChargeCents(10000n, '10'), 11000n);
  assert.equal(costChargeCents(10000n, '12.5'), 11250n);
  assert.equal(costChargeCents(1n, '50'), 2n, 'half cents round up');
  assert.throws(() => costChargeCents(10000n, '501'), e => e.statusCode === 400);
  assert.throws(() => costChargeCents(-1n, '0'), e => e.statusCode === 400);
});
