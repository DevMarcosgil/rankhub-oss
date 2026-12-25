// test/crm.tax-w63.pure.test.js - no database. GHL parity W6.3 taxes: added vs included pricing, rounding, discounts, per-line category rates,
// the owner's own rate table (most specific row wins) and its CSV import, and the order rate picked by ship-to address. Figures are fixtures.
import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const t = await import('../src/crm/tax-w63.js');
const { totals } = await import('../src/crm/payments.js');
const { documentTotals } = await import('../src/crm/invoice-lines.js');
const { rateFor, priceOrder } = await import('../src/crm/order-math.js');
const perm = await import('../src/crm/pay-perm-w61.js');

const line = (cents, extra = {}) => ({ quantity_milli: 1000, unit_price_cents: cents, taxable: 1, ...extra });

// ---------- GHL-169: added vs included ----------
test('added pricing: tax is figured on top of the lines, half up (the default, unchanged)', () => {
  const r = totals([line(10000)], 0n, 600);
  assert.equal(r.tax, 600n); assert.equal(r.total, 10600n); assert.equal(r.inclusive, undefined);
  const half = totals([line(1050)], 0n, 500); // 52.5 cents rounds up to 53
  assert.equal(half.tax, 53n); assert.equal(half.total, 1103n);
});
test('included pricing: the total never moves; tax is the part of it that is tax', () => {
  const r = totals([line(10600)], 0n, 600, { inclusive: true });
  assert.equal(r.total, 10600n, 'total equals the lines');
  assert.equal(r.tax, 600n, '106.00 at 6% holds 6.00 of tax');
  assert.equal(r.inclusive, true);
});
test('included pricing rounds the net half up and gives the rest to tax, so net + tax is the price to the cent', () => {
  const a = totals([line(1000)], 0n, 600, { inclusive: true }); // net = 943.396 -> 943, tax 57
  assert.equal(a.tax, 57n); assert.equal(a.total, 1000n);
  const b = totals([line(100)], 0n, 700, { inclusive: true }); // net = 93.457 -> 93, tax 7
  assert.equal(b.tax, 7n);
  const c = totals([line(105)], 0n, 500, { inclusive: true }); // exact: net 100, tax 5
  assert.equal(c.tax, 5n);
  for (const g of [1, 7, 99, 101, 999, 12345, 99999]) for (const bp of [100, 625, 725, 1000]) {
    const tax = t.inclusiveTax(g, bp); const net = BigInt(g) - tax;
    assert.ok(tax >= 0n && tax <= BigInt(g), `tax within the price for ${g} @ ${bp}`);
    assert.equal(net, (BigInt(g) * 10000n * 2n + (10000n + BigInt(bp))) / (2n * (10000n + BigInt(bp))), 'net is the half-up rounding of price / (1 + rate)');
  }
  assert.equal(t.inclusiveTax(0, 600), 0n); assert.equal(t.inclusiveTax(1000, 0), 0n);
});
test('a non-taxable line holds no tax in either mode', () => {
  const lines = [line(10600), line(5000, { taxable: 0 })];
  assert.equal(totals(lines, 0n, 600, { inclusive: true }).tax, 600n);
  assert.equal(totals(lines, 0n, 600).tax, 636n);
  assert.equal(totals(lines, 0n, 600, { inclusive: true }).total, 15600n);
});
test('a discount comes off before tax in both modes (its share is spread over the taxable lines)', () => {
  const lines = [line(10000), line(10000, { taxable: 0 })];
  const added = totals(lines, 2000n, 600); // taxable 10000 - share 1000 = 9000 -> tax 540
  assert.equal(added.tax, 540n); assert.equal(added.total, 18540n);
  const inc = totals(lines, 2000n, 600, { inclusive: true }); // taxable 9000 gross holds 9000 - round(9000/1.06)
  assert.equal(inc.total, 18000n); assert.equal(inc.tax, 9000n - 8491n);
});
test('the invoice totals helper follows the document flag, with and without an adjusted subtotal', () => {
  const lines = [line(10600)];
  assert.equal(documentTotals(totals, { tax_rate_bp: 600, tax_inclusive: 1 }, lines, 0n).total, 10600n);
  assert.equal(documentTotals(totals, { tax_rate_bp: 600, tax_inclusive: 0 }, lines, 0n).total, 11236n);
  const adj = documentTotals(totals, { tax_rate_bp: 600, tax_inclusive: 1, adjusted_subtotal_cents: 5300 }, lines, 0n);
  assert.deepEqual([adj.total, adj.tax], [5300n, 300n]);
  const adjAdded = documentTotals(totals, { tax_rate_bp: 600, tax_inclusive: 0, adjusted_subtotal_cents: 5000 }, lines, 0n);
  assert.deepEqual([adjAdded.total, adjAdded.tax], [5300n, 300n]);
});

// ---------- D-A6-003: categories ----------
test('category effect: default keeps the document rate, exempt is not taxable, own rate is taxable at that rate', () => {
  assert.deepEqual(t.categoryEffect(null, 1), { taxable: 1, tax_bp: null });
  assert.deepEqual(t.categoryEffect(null, 0), { taxable: 0, tax_bp: null });
  assert.deepEqual(t.categoryEffect({ kind: 'default' }, 0), { taxable: 1, tax_bp: null });
  assert.deepEqual(t.categoryEffect({ kind: 'exempt' }, 1), { taxable: 0, tax_bp: null });
  assert.deepEqual(t.categoryEffect({ kind: 'rate', rate_bp: 300 }, 1), { taxable: 1, tax_bp: 300 });
});
test('lines with their own rate are taxed at it, the rest at the document rate, each group rounded once', () => {
  const lines = [line(10000), line(10000, { tax_bp: 300 }), line(10000, { taxable: 0 })];
  const r = totals(lines, 0n, 600); // 600 + 300
  assert.equal(r.tax, 900n); assert.equal(r.total, 30900n);
  const inc = totals([line(10600), line(10300, { tax_bp: 300 })], 0n, 600, { inclusive: true });
  assert.equal(inc.tax, 600n + 300n); assert.equal(inc.total, 20900n);
  // no line carries a rate: identical to the single-rate result
  assert.equal(totals([line(1999), line(501)], 100n, 725).tax, totals([line(1999, { tax_bp: null }), line(501, { tax_bp: '' })], 100n, 725).tax);
});
test('percentToBp accepts up to two decimals and refuses above 30 percent', () => {
  assert.equal(t.percentToBp('6'), 600); assert.equal(t.percentToBp('7.25%'), 725); assert.equal(t.percentToBp('0'), 0);
  assert.throws(() => t.percentToBp('30.01'), /30%/); assert.throws(() => t.percentToBp('6.255')); assert.throws(() => t.percentToBp('-1')); assert.throws(() => t.percentToBp('abc'));
});

// ---------- GHL-09: the rate table ----------
const rows = [
  { id: 1, country: 'US', state: 'KY', county: '', city: '', zip: '', rate_bp: 600, active: 1 },
  { id: 2, country: 'US', state: 'KY', county: '', city: 'Lexington', zip: '', rate_bp: 650, active: 1 },
  { id: 3, country: 'US', state: 'KY', county: '', city: '', zip: '40475', rate_bp: 700, active: 1 },
  { id: 4, country: 'US', state: 'TN', county: '', city: '', zip: '', rate_bp: 925, active: 1 },
  { id: 5, country: 'US', state: 'OH', county: '', city: '', zip: '', rate_bp: 575, active: 0 },
];
test('lookup: the most specific row wins (ZIP, then city, then state); an inactive row is ignored', () => {
  assert.equal(t.lookupRate(rows, { state: 'KY', city: 'Richmond', zip: '40475-1234' }).rate_bp, 700, 'ZIP+4 reads as the five digits');
  assert.equal(t.lookupRate(rows, { state: 'ky', city: ' lexington ', zip: '40507' }).rate_bp, 650, 'case and spaces do not matter');
  assert.equal(t.lookupRate(rows, { state: 'KY', city: 'Berea', zip: '40403' }).rate_bp, 600);
  assert.equal(t.lookupRate(rows, { state: 'TN' }).rate_bp, 925);
  assert.equal(t.lookupRate(rows, { state: 'OH' }), null, 'inactive');
  assert.equal(t.lookupRate(rows, { state: 'IN' }), null, 'no row: no guess');
  assert.equal(t.lookupRate(rows, { country: 'CA', state: 'KY' }), null, 'another country');
  assert.equal(t.lookupRate(rows, {}), null);
});
test('lookup: a row naming neither a state nor a ZIP never matches everyone; ties go to the lowest id', () => {
  assert.equal(t.lookupRate([{ id: 9, country: 'US', state: '', zip: '', city: 'Lexington', rate_bp: 999, active: 1 }], { state: 'KY', city: 'Lexington' }), null);
  const two = [{ id: 8, country: 'US', state: 'KY', rate_bp: 111, active: 1 }, { id: 7, country: 'US', state: 'KY', rate_bp: 222, active: 1 }];
  assert.equal(t.lookupRate(two, { state: 'KY' }).id, 7);
});
test('CSV import: header in any order, percent rates, whole-file refusal names the bad line', () => {
  const ok = t.parseRateCsv('Rate,State,City,ZIP,Label\n6,KY,,,KY state\n6.5,KY,Lexington,,\n7,KY,,40475,Richmond\n');
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.rows.map((r) => [r.state, r.city, r.zip, r.rate_bp]), [['KY', '', '', 600], ['KY', 'Lexington', '', 650], ['KY', '', '40475', 700]]);
  const bad = t.parseRateCsv('state,rate\nKY,6\nTN,31\nXX,abc\nKY,6\n');
  assert.equal(bad.errors.length, 3);
  assert.match(bad.errors[0], /^Line 3: /); assert.match(bad.errors[1], /^Line 4: /); assert.match(bad.errors[2], /^Line 5: .*twice/);
  assert.match(t.parseRateCsv('state,city\nKY,x').errors[0], /rate column/);
  assert.match(t.parseRateCsv('rate\n6').errors[0], /state column/);
  assert.match(t.parseRateCsv('').errors[0], /empty/);
  assert.match(t.parseRateCsv('state,zip,rate\nKY,4047,6').errors[0], /five digits/);
  assert.equal(t.parseRateCsv('state,rate\n"K,Y",6').errors.length, 1, 'a quoted comma stays one cell and fails the region check');
});
test('orders: with the table passed, the ship-to ZIP picks the rate; without it, the older rules are untouched', () => {
  const base = { regions: [{ state: 'KY', rate_bp: 100, active: 1 }], taxZones: [], delivery: 'ship', defaultRateBp: 50 };
  assert.equal(rateFor({ ...base, state: 'KY', zip: '40475' }), 100, 'no table: the per-state rate, as before');
  assert.equal(rateFor({ ...base, state: 'KY', zip: '40475', locations: rows }), 700);
  assert.equal(rateFor({ ...base, state: 'KY', zip: '40000', city: 'Lexington', locations: rows }), 650);
  assert.equal(rateFor({ ...base, state: 'IN', locations: rows }), 50, 'no row for the place: falls through to the default');
  assert.equal(rateFor({ ...base, state: 'KY', zip: '40475', locations: rows, delivery: 'pickup' }), 50, 'pickup uses the project rate');
  const store = { shipping_enabled: 1 }; const zones = [{ id: 1, name: 'All', states: '*', flat_rate_cents: 0, active: 1, position: 0, country: 'US' }];
  const p = priceOrder({ items: [{ description: 'x', quantity_milli: 1000, unit_price_cents: 10000, taxable: 1 }], delivery: 'ship', state: 'KY', zip: '40475', store, zones, locations: rows, defaultRateBp: 0 });
  assert.equal(p.rate_bp, 700); assert.equal(p.tax, 700n);
});

// ---------- permissions ----------
test('the tax actions belong to the pay.taxes area and the Taxes tab too (deny by default for a granular role)', () => {
  for (const a of ['save-tax-category', 'save-tax-location', 'remove-tax-location', 'import-tax-locations', 'save-tax-options', 'apply-auto-tax']) assert.equal(perm.ACTION_AREA[a], 'taxes', a);
  assert.equal(perm.TAB_AREA.taxes, 'taxes');
  assert.equal(perm.areaDecision(['pay.orders'], 'taxes'), false);
  assert.equal(perm.areaDecision(['pay.taxes'], 'taxes'), true);
  assert.equal(perm.areaDecision(['admin'], 'taxes'), true);
  assert.equal(perm.areaDecision([], 'taxes'), 'legacy');
});
