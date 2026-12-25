// src/books/bank-accounts.js — Books PR 4: the bank, savings, card and cash accounts of one book (migration 225,
// books_bank_accounts). Each wraps one is_bank ledger account and owns that account's imported lines, rules and
// reconciliations. Every read and write is scoped by workspace_id AND project_id; an id from a request is never trusted alone.
import { q, one } from '../db.js';
import { tx, fail, activity, idOf, str } from '../crm/store.js';
import { parseAmountCents, parseDateStr, BankParseError } from './bank-parse.js';

export const KINDS = ['checking', 'savings', 'card', 'cash'];
const reader = { all: q, get: one };
const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const big = (v) => BigInt(String(v ?? 0).split('.')[0]);

// One bank account with its ledger account. lock = FOR UPDATE inside a transaction. 404 when it is not in this book.
export async function bankAccountOf(db, scope, id, { lock = false, activeOnly = false } = {}) {
  const row = await db.get(`SELECT b.*, a.number AS account_number, a.name AS account_name, a.type AS account_type, a.active AS account_active
    FROM books_bank_accounts b JOIN books_accounts a ON a.id=b.account_id AND a.workspace_id=b.workspace_id AND a.project_id=b.project_id
    WHERE b.id=? AND b.workspace_id=? AND b.project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Bank account'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Bank account not found in this book');
  if (activeOnly && !Number(row.active)) fail(409, 'This bank account is inactive');
  return row;
}
// A statement prints "balance" on a bank and "amount owed" on a card; a ledger line is debit - credit either way.
export const statementSign = (accountType) => (accountType === 'asset' ? 1n : -1n);

export async function listBankAccounts(scope, db = reader) {
  const rows = await db.all(`SELECT b.*, a.number AS account_number, a.name AS account_name, a.type AS account_type,
      (SELECT COUNT(*) FROM books_bank_lines l WHERE l.workspace_id=b.workspace_id AND l.project_id=b.project_id AND l.bank_account_id=b.id AND l.status='new') AS new_count,
      (SELECT MAX(i.created_at) FROM books_bank_imports i WHERE i.workspace_id=b.workspace_id AND i.project_id=b.project_id AND i.bank_account_id=b.id) AS last_import_at,
      (SELECT MAX(r.statement_end_on) FROM books_reconciliations r WHERE r.workspace_id=b.workspace_id AND r.project_id=b.project_id AND r.bank_account_id=b.id AND r.status='finished') AS reconciled_through,
      (SELECT MAX(r.id) FROM books_reconciliations r WHERE r.workspace_id=b.workspace_id AND r.project_id=b.project_id AND r.bank_account_id=b.id AND r.status='open') AS open_reconciliation_id,
      (SELECT COALESCE(SUM(jl.debit_cents),0) - COALESCE(SUM(jl.credit_cents),0) FROM books_journal_lines jl WHERE jl.workspace_id=b.workspace_id AND jl.project_id=b.project_id AND jl.account_id=b.account_id AND jl.basis IN ('cash','both')) AS ledger_net
    FROM books_bank_accounts b JOIN books_accounts a ON a.id=b.account_id AND a.workspace_id=b.workspace_id AND a.project_id=b.project_id
    WHERE b.workspace_id=? AND b.project_id=? ORDER BY b.active DESC, b.id`, [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({
    id: Number(r.id), account_id: Number(r.account_id), name: r.name, kind: r.kind, last4: r.last4, active: !!Number(r.active),
    account_number: r.account_number, account_name: r.account_name, account_type: r.account_type,
    opening_balance_cents: Number(r.opening_balance_cents), opening_on: day(r.opening_on),
    new_count: Number(r.new_count), last_import_at: r.last_import_at, reconciled_through: day(r.reconciled_through),
    open_reconciliation_id: r.open_reconciliation_id == null ? null : Number(r.open_reconciliation_id),
    ledger_balance_cents: Number(big(r.ledger_net) * statementSign(r.account_type)), // as the statement prints it
  }));
}

// Ledger accounts flagged is_bank, active, not yet registered: what "Add a bank account" offers.
export async function unregisteredBankLedgerAccounts(scope, db = reader) {
  const rows = await db.all(`SELECT a.id, a.number, a.name, a.type, a.detail_type FROM books_accounts a
    WHERE a.workspace_id=? AND a.project_id=? AND a.is_bank=1 AND a.active=1 AND a.type IN ('asset','liability')
      AND NOT EXISTS (SELECT 1 FROM books_bank_accounts b WHERE b.project_id=a.project_id AND b.account_id=a.id) ORDER BY a.number`, [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), number: r.number, name: r.name, type: r.type, detail_type: r.detail_type }));
}

function openingOf(input) {
  const raw = String(input.opening_balance ?? '').trim();
  let cents = 0n;
  try { cents = raw === '' ? 0n : parseAmountCents(raw); } catch (e) { if (e instanceof BankParseError) fail(400, `Opening balance: ${e.message}`); throw e; }
  let on = null;
  const d = String(input.opening_on ?? '').trim();
  if (d) { try { on = parseDateStr(d, 'ymd'); } catch (e) { if (e instanceof BankParseError) fail(400, `Opening date: ${e.message}`); throw e; } }
  return { cents, on };
}

export async function createBankAccount(scope, input) {
  const accountId = idOf(input.account_id, 'Ledger account');
  const { cents, on } = openingOf(input);
  return tx(async (db) => {
    const a = await db.get('SELECT id, name, type, is_bank, active, detail_type FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [accountId, scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'That account is not in this book');
    if (!Number(a.is_bank) || !['asset', 'liability'].includes(a.type)) fail(400, 'Pick a bank, savings, cash or credit card account from the chart (Books › Chart of Accounts marks them as bank accounts)');
    if (!Number(a.active)) fail(409, 'That account is inactive');
    const kind = KINDS.includes(input.kind) ? input.kind : (a.type === 'liability' ? 'card' : a.detail_type === 'savings' ? 'savings' : 'checking');
    if ((kind === 'card') !== (a.type === 'liability')) fail(400, kind === 'card' ? 'A credit card is a liability account' : 'A bank, savings or cash account is an asset account');
    const last4 = String(input.last4 ?? '').trim();
    if (last4 && !/^\d{1,4}$/.test(last4)) fail(400, 'Last 4 is up to four digits');
    const name = str(input.name, { max: 120, label: 'Name' }) || a.name;
    try {
      const r = await db.run('INSERT INTO books_bank_accounts (workspace_id, project_id, account_id, name, kind, last4, opening_balance_cents, opening_on) VALUES (?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, accountId, name, kind, last4, cents.toString(), on]);
      await activity(db, scope, 'books.bank.account.added', Number(r.insertId), `${name} (${kind}) on ledger account ${a.name}`);
      return { id: Number(r.insertId) };
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') fail(409, 'That ledger account is already a bank account here');
      throw e;
    }
  });
}

export async function updateBankAccount(scope, input) {
  return tx(async (db) => {
    const b = await bankAccountOf(db, scope, input.id ?? input.bank_account_id, { lock: true });
    const sets = []; const vals = [];
    if (input.name !== undefined) { sets.push('name=?'); vals.push(str(input.name, { max: 120, min: 1, label: 'Name' })); }
    if (input.last4 !== undefined) { const l = String(input.last4).trim(); if (l && !/^\d{1,4}$/.test(l)) fail(400, 'Last 4 is up to four digits'); sets.push('last4=?'); vals.push(l); }
    if (input.active !== undefined) { sets.push('active=?'); vals.push(['1', 'true', 'on', 'yes'].includes(String(input.active).toLowerCase()) ? 1 : 0); }
    if (input.opening_balance !== undefined || input.opening_on !== undefined) {
      const done = await db.get("SELECT id FROM books_reconciliations WHERE project_id=? AND bank_account_id=? AND status='finished' LIMIT 1", [scope.projectId, b.id]);
      if (done) fail(409, 'The opening balance cannot change after a reconciliation was finished. Undo the reconciliations first.');
      // Only the field(s) sent change: a date-only edit keeps the stored balance (reconcile starts from it), and the reverse.
      const { cents, on } = openingOf(input);
      if (input.opening_balance !== undefined) { sets.push('opening_balance_cents=?'); vals.push(cents.toString()); }
      if (input.opening_on !== undefined) { sets.push('opening_on=?'); vals.push(on); }
    }
    if (!sets.length) return { id: Number(b.id), changed: false };
    await db.run(`UPDATE books_bank_accounts SET ${sets.join(', ')} WHERE id=? AND project_id=?`, [...vals, b.id, scope.projectId]);
    await activity(db, scope, 'books.bank.account.updated', Number(b.id), `${b.name}: ${sets.map((s) => s.split('=')[0]).join(', ')}`);
    return { id: Number(b.id), changed: true };
  });
}

// The Books Home tile: statement lines nobody has matched, added or excluded yet. A count, never an amount.
export async function linesToReview(scope, db = reader) {
  const r = await db.get("SELECT COUNT(*) AS n FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND status='new'", [scope.workspaceId, scope.projectId]);
  return Number(r?.n || 0);
}
