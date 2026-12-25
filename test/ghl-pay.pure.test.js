// test/ghl-pay.pure.test.js - no database. GHL parity lane 6: the pure money rules for coupons, gift cards and recurring
// schedules (src/crm/pay-math.js). Integer cents, half-up rounding, caps, expiry days, month-end clamping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const m = await import('../src/crm/pay-math.js');

const L = (cents, productId = null) => ({ line_total_cents: cents, product_id: productId });

test('percent coupon rounds half up on the eligible total and never passes the room left', () => {
  // 10% of $33.35 = 333.5 cents -> 334 (half up), not 333
  assert.equal(m.couponDiscount({ kind: 'percent', percent_bp: 1000 }, [L(3335)], 3335n), 334n);
  assert.equal(m.couponDiscount({ kind: 'percent', percent_bp: 1250 }, [L(10000), L(5000)], 15000n), 1875n);
  // 100% off with $40 already taken by a typed discount: only the $110 left is available
  assert.equal(m.couponDiscount({ kind: 'percent', percent_bp: 10000 }, [L(15000)], 11000n), 11000n);
  // room never negative
  assert.equal(m.couponDiscount({ kind: 'percent', percent_bp: 1000 }, [L(1000)], -5n), 0n);
});

test('fixed coupon is capped by the lines it covers, and a product list limits the lines', () => {
  assert.equal(m.couponDiscount({ kind: 'fixed', amount_cents: 50000 }, [L(12000)], 12000n), 12000n);
  assert.equal(m.couponDiscount({ kind: 'fixed', amount_cents: 2500 }, [L(12000)], 12000n), 2500n);
  const lines = [L(10000, 7), L(4000, 8), L(900, null)];
  assert.equal(m.couponDiscount({ kind: 'percent', percent_bp: 5000, product_ids: [7] }, lines, 14900n), 5000n);
  assert.equal(m.couponDiscount({ kind: 'fixed', amount_cents: 9000, product_ids: [8, '9'] }, lines, 14900n), 4000n, 'capped at the covered $40');
  assert.equal(m.couponDiscount({ kind: 'percent', percent_bp: 5000, product_ids: [99] }, lines, 14900n), 0n, 'no covered line, no discount');
  assert.equal(m.couponDiscount(null, lines, 100n), 0n);
});

test('coupon rules: start day, end day included, use limit, once per customer, archived', () => {
  const c = { starts_on: '2026-10-10', ends_on: '2026-10-20', max_redemptions: 2, once_per_customer: 1 };
  assert.match(m.couponProblem(c, { today: '2026-10-09' }), /starts on 2026-10-10/);
  assert.equal(m.couponProblem(c, { today: '2026-10-10' }), null, 'start day is included');
  assert.equal(m.couponProblem(c, { today: '2026-10-20' }), null, 'end day is included');
  assert.match(m.couponProblem(c, { today: '2026-10-21' }), /expired on 2026-10-20/);
  assert.match(m.couponProblem(c, { today: '2026-10-15', redeemed: 2 }), /use limit/);
  assert.equal(m.couponProblem(c, { today: '2026-10-15', redeemed: 1 }), null);
  assert.match(m.couponProblem(c, { today: '2026-10-15', redeemedByContact: 1 }), /already used/);
  assert.match(m.couponProblem({ ...c, archived_at: new Date() }, { today: '2026-10-15' }), /not available/);
  // DATE columns come back as Date objects
  assert.equal(m.couponProblem({ ends_on: new Date('2026-10-20T00:00:00Z') }, { today: '2026-10-20' }), null);
  assert.equal(m.couponProblem({}, { today: '2026-10-20', redeemed: 99 }), null, 'no limit set');
});

test('coupon input: percent, code, and bad values are refused', () => {
  assert.equal(m.percentBp('12.5'), 1250);
  assert.equal(m.percentBp('100'), 10000);
  assert.throws(() => m.percentBp('100.01'), /at most 100/);
  assert.throws(() => m.percentBp('0'), /above 0/);
  assert.throws(() => m.percentBp('10.555'), /percent like/);
  assert.throws(() => m.percentBp('abc'), /percent like/);
  assert.equal(m.couponCode(' spring 10 '), 'SPRING10');
  assert.throws(() => m.couponCode('a'), /3 to 32/);
  assert.throws(() => m.couponCode('bad code!'), /3 to 32/);
});

test('gift card redeem: never below zero, never past the invoice, expiry day included, void refused', () => {
  const card = { status: 'active', balance_cents: 5000, expires_on: '2026-12-31' };
  const ok = m.redeemMath(card, 3000n, 10000n, '2026-12-31');
  assert.equal(ok.balance_cents, 2000n);
  assert.throws(() => m.redeemMath(card, 5001n, 10000n, '2026-10-19'), /left on the gift card/);
  assert.throws(() => m.redeemMath(card, 3000n, 2999n, '2026-10-19'), /invoice balance/);
  assert.throws(() => m.redeemMath(card, 0n, 10000n, '2026-10-19'), /more than zero/);
  assert.throws(() => m.redeemMath(card, 100n, 10000n, '2027-01-01'), /expired on 2026-12-31/);
  assert.throws(() => m.redeemMath({ ...card, status: 'void' }, 100n, 10000n, '2026-10-19'), /is void/);
  assert.equal(m.redeemMath({ status: 'active', balance_cents: 5000, expires_on: new Date('2026-12-31T00:00:00Z') }, 5000n, 5000n, '2026-12-31').balance_cents, 0n);
  assert.equal(m.redeemMath({ status: 'active', balance_cents: '5000' }, 1n, 1n, '2030-01-01').balance_cents, 4999n, 'no last day, string balance');
});

test('gift card code: 12 characters, no look-alike letters, normalized from any typing', () => {
  const code = m.giftCode(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.doesNotMatch(code, /[01OIL]/);
  assert.equal(m.normalizeGiftCode(' abcd efgh-jkmn '), 'ABCD-EFGH-JKMN');
  assert.throws(() => m.normalizeGiftCode('ABCD-EFGH'), /12 letters/);
});

test('schedule dates: weeks, months clamp to month end without drifting, bad input refused', () => {
  assert.equal(m.addInterval('2026-10-19', 'week', 2), '2026-11-02');
  assert.equal(m.addInterval('2026-12-28', 'week', 1), '2027-01-04');
  assert.equal(m.addInterval('2026-01-31', 'month', 1, 31), '2026-02-28');
  assert.equal(m.addInterval('2026-02-28', 'month', 1, 31), '2026-03-31', 'the anchor day comes back');
  assert.equal(m.addInterval('2028-01-31', 'month', 1, 31), '2028-02-29', 'leap year');
  assert.equal(m.addInterval('2026-11-30', 'month', 3, 30), '2027-02-28');
  assert.equal(m.addInterval('2026-12-15', 'month', 1), '2027-01-15');
  assert.equal(m.addInterval('2026-01-15', 'month', 12), '2027-01-15');
  assert.throws(() => m.addInterval('2026-02-30', 'month', 1), /valid day/);
  assert.throws(() => m.addInterval('2026-02-01', 'month', 0), /whole number/);
  assert.throws(() => m.addInterval('2026-02-01', 'day', 1), /weeks or months/);
  assert.equal(m.validDate('2026-02-29'), false);
  assert.equal(m.validDate('2028-02-29'), true);
});
