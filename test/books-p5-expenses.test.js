// test/books-p5-expenses.test.js — Books PR 5 Task 3: a company expense paid after its invoice date posts the spec's
// Bill paid entry (expense_payment) and keeps its accrual date; paid on entry stays one [both] entry; vendor credits post
// the mirror and are refunded; payments name their bank; a pending or rejected bill or expense is never marked paid;
// agings, exclusions, Books vs Jobs and the bank matcher know expense_payment.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const fstore = await import('../src/field/store.js');
const items = await import('../src/books/open-items.js');
const agings = await import('../src/books/agings.js');
const recon = await import('../src/books/reconcile.js');
const exclusions = await import('../src/books/exclusions.js');
const ledger = await import('../src/books/ledger.js');
const bills = await import('../src/books/bills.js');
const { makeBook, newJob, rows, entryDate, net, balanced } = await import('./books-p5-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const expense = (t, input) => tx((db) => fstore.insertCompanyExpense(db, t.s, input));

test('company expense paid after its invoice date posts the bill entry and an expense_payment entry (review focus 3)', async () => {
  const t = await makeBook('exp-later@example.com');
  const e = await expense(t, { supplier: 'Office Co', amount: '120', invoice_date: '2026-03-10' });
  const bill = [['6999', 12000, 0, 'accrual'], ['2000', 0, 12000, 'accrual']];
  assert.deepEqual(await rows(t.projectId, 'expense', e.id), bill);
  assert.equal(await net(t.projectId, '2000', 'accrual'), -12000);
  await fstore.markExpensePaid(t.s, { id: e.id, paid_at: '2026-05-02' });
  assert.deepEqual(await rows(t.projectId, 'expense', e.id), bill, 'the bill entry stays on its invoice date');
  assert.deepEqual(await rows(t.projectId, 'expense_payment', e.id), [['2000', 12000, 0, 'accrual'], ['6999', 12000, 0, 'cash'], ['1000', 0, 12000, 'both']]);
  assert.deepEqual([await entryDate(t.projectId, 'expense', e.id), await entryDate(t.projectId, 'expense_payment', e.id)], ['2026-03-10', '2026-05-02']);
  assert.equal(await net(t.projectId, '2000', 'accrual'), 0, 'A/P cleared');
  const ap = await items.listOpenItems(t.s, 'ap', { state: 'all' }, '2026-06-30');
  assert.equal(ap.tie.matched, true);
  assert.equal((await agings.apAging(t.s, { asOf: '2026-04-15' })).total, 12000n, 'owed in April');
  assert.equal((await agings.apAging(t.s, { asOf: '2026-06-30' })).total, 0n);
  const vend = await agings.expensesByVendor(t.s, { from: '2026-05-01', to: '2026-05-31', basis: 'cash' });
  assert.deepEqual(vend.rows.map((r) => [r.vendor, r.cents]), [['Office Co', 12000n]], 'the cash expense line resolves its vendor');
  assert.deepEqual(await recon.misdatedEntries(t.s), [], 'both entries are on the date their record posts on');
  await fstore.markExpensePaid(t.s, { id: e.id, unpaid: '1' });
  assert.deepEqual(await rows(t.projectId, 'expense_payment', e.id), []);
  assert.equal(await net(t.projectId, '2000', 'accrual'), -12000, 'owed again');
  await fstore.markExpensePaid(t.s, { id: e.id, paid_at: '2026-05-03', paid: '100' });
  assert.equal((await items.listOpenItems(t.s, 'ap', {}, '2026-06-30')).tie.matched, true, 'a part payment leaves 20.00 owed on both sides');
  await fstore.removeCompanyExpense(t.s, { id: e.id });
  for (const n of ['2000', '6999', '1000']) for (const b of ['accrual', 'cash']) assert.equal(await net(t.projectId, n, b), 0, `${n} ${b} nets to zero after delete`);
  await balanced(t.projectId);
});

test('paid on or before its invoice date stays one [both] entry, from a named bank or card; a non-bank account is refused', async () => {
  const t = await makeBook('exp-entry@example.com');
  const card = await t.acct('2100');
  const e = await expense(t, { supplier: 'Shell', amount: '60', invoice_date: '2026-03-02', paid_at: '2026-03-02', paid_method: 'card', paid_bank_account_id: String(card) });
  assert.deepEqual(await rows(t.projectId, 'expense', e.id), [['6999', 6000, 0, 'both'], ['2100', 0, 6000, 'both']]);
  assert.deepEqual(await rows(t.projectId, 'expense_payment', e.id), []);
  assert.deepEqual(Object.values(await one('SELECT paid_method, paid_bank_account_id FROM field_company_expenses WHERE id=?', [e.id])).map(String), ['card', String(card)]);
  await assert.rejects(expense(t, { supplier: 'Shell', amount: '1', invoice_date: '2026-03-02', paid_at: '2026-03-02', paid_bank_account_id: String(await t.acct('6150')) }), /bank, card or cash/);
  await assert.rejects(expense(t, { supplier: 'Shell', amount: '1', invoice_date: '2026-03-02', paid_at: '2026-03-02', paid_method: 'wire' }), /Paid by/);
  const job = await newJob(t);
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '45', invoice_date: '2026-03-01' });
  await fstore.markApPaid(t.s, { id: a.id, paid_at: '2026-03-05', paid_method: 'card', paid_bank_account_id: String(card) });
  assert.deepEqual(await rows(t.projectId, 'bill_payment', a.id), [['2000', 4500, 0, 'accrual'], ['5000', 4500, 0, 'cash'], ['2100', 0, 4500, 'both']], 'Mark paid names the card');
  await balanced(t.projectId);
});

test('vendor credit: Dr A/P, Cr expense; refunded posts the mirror of a bill payment; the list shows it negative and ties', async () => {
  const t = await makeBook('exp-credit@example.com');
  const c = await expense(t, { supplier: 'Roof Depot', kind: 'credit', amount: '40', invoice_date: '2026-04-01' });
  assert.deepEqual(await rows(t.projectId, 'expense', c.id), [['6999', 0, 4000, 'accrual'], ['2000', 4000, 0, 'accrual']]);
  let ap = await items.listOpenItems(t.s, 'ap', {}, '2026-04-10');
  assert.deepEqual(ap.rows.map((r) => [r.kind, r.bill_kind, r.balance_cents]), [['expense', 'credit', -4000]]);
  assert.equal(ap.tie.matched, true);
  assert.equal((await fstore.listCompanyExpenses(t.s)).total_cents, -4000, 'Company Expenses totals a credit as negative');
  await fstore.markExpensePaid(t.s, { id: c.id, paid_at: '2026-04-20' });
  assert.deepEqual(await rows(t.projectId, 'expense_payment', c.id), [['2000', 0, 4000, 'accrual'], ['6999', 0, 4000, 'cash'], ['1000', 4000, 0, 'both']], 'the refund lands in the bank');
  ap = await items.listOpenItems(t.s, 'ap', {}, '2026-04-30');
  assert.deepEqual([ap.rows.length, ap.tie.matched], [0, true]);
  await assert.rejects(expense(t, { supplier: 'Roof Depot', kind: 'refund', amount: '1' }), /bill or credit/);
  await assert.rejects(expense(t, { supplier: 'Roof Depot', kind: 'credit' }), /needs its amount/);
  await balanced(t.projectId);
});

test('a pending or rejected bill or expense cannot be marked paid: job page, Payables, the line edit (review focus 2)', async () => {
  const t = await makeBook('exp-guard@example.com');
  const job = await newJob(t);
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '45', invoice_date: '2026-03-01' });
  await q("UPDATE field_ap SET approval='pending' WHERE id=?", [a.id]);
  await assert.rejects(fstore.markApPaid(t.s, { id: a.id, paid_at: '2026-03-05' }), /waiting for approval/);
  const j = await one('SELECT revision FROM field_jobs WHERE id=?', [job.id]);
  await assert.rejects(fstore.editLine(t.s, { line: 'ap', id: a.id, job_id: job.id, revision: j.revision, paid_at: '2026-03-05' }), /waiting for approval/);
  await q("UPDATE field_ap SET approval='rejected' WHERE id=?", [a.id]);
  await assert.rejects(fstore.markApPaid(t.s, { id: a.id, paid_at: '2026-03-05' }), /was rejected/);
  assert.deepEqual(await rows(t.projectId, 'bill_payment', a.id), []);
  const e = await expense(t, { supplier: 'Office Co', amount: '10', invoice_date: '2026-03-01' });
  await q("UPDATE field_company_expenses SET approval='pending' WHERE id=?", [e.id]);
  await assert.rejects(fstore.markExpensePaid(t.s, { id: e.id, paid_at: '2026-03-05' }), /waiting for approval/);
  assert.deepEqual(await rows(t.projectId, 'expense_payment', e.id), []);
  await q("UPDATE field_company_expenses SET approval='approved' WHERE id=?", [e.id]);
  await fstore.markExpensePaid(t.s, { id: e.id, paid_at: '2026-03-05' });
  await assert.rejects(fstore.markExpensePaid(t.s, { id: e.id, paid_at: '2026-03-06' }), /already paid/);
});

test('exclusions and repost know expense_payment', async () => {
  const t = await makeBook('exp-excl@example.com');
  assert.ok(exclusions.SOURCE_KINDS.includes('expense_payment'));
  const e = await expense(t, { supplier: 'Office Co', amount: '30', invoice_date: '2026-03-01' });
  await fstore.markExpensePaid(t.s, { id: e.id, paid_at: '2026-03-20' });
  const pay = await one("SELECT id FROM books_journal WHERE project_id=? AND source_kind='expense_payment' AND reversal_of_id=0", [t.projectId]);
  const link = await exclusions.sourceLink(t.s, { source_kind: 'expense_payment', source_id: e.id });
  assert.match(String(link.href), /\/field\/expenses/);
  await exclusions.removeSource(t.s, { journal_id: pay.id, reason: 'paid personally' });
  assert.deepEqual(await rows(t.projectId, 'expense_payment', e.id), []);
  await exclusions.includeAgain(t.s, { journal_id: pay.id });
  assert.deepEqual(await rows(t.projectId, 'expense_payment', e.id), [['2000', 3000, 0, 'accrual'], ['6999', 3000, 0, 'cash'], ['1000', 0, 3000, 'both']]);
  await balanced(t.projectId);
});

// Review fix: a row the back-fill skipped (an unpaid expense dated before the book's start) has no accrual entry to keep.
// Marked paid later it posts one [both] entry on the paid date (as before PR 5), never an accrual entry back on its
// invoice date: that date is outside the book, and once the books are closed it would be refused with a 409.
const rawExpense = async (t, cols) => {
  const c = { supplier: 'Office Co', source: 'sheet', kind: 'bill', approval: 'none', ...cols };
  const keys = Object.keys(c);
  return Number((await q(`INSERT INTO field_company_expenses (workspace_id, project_id, ${keys.join(', ')}) VALUES (?,?,${keys.map(() => '?').join(',')})`, [t.workspaceId, t.projectId, ...Object.values(c)])).insertId);
};
test('an unpaid expense dated before the book start, never posted, is marked paid after the books are closed: one [both] entry on the paid date', async () => {
  const t = await makeBook('exp-prestart@example.com');
  const id = await rawExpense(t, { invoice_date: '2025-12-15', amount_cents: 50000 });
  assert.deepEqual(await rows(t.projectId, 'expense', id), [], 'the back-fill never posted it');
  await ledger.setClosingDate(t.s, { closing_date: '2026-06-30' });
  await fstore.markExpensePaid(t.s, { id, paid_at: '2026-10-11' });
  assert.deepEqual(await rows(t.projectId, 'expense', id), [['6999', 50000, 0, 'both'], ['1000', 0, 50000, 'both']]);
  assert.equal(await entryDate(t.projectId, 'expense', id), '2026-10-11');
  assert.deepEqual(await rows(t.projectId, 'expense_payment', id), []);
  assert.deepEqual(await recon.misdatedEntries(t.s), [], 'the [both] entry is on the date its record posts on');
  await ledger.setClosingDate(t.s, { closing_date: '' });
  const id2 = await rawExpense(t, { invoice_date: '2025-11-02', amount_cents: 7000 });
  await fstore.markExpensePaid(t.s, { id: id2, paid_at: '2026-02-01' });
  assert.equal(await entryDate(t.projectId, 'expense', id2), '2026-02-01', 'with no closing date nothing posts before the start either');
  assert.equal(await net(t.projectId, '2000', 'accrual'), 0, 'no A/P before the start');
  await balanced(t.projectId);
});

// Review fix: before PR 5 an expense paid after its invoice date posted one [both] entry on the paid date. Such a row keeps
// that shape: it is not listed as misdated, and a due-date edit in a closed period saves instead of re-posting.
test('a pre-PR 5 expense posted as one [both] entry on its paid date stays that way: not misdated, and a due-date edit in a closed period saves', async () => {
  const t = await makeBook('exp-legacy@example.com');
  const id = await rawExpense(t, { invoice_date: '2026-03-01', amount_cents: 12000, paid_at: '2026-03-20', paid_cents: 12000 });
  const [exp, bank] = [await t.acct('6999'), await t.acct('1000')];
  await tx((db) => ledger.post(db, t.s, { kind: 'expense', sourceId: id, seq: 0, date: '2026-03-20', memo: 'Expense Office Co', lines: [{ account_id: exp, debit: 12000n, basis: 'both' }, { account_id: bank, credit: 12000n, basis: 'both' }] }));
  assert.deepEqual(await recon.misdatedEntries(t.s), []);
  await ledger.setClosingDate(t.s, { closing_date: '2026-06-30' });
  const r = await bills.updateBill(t.s, { kind: 'expense', id, due_date: '2026-04-01' });
  assert.equal(r.changed, true);
  assert.deepEqual(await rows(t.projectId, 'expense', id), [['6999', 12000, 0, 'both'], ['1000', 0, 12000, 'both']]);
  assert.equal(await entryDate(t.projectId, 'expense', id), '2026-03-20');
  assert.deepEqual(await rows(t.projectId, 'expense_payment', id), []);
  assert.equal((await recon.repost(t.s)).failed, 0);
  assert.equal(await entryDate(t.projectId, 'expense', id), '2026-03-20', 'Repost leaves it alone');
  await balanced(t.projectId);
});
