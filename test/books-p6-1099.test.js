// test/books-p6-1099.test.js — Books PR 6a Task 5: the 1099 year totals per tracked vendor from the live ledger: bank
// payments of bills and company expenses in the year; card payments shown apart and never counted; a payment marked
// unpaid, an unpaid bill, another year and another book never counted; $2,000.00 in 2026 is reportable, $1,999.99 is not;
// $700 in 2025 is (threshold $600). Untracked vendors at or over the threshold are listed apart.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const fstore = await import('../src/field/store.js');
const vendors = await import('../src/books/vendors.js');
const form1099 = await import('../src/books/form1099.js');
const { makeBook, newJob } = await import('./books-p6-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const expense = (t, input) => tx((db) => fstore.insertCompanyExpense(db, t.s, input));
const billOf = (t, job) => async (supplier, amount, invoiceDate, paidAt, extra = {}) => {
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier, amount, invoice_date: invoiceDate });
  if (paidAt) await fstore.markApPaid(t.s, { id: a.id, paid_at: paidAt, ...extra });
  return a;
};

test('year totals per 1099 vendor: card payments out, reversals out, unpaid out, other years out; the threshold line (review focus 3)', async () => {
  const t = await makeBook('t99-sum@example.com');
  const job = await newJob(t);
  const bill = billOf(t, job);
  const card = await t.acct('2100');
  for (const name of ['Sam Sub', 'Ace Electric', 'Cole Concrete']) await vendors.createVendor(t.s, { name, track_1099: '1' });
  await bill('Sam Sub', '1500', '2026-02-01', '2026-02-10');
  await expense(t, { supplier: 'Sam Sub', amount: '600', invoice_date: '2026-03-01', paid_at: '2026-03-01' });
  await bill('Sam Sub', '300', '2026-03-05', '2026-03-05', { paid_method: 'card', paid_bank_account_id: String(card) });
  await bill('Sam Sub', '999', '2026-03-06', null);
  await bill('Sam Sub', '700', '2025-12-01', '2025-12-15');
  await bill('Ace Electric', '1999.99', '2026-04-01', '2026-04-01');
  const undone = await bill('Ace Electric', '500', '2026-04-02', '2026-04-02');
  await fstore.markApPaid(t.s, { id: undone.id, unpaid: '1' });
  await bill('Cole Concrete', '2000', '2026-05-01', '2026-05-01');
  await expense(t, { supplier: 'Big Box Store', amount: '2500', invoice_date: '2026-05-02', paid_at: '2026-05-02' });
  await expense(t, { supplier: 'Paper Co', amount: '40', invoice_date: '2026-05-03', paid_at: '2026-05-03' });
  const s = await form1099.summary(t.s, { year: 2026 });
  assert.deepEqual([s.year, s.threshold.cents, s.threshold.confirmed, s.live], [2026, 200000, true, true]);
  assert.deepEqual(s.rows.map((r) => [r.name, r.paid_cents, r.card_cents, r.payments, r.reportable]), [
    ['Ace Electric', 199999, 0, 1, false],
    ['Cole Concrete', 200000, 0, 1, true],
    ['Sam Sub', 150000 + 60000, 30000, 2, true],
  ]);
  assert.deepEqual(s.untracked.map((r) => [r.name, r.paid_cents]), [['Big Box Store', 250000]]);
  assert.deepEqual([s.totals.vendors, s.totals.reportable, s.totals.missing_w9, s.totals.paid_cents, s.totals.card_cents], [3, 2, 3, 199999 + 200000 + 210000, 30000]);
  const y25 = await form1099.summary(t.s, { year: 2025 });
  const sam = y25.rows.find((r) => r.name === 'Sam Sub');
  assert.deepEqual([y25.threshold.cents, sam.paid_cents, sam.reportable], [60000, 70000, true]);
});

test('a payment posted before Books PR 5 counts by its bill\'s vendor; archived tracked vendors with nothing paid drop off; another book never counts', async () => {
  const t = await makeBook('t99-old@example.com');
  const other = await makeBook('t99-other@example.com');
  const job = await newJob(t); const job2 = await newJob(other);
  await vendors.createVendor(t.s, { name: 'Sam Sub', track_1099: '1' });
  const old = await vendors.createVendor(t.s, { name: 'Old Sub', track_1099: '1' });
  await vendors.setArchived(t.s, { id: old.id, archived: '1' });
  await vendors.createVendor(other.s, { name: 'Sam Sub', track_1099: '1' });
  await billOf(t, job)('Sam Sub', '800', '2026-06-01', '2026-06-02');
  await billOf(other, job2)('Sam Sub', '5000', '2026-06-01', '2026-06-02');
  await q('UPDATE books_journal_lines SET vendor_id=NULL WHERE project_id=?', [t.projectId]); // as entries posted before PR 5
  const s = await form1099.summary(t.s, { year: '2026' });
  assert.deepEqual(s.rows.map((r) => [r.name, r.paid_cents]), [['Sam Sub', 80000]]);
  await assert.rejects(form1099.summary(t.s, { year: '26' }), /Year looks like 2026/);
});

test('each half of the card rule stands alone: a card account with any method, the card method on checking (review fix)', async () => {
  const t = await makeBook('t99-card@example.com');
  const job = await newJob(t);
  const bill = billOf(t, job);
  const card = await t.acct('2100'); const checking = await t.acct('1000');
  await vendors.createVendor(t.s, { name: 'Sam Sub', track_1099: '1' });
  await bill('Sam Sub', '1000', '2026-02-01', '2026-02-01', { paid_bank_account_id: String(card) }); // card account, Paid by blank
  await bill('Sam Sub', '1100', '2026-02-02', '2026-02-02', { paid_method: 'check', paid_bank_account_id: String(card) }); // card account, marked check
  await bill('Sam Sub', '1200', '2026-02-03', '2026-02-03', { paid_method: 'card', paid_bank_account_id: String(checking) }); // card method, checking
  await bill('Sam Sub', '50', '2026-02-04', '2026-02-04', { paid_method: 'check', paid_bank_account_id: String(checking) }); // counts
  const sam = (await form1099.summary(t.s, { year: 2026 })).rows.find((r) => r.name === 'Sam Sub');
  assert.deepEqual([sam.paid_cents, sam.card_cents, sam.payments, sam.reportable], [5000, 100000 + 110000 + 120000, 1, false]);
});

test('a company expense paid after its invoice date counts in the year it was paid (expense_payment, review fix)', async () => {
  const t = await makeBook('t99-later@example.com');
  await vendors.createVendor(t.s, { name: 'Sam Sub', track_1099: '1' });
  const e = await expense(t, { supplier: 'Sam Sub', amount: '2500', invoice_date: '2026-03-01' });
  let sam = (await form1099.summary(t.s, { year: 2026 })).rows.find((r) => r.name === 'Sam Sub');
  assert.deepEqual([sam.paid_cents, sam.reportable], [0, false], 'unpaid: nothing left the bank');
  await fstore.markExpensePaid(t.s, { id: e.id, paid_at: '2026-04-01' });
  sam = (await form1099.summary(t.s, { year: 2026 })).rows.find((r) => r.name === 'Sam Sub');
  assert.deepEqual([sam.paid_cents, sam.payments, sam.reportable], [250000, 1, true]);
  const late = await expense(t, { supplier: 'Sam Sub', amount: '100', invoice_date: '2025-12-20' });
  await fstore.markExpensePaid(t.s, { id: late.id, paid_at: '2026-01-05' });
  assert.equal((await form1099.summary(t.s, { year: 2026 })).rows.find((r) => r.name === 'Sam Sub').paid_cents, 260000, 'a 2025 invoice paid in 2026 counts in 2026');
  assert.equal((await form1099.summary(t.s, { year: 2025 })).rows.find((r) => r.name === 'Sam Sub').paid_cents, 0);
});
