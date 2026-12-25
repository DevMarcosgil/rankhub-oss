// src/books/bank-analysis.js — Bank spending (the books/bank-spending page and the bank_spending MCP tool): what the
// imported statement lines of one book say for a date range. Reads only; nothing is posted, matched or changed.
//   Money in / out follows the bank line sign (src/books/bank-review.js): amount_cents is debit minus credit on the
//   bank's ledger account, so money in is positive and money out (a bank payment, a card charge) is negative.
//   Integer cents throughout (BigInt while summing). Excluded lines are left out unless include_excluded is set.
//   Category of a line: an added or matched line -> the other side of the entry that settled it ("posted"); a new line
//   with a rule suggestion -> that rule's account ("suggested"); otherwise "(not categorized)".
//   summarize() is pure (DB-free tests); loadLines() is the one parameterized query.
import { q } from '../db.js';

export const MAX_LINES = 50000;
export const TOP_MAX = 100;
const big = (v) => BigInt(String(v ?? 0).split('.')[0]);
const num = (b) => Number(b);
const payeeKey = (p) => String(p || '').replace(/\s+/g, ' ').trim().toLowerCase();

function bucket(map, key, label, extra = {}) {
  let b = map.get(key);
  if (!b) { b = { label, ...extra, lines: 0, in: 0n, out: 0n }; map.set(key, b); }
  return b;
}
const add = (b, amt) => { b.lines += 1; if (amt > 0n) b.in += amt; else b.out += amt; };
const out = ({ in: i, out: o, label, ...rest }) => ({ ...rest, in_cents: num(i), out_cents: num(o), net_cents: num(i + o) });
// Biggest spending first, then biggest money in, then the label.
const bySpend = (a, b) => (a.out < b.out ? -1 : a.out > b.out ? 1 : 0) || (a.in > b.in ? -1 : a.in < b.in ? 1 : 0) || String(a.label).localeCompare(String(b.label));

// rows: { posted_on 'YYYY-MM-DD', amount_cents, payee, bank_account_id, bank_name, category: { id, label, source } | null }
export function summarize(rows, { top = 10 } = {}) {
  const n = Math.min(Math.max(Math.trunc(Number(top)) || 10, 1), TOP_MAX);
  const total = { lines: 0, in: 0n, out: 0n };
  const payees = new Map(); const accounts = new Map(); const months = new Map(); const banks = new Map();
  let first = null; let last = null;
  for (const r of rows) {
    const amt = big(r.amount_cents);
    const day = String(r.posted_on || '').slice(0, 10);
    add(total, amt);
    if (day && (!first || day < first)) first = day;
    if (day && (!last || day > last)) last = day;
    const pk = payeeKey(r.payee);
    const p = bucket(payees, pk, String(r.payee || '').replace(/\s+/g, ' ').trim() || '(no payee)');
    p.payee = p.label; add(p, amt);
    const c = r.category && r.category.id ? r.category : null;
    const ck = c ? `${c.source}:${c.id}` : 'none';
    const a = bucket(accounts, ck, c ? c.label : '(not categorized)', { account_id: c ? Number(c.id) : null, source: c ? c.source : 'none' });
    a.account = a.label; add(a, amt);
    const m = bucket(months, day.slice(0, 7), day.slice(0, 7)); m.month = m.label; add(m, amt);
    const b = bucket(banks, String(r.bank_account_id), r.bank_name || `#${r.bank_account_id}`, { bank_account_id: Number(r.bank_account_id) }); b.bank = b.label; add(b, amt);
  }
  const spendRank = [...payees.values()].sort(bySpend);
  return {
    first_date: first, last_date: last,
    totals: { lines: total.lines, in_cents: num(total.in), out_cents: num(total.out), net_cents: num(total.in + total.out) },
    top: n,
    top_payees: spendRank.filter((p) => p.out < 0n).slice(0, n).map(out),
    top_payees_in: [...payees.values()].filter((p) => p.in > 0n).sort((a, b) => (a.in > b.in ? -1 : a.in < b.in ? 1 : 0) || String(a.label).localeCompare(String(b.label))).slice(0, n).map(out),
    payees_total: payees.size,
    by_account: [...accounts.values()].sort(bySpend).slice(0, 200).map(out),
    by_month: [...months.values()].sort((a, b) => a.label.localeCompare(b.label)).map(out),
    by_bank: [...banks.values()].sort(bySpend).map(out),
  };
}

// The lines of a range (one bank account, or every one of the book). Every id comes from this book (workspace AND project).
export async function loadLines(scope, { from, to, bank_account_id: bankId = 0, include_excluded: withExcluded = false }) {
  const params = [scope.workspaceId, scope.projectId, from, to];
  let where = 'l.workspace_id=? AND l.project_id=? AND l.posted_on>=? AND l.posted_on<=?';
  if (Number(bankId)) { where += ' AND l.bank_account_id=?'; params.push(Number(bankId)); }
  if (!withExcluded) where += " AND l.status<>'excluded'";
  const rows = await q(`SELECT l.id, l.bank_account_id, l.posted_on, l.amount_cents, l.payee, l.status, l.match_kind, b.name AS bank_name,
      r.account_id AS rule_account_id, ra.number AS rule_number, ra.name AS rule_name,
      pa.id AS posted_account_id, pa.number AS posted_number, pa.name AS posted_name
    FROM books_bank_lines l
    JOIN books_bank_accounts b ON b.id=l.bank_account_id AND b.workspace_id=l.workspace_id AND b.project_id=l.project_id
    LEFT JOIN books_bank_rules r ON r.id=l.rule_id AND r.project_id=l.project_id
    LEFT JOIN books_accounts ra ON ra.id=r.account_id AND ra.project_id=l.project_id
    LEFT JOIN books_accounts pa ON pa.project_id=l.project_id AND pa.id=(SELECT jl.account_id FROM books_journal_lines jl
      WHERE l.journal_id>0 AND jl.journal_id=l.journal_id AND jl.project_id=l.project_id AND jl.account_id<>b.account_id ORDER BY jl.id LIMIT 1)
    WHERE ${where} ORDER BY l.posted_on, l.id LIMIT ${MAX_LINES + 1}`, params);
  const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
  return {
    truncated: rows.length > MAX_LINES,
    rows: rows.slice(0, MAX_LINES).map((r) => ({
      id: Number(r.id), bank_account_id: Number(r.bank_account_id), bank_name: r.bank_name, posted_on: day(r.posted_on), amount_cents: String(r.amount_cents), payee: r.payee, status: r.status,
      category: (r.status === 'added' || r.status === 'matched') && r.posted_account_id
        ? { id: Number(r.posted_account_id), label: `${r.posted_number} ${r.posted_name}`, source: 'posted' }
        : r.status === 'new' && r.rule_number ? { id: Number(r.rule_account_id), label: `${r.rule_number} ${r.rule_name}`, source: 'suggested' } : null,
    })),
  };
}
