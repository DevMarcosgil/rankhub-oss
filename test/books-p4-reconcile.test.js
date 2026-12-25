// test/books-p4-reconcile.test.js — Books PR 4 Task 6: reconcile a bank account to a statement. Finish only at a
// difference of exactly zero, or with an explicit, logged adjustment by books.close; a finished reconciliation locks
// its cleared lines; a tick changes no amount; scoping by book.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const ledger = await import('../src/books/ledger.js');
const rec = await import('../src/books/bank-reconcile.js');
const review = await import('../src/books/bank-review.js');
const accounts = await import('../src/books/bank-accounts.js');
const { makeBook, bankFor, csv, importCsv, count, manual, net, balanced, journalCount } = await import('./books-p4-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const lineIds = async (t, acct) => (await q('SELECT l.id FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.project_id=? AND a.number=? ORDER BY l.id', [t.projectId, acct])).map((r) => Number(r.id));
const view = (t, bank, extra = {}) => rec.reconcileView(t.s, { bank_account_id: bank, ...extra });
// Checking: +1,000.00 (03-02), -200.00 (03-05), +50.00 (03-20), +70.00 (04-02). Statement to 03-31 = 850.00.
async function seed(t) {
  const a = await manual(t, '2026-03-02', 'Deposit', '1000', '3100', 100000);
  const b = await manual(t, '2026-03-05', 'Supplies', '6150', '1000', 20000);
  const c = await manual(t, '2026-03-20', 'Refund', '1000', '4100', 5000);
  await manual(t, '2026-04-02', 'April', '1000', '4100', 7000);
  return { a, b, c };
}

test('start, view and tick: the cleared balance and difference follow the ticks; a tick changes no amount', async () => {
  const t = await makeBook('r-basic@example.com');
  const bank = await bankFor(t);
  await seed(t);
  const amountsBefore = await q('SELECT id, account_id, debit_cents, credit_cents, basis, journal_id FROM books_journal_lines WHERE project_id=? ORDER BY id', [t.projectId]);
  const { id, resumed } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '850.00' });
  assert.equal(resumed, false);
  let v = await view(t, bank);
  assert.equal(v.rec.id, id);
  assert.equal(v.lines.length, 3, 'the April line is after the statement end');
  assert.deepEqual(v.lines.map((l) => l.amount_cents), [100000, -20000, 5000]);
  assert.deepEqual([v.rec.cleared_cents, v.rec.difference_cents, v.rec.balanced], [0, 85000, false]);
  const ids = v.lines.map((l) => l.id);
  let r = await rec.setTicks(t.s, { reconciliation_id: id, tick: [ids[0], ids[1]], listed: ids });
  assert.deepEqual([r.ticked, r.cleared_cents, r.difference_cents], [2, 80000, 5000]);
  r = await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  assert.deepEqual([r.ticked, r.cleared_cents, r.difference_cents], [3, 85000, 0]);
  r = await rec.setTicks(t.s, { reconciliation_id: id, tick: [ids[2]], listed: ids });
  assert.deepEqual([r.ticked, r.difference_cents], [1, 80000], 'a listed line that is not posted is released');
  r = await rec.setTicks(t.s, { reconciliation_id: id, tick: ids.slice(0, 2).join(',') });
  assert.equal(r.ticked, 2, 'without listed the posted set is the whole set');
  const amountsAfter = await q('SELECT id, account_id, debit_cents, credit_cents, basis, journal_id FROM books_journal_lines WHERE project_id=? ORDER BY id', [t.projectId]);
  assert.deepEqual(amountsAfter, amountsBefore, 'only cleared_reconciliation_id ever changes on a posted line');
  assert.equal((await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '850.00' })).resumed, true, 'a second start edits the open one');
  v = await view(t, bank);
  assert.equal(v.rec.ticked, 2);
});

test('reconcile cannot finish off zero: refused at one cent; succeeds at exactly zero', async () => {
  const t = await makeBook('r-finish@example.com');
  const bank = await bankFor(t);
  await seed(t);
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '850.01' });
  const ids = (await view(t, bank)).lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  await assert.rejects(rec.finishReconciliation(t.s, { reconciliation_id: id }), /difference is \$0\.01\. Finish needs exactly \$0\.00/);
  assert.equal((await one('SELECT status FROM books_reconciliations WHERE id=?', [id])).status, 'open');
  await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '850.00' });
  await assert.rejects(rec.finishReconciliation(t.s, { reconciliation_id: id + 99 }), /not found/);
  const f = await rec.finishReconciliation(t.s, { reconciliation_id: id });
  assert.deepEqual([f.cleared_lines, f.statement_end_on, f.adjustment_journal_id], [3, '2026-03-31', 0]);
  const row = await one('SELECT * FROM books_reconciliations WHERE id=?', [id]);
  assert.deepEqual([row.status, Number(row.difference_cents), Number(row.cleared_cents), Number(row.finished_by)], ['finished', 0, 85000, t.userId]);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.reconciled'", [t.projectId]));
  await assert.rejects(rec.finishReconciliation(t.s, { reconciliation_id: id }), /already finished/);
  await assert.rejects(rec.setTicks(t.s, { reconciliation_id: id, tick: [] }), /not open/);
  assert.equal((await accounts.listBankAccounts(t.s))[0].reconciled_through, '2026-03-31');
});

test('an explicit, logged adjustment: owner only, needs a reason, posts exactly the difference and clears it in the statement', async () => {
  const t = await makeBook('r-adjust@example.com');
  const bank = await bankFor(t);
  await seed(t);
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '849.25' });
  const ids = (await view(t, bank)).lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  await assert.rejects(rec.finishReconciliation(t.s, { reconciliation_id: id, adjust: '1', adjust_reason: 'bank fee not on file' }), /Only an owner/, 'without books.close');
  await assert.rejects(rec.finishReconciliation(t.s, { reconciliation_id: id, adjust: '1' }, { mayAdjust: true }), /reason/);
  const before = await journalCount(t.projectId);
  const f = await rec.finishReconciliation(t.s, { reconciliation_id: id, adjust: '1', adjust_reason: 'bank fee not on file' }, { mayAdjust: true });
  assert.equal(await journalCount(t.projectId), before + 1, 'one entry');
  assert.ok(f.adjustment_journal_id > 0);
  const j = await one('SELECT * FROM books_journal WHERE id=?', [f.adjustment_journal_id]);
  assert.deepEqual([j.source_kind, new Date(j.entry_date).toISOString().slice(0, 10)], ['manual', '2026-03-31']);
  assert.match(j.memo, /Reconciliation adjustment.*bank fee not on file/);
  const ls = await q('SELECT a.number, l.debit_cents, l.credit_cents, l.cleared_reconciliation_id FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.journal_id=? ORDER BY l.id', [j.id]);
  assert.deepEqual(ls.map((x) => [x.number, Number(x.debit_cents), Number(x.credit_cents)]), [['6999', 75, 0], ['1000', 0, 75]], 'the bank is 0.75 lower than the books: Dr Uncategorized Expense, Cr bank');
  assert.equal(Number(ls[1].cleared_reconciliation_id), id, 'the adjustment\'s bank line is cleared by this statement');
  assert.deepEqual([(await one('SELECT status, adjustment_journal_id, difference_cents FROM books_reconciliations WHERE id=?', [id])).status, Number((await one('SELECT adjustment_journal_id FROM books_reconciliations WHERE id=?', [id])).adjustment_journal_id)], ['finished', j.id]);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.reconcile.adjusted'", [t.projectId]));
  assert.equal(await net(t.projectId, '1000'), 84925 + 7000, 'bank = 849.25 through March plus April');
  await balanced(t.projectId);
  // the other direction: the bank is higher than the books -> Dr bank, Cr Uncategorized Income
  await manual(t, '2026-04-10', 'May be', '1000', '4100', 100);
  const r2 = (await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-04-30', ending_balance: '920.50' })).id;
  const ids2 = (await view(t, bank)).lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: r2, tick: ids2, listed: ids2 });
  const f2 = await rec.finishReconciliation(t.s, { reconciliation_id: r2, adjust: '1', adjust_reason: 'interest' }, { mayAdjust: true });
  const ls2 = await q('SELECT a.number, l.debit_cents, l.credit_cents FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.journal_id=? ORDER BY l.id', [f2.adjustment_journal_id]);
  assert.deepEqual(ls2.map((x) => [x.number, Number(x.debit_cents), Number(x.credit_cents)]), [['1000', 25, 0], ['4900', 0, 25]]);
  // undo reverses the adjustment and frees the lines
  await rec.undoReconciliation(t.s, { reconciliation_id: r2 });
  assert.equal(Number((await one('SELECT locked FROM books_journal WHERE id=?', [f2.adjustment_journal_id])).locked), 1, 'the adjustment entry is reversed on undo');
  assert.equal(await net(t.projectId, '1000'), 84925 + 7000 + 100);
  await balanced(t.projectId);
});

test('Finish recomputes from the ledger: ticks made stale by a new entry cannot slip through', async () => {
  const t = await makeBook('r-stale@example.com');
  const bank = await bankFor(t);
  await seed(t);
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '850.00' });
  const ids = (await view(t, bank)).lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  await q('UPDATE books_journal_lines SET cleared_reconciliation_id=? WHERE id=?', [id, (await lineIds(t, '1000')).pop()]); // a tick forced behind the page's back
  await assert.rejects(rec.finishReconciliation(t.s, { reconciliation_id: id }), /difference is -?\$/);
  assert.equal((await one('SELECT status FROM books_reconciliations WHERE id=?', [id])).status, 'open', 'and it stays open');
});

test('ticks are limited to lines of this account dated on or before the statement end and not cleared elsewhere', async () => {
  const t = await makeBook('r-limits@example.com');
  const bank = await bankFor(t); await bankFor(t, '1010');
  await seed(t);
  await manual(t, '2026-03-03', 'Savings', '1010', '3100', 999);
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '850.00' });
  const all1000 = await lineIds(t, '1000');
  await assert.rejects(rec.setTicks(t.s, { reconciliation_id: id, tick: [all1000[all1000.length - 1]] }), /dated after 2026-03-31/);
  await assert.rejects(rec.setTicks(t.s, { reconciliation_id: id, tick: [(await lineIds(t, '1010'))[0]] }), /cannot be cleared here/);
  await assert.rejects(rec.setTicks(t.s, { reconciliation_id: id, tick: [(await lineIds(t, '3100'))[0]] }), /cannot be cleared here/);
  await assert.rejects(rec.setTicks(t.s, { reconciliation_id: id, tick: ['abc'] }), /invalid/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_journal_lines WHERE project_id=? AND cleared_reconciliation_id IS NOT NULL', [t.projectId]), 0, 'every refused call cleared nothing');
});

test('a finished reconciliation locks its lines: the entry cannot be reversed, the bank line cannot be undone; undo of the statement frees them', async () => {
  const t = await makeBook('r-lock@example.com');
  const bank = await bankFor(t);
  const { a } = await seed(t);
  await importCsv(t, bank, csv([['2026-03-05', 'SHELL', '-200.00', 'S1']]));
  const sid = Number((await one('SELECT id FROM books_bank_lines WHERE project_id=?', [t.projectId])).id);
  const added = await review.addLine(t.s, { line_id: sid, account_id: await t.acct('6150') });
  // ledger to 03-31: +1000 -200 +50 -200 (the added line) = 650.00
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '650.00' });
  const v = await view(t, bank);
  assert.equal(v.lines.length, 4);
  assert.equal(v.lines.find((l) => l.journal_id === added.journal_id).bank_payee, 'SHELL', 'the matched bank line shows beside its ledger line');
  const ids = v.lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  await rec.finishReconciliation(t.s, { reconciliation_id: id });
  await assert.rejects(tx((db) => ledger.reverse(db, t.s, a, { date: '2026-04-10' })), /cleared in the bank reconciliation for the statement ending 2026-03-31, so it is locked/);
  await assert.rejects(tx((db) => ledger.reverse(db, t.s, added.journal_id, { date: '2026-04-10' })), /so it is locked/);
  await assert.rejects(review.undoLine(t.s, { line_id: sid }), /so it is locked/);
  assert.equal((await one('SELECT status FROM books_bank_lines WHERE id=?', [sid])).status, 'added');
  assert.equal(Number((await one('SELECT locked FROM books_journal WHERE id=?', [a])).locked), 0, 'nothing was reversed');
  await assert.rejects(rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-15', ending_balance: '1.00' }), /last finished statement ended 2026-03-31/);
  await rec.undoReconciliation(t.s, { reconciliation_id: id });
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_journal_lines WHERE project_id=? AND cleared_reconciliation_id IS NOT NULL', [t.projectId]), 0);
  assert.equal((await one('SELECT status FROM books_reconciliations WHERE id=?', [id])).status, 'undone');
  await review.undoLine(t.s, { line_id: sid });
  assert.equal((await one('SELECT status FROM books_bank_lines WHERE id=?', [sid])).status, 'new');
});

test('the next statement starts from what earlier statements cleared; only the newest finished one can be undone', async () => {
  const t = await makeBook('r-next@example.com');
  const bank = await bankFor(t);
  await seed(t);
  const r1 = (await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '850.00' })).id;
  let ids = (await view(t, bank)).lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: r1, tick: ids, listed: ids });
  await rec.finishReconciliation(t.s, { reconciliation_id: r1 });
  const r2 = (await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-04-30', ending_balance: '920.00' })).id;
  const v = await view(t, bank);
  assert.deepEqual(v.lines.map((l) => [l.date, l.amount_cents]), [['2026-04-02', 7000]], 'only uncleared lines are offered');
  assert.deepEqual([v.rec.cleared_cents, v.rec.difference_cents], [85000, 7000]);
  ids = v.lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: r2, tick: ids, listed: ids });
  assert.equal((await view(t, bank)).rec.difference_cents, 0);
  await rec.finishReconciliation(t.s, { reconciliation_id: r2 });
  await assert.rejects(rec.undoReconciliation(t.s, { reconciliation_id: r1 }), /Undo the newest one first/);
  assert.equal((await view(t, bank)).can_undo_id, r2);
  await rec.undoReconciliation(t.s, { reconciliation_id: r2 });
  assert.equal(await count("SELECT COUNT(*) AS n FROM books_reconciliations WHERE project_id=? AND status='finished'", [t.projectId]), 1);
  assert.equal((await accounts.listBankAccounts(t.s))[0].reconciled_through, '2026-03-31');
});

test('an opening balance counts, and cannot change once a statement is finished', async () => {
  const t = await makeBook('r-opening@example.com');
  const bank = await bankFor(t, '1000', { opening_balance: '1,000.00', opening_on: '2026-01-01' });
  await manual(t, '2026-03-02', 'Deposit', '1000', '3100', 20000);
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '1200.00' });
  const ids = (await view(t, bank)).lines.map((l) => l.id);
  assert.equal((await view(t, bank)).rec.difference_cents, 120000 - 100000, 'before ticking: 1200.00 - opening 1000.00');
  await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  await rec.finishReconciliation(t.s, { reconciliation_id: id });
  await assert.rejects(accounts.updateBankAccount(t.s, { id: bank, opening_balance: '5.00' }), /cannot change after a reconciliation was finished/);
  await accounts.updateBankAccount(t.s, { id: bank, name: 'Renamed' });
});

test('a credit card reconciles in statement terms: the amount owed; charges raise it, a payment lowers it', async () => {
  const t = await makeBook('r-card@example.com');
  const card = await bankFor(t, '2100');
  await manual(t, '2026-03-02', 'Charge', '6150', '2100', 30000);
  await manual(t, '2026-03-10', 'Payment', '2100', '1000', 10000);
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: card, statement_end_on: '2026-03-31', ending_balance: '200.00' });
  const v = await view(t, card);
  assert.deepEqual(v.lines.map((l) => l.amount_cents), [30000, -10000], 'a charge adds to what you owe');
  const ids = v.lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  assert.deepEqual([(await view(t, card)).rec.cleared_cents, (await view(t, card)).rec.difference_cents], [20000, 0]);
  await rec.finishReconciliation(t.s, { reconciliation_id: id });
  assert.equal((await accounts.listBankAccounts(t.s))[0].ledger_balance_cents, 20000, 'the account list shows the amount owed');
});

test('a reversed entry and its reversal tick together and net to zero', async () => {
  const t = await makeBook('r-reversal@example.com');
  const bank = await bankFor(t);
  const j = await manual(t, '2026-03-02', 'Typo', '1000', '3100', 12345);
  await manual(t, '2026-03-03', 'Real', '1000', '3100', 100);
  await tx((db) => ledger.reverse(db, t.s, j, { date: '2026-03-04' }));
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '1.00' });
  const v = await view(t, bank);
  assert.equal(v.lines.length, 3);
  assert.ok(v.lines.some((l) => /reversal/.test(l.source)));
  const ids = v.lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  await rec.finishReconciliation(t.s, { reconciliation_id: id });
});

test('scope and input: another book cannot view, start, tick, finish or undo; bad dates and balances are refused before anything is stored', async () => {
  const t = await makeBook('r-scope-a@example.com'); const o = await makeBook('r-scope-b@example.com');
  const bank = await bankFor(t); const obank = await bankFor(o);
  await seed(t);
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '850.00' });
  const mine = (await view(t, bank)).lines.map((l) => l.id);
  await assert.rejects(rec.reconcileView(o.s, { bank_account_id: bank }), /not found/);
  await assert.rejects(rec.reconcileView(o.s, { bank_account_id: obank, reconciliation_id: id }), /not found/);
  await assert.rejects(rec.startReconciliation(o.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '1' }), /not found/);
  await assert.rejects(rec.setTicks(o.s, { reconciliation_id: id, tick: mine }), /not found/);
  await assert.rejects(rec.finishReconciliation(o.s, { reconciliation_id: id }), /not found/);
  await assert.rejects(rec.undoReconciliation(o.s, { reconciliation_id: id }), /not found/);
  await manual(o, '2026-03-02', 'Other', '1000', '3100', 50);
  await rec.startReconciliation(o.s, { bank_account_id: obank, statement_end_on: '2026-03-31', ending_balance: '0.50' });
  const oid = (await rec.reconcileView(o.s, { bank_account_id: obank })).rec.id;
  await assert.rejects(rec.setTicks(o.s, { reconciliation_id: oid, tick: mine }), /cannot be cleared here/, 'ids of another book are not clearable');
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_journal_lines WHERE project_id=? AND cleared_reconciliation_id IS NOT NULL', [t.projectId]), 0);
  await assert.rejects(rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '', ending_balance: '1' }), /ending date is required/);
  await assert.rejects(rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-02-30', ending_balance: '1' }), /not a real date/);
  await assert.rejects(rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '12.005' }), /Ending balance: .*decimal places/);
  await assert.rejects(rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '' }), /Ending balance/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_reconciliations WHERE project_id=?', [t.projectId]), 1);
});

test('a closed period: Finish with an adjustment and Undo reconciliation take a closed-period reason (books.close) instead of a dead end', async () => {
  const t = await makeBook('r-closed@example.com');
  const bank = await bankFor(t);
  await seed(t);
  const { id } = await rec.startReconciliation(t.s, { bank_account_id: bank, statement_end_on: '2026-03-31', ending_balance: '849.25' });
  const ids = (await view(t, bank)).lines.map((l) => l.id);
  await rec.setTicks(t.s, { reconciliation_id: id, tick: ids, listed: ids });
  await ledger.setClosingDate(t.s, { closing_date: '2026-03-31' });
  const adj = { reconciliation_id: id, adjust: '1', adjust_reason: 'bank fee not on file' };
  await assert.rejects(rec.finishReconciliation(t.s, adj, { mayAdjust: true, mayOverride: true }), /closed through 2026-03-31.*closed-period reason/);
  await assert.rejects(rec.finishReconciliation(t.s, { ...adj, override_reason: 'March fee' }, { mayAdjust: true }), /closed through 2026-03-31/, 'a reason without books.close is ignored');
  assert.equal((await one('SELECT status FROM books_reconciliations WHERE id=?', [id])).status, 'open');
  const f = await rec.finishReconciliation(t.s, { ...adj, override_reason: 'March fee found after close' }, { mayAdjust: true, mayOverride: true });
  assert.ok(f.adjustment_journal_id > 0);
  assert.equal((await one('SELECT reason FROM books_close_overrides WHERE journal_id=?', [f.adjustment_journal_id])).reason, 'March fee found after close');
  await assert.rejects(rec.undoReconciliation(t.s, { reconciliation_id: id }, { mayOverride: true }), /closed through 2026-03-31.*closed-period reason/);
  assert.equal((await one('SELECT status FROM books_reconciliations WHERE id=?', [id])).status, 'finished', 'nothing changed');
  const u = await rec.undoReconciliation(t.s, { reconciliation_id: id, override_reason: 'redo March' }, { mayOverride: true });
  assert.equal(u.was, 'finished');
  const rev = await one('SELECT id FROM books_journal WHERE project_id=? AND reversal_of_id=?', [t.projectId, f.adjustment_journal_id]);
  assert.ok(rev, 'the adjustment is reversed');
  assert.equal((await one('SELECT reason FROM books_close_overrides WHERE journal_id=?', [rev.id])).reason, 'redo March');
  await balanced(t.projectId);
});
