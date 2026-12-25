// test/crm.calendar-w33.pure.test.js: W3.3 pure rules, no database. The booking amount for a repeating booking (D-A2-028) and the split of an amount over seats (D-A2-102).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const bp = await import('../src/crm/booking-pay.js');

const rule = { price_seat_cents: 4000, deposit_cents: 1500, percent_bp: 2500 };

test('series pay: first charges one visit, all multiplies the price by the visits, and a fixed deposit stays one deposit', () => {
  assert.equal(bp.bookingAmount({ ...rule, mode: 'full', series_pay: 'first' }, 2, 4), 8000n, 'first visit only, two seats');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'full' }, 2, 4), 8000n, 'a rule saved before W3.3 behaves as first');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'full', series_pay: 'all' }, 2, 4), 32000n, '2 seats x 4 visits x $40');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'deposit_fixed', series_pay: 'all' }, 2, 4), 1500n, 'one deposit for the whole series');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'deposit_fixed', deposit_cents: 99999, series_pay: 'all' }, 1, 3), 12000n, 'never more than the whole series');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'deposit_percent', series_pay: 'all' }, 1, 4), 4000n, '25% of $160');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'full', series_pay: 'all' }, 1, 0), 4000n, 'at least one visit');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'off', series_pay: 'all' }, 1, 4), 0n);
  assert.deepEqual(bp.SERIES_PAY, ['first', 'all']);
});

test('seat shares: the first seat takes the odd cents and the shares add up to the total', () => {
  assert.deepEqual(bp.seatShares(8000, 2), [4000, 4000]);
  assert.deepEqual(bp.seatShares(10001, 3), [3335, 3333, 3333]);
  assert.equal(bp.seatShares(10001, 3).reduce((a, b) => a + b, 0), 10001);
  assert.deepEqual(bp.seatShares(500, 0), [500], 'at least one seat');
  assert.deepEqual(bp.seatShares(0, 2), [0, 0]);
});
