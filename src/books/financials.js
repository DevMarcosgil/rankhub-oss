// src/books/financials.js — Books PR 3 financial statements (spec docs/superpowers/specs/2026-10-07-books-app-design.md,
// "Routes and screens" report keys pl, pl-compare, pl-by-class|location|job, balance-sheet, cash-flow). Read-only.
// Every figure comes from the journal through reports.sums() or one grouped query of the same shape: accrual reads
// accrual+both lines, cash reads cash+both (spec Decision 3). BigInt cents throughout. The builders (plSections,
// priorRange, compareSections, bsSections, cashFlowFrom, pivot, the *Rows helpers) are pure functions of rows; the
// async wrappers only fetch.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { sums } from './reports.js';
import { natural } from './charts.js';

export const basisOf = (b) => (b === 'cash' ? 'cash' : 'accrual');
const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const abs = (x) => (x < 0n ? -x : x);
const DAY = 86400000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const utc = (d) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d, n) => iso(utc(d) + n * DAY);
const lastOfMonth = (y, m) => iso(Date.UTC(y, m, 0)); // m is 1-based: day 0 of the next month
export function checkRange(from, to) {
  const real = (d) => ISO.test(String(d)) && iso(utc(String(d))) === String(d);
  if (!real(from) || !real(to)) fail(400, 'Dates look like 2026-03-31');
  if (from > to) fail(400, 'The start date is after the end date');
}
const byNumber = (a, b) => (a.number < b.number ? -1 : a.number > b.number ? 1 : String(a.name).localeCompare(String(b.name)));
const sumOf = (xs) => xs.reduce((s, x) => s + x.cents, 0n);

// ---- Profit and Loss ----
export const isCogs = (r) => r.type === 'expense' && String(r.detail_type || '').startsWith('cogs');
export function plSections(rows) {
  const line = (r) => ({ id: r.id, number: r.number, name: r.name, type: r.type, detail_type: r.detail_type, cents: natural(r.type, r.dr, r.cr) });
  const pick = (pred) => rows.filter(pred).map(line).filter((x) => x.cents !== 0n);
  const income = pick((r) => r.type === 'income');
  const cogs = pick(isCogs);
  const expenses = pick((r) => r.type === 'expense' && !isCogs(r));
  const total_income = sumOf(income); const total_cogs = sumOf(cogs); const total_expenses = sumOf(expenses);
  return { income, cogs, expenses, total_income, total_cogs, gross_profit: total_income - total_cogs, total_expenses, net_income: total_income - total_cogs - total_expenses };
}
export function plRows(pl) {
  const out = [];
  const block = (title, xs, totalLabel, total) => {
    out.push({ kind: 'heading', label: title });
    for (const x of xs) out.push({ kind: 'account', label: `${x.number} ${x.name}`, account_id: x.id, cents: x.cents });
    out.push({ kind: 'total', label: totalLabel, cents: total });
  };
  block('Income', pl.income, 'Total Income', pl.total_income);
  block('Cost of Goods Sold', pl.cogs, 'Total Cost of Goods Sold', pl.total_cogs);
  out.push({ kind: 'total', label: 'Gross Profit', cents: pl.gross_profit });
  block('Expenses', pl.expenses, 'Total Expenses', pl.total_expenses);
  out.push({ kind: 'total', label: 'Net Income', cents: pl.net_income });
  return out;
}
export async function profitAndLoss(scope, { from, to, basis = 'accrual' }) {
  checkRange(from, to);
  const b = basisOf(basis);
  return { from, to, basis: b, ...plSections(await sums(scope, { basis: b, from, to })) };
}

// ---- P&L comparison ----
export const COMPARES = ['prior_period', 'prior_year'];
// prior_year: the same dates a year back (Feb 29 -> Feb 28). prior_period: whole calendar months compare with the same
// number of whole months just before; any other range with the same number of days just before.
export function priorRange(from, to, mode = 'prior_period') {
  checkRange(from, to);
  if (mode === 'prior_year') {
    const back = (d) => {
      const y = Number(d.slice(0, 4)) - 1; const m = Number(d.slice(5, 7));
      const day = Math.min(Number(d.slice(8, 10)), Number(lastOfMonth(y, m).slice(8, 10)));
      return `${y}-${d.slice(5, 7)}-${String(day).padStart(2, '0')}`;
    };
    return { from: back(from), to: back(to) };
  }
  const fy = Number(from.slice(0, 4)); const fm = Number(from.slice(5, 7));
  const ty = Number(to.slice(0, 4)); const tm = Number(to.slice(5, 7));
  if (from.slice(8) === '01' && to === lastOfMonth(ty, tm)) {
    const months = (ty - fy) * 12 + (tm - fm) + 1;
    return { from: iso(Date.UTC(fy, fm - 1 - months, 1)), to: iso(Date.UTC(fy, fm - 1, 0)) };
  }
  const days = Math.round((utc(to) - utc(from)) / DAY) + 1;
  const end = addDays(from, -1);
  return { from: addDays(end, -(days - 1)), to: end };
}
// Percent change with one decimal, truncated toward zero; null when the earlier amount is 0 (no base to compare with).
export const pctChange = (now, before) => (before === 0n ? null : Number(((now - before) * 1000n) / abs(before)) / 10);
function mergeLines(xs, ys) {
  const by = new Map();
  for (const x of xs) by.set(x.id, { ...x, cur: x.cents, prev: 0n });
  for (const y of ys) { const m = by.get(y.id); if (m) m.prev = y.cents; else by.set(y.id, { ...y, cur: 0n, prev: y.cents }); }
  return [...by.values()].sort(byNumber);
}
export function compareSections(cur, old) {
  const out = [];
  const row = (kind, label, c, p, extra = {}) => out.push({ kind, label, cur: c, prev: p, change: c - p, pct: pctChange(c, p), ...extra });
  const block = (title, key, totalLabel, totalKey) => {
    out.push({ kind: 'heading', label: title });
    for (const x of mergeLines(cur[key], old[key])) row('account', `${x.number} ${x.name}`, x.cur, x.prev, { account_id: x.id });
    row('total', totalLabel, cur[totalKey], old[totalKey]);
  };
  block('Income', 'income', 'Total Income', 'total_income');
  block('Cost of Goods Sold', 'cogs', 'Total Cost of Goods Sold', 'total_cogs');
  row('total', 'Gross Profit', cur.gross_profit, old.gross_profit);
  block('Expenses', 'expenses', 'Total Expenses', 'total_expenses');
  row('total', 'Net Income', cur.net_income, old.net_income);
  return out;
}
export async function plCompare(scope, { from, to, basis = 'accrual', compare = 'prior_period' }) {
  const mode = COMPARES.includes(compare) ? compare : 'prior_period';
  const prior = priorRange(from, to, mode);
  const cur = await profitAndLoss(scope, { from, to, basis });
  const old = await profitAndLoss(scope, { ...prior, basis });
  return { from, to, basis: cur.basis, compare: mode, prior, rows: compareSections(cur, old) };
}

// ---- Balance Sheet ----
export function fiscalYearStart(asOf, startMonth = 1) {
  const sm = Math.min(12, Math.max(1, Number(startMonth) || 1));
  const y = Number(asOf.slice(0, 4)); const m = Number(asOf.slice(5, 7));
  return `${m >= sm ? y : y - 1}-${String(sm).padStart(2, '0')}-01`;
}
const netIncomeOf = (rows) => rows.reduce((s, r) => (r.type === 'income' ? s + (r.cr - r.dr) : r.type === 'expense' ? s - (r.dr - r.cr) : s), 0n);
export const BS_GROUPS = { asset: ['Bank accounts', 'Accounts receivable', 'Other current assets', 'Fixed assets'], liability: ['Current liabilities', 'Long-term liabilities'], equity: ['Equity'] };
export function bsGroup(r) {
  const d = String(r.detail_type || '');
  if (r.type === 'asset') {
    if (r.is_bank) return 'Bank accounts';
    if (d === 'accounts_receivable') return 'Accounts receivable';
    if (d.startsWith('fixed_asset') || d === 'accumulated_depreciation') return 'Fixed assets';
    return 'Other current assets';
  }
  if (r.type === 'liability') return d === 'long_term_debt' ? 'Long-term liabilities' : 'Current liabilities';
  return 'Equity';
}
// all = per-account sums through asOf; prior = through the day before the fiscal year started. Equity = the equity
// accounts + retained earnings (net income of earlier years) + this fiscal year's net income; no closing entry is posted.
export function bsSections(all, prior) {
  const line = (r) => ({ id: r.id, number: r.number, name: r.name, type: r.type, group: bsGroup(r), cents: natural(r.type, r.dr, r.cr) });
  const of = (type) => all.filter((r) => r.type === type).map(line).filter((x) => x.cents !== 0n);
  const assets = of('asset'); const liabilities = of('liability'); const equity = of('equity');
  const retained = netIncomeOf(prior);
  const net_income = netIncomeOf(all) - retained;
  const total_assets = sumOf(assets); const total_liabilities = sumOf(liabilities);
  const total_equity = sumOf(equity) + retained + net_income;
  return { assets, liabilities, equity, retained_earnings: retained, net_income, total_assets, total_liabilities, total_equity, total_liabilities_and_equity: total_liabilities + total_equity, balanced: total_assets === total_liabilities + total_equity };
}
export async function balanceSheet(scope, { asOf, basis = 'accrual' }) {
  checkRange(asOf, asOf);
  const b = basisOf(basis);
  const cfg = await one('SELECT fiscal_year_start FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const fy = fiscalYearStart(asOf, cfg?.fiscal_year_start);
  const all = await sums(scope, { basis: b, to: asOf });
  const prior = await sums(scope, { basis: b, to: addDays(fy, -1) });
  return { as_of: asOf, basis: b, fiscal_year_start: fy, ...bsSections(all, prior) };
}
export function bsRows(bs) {
  const out = [];
  const side = (title, type, xs, totalLabel, total, extra = []) => {
    out.push({ kind: 'heading', label: title });
    for (const g of BS_GROUPS[type]) {
      const mine = xs.filter((x) => x.group === g);
      if (!mine.length) continue;
      if (g !== title) out.push({ kind: 'subheading', label: g });
      for (const x of mine) out.push({ kind: 'account', label: `${x.number} ${x.name}`, account_id: x.id, cents: x.cents });
      if (g !== title) out.push({ kind: 'subtotal', label: `Total ${g}`, cents: sumOf(mine) });
    }
    for (const e of extra) out.push(e);
    out.push({ kind: 'total', label: totalLabel, cents: total });
  };
  side('Assets', 'asset', bs.assets, 'Total Assets', bs.total_assets);
  side('Liabilities', 'liability', bs.liabilities, 'Total Liabilities', bs.total_liabilities);
  side('Equity', 'equity', bs.equity, 'Total Equity', bs.total_equity, [
    { kind: 'account', label: 'Retained Earnings (prior years)', cents: bs.retained_earnings },
    { kind: 'account', label: 'Net Income (this fiscal year)', cents: bs.net_income },
  ]);
  out.push({ kind: 'total', label: 'Total Liabilities and Equity', cents: bs.total_liabilities_and_equity });
  return out;
}
// ---- Cash Flow (indirect method) ----
// Cash = asset accounts flagged is_bank (Checking, Savings): the Home "Cash" tile's rule (reports.js:94). Every other
// balance-sheet account's movement in the period is an adjustment of (credits - debits): since each basis balances,
// net income + the adjustments = the change in cash exactly. Undeposited Funds, A/R, A/P, credit cards, sales tax and
// Accumulated Depreciation are operating; fixed assets investing; long-term debt and equity financing.
export const isCash = (r) => r.type === 'asset' && !!r.is_bank;
export function cfActivity(r) {
  const d = String(r.detail_type || '');
  if (r.type === 'asset' && d.startsWith('fixed_asset')) return 'investing';
  if (r.type === 'equity' || (r.type === 'liability' && d === 'long_term_debt')) return 'financing';
  return 'operating';
}
export function cashFlowFrom(rows) {
  const net_income = netIncomeOf(rows);
  const acts = { operating: [], investing: [], financing: [] };
  let cash_change = 0n;
  for (const r of rows) {
    if (r.type === 'income' || r.type === 'expense') continue;
    if (isCash(r)) { cash_change += r.dr - r.cr; continue; }
    const cents = r.cr - r.dr;
    if (cents !== 0n) acts[cfActivity(r)].push({ id: r.id, number: r.number, name: r.name, cents });
  }
  const operating_total = net_income + sumOf(acts.operating);
  const investing_total = sumOf(acts.investing);
  const financing_total = sumOf(acts.financing);
  const net_change = operating_total + investing_total + financing_total;
  return { net_income, ...acts, operating_total, investing_total, financing_total, net_change, cash_change, ties: net_change === cash_change };
}
export async function cashFlow(scope, { from, to, basis = 'accrual' }) {
  checkRange(from, to);
  const b = basisOf(basis);
  const cf = cashFlowFrom(await sums(scope, { basis: b, from, to }));
  const before = await sums(scope, { basis: b, to: addDays(from, -1) });
  const opening_cash = before.filter(isCash).reduce((s, r) => s + (r.dr - r.cr), 0n);
  return { from, to, basis: b, ...cf, opening_cash, closing_cash: opening_cash + cf.cash_change };
}
export function cfRows(cf) {
  const out = [{ kind: 'heading', label: 'Operating activities' }, { kind: 'account', label: 'Net Income', cents: cf.net_income }];
  const items = (xs) => { for (const x of xs) out.push({ kind: 'account', label: `${x.number} ${x.name}`, account_id: x.id, cents: x.cents }); };
  items(cf.operating);
  out.push({ kind: 'total', label: 'Net cash from operating activities', cents: cf.operating_total });
  for (const [key, title] of [['investing', 'Investing activities'], ['financing', 'Financing activities']]) {
    out.push({ kind: 'heading', label: title });
    items(cf[key]);
    out.push({ kind: 'total', label: `Net cash from ${key} activities`, cents: cf[`${key}_total`] });
  }
  out.push({ kind: 'total', label: 'Net change in cash', cents: cf.net_change });
  if ('opening_cash' in cf) {
    out.push({ kind: 'account', label: 'Cash at beginning of period', cents: cf.opening_cash });
    out.push({ kind: 'account', label: 'Cash at end of period', cents: cf.closing_cash });
  }
  return out;
}

// ---- P&L by class (book), location, job ----
// Location = the line's location_id, else its job's (field_jobs.location_id, migration 109). Key '0' = none.
export const DIMS = ['class', 'location', 'job'];
const DIM_SQL = { job: 'COALESCE(l.job_id, 0)', location: 'COALESCE(l.location_id, fj.location_id, 0)' };
export const MAX_COLUMNS = 40;
export async function dimSums(scope, { from, to, basis = 'accrual', dim }) {
  const expr = DIM_SQL[dim] || fail(400, 'Group the P&L by class, location or job');
  const rows = await q(`SELECT a.id, a.number, a.name, a.type, a.detail_type, ${expr} AS k, COALESCE(SUM(l.debit_cents),0) AS dr, COALESCE(SUM(l.credit_cents),0) AS cr
    FROM books_journal_lines l JOIN books_journal bj ON bj.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    LEFT JOIN field_jobs fj ON fj.id=l.job_id AND fj.workspace_id=l.workspace_id
    WHERE l.basis IN (?, 'both') AND l.workspace_id=? AND l.project_id=? AND a.type IN ('income','expense') AND bj.entry_date >= ? AND bj.entry_date <= ?
    GROUP BY a.id, a.number, a.name, a.type, a.detail_type, k ORDER BY a.number`, [basisOf(basis), scope.workspaceId, scope.projectId, from, to]);
  return rows.map((r) => ({ id: Number(r.id), number: r.number, name: r.name, type: r.type, detail_type: r.detail_type, k: String(Number(r.k)), dr: big(r.dr), cr: big(r.cr) }));
}
// rows: per account (r.key, else r.id) per column key r.k. Columns are ordered by label with '0' (none) and 'other'
// last; past MAX_COLUMNS the least active columns fold into "Other" so the page stays readable.
export function pivot(rows, labels) {
  const activity = new Map();
  for (const r of rows) activity.set(r.k, (activity.get(r.k) || 0n) + abs(r.dr - r.cr));
  let keys = [...activity.keys()];
  const fold = new Set();
  if (keys.length > MAX_COLUMNS) {
    const keep = [...keys].sort((a, b) => { const x = activity.get(a); const y = activity.get(b); return y > x ? 1 : y < x ? -1 : 0; }).slice(0, MAX_COLUMNS - 1);
    for (const k of keys) if (!keep.includes(k)) fold.add(k);
    keys = [...keep, 'other'];
  }
  const label = (k) => (k === 'other' ? 'Other' : labels.get(k) || `#${k}`);
  const last = (k) => (k === '0' || k === 'other' ? 1 : 0);
  keys.sort((a, b) => last(a) - last(b) || label(a).localeCompare(label(b)));
  const accounts = new Map();
  for (const r of rows) {
    const k = fold.has(r.k) ? 'other' : r.k;
    const id = r.key ?? r.id;
    if (!accounts.has(id)) accounts.set(id, { id: r.id, number: r.number, name: r.name, type: r.type, detail_type: r.detail_type, section: r.type === 'income' ? 'income' : isCogs(r) ? 'cogs' : 'expenses', by: new Map(), total: 0n });
    const a = accounts.get(id); const c = natural(r.type, r.dr, r.cr);
    a.by.set(k, (a.by.get(k) || 0n) + c); a.total += c;
  }
  const net = new Map(); let net_total = 0n;
  for (const a of accounts.values()) {
    const sign = a.section === 'income' ? 1n : -1n;
    for (const [k, c] of a.by) net.set(k, (net.get(k) || 0n) + sign * c);
    net_total += sign * a.total;
  }
  return { columns: keys.map((k) => ({ key: k, label: label(k) })), accounts: [...accounts.values()].sort(byNumber), net, net_total };
}
export function pivotRows(pv) {
  const keys = pv.columns.map((c) => c.key);
  const out = [];
  const block = (title, sec, totalLabel) => {
    out.push({ kind: 'heading', label: title });
    const by = new Map(keys.map((k) => [k, 0n])); let total = 0n;
    for (const a of pv.accounts) {
      if (a.section !== sec) continue;
      out.push({ kind: 'account', label: `${a.number} ${a.name}`, by: a.by, total: a.total });
      for (const k of keys) by.set(k, by.get(k) + (a.by.get(k) || 0n));
      total += a.total;
    }
    out.push({ kind: 'total', label: totalLabel, by, total });
    return { by, total };
  };
  const inc = block('Income', 'income', 'Total Income');
  const cogs = block('Cost of Goods Sold', 'cogs', 'Total Cost of Goods Sold');
  out.push({ kind: 'total', label: 'Gross Profit', by: new Map(keys.map((k) => [k, inc.by.get(k) - cogs.by.get(k)])), total: inc.total - cogs.total });
  block('Expenses', 'expenses', 'Total Expenses');
  out.push({ kind: 'total', label: 'Net Income', by: pv.net, total: pv.net_total });
  return out;
}
export async function plBy(scope, { from, to, basis = 'accrual', dim, books = [] }) {
  checkRange(from, to);
  const b = basisOf(basis);
  if (!DIMS.includes(dim)) fail(400, 'Group the P&L by class, location or job');
  if (dim === 'class') {
    const rows = []; const labels = new Map();
    for (const bk of books) {
      labels.set(String(bk.id), bk.name);
      for (const r of await sums({ workspaceId: scope.workspaceId, projectId: Number(bk.id) }, { basis: b, from, to })) {
        if (r.type === 'income' || r.type === 'expense') rows.push({ ...r, k: String(bk.id), key: `${r.type}|${r.number}|${r.name}` });
      }
    }
    return { from, to, basis: b, dim, ...pivot(rows, labels) };
  }
  const rows = await dimSums(scope, { from, to, basis: b, dim });
  const labels = new Map([['0', dim === 'job' ? 'No job' : 'No location']]);
  const ids = [...new Set(rows.map((r) => Number(r.k)).filter((k) => k > 0))];
  if (ids.length) {
    const marks = ids.map(() => '?').join(',');
    const named = dim === 'job'
      ? await q(`SELECT id, job_code AS name FROM field_jobs WHERE workspace_id=? AND project_id=? AND id IN (${marks})`, [scope.workspaceId, scope.projectId, ...ids])
      : await q(`SELECT id, name FROM workspace_locations WHERE workspace_id=? AND id IN (${marks})`, [scope.workspaceId, ...ids]);
    for (const n of named) labels.set(String(Number(n.id)), n.name);
  }
  return { from, to, basis: b, dim, ...pivot(rows, labels) };
}
