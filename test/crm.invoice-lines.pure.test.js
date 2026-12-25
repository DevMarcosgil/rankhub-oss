// test/crm.invoice-lines.pure.test.js — Roofr re-audit row RF-11 (lane D), no database: the integer line model
// (cost cents x quantity hundredths at a margin or markup in basis points), the observed example (cost 3800, qty 8400,
// profit 3000 bp -> sub_total 456000), discount by percent and by value, the adjusted subtotal, the grid's indexed
// form parsing, the memo/footer limit, and the browser mirror in public/invoice-lines.js (run in a vm). Every figure
// is a fixture, not a real invoice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  lineSubtotal, unitPriceOf, quantityCenti, profitBp, centsText, parseLinesInput, percentDiscount, discountRateBp, documentTotals, baseSubtotal,
  customerTotals, profitSummary, lineFigures, textLimit, MAX_TEXT, MAX_LINES,
} from '../src/crm/invoice-lines.js';
import { totals } from '../src/crm/payments.js';

const throws = (fn, re) => assert.throws(fn, (e) => { assert.ok(e.crm, 'a CrmError'); assert.match(e.message, re); return true; });

test('observed line: cost 3800 x qty 8400 at margin 3000 bp = sub_total 456000 (cost / (1 - margin))', () => {
  assert.equal(lineSubtotal({ cost_cents: 3800, quantity_centi: 8400, profit_bp: 3000, profit_type: 'margin' }), 456000n);
  assert.equal(lineSubtotal({ cost_cents: 3800n, quantity_centi: 8400n, profit_bp: 3000n }), 456000n, 'BigInt inputs and the default type give the same');
  // the same line as a markup: cost x qty x 1.30 = 4,149.60
  assert.equal(lineSubtotal({ cost_cents: 3800, quantity_centi: 8400, profit_bp: 3000, profit_type: 'markup' }), 414960n);
  // zero profit is the cost; a fractional quantity rounds half up
  assert.equal(lineSubtotal({ cost_cents: 3800, quantity_centi: 8400, profit_bp: 0 }), 319200n);
  assert.equal(lineSubtotal({ cost_cents: 1000, quantity_centi: 150, profit_bp: 3333 }), 2250n, '15.00 / 0.6667 = 2249.89 -> 2250');
  throws(() => lineSubtotal({ cost_cents: 100, quantity_centi: 100, profit_bp: 10000 }), /under 100%/);
  throws(() => lineSubtotal({ cost_cents: 100, quantity_centi: 0, profit_bp: 0 }), /zero or more/);
});

test('unit price shown for a costed line comes from the subtotal; the subtotal stays the stored figure', () => {
  assert.equal(unitPriceOf(456000n, 8400n), 5429n, '$54.29 per unit, rounded; 84 x 54.29 = 4,560.36 is NOT the line total');
  assert.equal(unitPriceOf(319200n, 8400n), 3800n);
});

test('text parsing: quantities to hundredths, profit to basis points by type, dollars to cents', () => {
  assert.equal(quantityCenti('84'), 8400n); assert.equal(quantityCenti('84.5'), 8450n); assert.equal(quantityCenti('0.25'), 25n);
  throws(() => quantityCenti('84.125'), /up to 2 decimals/); throws(() => quantityCenti('0'), /more than 0/); throws(() => quantityCenti('-1'), /up to 2 decimals/);
  assert.equal(profitBp('30'), 3000); assert.equal(profitBp('30.5%'), 3050); assert.equal(profitBp(''), 0); assert.equal(profitBp('250', 'markup'), 25000);
  throws(() => profitBp('100'), /under 100%/); throws(() => profitBp('1001', 'markup'), /1000%/); throws(() => profitBp('abc'), /percent like/);
  assert.equal(centsText('38'), 3800n); assert.equal(centsText('$1,250.5'), 125050n); assert.equal(centsText(''), null); assert.equal(centsText(null), null);
  throws(() => centsText('-5'), /dollar amount/); throws(() => centsText('1.234'), /dollar amount/);
});

test('the grid posts indexed rows: updates, inserts, deletes, legacy price lines; rows stop at the first blank', () => {
  const rows = parseLinesInput({
    line_id_0: '7', line_name_0: 'GAF Timberline HDZ', line_detail_0: 'Charcoal', line_cost_0: '38', line_qty_0: '84', line_profit_0: '30', line_visible_0: '1', line_catalog_0: '12', line_source_0: 'field',
    line_name_1: 'Labor', line_cost_1: '', line_price_1: '450', line_qty_1: '2', line_profit_1: '',
    line_id_2: '9', line_delete_2: '1',
    line_name_3: 'Hidden extra', line_cost_3: '10', line_qty_3: '1', line_profit_3: '50', line_visible_3: '0',
    line_name_5: 'never read: row 4 is missing',
  });
  assert.equal(rows.length, 4);
  assert.equal(rows[0].id, 7); assert.equal(rows[0].sub_total_cents, 456000n); assert.equal(rows[0].catalog_item_id, 12); assert.equal(rows[0].catalog_source, 'field'); assert.equal(rows[0].visible, true); assert.equal(rows[0].detail, 'Charcoal');
  assert.equal(rows[1].id, null); assert.equal(rows[1].cost_cents, null); assert.equal(rows[1].sub_total_cents, null, 'no cost = the older unit price line'); assert.equal(rows[1].unit_price_cents, 45000n); assert.equal(rows[1].quantity_centi, 200n);
  assert.deepEqual(rows[2], { id: 9, delete: true });
  assert.equal(rows[3].visible, false); assert.equal(rows[3].sub_total_cents, 2000n, '10.00 / 0.5');
  // markup type reads the same percent under the other rule
  assert.equal(parseLinesInput({ line_name_0: 'X', line_cost_0: '10', line_qty_0: '1', line_profit_0: '50' }, { profitType: 'markup' })[0].sub_total_cents, 1500n);
  throws(() => parseLinesInput({ line_name_0: '', line_cost_0: '1' }), /Item name \(row 1\) is required/);
  throws(() => parseLinesInput({ line_name_0: 'A', line_cost_0: 'x' }), /Unit cost \(row 1\)/);
  throws(() => parseLinesInput({ line_name_0: 'A', line_cost_0: '1', line_qty_0: '0' }), /Qty \(row 1\)/);
  throws(() => parseLinesInput({ line_name_0: 'A', line_id_0: 'abc' }), /Line is invalid/);
  assert.equal(MAX_LINES, 100);
});

test('discount by percent is figured from the subtotal each time; by value it is the typed cents', () => {
  assert.equal(discountRateBp('10'), 1000); assert.equal(discountRateBp('2.5%'), 250); throws(() => discountRateBp('0'), /more than 0/); throws(() => discountRateBp('101'), /at most 100/);
  assert.equal(percentDiscount(456000n, 1000), 45600n);
  assert.equal(percentDiscount(456000, 333), 15185n, '4560.00 x 3.33% = 151.848 -> 151.85');
  assert.equal(percentDiscount(0n, 1000), 0n);
  // the lines in the stored shape: the costed line carries its sub_total, the legacy line qty x price
  const lines = [
    { id: 1, quantity_milli: 84000, unit_price_cents: 5429, sub_total_cents: 456000, cost_cents: 3800, profit_bp: 3000, taxable: 1 },
    { id: 2, quantity_milli: 2000, unit_price_cents: 45000, sub_total_cents: null, cost_cents: null, taxable: 0 },
  ];
  // Without the adjusted subtotal documentTotals is payments.js totals(): the stored sub_total wins over qty x price.
  const plain = documentTotals(totals, { tax_rate_bp: 600, adjusted_subtotal_cents: null }, lines, 0n);
  assert.equal(plain.subtotal, 546000n, '4,560.00 + 900.00');
  assert.equal(plain.lines[0].line_total_cents, 456000n, 'not 84 x 54.29 = 456036');
  assert.equal(plain.tax, 27360n, '6% on the taxable 4,560.00'); assert.equal(plain.total, 573360n);
  // a 10 % discount on the base subtotal, value discount as typed
  const base = baseSubtotal(totals, { adjusted_subtotal_cents: null }, lines);
  assert.equal(base, 546000n); assert.equal(percentDiscount(base, 1000), 54600n);
  const withValue = documentTotals(totals, { tax_rate_bp: 600, adjusted_subtotal_cents: null }, lines, 50000n);
  assert.equal(withValue.discount, 50000n); assert.equal(withValue.total, 546000n - 50000n + withValue.tax);
  throws(() => documentTotals(totals, { tax_rate_bp: 0, adjusted_subtotal_cents: null }, lines, 999999n), /larger than the subtotal/);
});

test('adjusted subtotal: the items keep their figures, the customer subtotal is the typed one, discount and tax follow it', () => {
  const lines = [{ id: 1, quantity_milli: 84000, unit_price_cents: 5429, sub_total_cents: 456000, cost_cents: 3800, profit_bp: 3000, taxable: 1 }];
  const doc = { tax_rate_bp: 600, adjusted_subtotal_cents: 450000, discount_kind: 'percent', discount_rate_bp: 1000 };
  assert.equal(baseSubtotal(totals, doc, lines), 450000n, 'a percent discount is taken from the adjusted subtotal');
  const t = documentTotals(totals, doc, lines, percentDiscount(450000n, 1000));
  assert.equal(t.adjusted, true); assert.equal(t.subtotal, 450000n); assert.equal(t.discount, 45000n);
  assert.equal(t.tax, 24300n, '6% of 4,050.00'); assert.equal(t.total, 429300n);
  assert.equal(t.lines[0].line_total_cents, 456000n, 'the line itself is untouched');
  const untaxed = documentTotals(totals, { tax_rate_bp: 600, adjusted_subtotal_cents: 100000 }, [{ ...lines[0], taxable: 0 }], 0n);
  assert.equal(untaxed.tax, 0n, 'no taxable line, no tax');
  throws(() => documentTotals(totals, { tax_rate_bp: 0, adjusted_subtotal_cents: 1000 }, lines, 2000n), /adjusted subtotal/);
});

test('customer totals card, line figures and the office profit summary', () => {
  const doc = { subtotal_cents: 546000, discount_cents: 54600, discount_name: 'Spring special', discount_kind: 'percent', discount_rate_bp: 1000, tax_rate_bp: 600, tax_cents: 24624, total_cents: 516024, paid_cents: 100000, credited_cents: 0, adjusted_subtotal_cents: null };
  const c = customerTotals(doc, [{ id: 1 }]);
  assert.equal(c.balance_cents, 416024); assert.equal(c.discount_name, 'Spring special'); assert.equal(c.adjusted, false); assert.equal(c.payments, 1);
  const costed = { quantity_milli: 84000, unit_price_cents: 5429, sub_total_cents: 456000, cost_cents: 3800, profit_bp: 3000, line_total_cents: 456000, visible: 0 };
  const legacy = { quantity_milli: 2000, unit_price_cents: 45000, sub_total_cents: null, cost_cents: null, line_total_cents: 90000, visible: 1 };
  assert.deepEqual(lineFigures(costed), { costed: true, cost_cents: 3800, profit_bp: 3000, quantity_centi: 8400, sub_total_cents: 456000, visible: false });
  assert.deepEqual(lineFigures(legacy), { costed: false, cost_cents: null, profit_bp: null, quantity_centi: 200, sub_total_cents: 90000, visible: true });
  const p = profitSummary([costed, legacy]);
  assert.deepEqual(p, { cost_cents: 319200, price_cents: 456000, profit_cents: 136800, margin_bp: 3000 }, 'only the costed line counts; its margin is the 30 % typed');
  assert.equal(profitSummary([legacy]).margin_bp, null);
});

test('memo and footer are limited to 2,000 characters with a plain message', () => {
  assert.equal(MAX_TEXT, 2000);
  assert.equal(textLimit('x'.repeat(2000), 'Memo').length, 2000);
  throws(() => textLimit('x'.repeat(2001), 'Footer'), /Footer is limited to 2,000 characters/);
  assert.equal(textLimit(undefined, 'Memo'), '');
});

test('browser mirror (public/invoice-lines.js) prices a row the same way and words the delete confirm itself', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../public/invoice-lines.js'), 'utf8');
  const sandbox = { Math, Number, String, Object, Array, BigInt, encodeURIComponent };
  sandbox.self = sandbox;
  vm.runInNewContext(src, sandbox);
  const L = sandbox.RankHubInvoiceLines;
  const plain = (v) => JSON.parse(JSON.stringify(v)); // vm objects have another realm's prototype
  assert.equal(L.subtotalCents({ cost: '38', qty: '84', profit: '30' }, 'margin'), 456000);
  assert.equal(L.subtotalCents({ cost: '38', qty: '84', profit: '30' }, 'markup'), 414960);
  assert.equal(L.subtotalCents({ cost: '38', qty: '84', profit: '' }, 'margin'), 319200);
  assert.equal(L.subtotalCents({ cost: '38', qty: '84', profit: '100' }, 'margin'), null, 'a 100 % margin has no price');
  assert.equal(L.subtotalCents({ cost: 'x', qty: '84', profit: '30' }, 'margin'), null);
  assert.equal(L.legacyCents({ price: '450', qty: '2' }), 90000);
  assert.equal(L.confirmText(1), 'Remove the selected item from this invoice? It cannot be brought back.');
  assert.equal(L.confirmText(3), 'Remove the 3 selected items from this invoice? They cannot be brought back.');
  assert.deepEqual(plain(L.pickValues({ source: 'field', ref: 12, name: 'Ridge vent', cost_cents: 2000 })), { name: 'Ridge vent', cost: '20.00', profit: '', catalog: '12', source: 'field' });
  assert.deepEqual(plain(L.pickValues({ source: 'crm', ref: 3, name: 'Service call', cost_cents: 12500 })), { name: 'Service call', cost: '125.00', profit: '0', catalog: '3', source: 'crm' });
  assert.equal(L.itemLabel({ source: 'crm', name: 'Service call', cost_cents: 12500, unit: 'each' }), 'CRM product · list price $125.00/each');
  assert.equal(L.itemLabel({ source: 'field', name: 'Ice shield', cost_cents: null, unit: 'roll', note: 'Material, ABC Supply' }), 'Field catalog · no cost yet · Material, ABC Supply');
  assert.equal(L.searchUrl('/crm/payments?project=1&format=json&action=invoice-item-search', 'rid ge'), '/crm/payments?project=1&format=json&action=invoice-item-search&q=rid%20ge');
  assert.equal(L.counterText(1234, 2000), '1,234 / 2,000');
});
