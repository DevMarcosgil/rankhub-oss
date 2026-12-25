// test/books-p4-accounts.test.js — Books PR 4 Task 1: migration 225 and the bank-accounts store.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const accounts = await import('../src/books/bank-accounts.js');
const { makeBook, bankFor } = await import('./books-p4-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

test('migration 225: the six tables, the cleared index, and no nullable column inside a UNIQUE key', async () => {
  for (const t of ['books_bank_accounts', 'books_bank_imports', 'books_bank_lines', 'books_bank_matches', 'books_bank_rules', 'books_reconciliations']) {
    assert.ok(await one('SELECT 1 AS x FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [t]), t);
  }
  assert.ok(await one("SELECT 1 AS x FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='books_journal_lines' AND index_name='idx_books_lines_cleared'"));
  for (const col of ['auto_add', 'vendor_id']) assert.ok(await one("SELECT 1 AS x FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='books_bank_rules' AND column_name=?", [col]), col);
  assert.ok(await one("SELECT 1 AS x FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='books_reconciliations' AND column_name='adjustment_journal_id'"));
  const uniq = await q("SELECT table_name AS t, index_name AS i, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS cols FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name IN ('books_bank_accounts','books_bank_lines','books_bank_matches','books_bank_imports') AND non_unique=0 AND index_name<>'PRIMARY' GROUP BY table_name, index_name");
  assert.equal(uniq.length, 4);
  for (const u of uniq) {
    for (const col of String(u.cols).split(',')) {
      const c = await one('SELECT is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?', [u.t, col]);
      assert.equal(c.n, 'NO', `${u.t}.${u.i}.${col} is NOT NULL (a nullable column in a UNIQUE key is no guard)`);
    }
  }
});

test('a bank account wraps one is_bank ledger account, once; expense accounts, other books and bad input are refused', async () => {
  const t = await makeBook('acct@example.com');
  const other = await makeBook('acct-other@example.com');
  const id = await bankFor(t, '1000', { name: 'Operating', last4: '4321', opening_balance: '1,000.50', opening_on: '2026-01-01' });
  const list = await accounts.listBankAccounts(t.s);
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].name, list[0].kind, list[0].last4, list[0].opening_balance_cents, list[0].opening_on, list[0].account_type, list[0].new_count, list[0].ledger_balance_cents], ['Operating', 'checking', '4321', 100050, '2026-01-01', 'asset', 0, 0]);
  await assert.rejects(accounts.createBankAccount(t.s, { account_id: await t.acct('1000') }), /already a bank account/);
  await assert.rejects(accounts.createBankAccount(t.s, { account_id: await t.acct('6000') }), /Pick a bank/);
  await assert.rejects(accounts.createBankAccount(t.s, { account_id: await other.acct('1000') }), /not in this book/);
  await assert.rejects(accounts.createBankAccount(t.s, { account_id: await t.acct('1010'), last4: '12345' }), /Last 4/);
  await assert.rejects(accounts.createBankAccount(t.s, { account_id: await t.acct('1010'), opening_balance: '12.005' }), /decimal places/);
  const card = await accounts.createBankAccount(t.s, { account_id: await t.acct('2100') });
  assert.equal((await accounts.listBankAccounts(t.s)).find((a) => a.id === card.id).kind, 'card');
  await assert.rejects(accounts.createBankAccount(t.s, { account_id: await t.acct('1010'), kind: 'card' }), /liability/);
  assert.deepEqual((await accounts.unregisteredBankLedgerAccounts(t.s)).map((a) => a.number), ['1010']);
  await assert.rejects(accounts.updateBankAccount(other.s, { id }), /not found/);
  await accounts.updateBankAccount(t.s, { id, name: 'Main', opening_balance: '0' });
  assert.equal((await accounts.listBankAccounts(t.s))[0].name, 'Main');
  assert.equal((await accounts.listBankAccounts(t.s))[0].opening_balance_cents, 0);
  await accounts.updateBankAccount(t.s, { id, active: '0' });
  const after = await accounts.listBankAccounts(t.s);
  assert.equal(after.find((a) => a.id === id).active, false);
  assert.equal(after[after.length - 1].id, id, 'an inactive account lists last');
  await assert.rejects(accounts.bankAccountOf({ get: one }, t.s, id, { activeOnly: true }), /inactive/);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.bank.account.added'", [t.projectId]));
  assert.equal(await accounts.linesToReview(t.s), 0);
});

test('an edit that sends only one opening field keeps the stored value of the other', async () => {
  const t = await makeBook('acct-open@example.com');
  const id = await bankFor(t, '1000', { name: 'Operating', opening_balance: '1,000.50', opening_on: '2026-01-01' });
  const row = async () => (await accounts.listBankAccounts(t.s)).find((a) => a.id === id);
  await accounts.updateBankAccount(t.s, { id, opening_on: '2026-02-01' });
  assert.deepEqual([(await row()).opening_balance_cents, (await row()).opening_on], [100050, '2026-02-01'], 'a date-only edit keeps the balance');
  await accounts.updateBankAccount(t.s, { id, opening_balance: '500' });
  assert.deepEqual([(await row()).opening_balance_cents, (await row()).opening_on], [50000, '2026-02-01'], 'a balance-only edit keeps the date');
  await accounts.updateBankAccount(t.s, { id, opening_balance: '0', opening_on: '' });
  assert.deepEqual([(await row()).opening_balance_cents, (await row()).opening_on], [0, null], 'both sent: both replaced');
});
