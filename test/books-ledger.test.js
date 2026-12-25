// test/books-ledger.test.js — Books P2 ledger core: BigInt allocation, per-basis balance, reversals, closing date and
// overrides, the transaction rule, immutability and the audit rows (spec "Tests": ledger).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx } = await import('../src/crm/store.js');
const charts = await import('../src/books/charts.js');
const L = await import('../src/books/ledger.js');
const audit = await import('../src/crm/audit-log.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

async function book(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  const acct = async (number) => Number((await one('SELECT id FROM books_accounts WHERE project_id=? AND number=?', [projectId, number])).id);
  return { s, projectId, acct };
}
const sums = async (projectId, basis) => {
  const r = await one(`SELECT COALESCE(SUM(debit_cents),0) AS dr, COALESCE(SUM(credit_cents),0) AS cr FROM books_journal_lines WHERE project_id=? AND basis IN (?,'both')`, [projectId, basis]);
  return [Number(r.dr), Number(r.cr)];
};

test('allocate: parts sum exactly, largest remainder wins, ties go to the earlier weight', () => {
  assert.deepEqual(L.allocate(100n, [1n, 1n, 1n]), [34n, 33n, 33n]);
  assert.deepEqual(L.allocate(1n, [100000n, 6000n]), [1n, 0n]);
  assert.deepEqual(L.allocate(70200n, [90000n, 45000n, 5400n]), [45000n, 22500n, 2700n]);
  assert.deepEqual(L.allocate(0n, [5n, 7n]), [0n, 0n]);
  for (let a = 0n; a < 300n; a += 7n) assert.equal(L.allocate(a, [3n, 5n, 11n]).reduce((s, x) => s + x, 0n), a);
  assert.throws(() => L.allocate(5n, [0n, 0n]), /no weight/);
  assert.throws(() => L.allocate(-1n, [1n]), />= 0/);
});

test('checkBalance: refuses unbalanced per basis, both sides, negatives and bad basis', () => {
  const A = 1; const B = 2; const C = 3;
  assert.equal(L.checkBalance([{ account_id: A, debit: 100n, basis: 'both' }, { account_id: B, credit: 100n, basis: 'both' }]), null);
  assert.equal(L.checkBalance([{ account_id: A, debit: 100n, basis: 'both' }, { account_id: B, credit: 100n, basis: 'accrual' }, { account_id: C, credit: 100n, basis: 'cash' }]), null, 'payment shape: both + accrual + cash');
  assert.match(L.checkBalance([{ account_id: A, debit: 100n, basis: 'both' }, { account_id: B, credit: 100n, basis: 'accrual' }]), /Unbalanced on the cash basis/);
  assert.match(L.checkBalance([{ account_id: A, debit: 100n, basis: 'accrual' }, { account_id: B, credit: 99n, basis: 'accrual' }]), /Unbalanced on the accrual basis/);
  assert.match(L.checkBalance([{ account_id: A, debit: 1n, credit: 1n, basis: 'both' }, { account_id: B, credit: 0n, basis: 'both' }]), /not both or neither/);
  assert.match(L.checkBalance([{ account_id: A, debit: -5n, basis: 'both' }, { account_id: B, credit: -5n, basis: 'both' }]), /never negative/);
  assert.match(L.checkBalance([{ account_id: A, debit: 5n, basis: 'weird' }, { account_id: B, credit: 5n, basis: 'weird' }]), /accrual, cash or both/);
  assert.match(L.checkBalance([{ account_id: A, debit: 5n, basis: 'both' }]), /at least two lines/);
});

test('post: balanced entry lands with its lines and a books.posted activity; unbalanced per basis is refused and writes nothing', async () => {
  const { s, projectId, acct } = await book('post@example.com');
  const r = await tx(async (db) => L.post(db, s, { kind: 'manual', date: '2026-02-01', memo: 'Owner put money in', lines: [
    { account_id: await acct('1000'), debit: 500000n, basis: 'both' }, { account_id: await acct('3100'), credit: 500000n, basis: 'both' }] }));
  const j = await one('SELECT * FROM books_journal WHERE id=?', [r.id]);
  assert.equal(Number(j.source_id), r.id, 'manual entries carry their own id as source_id');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal_lines WHERE journal_id=?', [r.id])).n), 2);
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.posted' AND entity_id=?", [r.id]));
  await assert.rejects(tx(async (db) => L.post(db, s, { kind: 'manual', date: '2026-02-02', lines: [
    { account_id: await acct('1050'), debit: 1000n, basis: 'both' }, { account_id: await acct('1100'), credit: 1000n, basis: 'accrual' }] })), /Unbalanced on the cash basis/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [projectId])).n), 1, 'the refused entry left nothing');
  assert.deepEqual(await sums(projectId, 'accrual'), [500000, 500000]);
  assert.deepEqual(await sums(projectId, 'cash'), [500000, 500000]);
});

test('post() outside a transaction is refused before any write (review focus 4)', async () => {
  const { s, projectId, acct } = await book('notx@example.com');
  const reader = { all: q, get: one, run: q };
  await assert.rejects(L.post(reader, s, { kind: 'manual', date: '2026-02-01', lines: [
    { account_id: await acct('1000'), debit: 1n, basis: 'both' }, { account_id: await acct('3100'), credit: 1n, basis: 'both' }] }), /inside the caller's transaction/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [projectId])).n), 0);
});

test('an account from another book is refused', async () => {
  const a = await book('a@example.com');
  const b = await book('b@example.com');
  await assert.rejects(tx(async (db) => L.post(db, a.s, { kind: 'manual', date: '2026-02-01', lines: [
    { account_id: await b.acct('1000'), debit: 1n, basis: 'both' }, { account_id: await a.acct('3100'), credit: 1n, basis: 'both' }] })), /not in this book/);
});

test('reversal nets every account to zero, locks the original, logs books.reversed', async () => {
  const { s, projectId, acct } = await book('rev@example.com');
  const e = await tx(async (db) => L.post(db, s, { kind: 'manual', date: '2026-03-01', lines: [
    { account_id: await acct('6000'), debit: 12345n, basis: 'both' }, { account_id: await acct('1000'), credit: 12345n, basis: 'both' }] }));
  const r = await tx((db) => L.reverse(db, s, e.id, { date: '2026-03-02' }));
  const net = await q('SELECT account_id, SUM(debit_cents) - SUM(credit_cents) AS n FROM books_journal_lines WHERE project_id=? GROUP BY account_id', [projectId]);
  assert.ok(net.every((x) => Number(x.n) === 0), 'every account nets to zero');
  assert.equal(Number((await one('SELECT locked FROM books_journal WHERE id=?', [e.id])).locked), 1);
  const rr = await one('SELECT * FROM books_journal WHERE id=?', [r.id]);
  assert.equal(Number(rr.reversal_of_id), e.id);
  assert.equal(Number(rr.source_id), e.id, 'a manual reversal keeps the original source_id');
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.reversed' AND entity_id=?", [r.id]));
  await assert.rejects(tx((db) => L.reverse(db, s, e.id, { date: '2026-02-01' })), /already reversed/);
});

test('reversal of a reversal and a double reversal are refused (review focus 2)', async () => {
  const { s, projectId, acct } = await book('rr@example.com');
  const e = await tx(async (db) => L.post(db, s, { kind: 'manual', date: '2026-03-01', lines: [
    { account_id: await acct('6000'), debit: 100n, basis: 'both' }, { account_id: await acct('1000'), credit: 100n, basis: 'both' }] }));
  const r = await tx((db) => L.reverse(db, s, e.id));
  await assert.rejects(tx((db) => L.reverse(db, s, r.id)), /itself a reversal/);
  await assert.rejects(tx((db) => L.reverse(db, s, e.id)), /already reversed/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND reversal_of_id=?', [projectId, e.id])).n), 1);
  await assert.rejects(tx(async (db) => L.reverse(db, s, (await L.post(db, s, { kind: 'manual', date: '2026-03-05', lines: [
    { account_id: await acct('6000'), debit: 5n, basis: 'both' }, { account_id: await acct('1000'), credit: 5n, basis: 'both' }] })).id, { date: '2026-03-04' })), /before the entry/);
});

test('restate: identical lines are unchanged; changed lines reverse the live entry and post seq+1; empty lines only reverse', async () => {
  const { s, projectId, acct } = await book('restate@example.com');
  const lines = async (c) => [{ account_id: await acct('5000'), debit: c, basis: 'both' }, { account_id: await acct('2300'), credit: c, basis: 'both' }];
  const a = await tx(async (db) => L.restate(db, s, 'cost', 77, { date: '2026-04-01', memo: 'cost', lines: await lines(1000n) }));
  assert.ok(a.id);
  const same = await tx(async (db) => L.restate(db, s, 'cost', 77, { date: '2026-04-01', memo: 'cost', lines: await lines(1000n) }));
  assert.deepEqual(same, { unchanged: true });
  const b = await tx(async (db) => L.restate(db, s, 'cost', 77, { date: '2026-04-01', memo: 'cost', lines: await lines(1500n) }));
  assert.equal(Number((await one('SELECT source_seq FROM books_journal WHERE id=?', [b.id])).source_seq), 1);
  const gone = await tx(async (db) => L.restate(db, s, 'cost', 77, { date: '2026-04-01', memo: 'cost', lines: [] }));
  assert.equal(gone, null);
  const net = await one("SELECT SUM(l.debit_cents) - SUM(l.credit_cents) AS n FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.project_id=? AND a.number='5000'", [projectId]);
  assert.equal(Number(net.n), 0, 'posted, restated, removed: nets to zero');
});

test('closing date: refused on or before it; override with a reason posts and is logged; closing-date change is logged', async () => {
  const { s, projectId, acct } = await book('close@example.com');
  await L.setClosingDate(s, { closing_date: '2026-03-31' });
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.close.set' AND project_id=?", [projectId]));
  const entry = async (date, override) => tx(async (db) => L.post(db, s, { kind: 'manual', date, override, lines: [
    { account_id: await acct('6000'), debit: 100n, basis: 'both' }, { account_id: await acct('1000'), credit: 100n, basis: 'both' }] }));
  await assert.rejects(entry('2026-03-31'), /closed through 2026-03-31/);
  await assert.rejects(entry('2026-01-15', { reason: '   ' }), /reason/);
  const ok1 = await entry('2026-04-01');
  assert.ok(ok1.id);
  const o = await entry('2026-03-15', { reason: 'Late vendor invoice for March' });
  const row = await one('SELECT * FROM books_close_overrides WHERE journal_id=?', [o.id]);
  assert.equal(row.reason, 'Late vendor invoice for March');
  assert.equal(Number(row.user_id), s.userId);
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.close.override' AND entity_id=?", [o.id]));
  assert.equal((await L.listOverrides(s)).length, 1);
  await L.setClosingDate(s, { closing_date: '' });
  assert.ok((await entry('2026-01-02')).id, 'cleared: posts again');
});

test('manual entries from form fields; reverseManual refuses an entry that came from a record', async () => {
  const { s, acct } = await book('manual@example.com');
  const r = await L.postManual(s, { entry_date: '2026-05-01', memo: 'Opening cash', line_account_0: String(await acct('1000')), line_debit_0: '2,500.00', line_basis_0: 'both', line_account_1: String(await acct('3000')), line_credit_1: '2500', line_basis_1: 'both' });
  assert.equal(r.total_cents, 250000);
  await assert.rejects(L.postManual(s, { entry_date: '2026-05-01', line_account_0: String(await acct('1000')), line_debit_0: '10', line_account_1: String(await acct('3000')), line_credit_1: '9' }), /Unbalanced/);
  const hook = await tx(async (db) => L.post(db, s, { kind: 'cost', sourceId: 5, date: '2026-05-02', lines: [
    { account_id: await acct('5000'), debit: 1n, basis: 'both' }, { account_id: await acct('2300'), credit: 1n, basis: 'both' }] }));
  await assert.rejects(L.reverseManual(s, { journal_id: hook.id }), /came from cost #5/);
  assert.ok((await L.reverseManual(s, { journal_id: r.id })).id);
});

test('immutability: no code path updates journal amounts or deletes journal rows', () => {
  const files = fs.readdirSync('src', { recursive: true }).filter((f) => String(f).endsWith('.js')).map((f) => path.join('src', String(f)));
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /UPDATE\s+books_journal_lines\s+SET\s+(?!cleared_reconciliation_id\b|vendor_id=\?\s+WHERE)/i, `${f} updates a journal line`);
    assert.doesNotMatch(text, /DELETE\s+FROM\s+books_journal/i, `${f} deletes journal rows`);
    assert.doesNotMatch(text, /UPDATE\s+books_journal\s+SET\s+(?!locked=1\b|source_id=\?)/i, `${f} updates a journal header beyond locked / manual source_id`);
  }
});

test('audit log: books actions are their own type', () => {
  assert.ok(audit.TYPES.includes('books'));
  assert.equal(audit.typeOf('books.posted'), 'books');
  assert.equal(audit.typeOf('books.close.override'), 'books');
  assert.equal(audit.typeOf('payment.recorded'), 'crm');
});
