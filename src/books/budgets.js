// src/books/budgets.js — Books PR 7a: budgets (spec "Data model" 176_books_planning books_budgets; "Routes and screens"
// /books/budgets/:year "Budget grid account × month (paste, copy last year)"; report key budget-vs-actual, Task 3).
//   A budget row = one income or expense account, one fiscal year, one job (0 = the whole book) and one location (0 =
//   every location), twelve signed amounts in cents. m01 is the first month of the fiscal year: fiscal year N starts in
//   month books_settings.fiscal_year_start of calendar year N (the rule of financials.fiscalYearStart). A row of twelve
//   zeros and no note is deleted, so "has a budget" means a non-empty row.
//   Actuals come from the journal (accrual+both or cash+both lines, spec Decision 3) in the account's natural sign.
//   Transactions: txRetry (the upsert locks an existing row; MariaDB 11.8 innodb_snapshot_isolation, ER_CHECKREAD 1020).
//   Audit: crm_activity books.budget.saved / pasted / copied.
import { q, one } from '../db.js';
import { txRetry, fail, str, idOf, activity } from '../crm/store.js';
import { natural, accountingBasis } from './charts.js';
import { basisOf, checkRange, isCogs } from './financials.js';

export const COLS = Array.from({ length: 12 }, (_, i) => `m${String(i + 1).padStart(2, '0')}_cents`);
export const SOURCES = ['budget', 'actuals'];
const MAX = 100000000000n; // $1 billion a month, as src/books/ledger.js MAX
const W = (s) => [s.workspaceId, s.projectId];
const reader = { get: one, all: q, run: q };
const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const pad = (n) => String(n).padStart(2, '0');
const todayUtc = () => new Date().toISOString().slice(0, 10);
const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);

export const lastDay = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);
export const startMonthOf = (cfg) => Math.min(12, Math.max(1, Number(cfg?.fiscal_year_start) || 1));
export function fiscalMonths(fy, start = 1) {
  return Array.from({ length: 12 }, (_, i) => { const m = start - 1 + i; return `${fy + Math.floor(m / 12)}-${pad((m % 12) + 1)}`; });
}
export function slotOf(ym, start = 1) {
  const y = Number(ym.slice(0, 4)); const m = Number(ym.slice(5, 7));
  return m >= start ? { fy: y, idx: m - start } : { fy: y - 1, idx: m + 12 - start };
}
export const fiscalYearOf = (day, start = 1) => slotOf(String(day).slice(0, 7), start).fy;
export function monthsBetween(from, to) {
  const out = []; let y = Number(from.slice(0, 4)); let m = Number(from.slice(5, 7));
  const end = to.slice(0, 7);
  for (;;) {
    const ym = `${y}-${pad(m)}`;
    out.push(ym);
    if (ym >= end || out.length >= 600) return out;
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
}
export function yearIn(v) {
  const s = String(last(v) ?? '').trim();
  if (!/^\d{4}$/.test(s) || Number(s) < 2000 || Number(s) > 2100) fail(400, 'Fiscal year looks like 2026');
  return Number(s);
}
// Dollars typed or pasted ("$1,250.50", "-300", blank = 0) -> BigInt cents, signed.
export function signedCentsIn(v, label = 'Amount') {
  const s = String(last(v) ?? '').replace(/[$,\s]/g, '');
  if (s === '') return 0n;
  const m = s.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) fail(400, `${label} must be a dollar amount like 1250.00 or -300`);
  const c = BigInt(m[2]) * 100n + BigInt(`${m[3] || ''}00`.slice(0, 2));
  if (c > MAX) fail(400, `${label} is too large`);
  return m[1] ? -c : c;
}
// The job and location of a grid (0 = the whole book). A job must be this book's and not in the trash.
export async function dimsIn(db, scope, input = {}) {
  const raw = (k) => String(last(input[k]) ?? '').trim();
  let job = 0; let loc = 0;
  if (raw('job_id') !== '' && raw('job_id') !== '0') {
    job = idOf(raw('job_id'), 'Job');
    if (!(await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [job, ...W(scope)]))) fail(404, 'Job not found');
  }
  if (raw('location_id') !== '' && raw('location_id') !== '0') {
    loc = idOf(raw('location_id'), 'Location');
    if (!(await db.get('SELECT id FROM workspace_locations WHERE id=? AND workspace_id=?', [loc, scope.workspaceId]))) fail(404, 'Location not found');
  }
  return { job_id: job, location_id: loc };
}
export async function bookOf(db, scope) {
  const cfg = await db.get('SELECT * FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (!cfg) fail(409, 'Set up Books for this project first (Books › Settings)');
  return { cfg, start: startMonthOf(cfg) };
}
// Income and expense accounts a budget is typed for: the active ones, plus any inactive one that already has a row.
export async function planAccounts(db, scope, fy, d) {
  return db.all(`SELECT a.id, a.number, a.name, a.type, a.detail_type, a.active FROM books_accounts a
    WHERE a.workspace_id=? AND a.project_id=? AND a.type IN ('income','expense')
      AND (a.active=1 OR EXISTS (SELECT 1 FROM books_budgets b WHERE b.project_id=a.project_id AND b.account_id=a.id AND b.fiscal_year=? AND b.job_id=? AND b.location_id=?))
    ORDER BY a.number`, [...W(scope), fy, d.job_id, d.location_id]);
}
const rowsOf = (db, scope, fy, d) => db.all('SELECT * FROM books_budgets WHERE workspace_id=? AND project_id=? AND fiscal_year=? AND job_id=? AND location_id=?', [...W(scope), fy, d.job_id, d.location_id]);
const monthsOfRow = (r) => COLS.map((c) => big(r?.[c]));
const sectionOf = (a) => (a.type === 'income' ? 'income' : isCogs(a) ? 'cogs' : 'expense');

export async function readGrid(scope, input = {}) {
  const { start } = await bookOf(reader, scope);
  const fy = String(last(input.year) ?? '').trim() === '' ? fiscalYearOf(input.today || todayUtc(), start) : yearIn(input.year);
  const d = await dimsIn(reader, scope, input);
  const [accts, rows] = await Promise.all([planAccounts(reader, scope, fy, d), rowsOf(reader, scope, fy, d)]);
  const by = new Map(rows.map((r) => [Number(r.account_id), r]));
  const lines = accts.map((a) => {
    const r = by.get(Number(a.id)); const months = monthsOfRow(r);
    return { account_id: Number(a.id), number: a.number, name: a.name, type: a.type, section: sectionOf(a), active: !!Number(a.active), months, total: months.reduce((s, x) => s + x, 0n), note: r ? r.note : '' };
  });
  const col = (type) => COLS.map((_, i) => lines.filter((l) => l.type === type).reduce((s, l) => s + l.months[i], 0n));
  const income = col('income'); const expense = col('expense');
  return { fiscal_year: fy, start_month: start, months: fiscalMonths(fy, start), dims: d, lines, has_budget: rows.length > 0, totals: { income, expense, net: income.map((x, i) => x - expense[i]) } };
}

// One account's row: twelve zeros and no note delete it; anything else is upserted.
async function writeRow(db, scope, fy, accountId, d, months, note) {
  if (months.every((x) => x === 0n) && !note) {
    const r = await db.run('DELETE FROM books_budgets WHERE workspace_id=? AND project_id=? AND fiscal_year=? AND account_id=? AND job_id=? AND location_id=?', [...W(scope), fy, accountId, d.job_id, d.location_id]);
    return r.affectedRows ? 'cleared' : 'none';
  }
  await db.run(`INSERT INTO books_budgets (workspace_id, project_id, fiscal_year, account_id, job_id, location_id, ${COLS.join(', ')}, note, created_by, updated_by)
    VALUES (?,?,?,?,?,?,${COLS.map(() => '?').join(',')},?,?,?)
    ON DUPLICATE KEY UPDATE ${COLS.map((c) => `${c}=VALUES(${c})`).join(', ')}, note=VALUES(note), updated_by=VALUES(updated_by)`,
  [...W(scope), fy, accountId, d.job_id, d.location_id, ...months.map(String), note, scope.userId ?? null, scope.userId ?? null]);
  return 'saved';
}
// The grid form: m_<accountId>_<1..12> and note_<accountId>. An account whose fields are not on the form is kept as is;
// an account on the form gets exactly the twelve values sent (blank = 0).
export async function saveGrid(scope, input) {
  const fy = yearIn(input.year);
  return txRetry(async (db) => {
    const { start } = await bookOf(db, scope);
    const d = await dimsIn(db, scope, input);
    const months = fiscalMonths(fy, start);
    const out = { fiscal_year: fy, saved: 0, cleared: 0 };
    for (const a of await planAccounts(db, scope, fy, d)) {
      const keys = COLS.map((_, i) => `m_${a.id}_${i + 1}`);
      if (!keys.some((k) => input[k] !== undefined) && input[`note_${a.id}`] === undefined) continue;
      const vals = keys.map((k, i) => signedCentsIn(input[k], `${a.number} ${a.name}, ${months[i]}`));
      const what = await writeRow(db, scope, fy, Number(a.id), d, vals, str(last(input[`note_${a.id}`]), { max: 255, label: `${a.number} note` }));
      if (what === 'saved') out.saved++; else if (what === 'cleared') out.cleared++;
    }
    await activity(db, scope, 'books.budget.saved', null, `fiscal ${fy}${d.job_id ? ` job #${d.job_id}` : ''}: ${out.saved} saved, ${out.cleared} cleared`);
    return out;
  });
}

// Rows copied from a spreadsheet: tab-separated, the account number first (a name column after it is allowed), then
// twelve amounts in fiscal-month order. A first line that does not start with a number is a header and is skipped.
export function parsePaste(text, accounts) {
  const byNumber = new Map(accounts.map((a) => [String(a.number), a]));
  const lines = String(last(text) ?? '').split(/\r?\n/);
  if (lines.length > 500) fail(400, 'Paste at most 500 rows');
  const out = []; const seen = new Set(); let first = true;
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    const n = i + 1;
    const cells = line.split('\t').map((c) => c.trim());
    const num = (cells[0].match(/^(\d{1,8})(?:\s|$)/) || [])[1];
    if (!num) {
      if (first) { first = false; return; }
      fail(400, `Line ${n}: start the row with the account number`);
    }
    first = false;
    const a = byNumber.get(num) || fail(400, `Line ${n}: ${num} is not an income or expense account of this book`);
    if (seen.has(num)) fail(400, `Line ${n}: account ${num} is pasted twice`);
    seen.add(num);
    let vals = cells.slice(1);
    // The account name column comes off before trailing blanks do, so a blank December after a name still counts as 0.
    if (vals.length >= 13 && !/^-?[\d$,.]*$/.test(vals[0])) vals = vals.slice(1);
    while (vals.length > 12 && vals[vals.length - 1] === '') vals.pop();
    if (vals.length !== 12) fail(400, `Line ${n}: 12 monthly amounts after the account, found ${vals.length}`);
    out.push({ account: a, months: vals.map((v, k) => signedCentsIn(v, `Line ${n}, month ${k + 1}`)) });
  });
  if (!out.length) fail(400, 'Nothing to paste: copy the rows from a spreadsheet, account number first');
  return out;
}
export async function pasteGrid(scope, input) {
  const fy = yearIn(input.year);
  return txRetry(async (db) => {
    await bookOf(db, scope);
    const d = await dimsIn(db, scope, input);
    const rows = parsePaste(input.paste, await planAccounts(db, scope, fy, d));
    const notes = new Map((await rowsOf(db, scope, fy, d)).map((r) => [Number(r.account_id), r.note]));
    for (const r of rows) await writeRow(db, scope, fy, Number(r.account.id), d, r.months, notes.get(Number(r.account.id)) || '');
    await activity(db, scope, 'books.budget.pasted', null, `fiscal ${fy}${d.job_id ? ` job #${d.job_id}` : ''}: ${rows.length} accounts pasted`);
    return { fiscal_year: fy, pasted: rows.length };
  });
}

// Per account, per calendar month: the journal's net in the account's natural sign (income credit-positive, expense
// debit-positive). job_id / location_id 0 = every line of the book (spec: 0 = the whole book).
export async function actualsByMonth(db, scope, { from, to, basis = 'accrual', job_id = 0, location_id = 0 }) {
  checkRange(from, to);
  const args = [basisOf(basis), ...W(scope), from, to];
  let dim = '';
  if (Number(job_id)) { dim += ' AND l.job_id = ?'; args.push(Number(job_id)); }
  if (Number(location_id)) { dim += ' AND COALESCE(l.location_id, fj.location_id, 0) = ?'; args.push(Number(location_id)); }
  const rows = await db.all(`SELECT a.id, a.type, DATE_FORMAT(bj.entry_date, '%Y-%m') AS ym, COALESCE(SUM(l.debit_cents),0) AS dr, COALESCE(SUM(l.credit_cents),0) AS cr
    FROM books_journal_lines l JOIN books_journal bj ON bj.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    LEFT JOIN field_jobs fj ON fj.id=l.job_id AND fj.workspace_id=l.workspace_id
    WHERE l.basis IN (?, 'both') AND l.workspace_id=? AND l.project_id=? AND a.type IN ('income','expense') AND bj.entry_date >= ? AND bj.entry_date <= ?${dim}
    GROUP BY a.id, a.type, ym`, args);
  const out = new Map();
  for (const r of rows) {
    const m = out.get(Number(r.id)) || new Map();
    m.set(r.ym, natural(r.type, r.dr, r.cr));
    out.set(Number(r.id), m);
  }
  return out;
}

// Fills this year's grid from last year's budget (default) or last year's actuals on the book's accounting basis. An
// account that already has a row this year is kept, never overwritten.
export async function copyLastYear(scope, input) {
  const fy = yearIn(input.year);
  const src = String(last(input.source) ?? '').trim() || 'budget';
  if (!SOURCES.includes(src)) fail(400, "Copy from last year's budget or last year's actuals");
  const basis = src === 'actuals' ? await accountingBasis(scope) : null;
  return txRetry(async (db) => {
    const { start } = await bookOf(db, scope);
    const d = await dimsIn(db, scope, input);
    const have = new Set((await rowsOf(db, scope, fy, d)).map((r) => Number(r.account_id)));
    let from;
    if (src === 'budget') {
      from = new Map((await rowsOf(db, scope, fy - 1, d)).map((r) => [Number(r.account_id), { months: monthsOfRow(r), note: r.note }]));
    } else {
      const ms = fiscalMonths(fy - 1, start);
      const act = await actualsByMonth(db, scope, { from: `${ms[0]}-01`, to: lastDay(ms[11]), basis, ...d });
      from = new Map([...act].map(([id, byMonth]) => [id, { months: ms.map((m) => byMonth.get(m) || 0n), note: '' }]));
    }
    const out = { fiscal_year: fy, source: src, copied: 0, kept: 0 };
    for (const a of await planAccounts(db, scope, fy, d)) {
      const s = from.get(Number(a.id));
      if (!s || s.months.every((x) => x === 0n)) continue;
      if (have.has(Number(a.id))) { out.kept++; continue; }
      await writeRow(db, scope, fy, Number(a.id), d, s.months, s.note);
      out.copied++;
    }
    if (!out.copied && !out.kept) fail(409, src === 'budget' ? `There is no budget for ${fy - 1} to copy` : `The ledger has no income or expense in fiscal ${fy - 1}`);
    await activity(db, scope, 'books.budget.copied', null, `fiscal ${fy} from ${fy - 1} ${src}: ${out.copied} copied, ${out.kept} kept`);
    return out;
  });
}

// ---- Budget vs Actual (report key budget-vs-actual, the management pack) ----
// % of budget: actual / budget, one decimal, truncated toward zero (as financials.pctChange); null without a budget.
export const pctOf = (actual, budget) => (budget === 0n ? null : Number((actual * 1000n) / budget) / 10);
// The fiscal year to the end of the current month.
export async function defaultRange(scope, t = todayUtc()) {
  const { start } = await bookOf(reader, scope);
  return { from: `${fiscalMonths(fiscalYearOf(t, start), start)[0]}-01`, to: lastDay(t.slice(0, 7)) };
}
// Budget = every whole month the range touches (budgets are monthly); actual = the journal for the exact range.
export async function budgetVsActual(scope, input) {
  const from = String(input.from); const to = String(input.to);
  checkRange(from, to);
  const basis = basisOf(input.basis);
  const { start } = await bookOf(reader, scope);
  const d = await dimsIn(reader, scope, input);
  const months = monthsBetween(from, to);
  if (months.length > 36) fail(400, 'Budget vs Actual covers at most 36 months');
  const budget = new Map();
  const slots = months.map((m) => slotOf(m, start));
  for (const fy of [...new Set(slots.map((x) => x.fy))]) {
    const idxs = slots.filter((x) => x.fy === fy).map((x) => x.idx);
    for (const r of await rowsOf(reader, scope, fy, d)) {
      const v = monthsOfRow(r); const id = Number(r.account_id);
      budget.set(id, (budget.get(id) || 0n) + idxs.reduce((s, i) => s + v[i], 0n));
    }
  }
  const act = await actualsByMonth(reader, scope, { from, to, basis, ...d });
  const actual = new Map([...act].map(([id, m]) => [id, [...m.values()].reduce((s, x) => s + x, 0n)]));
  const ids = [...new Set([...budget.keys(), ...actual.keys()])];
  const accts = ids.length ? await q(`SELECT id, number, name, type, detail_type FROM books_accounts WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')}) ORDER BY number`, [...W(scope), ...ids]) : [];
  const lines = accts.map((a) => {
    const b = budget.get(Number(a.id)) || 0n; const x = actual.get(Number(a.id)) || 0n;
    return { account_id: Number(a.id), number: a.number, name: a.name, type: a.type, section: sectionOf(a), budget: b, actual: x, diff: x - b, pct: pctOf(x, b) };
  }).filter((l) => l.budget !== 0n || l.actual !== 0n);
  const tot = (b, x) => ({ budget: b, actual: x, diff: x - b, pct: pctOf(x, b) });
  const of = (sec) => { const ls = lines.filter((l) => l.section === sec); return tot(ls.reduce((s, l) => s + l.budget, 0n), ls.reduce((s, l) => s + l.actual, 0n)); };
  const income = of('income'); const cogs = of('cogs'); const expense = of('expense');
  const gross = tot(income.budget - cogs.budget, income.actual - cogs.actual);
  const net = tot(gross.budget - expense.budget, gross.actual - expense.actual);
  return {
    from, to, basis, dims: d, months, budget_months: months.length === 1 ? months[0] : `${months[0]} to ${months[months.length - 1]}`,
    has_budget: [...budget.values()].some((v) => v !== 0n), lines, totals: { income, cogs, gross, expense, net },
  };
}
export function bvaRows(r) {
  const out = [];
  const row = (kind, label, x, accountId = null) => out.push({ kind, label, account_id: accountId, budget: x.budget, actual: x.actual, diff: x.diff, pct: x.pct });
  const block = (title, sec, total) => {
    out.push({ kind: 'heading', label: title });
    for (const l of r.lines.filter((x) => x.section === sec)) row('account', `${l.number} ${l.name}`, l, l.account_id);
    row('total', `Total ${title}`, total);
  };
  block('Income', 'income', r.totals.income);
  block('Cost of Goods Sold', 'cogs', r.totals.cogs);
  row('total', 'Gross Profit', r.totals.gross);
  block('Expenses', 'expense', r.totals.expense);
  row('total', 'Net Income', r.totals.net);
  return out;
}
