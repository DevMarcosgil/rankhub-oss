// test/field.order-delivery.pure.test.js — Roofr lane C, RF-09: material orders from any proposal option. Pure rules of
// src/field/order.js (no database): the option picked, the unwon warning, materials-only / adjusted-quantity / zero-
// quantity lines, the stale hash, the state machine (received = delivered), delivery and contact details, the address
// per delivery mode, the send checklist, the customer-safe copy and template-line imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as orders from '../src/field/order.js';

const line = (over = {}) => ({ name: 'Shingles', type: 'material', qty: 10, unit: 'sq', unit_cost_cents: 9000, sku: 'S-1', supplier: 'ABC', catalog_id: 1, ...over });
const proposal = (over = {}) => ({
  id: 7, number: 'P-0007', status: 'signed', chosen_option: 'better',
  options: [
    { key: 'good', label: 'Good', lines: [line(), line({ name: 'Labor', type: 'labor', unit_cost_cents: 15000 })] },
    { key: 'better', label: 'Better', lines: [line({ qty: 12, adjusted_qty: 13 }), line({ name: 'Underlayment', qty: 0, unit: 'roll' }), line({ name: 'Dump fee', type: 'other' })] },
  ],
  job: { id: 3, job_code: 'J-0003', address: '12 Test Ln', customer_name: 'Dana Ross' }, ...over,
});
const rejects = (fn, status, re) => { try { fn(); } catch (e) { assert.equal(e.statusCode, status); if (re) assert.match(e.message, re); return; } assert.fail('expected a failure'); };

test('optionOf: the chosen option by default, any option by key, 404 for an unknown key, 409 without options', () => {
  const p = proposal();
  assert.equal(orders.optionOf(p).key, 'better');
  assert.equal(orders.optionOf(p, 'good').key, 'good');
  assert.equal(orders.optionOf(p, ' GOOD ').key, 'good', 'trimmed, case-insensitive');
  assert.equal(orders.optionOf(proposal({ chosen_option: null })).key, 'good', 'no chosen option -> the first');
  rejects(() => orders.optionOf(p, 'best'), 404, /not on this proposal/);
  rejects(() => orders.optionOf(proposal({ options: [] })), 409, /no options/);
});

test('orderWarnings: a signed proposal has none; draft, sent, viewed, declined and expired warn "not won" (a warning, not a block)', () => {
  assert.deepEqual(orders.orderWarnings(proposal()), []);
  for (const status of ['draft', 'sent', 'viewed', 'partially_signed', 'declined', 'expired']) {
    const w = orders.orderWarnings(proposal({ status }));
    assert.equal(w.length, 1); assert.equal(w[0].code, 'unwon'); assert.equal(w[0].status, status); assert.match(w[0].text, /not won yet/);
  }
});

test('materialLines: material lines only, the adjusted quantity when the proposal carries one, zero-quantity lines out by default and kept on request', () => {
  const opt = orders.optionOf(proposal(), 'better');
  const got = orders.materialLines(opt);
  assert.deepEqual(got.map(l => [l.name, l.qty]), [['Shingles', 13]], 'labor and "other" out; the 0-qty roll out; adjusted 13 not 12');
  const all = orders.materialLines(opt, null, { excludeZero: false });
  assert.deepEqual(all.map(l => [l.name, l.qty]), [['Shingles', 13], ['Underlayment', 0]]);
  assert.equal(all[0].supplier, 'ABC'); assert.equal(all[0].unit_cost_cents, 9000); assert.equal(all[0].sku, 'S-1');
  assert.equal(orders.lineQty({ qty: 4 }), 4); assert.equal(orders.lineQty({ qty: 4, adjusted_qty: 5 }), 5);
});

test('optionHash / isStale: the hash follows the material lines (name, quantity, unit); a price or labor edit does not count; a legacy record without a hash is never stale', () => {
  const opt = orders.optionOf(proposal(), 'good');
  const h = orders.optionHash(opt);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(orders.optionHash({ ...opt, lines: opt.lines.map(l => ({ ...l, unit_cost_cents: 1 })) }), h, 'a cost change is not a change to the order');
  assert.equal(orders.optionHash({ ...opt, lines: [...opt.lines, line({ name: 'More labor', type: 'labor' })] }), h, 'labor lines do not count');
  assert.notEqual(orders.optionHash({ ...opt, lines: opt.lines.map(l => (l.type === 'material' ? { ...l, qty: 11 } : l)) }), h, 'a quantity change counts');
  assert.notEqual(orders.optionHash({ ...opt, lines: [...opt.lines, line({ name: 'Nails' })] }), h, 'a new material line counts');
  assert.equal(orders.isStale({ source_hash: h }, opt), false);
  assert.equal(orders.isStale({ source_hash: h }, { ...opt, lines: opt.lines.map(l => ({ ...l, qty: 99 })) }), true);
  assert.equal(orders.isStale({ source_hash: null }, { ...opt, lines: [] }), false, 'pre-lane-C record: nothing to compare');
  assert.equal(orders.isStale(null, opt), false);
});

test('state machine: draft -> sent -> confirmed -> delivered -> invoiced; "received" and "ordered" are aliases; invoiced is final; delivered goes back one step only', () => {
  assert.deepEqual(orders.ORDER_STATUSES, ['draft', 'sent', 'confirmed', 'delivered', 'invoiced']);
  assert.equal(orders.STATUS_ALIASES.received, 'delivered'); assert.equal(orders.STATUS_ALIASES.ordered, 'sent');
  assert.equal(orders.STATUS_LABELS.delivered, 'Received');
  assert.deepEqual(orders.TRANSITIONS.draft, ['sent']);
  assert.deepEqual(orders.TRANSITIONS.sent, ['draft', 'confirmed', 'delivered'], 'a supplier who never confirms may skip confirmed');
  assert.deepEqual(orders.TRANSITIONS.delivered, ['confirmed', 'invoiced']);
  assert.deepEqual(orders.TRANSITIONS.invoiced, []);
  assert.ok(!orders.TRANSITIONS.draft.includes('delivered') && !orders.TRANSITIONS.draft.includes('invoiced'), 'no skipping from draft');
});

test('detailsOf: validates the form and keeps what was left out; bad mode / method / date fail 400', () => {
  const base = { purchase_tax_pct: 0, po_number: 'PO-1', delivery_mode: 'branch', delivery_address: 'ABC Richmond', contact_user_id: 4, contact_method: 'text', delivery_date: '2026-11-03', delivery_window: '7-9 am', notes_to_supplier: 'gate code 1234', show_costs: true };
  assert.deepEqual(orders.detailsOf({}, base), base, 'nothing sent -> nothing changed');
  const d = orders.detailsOf({ po_number: ' PO-2 ', delivery_mode: 'custom', delivery_address: '9 Elm', contact_user_id: '', contact_method: 'email', delivery_date: '', delivery_window: '', notes_to_supplier: '', show_costs: '0' }, base);
  assert.deepEqual(d, { po_number: 'PO-2', delivery_mode: 'custom', delivery_address: '9 Elm', contact_user_id: null, contact_method: 'email', delivery_date: null, delivery_window: '', notes_to_supplier: '', show_costs: false, purchase_tax_pct: 0 });
  const fresh = orders.detailsOf({});
  assert.deepEqual(fresh, { po_number: '', delivery_mode: 'job_site', delivery_address: '', contact_user_id: null, contact_method: 'phone', delivery_date: null, delivery_window: '', notes_to_supplier: '', show_costs: false, purchase_tax_pct: 0 }, 'a new record: job site, phone, costs hidden');
  rejects(() => orders.detailsOf({ delivery_mode: 'moon' }), 400, /Delivery must be one of/);
  rejects(() => orders.detailsOf({ contact_method: 'fax' }), 400, /Contact method/);
  rejects(() => orders.detailsOf({ delivery_date: '11/03/2026' }), 400, /Delivery date/);
  rejects(() => orders.detailsOf({ delivery_date: '2026-13-45' }), 400, /Delivery date/);
  rejects(() => orders.detailsOf({ delivery_window: 'x'.repeat(41) }), 400, /too long/);
  rejects(() => orders.detailsOf({ contact_user_id: 'abc' }), 400);
  assert.equal(orders.detailsOf({ show_costs: 'on' }).show_costs, true);
  assert.deepEqual(orders.DELIVERY_MODES, ['office', 'branch', 'job_site', 'custom']);
  assert.deepEqual(orders.CONTACT_METHODS, ['phone', 'email', 'text']);
});

test('deliveryAddressFor: job site = the job address (locked); office = the business address; branch pickup and another address = what was typed', () => {
  const ctx = { job: '12 Test Ln', office: '1 Office Way', typed: 'ABC Supply, Richmond branch' };
  assert.equal(orders.deliveryAddressFor('job_site', ctx), '12 Test Ln');
  assert.equal(orders.deliveryAddressFor('office', ctx), '1 Office Way');
  assert.equal(orders.deliveryAddressFor('office', { ...ctx, office: '' }), 'ABC Supply, Richmond branch', 'no business address on file: what was typed');
  assert.equal(orders.deliveryAddressFor('branch', ctx), 'ABC Supply, Richmond branch');
  assert.equal(orders.deliveryAddressFor('custom', { ...ctx, typed: ' 9 Elm St ' }), '9 Elm St');
  assert.equal(orders.deliveryAddressFor('custom', { ...ctx, typed: '' }), '');
});

test('sendChecklist: what an order still needs before it goes to the supplier (advisory, never a block)', () => {
  assert.deepEqual(orders.sendChecklist(null), []);
  assert.deepEqual(orders.sendChecklist({ delivery_mode: 'job_site', delivery_address: '12 Test Ln', delivery_date: '2026-11-03', contact_user_id: 4 }), []);
  assert.deepEqual(orders.sendChecklist({ delivery_mode: 'branch', delivery_address: '', delivery_date: null, contact_user_id: null }), ['Delivery date', 'Point of contact', 'Delivery address']);
  assert.deepEqual(orders.sendChecklist({ delivery_mode: 'job_site', delivery_address: '', delivery_date: '2026-11-03', contact_user_id: 4 }), [], 'job site needs no typed address');
});

test('customerSafe: the customer-safe copy drops unit costs, totals and subtotals and marks hide_costs', () => {
  const order = { proposal: { number: 'P-1' }, groups: [{ supplier: 'ABC', subtotal_cents: 1200, items: [{ name: 'A', qty: 2, unit_cost_cents: 600, total_cents: 1200 }] }], totals: { known_cents: 1200, unknown_items: 0, items: 1 } };
  const safe = orders.customerSafe(order);
  assert.equal(safe.hide_costs, true);
  assert.equal(safe.groups[0].subtotal_cents, null); assert.equal(safe.groups[0].items[0].unit_cost_cents, null); assert.equal(safe.groups[0].items[0].total_cents, null);
  assert.equal(safe.totals.known_cents, null); assert.equal(safe.totals.items, 1);
  assert.equal(safe.groups[0].items[0].qty, 2, 'quantities stay');
  assert.equal(order.groups[0].items[0].total_cents, 1200, 'the original is untouched');
});

test('supplierEmailDrafts carries the PO number, delivery and notes; nothing is addressed (no branch contact on file)', () => {
  const order = { proposal: { number: 'P-1', job_code: 'J-1', address: '12 Test Ln' }, record: { po_number: 'PO-77', supplier_ref: '', delivery_mode: 'branch', delivery_address: 'ABC Richmond', delivery_date: '2026-11-03', delivery_window: '7-9 am', notes_to_supplier: 'Call first' },
    groups: [{ supplier: 'ABC', items: [{ qty: 3, unit: 'sq', name: 'Shingles', sku: 'S-1' }] }, { supplier: orders.NO_SUPPLIER, items: [{ qty: 1, unit: 'each', name: 'Vent' }] }] };
  const d = orders.supplierEmailDrafts(order);
  assert.equal(d.length, 1, 'no draft for lines without a supplier'); assert.equal(d[0].to, '');
  assert.equal(d[0].subject, 'PO PO-77 - job J-1');
  assert.match(d[0].body, /- 3 sq Shingles \(SKU S-1\)/); assert.match(d[0].body, /Delivery: Pick up at the supplier branch, ABC Richmond, 2026-11-03 \(7-9 am\)/); assert.match(d[0].body, /Notes: Call first/);
});

test('importableLines: template lines already on the order (by name, case-insensitive) are skipped, the rest are added in template order', () => {
  const have = [{ name: 'Shingles' }, { name: 'drip edge 10 FT' }];
  const tpl = [{ name: 'Shingles', qty: 30 }, { name: 'Drip Edge 10 ft', qty: 12 }, { name: 'Starter', qty: 4 }, { name: 'Nails', qty: 2 }];
  assert.deepEqual(orders.importableLines(have, tpl).map(l => l.name), ['Starter', 'Nails']);
  assert.deepEqual(orders.importableLines([], tpl).length, 4);
  assert.deepEqual(orders.importableLines(have, []), []);
});

test('scaleTemplate still rounds per-square lines up and keeps "each" lines (the import path reuses it)', () => {
  const t = { waste_pct: 10, items: [{ name: 'Shingles', per_sq: 1 }, { name: 'Dump fee', per_sq: null, qty: 1 }] };
  assert.deepEqual(orders.scaleTemplate(t, 25.74).map(l => [l.name, l.qty]), [['Shingles', 29], ['Dump fee', 1]]);
  assert.equal(orders.scaleTemplate(t, 0)[0].qty, null, 'no squares: per-square lines cannot scale');
});
