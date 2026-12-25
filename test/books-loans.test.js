// test/books-loans.test.js — Closeout 3c #104: a book had no loan/debt record at all. books/loans keeps
// lender, principal, rate, payment and schedule, and computes the payoff (remaining balance) from the
// amortization walk. Records only: nothing posts to the ledger.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { tx } = await import('../src/crm/store.js');
const charts = await import('../src/books/charts.js');
const loans = await import('../src/books/loans.js');
const { makeBook, memberWith, journalCount } = await import('./books-p7-fixture.js');

before(() => { assert.ok(ok, 'test database must be available'); });
beforeEach(resetTables);
after(closePool);

async function setup(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId);
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  return s;
}

test('payoff math: the amortization walk matches hand-computed balances', () => {
  // $10,000 at 12% APR, monthly $888.49: the textbook 12-payment loan.
  const fresh = loans.amortization({ principal_cents: 1000000, rate_bps: 1200, payment_cents: 88849, frequency: 'monthly', payments_made: 0 });
  assert.equal(fresh.balance_cents, 1000000);
  assert.equal(fresh.payments_remaining, 12);
  const one = loans.amortization({ principal_cents: 1000000, rate_bps: 1200, payment_cents: 88849, frequency: 'monthly', payments_made: 1 });
  assert.equal(one.balance_cents, 921151, '1000000 x 1.01 - 88849');
  assert.equal(one.payments_remaining, 11);
  const done = loans.amortization({ principal_cents: 1000000, rate_bps: 1200, payment_cents: 88849, frequency: 'monthly', payments_made: 12 });
  assert.equal(done.balance_cents, 0);
  assert.equal(done.payments_remaining, 0);
  // Zero rate: straight-line down.
  const flat = loans.amortization({ principal_cents: 120000, rate_bps: 0, payment_cents: 10000, frequency: 'monthly', payments_made: 5 });
  assert.deepEqual([flat.balance_cents, flat.payments_remaining], [70000, 7]);
  // A payment that never covers the interest reports no payoff schedule.
  const stuck = loans.amortization({ principal_cents: 1000000, rate_bps: 1200, payment_cents: 5000, frequency: 'monthly', payments_made: 0 });
  assert.equal(stuck.payments_remaining, null);
  const growing = loans.amortization({ principal_cents: 100000000000, rate_bps: 10000, payment_cents: 1, frequency: 'monthly', payments_made: 350 });
  assert.deepEqual(growing, { balance_cents: '146803763926461223602240', payments_remaining: null });
});

test('create, read back with payoff, edit the schedule, archive', async () => {
  const s = await setup('loans@example.com');
  const { id } = await loans.createLoan(s, { name: 'Truck loan', lender: 'First Bank', principal: '10000', rate_percent: '12', payment: '888.49', frequency: 'monthly', start_date: '2026-01-15' });
  let rows = await loans.listLoans(s);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0].name, rows[0].lender, rows[0].principal_cents, rows[0].rate_bps, rows[0].payment_cents, rows[0].payoff_cents, rows[0].payments_remaining, rows[0].next_payment_date, rows[0].paid_off],
    ['Truck loan', 'First Bank', 1000000, 1200, 88849, 1000000, 12, '2026-01-15', false]);

  const edited = await loans.updateLoan(s, { loan_id: id, payments_made: 1 });
  assert.equal(edited.payoff_cents, 921151, 'one payment in, the payoff drops by the principal paid');
  assert.equal(edited.next_payment_date, '2026-02-15');
  const edited2 = await loans.updateLoan(s, { loan_id: id, payment: '900', lender: 'First Bank NA' });
  assert.equal(edited2.lender, 'First Bank NA');
  assert.equal(edited2.payment_cents, 90000);
  assert.equal(edited2.payoff_cents, 920000, 'the walk applies the current payment: 1000000 x 1.01 - 90000');
  assert.ok(edited2.payments_remaining <= 11 && edited2.payments_remaining > 0, 'a bigger payment never lengthens the schedule');

  await loans.archiveLoan(s, { loan_id: id });
  rows = await loans.listLoans(s);
  assert.equal(rows.length, 0, 'an archived loan leaves the list');
});

test('validation: bad frequency, zero principal and a missing start date are refused', async () => {
  const s = await setup('loans-bad@example.com');
  const fails = async (p, code) => { try { await p; } catch (e) { assert.equal(e.statusCode, code, e.message); return; } assert.fail(`expected a ${code}`); };
  await fails(loans.createLoan(s, { name: 'X', principal: '1000', rate_percent: '5', payment: '50', frequency: 'daily', start_date: '2026-01-01' }), 400);
  await fails(loans.createLoan(s, { name: 'X', principal: '0', rate_percent: '5', payment: '50', frequency: 'monthly', start_date: '2026-01-01' }), 400);
  await fails(loans.createLoan(s, { name: 'X', principal: '1000', rate_percent: '5', payment: '50', frequency: 'monthly' }), 400);
  await fails(loans.updateLoan(s, { loan_id: 424242, name: 'Ghost' }), 404);
});

test('monthly loan schedules retain the original day and use the last day of short months', () => {
  const row = { principal_cents: 100000, rate_bps: 0, payment_cents: 5000, frequency: 'monthly', start_date: '2028-01-31' };
  assert.equal(loans.loanView({ ...row, payments_made: 1 }).next_payment_date, '2028-02-29');
  assert.equal(loans.loanView({ ...row, payments_made: 2 }).next_payment_date, '2028-03-31');
});

test('Loans HTML renders and supports recording, updating and archiving a loan', async (t) => {
  const app = await buildApp({ logger: false });
  t.after(() => app.close());
  const book = await makeBook('loans-page@example.com', { app });
  const url = `/books/loans?project=${book.projectId}`;
  const initialJournalCount = await journalCount(book.projectId);
  const empty = await book.b.get(url);
  assert.equal(empty.statusCode, 200, empty.statusCode === 200 ? undefined : empty.body);
  assert.match(empty.body, /No loans recorded yet/);
  assert.match(empty.body, /value="add-loan"/);

  const form = { name: 'Truck loan', lender: 'First Bank', principal: '10000', rate_percent: '0', payment: '500', frequency: 'monthly', start_date: '2026-01-31', payments_made: '0' };
  const added = await book.b.post(url, { action: 'add-loan', ...form });
  assert.equal(added.statusCode, 302);
  const list = await book.b.get(added.headers.location);
  assert.match(list.body, /Loan recorded\./);
  assert.match(list.body, /Truck loan<\/a>/);
  const { loans: [loan] } = (await book.read('loans')).extra;
  const editUrl = `${url}&loan_id=${loan.id}`;
  const editor = await book.b.get(editUrl);
  assert.match(editor.body, /name="principal"[^>]+value="10000.00"/);
  assert.match(editor.body, /value="edit-loan"/);
  assert.match(editor.body, /value="archive-loan"/);

  const viewer = await memberWith(app, book, ['books.view', 'money.view'], 'loans-viewer@example.com');
  const readOnly = await viewer.b.get(editUrl);
  assert.equal(readOnly.statusCode, 200, readOnly.statusCode === 200 ? undefined : readOnly.body);
  assert.match(readOnly.body, /Truck loan/);
  assert.doesNotMatch(readOnly.body, /id="loan-editor"/);
  const denied = await viewer.b.post(editUrl, { action: 'archive-loan', loan_id: loan.id });
  assert.equal(denied.statusCode, 403);

  const updated = await book.b.post(editUrl, { action: 'edit-loan', loan_id: loan.id, ...form, payments_made: '1' });
  assert.equal(updated.statusCode, 302);
  const updatedPage = await book.b.get(updated.headers.location);
  assert.match(updatedPage.body, /Loan saved\./);
  assert.match(updatedPage.body, /9,500\.00/);
  assert.match(updatedPage.body, /2026-02-28/);

  const archived = await book.b.post(editUrl, { action: 'archive-loan', loan_id: loan.id });
  assert.equal(archived.statusCode, 302);
  const archivedPage = await book.b.get(archived.headers.location);
  assert.match(archivedPage.body, /Loan archived\./);
  assert.match(archivedPage.body, /No loans recorded yet/);
  assert.equal(await journalCount(book.projectId), initialJournalCount);
});
