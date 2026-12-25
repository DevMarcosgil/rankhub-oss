// test/books-agings.test.js — Books PR 3: A/R and A/P agings from the ledger (tie to the Balance Sheet), Sales by Customer,
// Expenses by Vendor and by Account (tie to the P&L). The seeded book: test/books-fixture.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { seedBook } from './books-fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, q, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const fstore = await import('../src/field/store.js');
const ledger = await import('../src/books/ledger.js');
const fin = await import('../src/books/financials.js');
const agings = await import('../src/books/agings.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const acct = async (t, n) => Number((await one('SELECT id FROM books_accounts WHERE project_id=? AND number=?', [t.projectId, n])).id);

test('groupItems and ageItems (pure): one item per source, zero balances drop, buckets from agingBucket', () => {
  const lines = [
    { item: 'invoice:1', entry_date: '2026-01-10', debit_cents: '10000', credit_cents: '0', contact_id: 7, job_id: null },
    { item: 'invoice:1', entry_date: '2026-02-01', debit_cents: '0', credit_cents: '4000', contact_id: 7, job_id: null },
    { item: 'ar:3', entry_date: '2026-03-01', debit_cents: '500', credit_cents: '0', contact_id: null, job_id: 9 },
    { item: 'ar:3', entry_date: '2026-03-01', debit_cents: '0', credit_cents: '500', contact_id: null, job_id: 9 },
    { item: 'ar:4', entry_date: '2026-03-01', debit_cents: '0', credit_cents: '200', contact_id: null, job_id: 9 },
  ];
  const items = agings.groupItems(lines, 'ar');
  assert.deepEqual(items.map((i) => [i.item, i.balance]), [['invoice:1', 6000n], ['ar:4', -200n]]);
  items[0].due = '2026-02-09'; items[0].party = 'Bob'; items[1].party = 'Ann';
  const a = agings.ageItems(items, '2026-03-20');
  assert.deepEqual(a.items.map((i) => [i.item, i.days, i.bucket]), [['invoice:1', 39, '31-60'], ['ar:4', 19, '0-30']]);
  assert.equal(a.total, 5800n);
  assert.deepEqual(a.parties.map((p) => [p.party, p.total]), [['Ann', -200n], ['Bob', 6000n]]);
  assert.deepEqual(agings.BUCKETS, ['0-30', '31-60', '61-90', '90+']);
  assert.deepEqual(agings.groupItems([{ item: 'ap:1', entry_date: '2026-01-01', debit_cents: '0', credit_cents: '900' }], 'ap').map((i) => i.balance), [900n], 'A/P grows with credits');
});

test('A/R aging ties to the Balance Sheet with an overpaid row and a deleted manual A/R entry', async () => {
  const t = await seedBook(app, 'araging@example.com');
  await fstore.addAr(t.s, { job_id: t.jobId, amount: '100', paid: '150', invoice_date: '2026-03-10' });
  const ar = await acct(t, '1100'); const inc = await acct(t, '4100');
  const m = await tx((db) => ledger.post(db, t.s, { kind: 'manual', date: '2026-03-01', memo: 'late fee', lines: [{ account_id: ar, debit: 25000n, basis: 'accrual', contact_id: t.contactId }, { account_id: inc, credit: 25000n, basis: 'accrual' }] }));
  let a = await agings.arAging(t.s, { asOf: '2026-03-20' });
  assert.ok(a.items.some((i) => i.item === `manual:${m.id}` && i.party === 'Bob Roe' && i.balance === 25000n && i.bucket === '0-30'), 'a manual A/R entry is its own item');
  await ledger.deleteManual(t.s, { journal_id: String(m.id) });
  a = await agings.arAging(t.s, { asOf: '2026-03-20' });
  assert.ok(!a.items.some((i) => i.item.startsWith('manual:')), 'the entry and its reversal net to zero');
  const bob = a.parties.find((p) => p.party === 'Bob Roe');
  assert.deepEqual([bob.total, bob.buckets['31-60']], [112000n, 112000n], 'invoice due 2026-02-15: 33 days past due');
  assert.equal(a.parties.find((p) => p.party === 'Ann Lee').total, -5000n, 'the overpaid field A/R row stays as a credit');
  const bs = await fin.balanceSheet(t.s, { asOf: '2026-03-20', basis: 'accrual' });
  assert.equal(a.total, bs.assets.find((x) => x.number === '1100').cents);
  assert.equal(a.total, 107000n);
});

test('A/P aging: an open bill and an unpaid company expense tie to the Balance Sheet; a paid bill drops out', async () => {
  const t = await seedBook(app, 'apaging@example.com');
  await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Depot', amount: '80', invoice_date: '2026-01-05', due_date: '2026-01-05' }));
  const a = await agings.apAging(t.s, { asOf: '2026-02-20' });
  assert.deepEqual(a.parties.map((p) => [p.party, p.total]), [['ABC Supply', 45000n], ['Office Depot', 8000n]]);
  assert.equal(a.items.find((i) => i.party === 'ABC Supply').bucket, '0-30', 'due 2026-03-14 (invoice 2026-02-12 + 30-day terms): not yet due');
  assert.equal(a.items.find((i) => i.party === 'Office Depot').bucket, '31-60', '46 days');
  const bs = await fin.balanceSheet(t.s, { asOf: '2026-02-20' });
  assert.equal(a.total, bs.liabilities.find((x) => x.number === '2000').cents);
  const later = await agings.apAging(t.s, { asOf: '2026-03-20' });
  assert.deepEqual(later.parties.map((p) => p.party), ['Office Depot'], 'the ABC bill was paid 2026-03-01');
});

test('sales by customer and expenses by vendor and by account tie to the P&L on both bases', async () => {
  const t = await seedBook(app, 'byparty@example.com');
  for (const basis of ['accrual', 'cash']) {
    const f = { from: '2026-01-01', to: '2026-12-31', basis };
    const pl = await fin.profitAndLoss(t.s, f);
    assert.equal((await agings.salesByCustomer(t.s, f)).total, pl.total_income, basis);
    const vend = await agings.expensesByVendor(t.s, f);
    assert.equal(vend.total, pl.total_cogs + pl.total_expenses, basis);
    assert.deepEqual(vend.rows.map((r) => [r.vendor, r.cents]), [['Job costs (no vendor)', 50000n], ['ABC Supply', 45000n]], basis);
    assert.equal((await agings.expensesByAccount(t.s, f)).total, vend.total, basis);
  }
  const sales = await agings.salesByCustomer(t.s, { from: '2026-01-01', to: '2026-12-31', basis: 'accrual' });
  assert.deepEqual(sales.rows.map((r) => [r.customer, r.cents]), [['Bob Roe', 200000n], ['Ann Lee', 70000n]], 'the field A/R names the job, so its customer is the job contact');
  const byAcct = await agings.expensesByAccount(t.s, { from: '2026-01-01', to: '2026-12-31' });
  assert.deepEqual(byAcct.rows.map((r) => [r.number, r.pct]), [['5000', 78.9], ['5100', 21]]);
});

// ---- tie-outs (Books PR 3 hardening, 2026-10-10) ----
const { emptyBook } = await import('./books-fixture.js');
const openItems = await import('../src/books/open-items.js');
const reportsLib = await import('../src/books/reports.js');
const FAR = '2099-12-31';

test('agings equal the control accounts and the open-items lists, to the cent, with open, overpaid, reversed and unpaid-again rows', async () => {
  const t = await seedBook(app, 'agingtie@example.com');
  await fstore.addAr(t.s, { job_id: t.jobId, amount: '900', paid: '0', invoice_date: '2026-04-01' }); // open
  await fstore.addAr(t.s, { job_id: t.jobId, amount: '100', paid: '150', invoice_date: '2026-04-02' }); // overpaid
  await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Depot', amount: '80', invoice_date: '2026-01-05' }));
  await fstore.markApPaid(t.s, { id: t.apId, unpaid: true }); // the paid bill is open again: its payment entry is reversed
  const ar = await agings.arAging(t.s, { asOf: FAR });
  const ap = await agings.apAging(t.s, { asOf: FAR });
  const oiAr = await openItems.listOpenItems(t.s, 'ar', {}, FAR);
  const oiAp = await openItems.listOpenItems(t.s, 'ap', {}, FAR);
  assert.equal(oiAr.tie.matched, true, 'the existing open-items page ties on this fixture');
  assert.equal(oiAp.tie.matched, true);
  assert.equal(ar.total, BigInt(oiAr.tie.open_cents), 'A/R aging = open-items A/R total');
  assert.equal(ap.total, BigInt(oiAp.tie.open_cents), 'A/P aging = open-items A/P total');
  assert.equal(ar.total, BigInt(oiAr.tie.books_cents), 'A/R aging = A/R control account');
  assert.equal(ap.total, BigInt(oiAp.tie.books_cents), 'A/P aging = A/P control account');
  const tb = await reportsLib.sums(t.s, { basis: 'accrual', to: FAR });
  const bal = (d) => tb.filter((r) => r.detail_type === d).reduce((s, r) => s + (d === 'accounts_receivable' ? r.dr - r.cr : r.cr - r.dr), 0n);
  assert.equal(ar.total, bal('accounts_receivable'));
  assert.equal(ap.total, bal('accounts_payable'));
  assert.equal(ap.total, 45000n + 8000n, 'the unpaid-again bill (450.00) and the company expense (80.00)');
  assert.equal(ar.items.reduce((s, i) => s + i.balance, 0n), ar.total, 'items add up to the total');
  assert.equal(Object.values(ar.totals).reduce((s, x) => s + x, 0n), ar.total, 'buckets add up to the total');
  // paid again: back off the list
  await fstore.markApPaid(t.s, { id: t.apId, paid_at: '2026-03-01' });
  assert.equal((await agings.apAging(t.s, { asOf: FAR })).total, 8000n);
});

test('agings on an empty book are empty, and agings do not change with the cash/accrual setting', async () => {
  const t = await emptyBook(app, 'agingempty@example.com');
  for (const a of [await agings.arAging(t.s, { asOf: '2026-06-30' }), await agings.apAging(t.s, { asOf: '2026-06-30' })]) {
    assert.deepEqual([a.items.length, a.parties.length, a.total], [0, 0, 0n]);
  }
  const s2 = await seedBook(app, 'agingbasis@example.com');
  const before = (await agings.arAging(s2.s, { asOf: '2026-03-20' })).total;
  await q("UPDATE books_settings SET accounting_basis='accrual' WHERE project_id=?", [s2.projectId]);
  assert.equal((await agings.arAging(s2.s, { asOf: '2026-03-20' })).total, before, 'A/R is accrual-only on any setting');
  assert.equal(before, 112000n, 'the open invoice (1,120.00); nothing else is owed on 2026-03-20');
});

test('an invalid date or side is a 400, not a query', async () => {
  const t = await emptyBook(app, 'agingbad@example.com');
  await assert.rejects(agings.arAging(t.s, { asOf: '2026-13-45x' }), /Dates look like/);
  await assert.rejects(agings.openItemLines(t.s, 'xx', '2026-01-01'), /ar or ap/);
  await assert.rejects(agings.salesByCustomer(t.s, { from: '2026-03-01', to: '2026-02-01' }), /after the end date/);
});

// Live defect 2026-10-12: A/R #75 was typed as 2002-09-21, then corrected to 2026-09-21 (ledger.restate reversed the
// 2002 entry and reposted). The aging dated the item from the dead 2002 entry. The date comes from the first live entry.
test('groupItems (pure): an item is dated by its first live entry, not a reversed one', () => {
  const lines = [
    { item: 'ar:75', entry_date: '2002-09-21', debit_cents: '5000', credit_cents: '0', reversal_of_id: 0, locked: 1 },
    { item: 'ar:75', entry_date: '2026-09-21', debit_cents: '0', credit_cents: '5000', reversal_of_id: 69, locked: 1 },
    { item: 'ar:75', entry_date: '2026-09-21', debit_cents: '5000', credit_cents: '0', reversal_of_id: 0, locked: 0 },
    { item: 'ar:76', entry_date: '2026-01-02', debit_cents: '700', credit_cents: '0', reversal_of_id: 0, locked: 1 },
  ];
  const items = agings.groupItems(lines, 'ar');
  assert.deepEqual(items.map((i) => [i.item, i.date, i.balance]), [['ar:75', '2026-09-21', 5000n], ['ar:76', '2026-01-02', 700n]], 'no live line: the first line dates it');
});

test('A/R aging: a restated entry is dated from its repost', async () => {
  const t = await seedBook(app, 'agingrestate@example.com');
  const ar = await acct(t, '1100'); const inc = await acct(t, '4100');
  const lines = [{ account_id: ar, debit: 5000n, basis: 'accrual', contact_id: t.contactId }, { account_id: inc, credit: 5000n, basis: 'accrual' }];
  await tx((db) => ledger.post(db, t.s, { kind: 'ar', sourceId: 987654, date: '2002-09-21', memo: 'typo year', lines }));
  await tx((db) => ledger.restate(db, t.s, 'ar', 987654, { date: '2026-09-21', memo: 'fixed', lines }));
  const a = await agings.arAging(t.s, { asOf: '2026-10-12' });
  const it = a.items.find((i) => i.item === 'ar:987654');
  assert.ok(it, 'the item is open');
  assert.deepEqual([it.date, it.balance, it.days, it.bucket], ['2026-09-21', 5000n, 21, '0-30']);
});

// Review 2026-10-12: a record restated to a later date, with a live payment dated before the repost, took the payment's
// date, while open-items dates it from the record's own entry. The record's own live entry dates the item.
test("groupItems (pure): the record's own live entry dates the item, not an earlier payment", () => {
  const lines = [
    { item: 'ar:80', source_kind: 'ar', entry_date: '2026-01-05', debit_cents: '5000', credit_cents: '0', reversal_of_id: 0, locked: 1 },
    { item: 'ar:80', source_kind: 'ar_payment', entry_date: '2026-02-01', debit_cents: '0', credit_cents: '1000', reversal_of_id: 0, locked: 0 },
    { item: 'ar:80', source_kind: 'ar', entry_date: '2026-03-10', debit_cents: '0', credit_cents: '5000', reversal_of_id: 70, locked: 1 },
    { item: 'ar:80', source_kind: 'ar', entry_date: '2026-03-10', debit_cents: '5000', credit_cents: '0', reversal_of_id: 0, locked: 0 },
    { item: 'ap:81', source_kind: 'bill_payment', entry_date: '2026-02-01', debit_cents: '300', credit_cents: '0', reversal_of_id: 0, locked: 0 },
    { item: 'ap:81', source_kind: 'bill', entry_date: '2026-03-10', debit_cents: '0', credit_cents: '900', reversal_of_id: 0, locked: 0 },
    { item: 'expense:82', source_kind: 'expense_payment', entry_date: '2026-02-01', debit_cents: '100', credit_cents: '0', reversal_of_id: 0, locked: 0 },
    { item: 'expense:82', source_kind: 'expense', entry_date: '2026-03-10', debit_cents: '0', credit_cents: '400', reversal_of_id: 0, locked: 0 },
    { item: 'invoice:83', source_kind: 'payment', entry_date: '2026-02-01', debit_cents: '0', credit_cents: '200', reversal_of_id: 0, locked: 0 },
    { item: 'invoice:83', source_kind: 'invoice', entry_date: '2026-03-10', debit_cents: '800', credit_cents: '0', reversal_of_id: 0, locked: 0 },
    { item: 'invoice:84', source_kind: 'payment', entry_date: '2026-02-01', debit_cents: '0', credit_cents: '200', reversal_of_id: 0, locked: 0 },
  ];
  assert.deepEqual(agings.groupItems(lines.filter((l) => !l.item.startsWith('ap') && !l.item.startsWith('expense')), 'ar').map((i) => [i.item, i.date, i.balance]),
    [['ar:80', '2026-03-10', 4000n], ['invoice:83', '2026-03-10', 600n], ['invoice:84', '2026-02-01', -200n]], 'no own live entry: the first live line dates it');
  assert.deepEqual(agings.groupItems(lines.filter((l) => l.item.startsWith('ap') || l.item.startsWith('expense')), 'ap').map((i) => [i.item, i.date, i.balance]),
    [['ap:81', '2026-03-10', 600n], ['expense:82', '2026-03-10', 300n]]);
});

test('A/P aging: a restated bill with an earlier live payment is dated from its repost', async () => {
  const t = await seedBook(app, 'agingrestateap@example.com');
  const ap = Number((await one("SELECT id FROM books_accounts WHERE project_id=? AND detail_type='accounts_payable' ORDER BY id LIMIT 1", [t.projectId])).id);
  const exp = await acct(t, '6450'); const cash = await acct(t, '1000');
  const lines = [{ account_id: exp, debit: 9000n, basis: 'accrual' }, { account_id: ap, credit: 9000n, basis: 'accrual' }];
  await tx((db) => ledger.post(db, t.s, { kind: 'bill', sourceId: 987655, date: '2026-01-05', memo: 'bill', lines }));
  await tx((db) => ledger.post(db, t.s, { kind: 'bill_payment', sourceId: 987655, date: '2026-02-01', memo: 'part paid',
    lines: [{ account_id: ap, debit: 3000n, basis: 'accrual' }, { account_id: cash, credit: 3000n, basis: 'accrual' }] }));
  await tx((db) => ledger.restate(db, t.s, 'bill', 987655, { date: '2026-09-21', memo: 'redated', lines }));
  const a = await agings.apAging(t.s, { asOf: '2026-10-12' });
  const it = a.items.find((i) => i.item === 'ap:987655');
  assert.ok(it, 'the bill is open');
  assert.deepEqual([it.date, it.balance, it.days, it.bucket], ['2026-09-21', 6000n, 21, '0-30']);
});
