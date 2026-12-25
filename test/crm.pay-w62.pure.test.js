// test/crm.pay-w62.pure.test.js - no database. GHL parity W6.2 (gift cards, coupon targeting and product tools): the pure rules.
// Product margin and order cost, how much of a bill a gift card covers, coupon targeting by price, the three gift card keys, the gift
// card code shape and the bulk-action ids. Names and figures are fixtures.
import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const m = await import('../src/crm/pay-w62-math.js');
const perm = await import('../src/crm/pay-perm-w62.js');
const permW61 = await import('../src/crm/pay-perm-w61.js');
const math = await import('../src/crm/pay-math.js');
const gift = await import('../src/crm/pay-gift-w62.js');
const { toCsv } = await import('../src/util/csv.js');

// ---------- D-A6-036: margin and order cost ----------
test('margin: price over cost in whole cents and half-up basis points; no cost or a zero price is no margin', () => {
  assert.deepEqual(m.marginOf(10000, 6000), { margin_cents: 4000n, margin_bp: 4000n });
  assert.equal(m.percentText(m.marginOf(10000, 6000).margin_bp), '40.00%');
  assert.equal(m.marginOf(3, 1).margin_bp, 6667n, '2/3 of the price rounds half up to 66.67%');
  assert.equal(m.percentText(m.marginOf(100, 150).margin_bp), '-50.00%', 'a loss is negative');
  assert.equal(m.marginOf(10000, null), null);
  assert.equal(m.marginOf(10000, ''), null);
  assert.equal(m.marginOf(0, 100), null);
  assert.equal(m.percentText(5), '0.05%');
});
test('order cost: quantity times unit cost per item line, shipping and fees carry none, one missing cost makes the total unknown', () => {
  assert.equal(m.orderCost([{ kind: 'item', quantity_milli: 2000, unit_cost_cents: 1250 }, { kind: 'item', quantity_milli: 1500, unit_cost_cents: 100 }, { kind: 'shipping', quantity_milli: 1000, unit_cost_cents: null }]), 2650n);
  assert.equal(m.orderCost([{ kind: 'item', quantity_milli: 1000, unit_cost_cents: 500 }, { kind: 'item', quantity_milli: 1000, unit_cost_cents: null }]), null);
  assert.equal(m.orderCost([{ kind: 'fee', quantity_milli: 1000, unit_cost_cents: null }]), null, 'no items, no cost');
  assert.equal(m.orderCost([{ kind: 'item', quantity_milli: 333, unit_cost_cents: 1 }]), 0n, '0.333 cents rounds down');
});

// ---------- D-A6-039: how much a gift card pays ----------
test('gift split: never more than the balance or the bill, and never leaves the processor less than its minimum', () => {
  assert.deepEqual(m.giftSplit({ balance: 5000, due: 8000 }), { apply: 5000n, rest: 3000n });
  assert.deepEqual(m.giftSplit({ balance: 9000, due: 8000 }), { apply: 8000n, rest: 0n });
  assert.deepEqual(m.giftSplit({ balance: 7990, due: 8000 }), { apply: 7950n, rest: 50n }, '10 cents left would be below the 50 cent minimum');
  assert.deepEqual(m.giftSplit({ balance: 100, due: 120 }), { apply: 70n, rest: 50n });
  assert.deepEqual(m.giftSplit({ balance: 30, due: 40 }), { apply: 0n, rest: 40n }, 'a card that cannot cover enough pays nothing rather than leave a sliver');
  assert.deepEqual(m.giftSplit({ balance: 0, due: 8000 }), { apply: 0n, rest: 8000n });
  assert.deepEqual(m.giftSplit({ balance: 500, due: 0 }), { apply: 0n, rest: 0n });
  for (const [b, d] of [[1, 1], [49, 51], [5000, 5049], [123456789, 99]]) {
    const s = m.giftSplit({ balance: b, due: d });
    assert.ok(s.apply >= 0n && s.apply <= BigInt(b) && s.apply <= BigInt(d), `${b}/${d}`);
    assert.equal(s.apply + s.rest, BigInt(d), `${b}/${d} adds up`);
    assert.ok(s.rest === 0n || s.rest >= 50n, `${b}/${d} leaves a payable rest`);
  }
});
test('gift checkout: one refusal for every code a stranger could try, one fixed key per order, codes keep their shape', () => {
  assert.equal(gift.GIFT_NOPE, 'That gift card code cannot be used.');
  assert.equal(math.normalizeGiftCode('abcd efgh-jkmn'), 'ABCD-EFGH-JKMN');
  assert.throws(() => math.normalizeGiftCode('short'));
  const a = gift.giftKeyFor('doc1:key'); const b = gift.giftKeyFor('doc1:key'); const c = gift.giftKeyFor('doc2:key');
  assert.equal(a, b); assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  const seen = new Set();
  for (let i = 0; i < 200; i++) seen.add(math.giftCode(randomBytes(12)));
  assert.equal(seen.size, 200, 'random codes do not repeat');
  assert.match([...seen][0], /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
});

// ---------- GHL-160: a coupon can name prices, not only products ----------
test('coupon targeting: a line counts when its product or its price is named; nothing named means every line', () => {
  const lines = [
    { product_id: 1, price_id: 10, line_total_cents: 10000 },
    { product_id: 1, price_id: 11, line_total_cents: 20000 },
    { product_id: 2, price_id: null, line_total_cents: 40000 },
  ];
  const pct = (extra) => math.couponDiscount({ kind: 'percent', percent_bp: 1000, ...extra }, lines, 100000);
  assert.equal(pct({}), 7000n);
  assert.equal(pct({ product_ids: [2] }), 4000n);
  assert.equal(pct({ price_ids: [11] }), 2000n, 'only the one variant');
  assert.equal(pct({ price_ids: [10, 11] }), 3000n);
  assert.equal(pct({ product_ids: [2], price_ids: [10] }), 5000n, 'product or price');
  assert.equal(pct({ price_ids: [999] }), 0n);
  assert.equal(math.couponDiscount({ kind: 'fixed', amount_cents: 99999, price_ids: [10] }, lines, 100000), 10000n, 'a fixed coupon never takes more than the lines it covers');
});

// ---------- D-A6-038: gift card keys are deny by default ----------
test('gift keys: only an owner, an admin or the named key opens a part; the six pay areas do not', () => {
  assert.deepEqual(perm.GIFT_PERMISSIONS, ['pay.giftcards.view', 'pay.giftcards.issue', 'pay.giftcards.void']);
  for (const p of perm.GIFT_PERMISSIONS) assert.ok(perm.GIFT_LABELS[p], p);
  assert.equal(perm.giftDecision(new Set(['admin']), 'void'), true);
  assert.equal(perm.giftDecision(new Set(['money.view', 'money.edit']), 'view'), false, 'a plain money role cannot see codes');
  assert.equal(perm.giftDecision(new Set(['pay.products', 'pay.settings']), 'issue'), false, 'pay.products does not open gift cards');
  assert.equal(perm.giftDecision(new Set(['pay.giftcards.view']), 'view'), true);
  assert.equal(perm.giftDecision(new Set(['pay.giftcards.view']), 'issue'), false);
  assert.equal(perm.giftDecision(new Set(['pay.giftcards.issue']), 'view'), true, 'issuing implies seeing the card');
  assert.equal(perm.giftDecision(new Set(['pay.giftcards.issue']), 'void'), false);
  assert.equal(perm.giftDecision(['pay.giftcards.void'], 'void'), true, 'an array works too');
  assert.equal(perm.giftDecision(null, 'view'), false);
  assert.deepEqual(perm.GIFT_ACTION_NEEDS, { 'issue-gift-card': 'issue', 'void-gift-card': 'void' });
  // the six area keys stay six and a gift key never turns a role into a granular payments role
  assert.equal(permW61.PAY_PERMISSIONS.length, 6);
  assert.equal(permW61.areaDecision(new Set(['pay.giftcards.view']), 'products'), 'legacy');
  assert.equal(permW61.ACTION_AREA['bulk-products'], 'products');
  assert.equal(permW61.ACTION_AREA['mark-order-paid'], 'orders');
});

// ---------- D-A6-037: bulk ids ----------
test('bulk ids: positive whole numbers, no repeats, 1 to 200, anything else is refused whole', () => {
  assert.deepEqual(m.bulkIds([3, '4', 4, 5]), ['3', '4', '5']);
  assert.deepEqual(m.bulkIds('7, 8 9'), ['7', '8', '9']);
  assert.deepEqual(m.bulkIds('12'), ['12']);
  for (const bad of [null, '', [], '0', '-1', '1.5', 'abc', ['1', 'x'], '1;DROP TABLE crm_products']) assert.equal(m.bulkIds(bad), null, String(bad));
  assert.equal(m.bulkIds(Array.from({ length: 200 }, (_, i) => i + 1)).length, 200);
  assert.equal(m.bulkIds(Array.from({ length: 201 }, (_, i) => i + 1)), null);
  assert.deepEqual(m.BULK_ACTIONS, ['archive', 'restore', 'delete', 'taxable', 'not_taxable', 'collection']);
});

// ---------- D-A6-029: a spreadsheet cell that starts like a formula leaves an export as text ----------
test('export: a gift card note, product name or customer that starts with = + - or @ is written as text', () => {
  const csv = toCsv([{ key: 'name', label: 'Name' }, { key: 'cost', label: 'Cost' }], [{ name: '=HYPERLINK("http://example.com")', cost: '12.50' }, { name: '@SUM(A1)', cost: '-3.00' }, { name: '+1 gift', cost: '4.00' }]);
  const lines = csv.trim().split('\r\n');
  assert.ok(lines[1].startsWith('"\'=HYPERLINK'), lines[1]);
  assert.ok(lines[2].startsWith("'@SUM"), lines[2]);
  assert.ok(lines[2].endsWith(',-3.00'), 'a plain negative number stays a number');
  assert.ok(lines[3].startsWith("'+1 gift"), lines[3]);
});
