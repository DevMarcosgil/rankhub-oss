import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paymentAmountCents, paymentBalance } from '../src/field/estimate-payments.js';

test('an empty payment amount stays empty, a typed 0 is 0, and the balance is empty without a net claim', () => {
  assert.equal(paymentAmountCents(''), null);
  assert.equal(paymentAmountCents('   '), null);
  assert.equal(paymentAmountCents(null), null);
  assert.equal(paymentAmountCents('0'), 0);
  assert.equal(paymentAmountCents('12.50'), 1250);
  assert.throws(() => paymentAmountCents('-1'), /dollar amount/);
  assert.throws(() => paymentAmountCents('1e3'), /dollar amount/);
  assert.throws(() => paymentAmountCents('12.345'), /dollar amount/);
  assert.equal(paymentAmountCents('1,250.05'), 125005);
  assert.equal(paymentBalance(null, []), null);
  assert.equal(paymentBalance(10000, []), 10000);
  assert.equal(paymentBalance(10000, [{ amount_cents: 2500 }, { amount_cents: 0 }]), 7500);
});
