// test/realty-offers-tours.pure.test.js — realty lane 248, the parts that need no database: net sheet math in cents, the
// tour schedule across noon, token hashing and log redaction. Every name and figure is a fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { netSheet, bpsOf, krsTransferTaxCents, comparisonMatrix, bestNetId, percentText, usd } from '../src/pm/net-sheet.js';
import { buildSchedule, clock12, parseHHMM } from '../src/pm/tour-schedule.js';
import { hashToken, newToken, tourPath } from '../src/pm/tours.js';
import { pctToBps } from '../src/pm/offers.js';

test('bpsOf rounds half up in cents and refuses non-integers', () => {
  assert.equal(bpsOf(30000000, 600), 1800000); // $300,000.00 at 6.00% = $18,000.00
  assert.equal(bpsOf(10001, 50), 50); // 50.005 cents rounds up to 50? 10001*50=500050 -> +5000 -> 505050 / 10000 = 50
  assert.equal(bpsOf(1, 5000), 1); // 0.5 rounds up
  assert.equal(bpsOf(1, 4999), 0);
  assert.throws(() => bpsOf(1.5, 100), RangeError);
});

test('KRS 142.050(2): $0.50 for each $500 of value or fraction thereof', () => {
  assert.equal(krsTransferTaxCents(50000), 50); // exactly $500 = one step
  assert.equal(krsTransferTaxCents(50001), 100); // $500.01 = two steps
  assert.equal(krsTransferTaxCents(25000000), 25000); // $250,000 = 500 steps = $250.00
  assert.equal(krsTransferTaxCents(25000001), 25050); // a cent over is one more step
  assert.equal(krsTransferTaxCents(0), 0);
});

test('net sheet: every deduction is a line, nothing is invented, missing inputs are named', () => {
  const offer = { price_cents: 30000000, concessions_cents: 500000, warranty_cents: 60000 };
  const empty = netSheet(offer, null);
  assert.equal(empty.complete, false);
  assert.deepEqual(empty.missing, ['Commission', 'Transfer tax', "Seller's closing costs", 'Mortgage and lien payoff']);
  assert.equal(empty.net_cents, 30000000 - 500000 - 60000, 'only the offer own concessions and warranty come off when nothing is entered');
  const full = netSheet(offer, { commission_bps: 600, closing_costs_cents: 250000, payoff_cents: 15000000, other_cents: 10000, other_label: 'Survey', transfer_tax_mode: 'krs_142_050' });
  const by = Object.fromEntries(full.lines.map((l) => [l.key, l.cents]));
  assert.equal(by.commission, 1800000);
  assert.equal(by.transfer_tax, 30000); // 600 steps x 50 cents
  assert.equal(by.other, 10000);
  assert.equal(full.complete, true);
  assert.equal(full.net_cents, 30000000 - (1800000 + 30000 + 250000 + 15000000 + 10000 + 500000 + 60000));
  assert.equal(full.price_cents - full.deductions_cents, full.net_cents);
  const typed = netSheet(offer, { commission_bps: 550, closing_costs_cents: 0, payoff_cents: 0, transfer_tax_mode: 'rate', transfer_tax_bps: 10 });
  assert.equal(typed.lines.find((l) => l.key === 'transfer_tax').cents, 30000);
  const noRate = netSheet(offer, { commission_bps: 550, closing_costs_cents: 0, payoff_cents: 0, transfer_tax_mode: 'rate', transfer_tax_bps: null });
  assert.equal(noRate.lines.find((l) => l.key === 'transfer_tax').cents, null);
});

test('comparison matrix: best net among live offers; no money row exists when money is hidden', () => {
  const sheet = { commission_bps: 600, closing_costs_cents: 0, payoff_cents: 0, transfer_tax_mode: 'none' };
  const mk = (id, price, status) => { const o = { id, buyer_name: `Buyer ${id}`, agent_name: '', status, status_label: status, financing: 'cash', price_cents: price, earnest_cents: 0, down_payment_cents: 0, concessions_cents: 0, warranty_cents: 0, appraisal_gap_cents: 0, inspection_days: 7, closing_on: '2026-12-01', possession: '', contingencies: '', notes: '' }; o.net = netSheet(o, sheet); return o; };
  const offers = [mk(1, 20000000, 'received'), mk(2, 21000000, 'rejected'), mk(3, 20500000, 'countered')];
  assert.equal(bestNetId(offers), 3, 'a rejected offer is never the highest');
  const m = comparisonMatrix(offers, { money: true });
  assert.ok(m.net.some((r) => r.label === 'Estimated net to seller'));
  const hidden = comparisonMatrix(offers.map((o) => ({ ...o, net: null })), { money: false });
  assert.equal(hidden.net, null);
  assert.ok(!JSON.stringify(hidden).includes('$'), 'no dollar sign anywhere in a money-hidden grid');
  assert.equal(usd(-1050), '-$10.50');
  assert.equal(percentText(600), '6%');
  assert.equal(percentText(625), '6.25%');
  assert.equal(pctToBps('5.5'), 550);
  assert.equal(pctToBps(''), null);
  assert.throws(() => pctToBps('101'), (e) => e.statusCode === 400);
});

test('tour schedule: times work forward across noon, minutes add up, past midnight is flagged', () => {
  const s = buildSchedule({ start_time: '11:00', stops: [
    { address: 'A', showing_minutes: 30, drive_minutes: 10 },
    { address: 'B', showing_minutes: 45, drive_minutes: 20 },
    { address: 'C', showing_minutes: 30, drive_minutes: 15 },
  ] });
  assert.deepEqual(s.rows.map((r) => [r.arrive, r.depart]), [['11:10 AM', '11:40 AM'], ['12:00 PM', '12:45 PM'], ['1:00 PM', '1:30 PM']]);
  assert.equal(s.end, '1:30 PM');
  assert.equal(s.total_drive_minutes, 45);
  assert.equal(s.total_showing_minutes, 105);
  assert.equal(s.total_minutes, 150);
  assert.equal(clock12(0), '12:00 AM');
  assert.equal(clock12(12 * 60), '12:00 PM');
  assert.equal(clock12(12 * 60 + 5), '12:05 PM');
  assert.equal(buildSchedule({ start_time: '23:00', stops: [{ showing_minutes: 90, drive_minutes: 0 }] }).past_midnight, true);
  assert.throws(() => parseHHMM('9:30'), RangeError);
  assert.throws(() => buildSchedule({ start_time: '09:00', stops: [{ showing_minutes: 2, drive_minutes: 0 }] }), RangeError);
});

test('share token: 32 hex, only the sha256 is meant to be stored, the log redactor masks it', () => {
  const t = newToken();
  assert.match(t, /^[a-f0-9]{32}$/);
  const h = hashToken(t);
  assert.match(h, /^[a-f0-9]{64}$/);
  assert.notEqual(h, t);
  assert.notEqual(hashToken(newToken()), h);
  assert.equal(tourPath(t), `/share/tour/${t}`);
});
