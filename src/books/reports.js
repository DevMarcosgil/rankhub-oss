// src/books/reports.js — Books P2 reports (spec "Routes and screens" report keys trial-balance, general-ledger,
// journal) and the Home tiles. Accrual reads accrual+both lines, cash reads cash+both (spec Decision 3). BigInt cents.
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { natural, accountingBasis } from './charts.js';

const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const iso = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const basisOf = (b) => (b === 'cash' ? 'cash' : 'accrual');

// Per account: debits and credits of the basis between from and to (either may be null = open-ended).
export async function sums(scope, { basis = 'accrual', from = null, to = null } = {}) {
  const args = [basisOf(basis), scope.workspaceId, scope.projectId];
  let range = '';
  if (from) { range += ' AND j.entry_date >= ?'; args.push(from); }
  if (to) { range += ' AND j.entry_date <= ?'; args.push(to); }
  const rows = await q(`SELECT a.id, a.number, a.name, a.type, a.is_bank, a.detail_type, COALESCE(SUM(l.debit_cents),0) AS dr, COALESCE(SUM(l.credit_cents),0) AS cr
    FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
    JOIN books_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id
    WHERE l.basis IN (?, 'both') AND l.workspace_id=? AND l.project_id=?${range}
    GROUP BY a.id, a.number, a.name, a.type, a.is_bank, a.detail_type ORDER BY a.number`, args);
  return rows.map((r) => ({ id: Number(r.id), number: r.number, name: r.name, type: r.type, is_bank: !!Number(r.is_bank), detail_type: r.detail_type, dr: big(r.dr), cr: big(r.cr) }));
}
export function trialBalanceRows(rows) {
  const out = [];
  let dt = 0n; let ct = 0n;
  for (const r of rows) {
    const n = r.dr - r.cr;
    if (n === 0n) continue;
    const row = { ...r, debit_cents: n > 0n ? n : 0n, credit_cents: n < 0n ? -n : 0n };
    dt += row.debit_cents; ct += row.credit_cents;
    out.push(row);
  }
  return { rows: out, debit_total: dt, credit_total: ct };
}
export async function trialBalance(scope, { asOf = null, basis = 'accrual' } = {}) {
  return { as_of: asOf, basis: basisOf(basis), ...trialBalanceRows(await sums(scope, { basis, to: asOf })) };
}
export async function generalLedger(scope, { from = null, to = null, basis = 'accrual', accountId = null } = {}) {
  const b = basisOf(basis);
  const accts = await q('SELECT id, number, name, type FROM books_accounts WHERE workspace_id=? AND project_id=? ORDER BY number', [scope.workspaceId, scope.projectId]);
  const selected = accountId == null ? null : idOf(accountId, 'Account');
  if (selected && !accts.some(a => Number(a.id) === selected)) fail(404, 'Account not found');
  const opening = new Map();
  if (from) {
    const o = await q(`SELECT l.account_id, COALESCE(SUM(l.debit_cents),0) AS dr, COALESCE(SUM(l.credit_cents),0) AS cr
      FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
      WHERE l.basis IN (?, 'both') AND l.workspace_id=? AND l.project_id=? AND j.entry_date < ? GROUP BY l.account_id`, [b, scope.workspaceId, scope.projectId, from]);
    for (const r of o) opening.set(Number(r.account_id), [big(r.dr), big(r.cr)]);
  }
  const args = [b, scope.workspaceId, scope.projectId];
  let where = '';
  if (from) { where += ' AND j.entry_date >= ?'; args.push(from); }
  if (to) { where += ' AND j.entry_date <= ?'; args.push(to); }
  if (selected) { where += ' AND l.account_id = ?'; args.push(selected); }
  const lines = await q(`SELECT l.account_id, j.id AS journal_id, j.entry_date, j.memo, j.source_kind, j.source_id, l.debit_cents, l.credit_cents, l.memo AS line_memo
    FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
    WHERE l.basis IN (?, 'both') AND l.workspace_id=? AND l.project_id=?${where}
    ORDER BY l.account_id, j.entry_date, j.id, l.id LIMIT 20001`, args);
  if (lines.length > 20000) return { from, to, basis: b, choices: accts, accounts: [], overflow: true };
  const byAccount = Map.groupBy(lines, l => Number(l.account_id));
  const out = [];
  for (const a of accts) {
    if (selected && Number(a.id) !== selected) continue;
    const [odr, ocr] = opening.get(Number(a.id)) || [0n, 0n];
    const open = natural(a.type, odr, ocr);
    const mine = byAccount.get(Number(a.id)) || [];
    if (!mine.length && open === 0n) continue;
    let run = open;
    const ls = mine.map((l) => { run += natural(a.type, l.debit_cents, l.credit_cents); return { ...l, entry_date: iso(l.entry_date), balance_cents: run }; });
    out.push({ account: a, opening_cents: open, lines: ls, closing_cents: run });
  }
  return { from, to, basis: b, accounts: out, choices: accts };
}
export async function journalPage(scope, { from = null, to = null, kind = null, page = 1, detail = false } = {}) {
  const limit = 2000;
  const offset = (Number(page) - 1) * limit;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % limit) fail(400, 'Invalid journal page');
  const args = [scope.workspaceId, scope.projectId];
  let where = '';
  if (from) { where += ' AND j.entry_date >= ?'; args.push(from); }
  if (to) { where += ' AND j.entry_date <= ?'; args.push(to); }
  if (kind) { where += ' AND j.source_kind = ?'; args.push(String(kind).slice(0, 16)); }
  const order = detail ? 'j.entry_date, j.id' : 'j.entry_date DESC, j.id DESC';
  const rows = await q(`SELECT j.*, (SELECT GREATEST(COALESCE(SUM(CASE WHEN l.basis IN ('accrual','both') THEN l.debit_cents END),0), COALESCE(SUM(CASE WHEN l.basis IN ('cash','both') THEN l.debit_cents END),0))
      FROM books_journal_lines l WHERE l.journal_id=j.id AND l.workspace_id=j.workspace_id AND l.project_id=j.project_id) AS total_cents
    FROM (SELECT j.*, COUNT(*) OVER () AS entry_count FROM books_journal j
      WHERE j.workspace_id=? AND j.project_id=?${where} ORDER BY ${order} LIMIT ? OFFSET ?) j ORDER BY ${order}`, [...args, limit, offset]);
  if (offset && !rows.length) fail(404, 'Journal page not found');
  const entries = rows.map(({ entry_count, ...r }) => ({ ...r, entry_date: iso(r.entry_date), total_cents: big(r.total_cents) }));
  const paging = { total: Number(rows[0]?.entry_count || 0), limit, offset };
  if (!detail || !entries.length) return { entries, ...paging };
  const ids = entries.map((e) => e.id);
  const lines = await q(`SELECT l.*, a.number, a.name FROM books_journal_lines l JOIN books_accounts a
    ON a.id=l.account_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.journal_id IN (${ids.map(() => '?').join(',')}) ORDER BY l.journal_id, l.id`, [scope.workspaceId, scope.projectId, ...ids]);
  const grouped = Map.groupBy(lines, line => String(line.journal_id));
  return { entries: entries.map(entry => ({ entry, lines: grouped.get(String(entry.id)) || [] })), ...paging };
}
export async function listEntries(scope, options) {
  return (await journalPage(scope, options)).entries;
}
export async function journalReport(scope, options) {
  return (await journalPage(scope, { ...options, detail: true })).entries;
}
export async function readEntry(scope, id) {
  const e = await one('SELECT * FROM books_journal WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Entry'), scope.workspaceId, scope.projectId]);
  if (!e) fail(404, 'Journal entry not found');
  const args = [e.id, scope.workspaceId, scope.projectId];
  const lines = await q('SELECT l.*, a.number, a.name FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id WHERE l.journal_id=? AND l.workspace_id=? AND l.project_id=? ORDER BY l.id', args);
  const reversedBy = await one('SELECT id, entry_date FROM books_journal WHERE reversal_of_id=? AND workspace_id=? AND project_id=?', args);
  const override = await one('SELECT reason, created_at FROM books_close_overrides WHERE journal_id=? AND workspace_id=? AND project_id=?', args);
  const replacedBy = await one('SELECT id, entry_date FROM books_journal WHERE replaces_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', args);
  return { entry: { ...e, entry_date: iso(e.entry_date) }, lines, reversed_by: reversedBy, replaced_by: replacedBy, override };
}
// Home tiles. Cash = bank asset accounts (cards are liabilities). Net income and margin are this month on the book's
// accounting basis (cash unless Books › Settings says accrual). Pass basis to read the other one. Posting is unchanged.
// A/R and A/P are always the accrual balances: those lines are accrual-only, so a cash sum of them is zero.
export async function homeTiles(scope, today = new Date().toISOString().slice(0, 10), basis) {
  const b = basis === 'cash' || basis === 'accrual' ? basis : await accountingBasis(scope);
  const all = await sums(scope, { basis: b, to: today });
  const accrual = b === 'accrual' ? all : await sums(scope, { basis: 'accrual', to: today });
  const bal = (rows, pred) => rows.filter(pred).reduce((s, r) => s + natural(r.type, r.dr, r.cr), 0n);
  const month = await sums(scope, { basis: b, from: `${today.slice(0, 7)}-01`, to: today });
  const income = month.filter((r) => r.type === 'income').reduce((s, r) => s + (r.cr - r.dr), 0n);
  const expense = month.filter((r) => r.type === 'expense').reduce((s, r) => s + (r.dr - r.cr), 0n);
  const net = income - expense;
  return {
    basis: b,
    cash_cents: bal(all, (r) => r.is_bank && r.type === 'asset'), undeposited_cents: bal(all, (r) => r.detail_type === 'undeposited_funds'),
    ar_cents: bal(accrual, (r) => r.detail_type === 'accounts_receivable'), ap_cents: bal(accrual, (r) => r.detail_type === 'accounts_payable'),
    income_mtd_cents: income, net_mtd_cents: net, margin_pct: income >= 100n ? Number((net * 1000n) / income) / 10 : null, // under $1 of income a margin means nothing: shown as —
  };
}
