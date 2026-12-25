// test/field.order-tax.pure.test.js - Roofr walk lane L4 (RX-w4-31), no database: the purchase tax percent typed on a material order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purchaseTaxOf, purchaseTaxCents, detailsOf } from '../src/field/order.js';

test('purchase tax: blank is none, 0 to 25 with two decimals, anything else is refused', () => {
  assert.equal(purchaseTaxOf(''), 0); assert.equal(purchaseTaxOf(undefined), 0);
  assert.equal(purchaseTaxOf('6'), 6); assert.equal(purchaseTaxOf('7.25'), 7.25); assert.equal(purchaseTaxOf(' 25 '), 25); assert.equal(purchaseTaxOf(0), 0);
  for (const bad of ['25.01', '26', '-1', 'abc', '6.123', '6%', '1e1']) assert.throws(() => purchaseTaxOf(bad), /Purchase tax/, bad);
});
test('purchase tax in cents rounds half up', () => {
  assert.equal(purchaseTaxCents(10000, 6), 600);
  assert.equal(purchaseTaxCents(1999, 6), 120, '119.94 rounds to 120');
  assert.equal(purchaseTaxCents(50, 1), 1, '0.5 cents rounds up');
  assert.equal(purchaseTaxCents(49, 1), 0);
  assert.equal(purchaseTaxCents(12345, 0), 0);
  assert.equal(purchaseTaxCents(100000, 7.25), 7250);
});
test('the details form carries the tax; a form that leaves it out keeps the saved value', () => {
  assert.equal(detailsOf({ purchase_tax_pct: '6' }, {}).purchase_tax_pct, 6);
  assert.equal(detailsOf({ po_number: 'X' }, { purchase_tax_pct: 7.25 }).purchase_tax_pct, 7.25);
  assert.equal(detailsOf({}, {}).purchase_tax_pct, 0);
});
