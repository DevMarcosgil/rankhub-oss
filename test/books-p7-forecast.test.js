// test/books-p7-forecast.test.js — Books PR 7a Task 6: the cash forecast with a fixed today (2026-03-02, a Monday):
// opening bank balance, A/R by due + slip x collect, A/P by due or early, entries already dated ahead, recurring
// occurrences (scheduled and reminder, never unscheduled), 13 weekly and 12 monthly buckets, every cell's sources,
// overdue items in week 1, credits never inflows, the assumptions and their refusals.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const fstore = await import('../src/field/store.js');
const fc = await import('../src/books/forecast.js');
const rec = await import('../src/books/recurring.js');
const { makeBook, manual, newJob } = await import('./books-p7-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const TODAY = '2026-03-02';
async function scenario(email) {
  const t = await makeBook(email);
  await manual(t, '2026-01-05', 'Opening balance', '1000', '3000', 1000000);
  const job = await newJob(t);
  await fstore.addAr(t.s, { job_id: job.id, amount: '1000', paid: '0', invoice_date: '2026-02-20', due_date: '2026-03-04' });
  await fstore.addAr(t.s, { job_id: job.id, amount: '500', paid: '0', invoice_date: '2026-01-25', due_date: '2026-02-01' });
  await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Depot', amount: '300', invoice_date: '2026-02-25', due_date: '2026-03-20' }));
  await manual(t, '2026-03-05', 'Rent paid ahead', '6500', '1000', 25000);
  await rec.createRecurring(t.s, { name: 'Office rent', kind: 'expense', mode: 'scheduled', start_on: '2026-04-01', freq: 'MONTHLY', bymonthday: '1', supplier: 'Landlord LLC', amount: '1200', account_id: String(await t.acct('6500')) });
  await rec.createRecurring(t.s, { name: 'Insurance', kind: 'bill', mode: 'reminder', start_on: '2026-03-10', end_on: '2026-04-30', freq: 'MONTHLY', bymonthday: '10', supplier: 'Insurer Co', amount: '100', due_days: '10' });
  await rec.createRecurring(t.s, { name: 'Owner draw', kind: 'journal', mode: 'unscheduled', line_account_0: String(await t.acct('3200')), line_debit_0: '500', line_account_1: String(await t.acct('1000')), line_credit_1: '500' });
  return t;
}
const closes = (bs) => bs.map((b) => Number(b.closing_cents));

test('weekly and monthly buckets from a fixed today: opening, A/R x 90% after 7 days, A/P on due, posted, recurring', async () => {
  const t = await scenario('fc-base@example.com');
  const f = await fc.forecast(t.s, { today: TODAY });
  assert.equal(f.opening.cents, 1000000n);
  assert.deepEqual(f.opening.sources.map((x) => [x.ref, Number(x.cents)]), [['1000 Checking', 1000000]]);
  assert.equal(f.weekly.length, 13);
  assert.deepEqual([f.weekly[0].from, f.weekly[0].to, f.weekly[12].from, f.weekly[12].to], ['2026-03-02', '2026-03-08', '2026-05-25', '2026-05-31']);
  assert.deepEqual(closes(f.weekly), [1020000, 1110000, 1070000, 1070000, 950000, 950000, 950000, 940000, 820000, 820000, 820000, 820000, 820000]);
  const w1 = f.weekly[0];
  assert.deepEqual([Number(w1.inflow_cents), Number(w1.outflow_cents), Number(w1.net_cents)], [45000, 25000, 20000]);
  assert.deepEqual(w1.sources.map((x) => [x.kind, x.date, Number(x.cents)]), [['ar', '2026-03-02', 45000], ['posted', '2026-03-05', -25000]]);
  assert.deepEqual(f.weekly[2].sources.map((x) => [x.kind, x.party, x.date, Number(x.cents)]), [['ap', 'Office Depot', '2026-03-20', -30000], ['recurring', 'Insurer Co', '2026-03-20', -10000]]);
  assert.equal(f.weekly.flatMap((b) => b.sources).some((x) => x.ref === 'Owner draw'), false, 'unscheduled entries are never forecast');
  assert.deepEqual([f.monthly[0].label, f.monthly[0].from, f.monthly[0].to, f.monthly[11].label], ['2026-03', '2026-03-02', '2026-03-31', '2027-02']);
  assert.deepEqual(closes(f.monthly), [1070000, 940000, 820000, 700000, 580000, 460000, 340000, 220000, 100000, -20000, -140000, -260000]);
  assert.deepEqual(f.lowest, { label: 'Week 9', closing_cents: 820000n });
  assert.equal(f.end, '2027-02-28');
});

test('a recurring expense paid by credit card is not cash out; the same expense paid from checking is', async () => {
  const t = await makeBook('fc-card@example.com');
  await manual(t, '2026-01-05', 'Opening balance', '1000', '3000', 1000000);
  const base = { kind: 'expense', mode: 'scheduled', start_on: '2026-04-01', freq: 'MONTHLY', bymonthday: '1', supplier: 'Software Co', amount: '500', account_id: String(await t.acct('6500')) };
  await rec.createRecurring(t.s, { ...base, name: 'Software on card', paid_bank_account_id: String(await t.acct('2100')) });
  await rec.createRecurring(t.s, { ...base, name: 'Software from checking', paid_bank_account_id: String(await t.acct('1000')) });
  const f = await fc.forecast(t.s, { today: TODAY });
  const refs = f.monthly.flatMap((b) => b.sources).filter((x) => x.kind === 'recurring').map((x) => x.ref);
  assert.equal(refs.includes('Software on card'), false, 'a card-paid expense never touches cash');
  assert.equal(refs.filter((r) => r === 'Software from checking').length, 11, 'April 2026 through February 2027');
  assert.equal(Number(f.monthly[11].closing_cents), 1000000 - 11 * 50000);
});

test('assumptions: pay bills early, collect 100% with no slip, recurring out', async () => {
  const t = await scenario('fc-early@example.com');
  const f = await fc.forecast(t.s, { today: TODAY, assumptions: { horizon_weeks: 4, collect_pct_bp: 10000, ar_slip_days: 0, ap_pay_on: 'early', include_recurring: 0 } });
  assert.equal(f.weekly.length, 4);
  assert.deepEqual(closes(f.weekly), [1095000, 1095000, 1095000, 1095000]);
  assert.deepEqual(f.weekly[0].sources.map((x) => x.kind).sort(), ['ap', 'ar', 'ar', 'posted']);
});

test('overdue lands in week 1; credits and overpayments are not inflows; a future-dated payment counts once', async () => {
  const t = await makeBook('fc-edges@example.com');
  await manual(t, '2026-01-05', 'Opening balance', '1000', '3000', 500000);
  const job = await newJob(t);
  await fstore.addAr(t.s, { job_id: job.id, amount: '100', paid: '150', invoice_date: '2026-02-01', due_date: '2026-02-01' }); // overpaid: -50.00
  await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Vendor A', kind: 'credit', amount: '40', invoice_date: '2026-02-10' })); // a vendor credit
  await fstore.addAp(t.s, { job_id: job.id, supplier: 'Supply Co', amount: '200', invoice_date: '2026-01-02', due_date: '2026-01-15' }); // overdue
  const paidAhead = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Roof Supply', amount: '70', invoice_date: '2026-02-20', due_date: '2026-03-25' });
  await fstore.markApPaid(t.s, { id: paidAhead.id, paid_at: '2026-03-12' });
  const f = await fc.forecast(t.s, { today: TODAY });
  const all = f.weekly.flatMap((b) => b.sources);
  assert.equal(all.filter((x) => x.kind === 'ar').length, 0, 'an overpaid receivable is not an inflow');
  assert.equal(all.some((x) => x.party === 'Vendor A'), false, 'a vendor credit is not an inflow');
  assert.deepEqual(f.weekly[0].sources.map((x) => [x.kind, x.date, Number(x.cents)]), [['ap', TODAY, -20000]]);
  assert.deepEqual(f.weekly[1].sources.map((x) => [x.kind, x.date, Number(x.cents)]), [['posted', '2026-03-12', -7000]]);
  assert.equal(all.filter((x) => x.party === 'Roof Supply').length, 0, 'the paid bill is not also an A/P outflow');
});

test('saveAssumptions: stored as basis points; refusals; forecast reads them', async () => {
  const t = await makeBook('fc-save@example.com');
  assert.deepEqual(await fc.assumptions(t.s), { ...fc.DEFAULTS, saved: false });
  assert.deepEqual(await fc.saveAssumptions(t.s, { horizon_weeks: '26', collect_pct: '87.5', ar_slip_days: '14', ap_pay_on: 'early', include_recurring: ['0', '1'] }), { horizon_weeks: 26, collect_pct_bp: 8750, ar_slip_days: 14, ap_pay_on: 'early', include_recurring: 1 });
  assert.deepEqual(await fc.assumptions(t.s), { horizon_weeks: 26, collect_pct_bp: 8750, ar_slip_days: 14, ap_pay_on: 'early', include_recurring: 1, saved: true });
  assert.equal((await fc.forecast(t.s, { today: TODAY })).weekly.length, 26);
  const good = { horizon_weeks: '13', collect_pct: '90', ar_slip_days: '7', ap_pay_on: 'due', include_recurring: '1' };
  await assert.rejects(fc.saveAssumptions(t.s, { ...good, horizon_weeks: '53' }), /Weeks is a whole number from 1 to 52/);
  await assert.rejects(fc.saveAssumptions(t.s, { ...good, collect_pct: '100.5' }), /0 to 100 percent/);
  await assert.rejects(fc.saveAssumptions(t.s, { ...good, ar_slip_days: '-1' }), /Days late is a whole number from 0 to 365/);
  await assert.rejects(fc.saveAssumptions(t.s, { ...good, ap_pay_on: 'late' }), /due date or early/);
  assert.equal(fc.collected(50000n, 9000), 45000n);
  assert.equal(fc.collected(333n, 5000), 167n, 'half-up');
});
