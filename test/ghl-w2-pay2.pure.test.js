// test/ghl-w2-pay2.pure.test.js - no database. Wave 2 lane 17, part 2: the booking payment amount, the late fee rules and the day math.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const bp = await import('../src/crm/booking-pay.js');
const sw = await import('../src/crm/pay-sweeps.js');

test('booking amount: full is price times seats, a fixed deposit never passes the price, a percent deposit rounds half up', () => {
  const rule = { price_seat_cents: 4000, deposit_cents: 1500, percent_bp: 2500 };
  assert.equal(bp.bookingAmount({ ...rule, mode: 'full' }, 3), 12000n);
  assert.equal(bp.bookingAmount({ ...rule, mode: 'deposit_fixed' }, 3), 1500n, 'a fixed deposit is per booking, not per seat');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'deposit_fixed', deposit_cents: 99999 }, 1), 4000n, 'never more than the price');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'deposit_percent' }, 2), 2000n, '25% of $80');
  assert.equal(bp.bookingAmount({ price_seat_cents: 1001, percent_bp: 5000, mode: 'deposit_percent' }, 1), 501n, '50% of $10.01 = 500.5 rounds up');
  assert.equal(bp.bookingAmount({ ...rule, mode: 'off' }, 2), 0n);
  assert.equal(bp.bookingAmount({ ...rule, mode: 'full' }, 0), 4000n, 'at least one seat');
  assert.deepEqual(bp.MODES, ['off', 'deposit_fixed', 'deposit_percent', 'full']);
});

test('late fee amount: fixed, or a percent of the balance rounded half up', () => {
  assert.equal(sw.lateFeeCents({ late_fee_kind: 'fixed', late_fee_cents: 2500 }, 100000n), 2500n);
  assert.equal(sw.lateFeeCents({ late_fee_kind: 'percent', late_fee_bp: 150 }, 33333n), 500n, '1.5% of $333.33 = 499.995 -> 500');
  assert.equal(sw.lateFeeCents({ late_fee_kind: 'percent', late_fee_bp: 150 }, 100n), 2n, '1.5 cents rounds half up');
  assert.equal(sw.lateFeeCents({ late_fee_kind: 'off' }, 100000n), 0n);
});

test('late fee timing: after the grace days, then every N days, up to the maximum, never when off', () => {
  const o = { late_fee_kind: 'fixed', late_fee_grace_days: 7, late_fee_repeat_days: 14, late_fee_max: 3 };
  const due = '2026-10-01';
  assert.equal(sw.lateFeeDue(o, { dueDate: due, today: '2026-10-08', seq: 1 }), false, 'seven days late is still inside the grace');
  assert.equal(sw.lateFeeDue(o, { dueDate: due, today: '2026-10-09', seq: 1 }), true);
  assert.equal(sw.lateFeeDue(o, { dueDate: due, today: '2026-10-20', seq: 2, lastAppliedOn: '2026-10-09' }), false, '11 days after the first');
  assert.equal(sw.lateFeeDue(o, { dueDate: due, today: '2026-10-23', seq: 2, lastAppliedOn: '2026-10-09' }), true);
  assert.equal(sw.lateFeeDue(o, { dueDate: due, today: '2026-12-01', seq: 4, lastAppliedOn: '2026-11-01' }), false, 'past the maximum');
  assert.equal(sw.lateFeeDue({ ...o, late_fee_repeat_days: 0 }, { dueDate: due, today: '2026-12-01', seq: 2, lastAppliedOn: '2026-10-09' }), false, 'repeat 0 means once');
  assert.equal(sw.lateFeeDue({ ...o, late_fee_kind: 'off' }, { dueDate: due, today: '2026-12-01', seq: 1 }), false);
  assert.equal(sw.lateFeeDue(o, { dueDate: null, today: '2026-12-01', seq: 1 }), false, 'no due date, no fee');
  assert.equal(sw.daysBetween(new Date('2026-10-01T00:00:00Z'), '2026-10-11'), 10, 'DATE columns arrive as Date objects');
});
