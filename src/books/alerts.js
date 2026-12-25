// src/books/alerts.js — Books › Alerts (Marcos 2026-10-08: "show discrepancies in the Job section versus the Book
// section ... what's going on with the books, any mismatches, so it flags things you can look at and change").
// One list of rows, each { key, check, severity, what, amount_cents, record, href, fix? }. href opens the record's own
// edit screen (a job money line opens with its edit form, ?edit=<id>); fix is a one-click repair offered only where it
// is safe (re-running a posting hook, re-dating an entry, a year typo on a job line). Checks:
//   a  Books vs Jobs: every record src/books/reconcile.js finds differing, with its cause (reconcile is reused, not redone)
//   b  dates outside 2020-01-01 .. today + 30 days (the 2002 deck row) on job lines, expenses, invoices, payments, manual entries
//   c  entries posted on the import day instead of their own date (reconcile.misdatedEntries)
//   d  balances sitting in Uncategorized Costs / Income / Expense
//   e  payments larger than their A/R line or invoice, A/R lines paid but the payment not posted, open A/R over 60 days
//   f  payments in Undeposited Funds over 7 days (only while "Payments go straight to Checking" is off)
//   g  records removed from Books, with the reason given
//   h  jobs Paid / Completed with $0 billed, and sold jobs whose costs exceed the price
//   i  duplicate-looking lines: same job, same amount, dates within 3 days
// Dismiss (migration 174, books_alert_dismissals) hides one alert with a note until its amount changes. Read-only apart
// from dismiss / show again and the one-click fixes, which go through the existing writers (hooks, store.editLine).
import { q, one } from '../db.js';
import { tx, fail, str, activity } from '../crm/store.js';
import * as fstore from '../field/store.js';
import * as reconcile from './reconcile.js';
import * as hooks from './hooks.js';
import * as charts from './charts.js';
import * as deposits from './deposits.js';
import * as exclusions from './exclusions.js';

export const CHECKS = {
  a: 'Books vs Jobs', b: 'Date out of range', c: 'Posted on the wrong date', d: 'Uncategorized balance', e: 'Payments and A/R',
  f: 'Undeposited funds', g: 'Removed from Books', h: 'Job status vs money', i: 'Looks like a duplicate',
};
export const SEVERITIES = ['high', 'medium', 'low'];
export const EARLIEST = '2020-01-01';
const n = (v) => Number(v == null || v === '' ? 0 : v);
const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const addDays = (iso, k) => new Date(Date.parse(`${iso}T12:00:00Z`) + k * 86400000).toISOString().slice(0, 10);
const usd = (c) => `$${(Math.abs(n(c)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const today = () => new Date().toISOString().slice(0, 10);

const LINE = { ar: ['ar', 'ar', 'A/R line'], ar_payment: ['ar', 'ar', 'Payment on A/R line'], cost: ['cost', 'costing', 'Job Costing line'], bill: ['ap', 'ap', 'A/P bill'], bill_payment: ['ap', 'ap', 'Payment of A/P bill'] };
const TABLE_LINE = { field_ar: 'ar', field_costs: 'cost', field_ap: 'bill' };
const hrefs = (pid) => ({
  line: (kind, jobId, id) => (jobId ? `/field/job?project=${pid}&job=${Number(jobId)}&tab=${LINE[kind][1]}&edit=${Number(id)}#edit-line` : null),
  job: (jobId, tab = 'overview') => `/field/job?project=${pid}&job=${Number(jobId)}&tab=${tab}`,
  expense: (id) => `/field/expenses?project=${pid}#expense-${Number(id)}`,
  doc: (id) => `/crm/payments?project=${pid}&tab=invoices&doc=${Number(id)}`,
  entry: (id) => `/books/journal-entry?project=${pid}&id=${Number(id)}`,
  account: (id) => `/books/account?project=${pid}&id=${Number(id)}`,
  deposit: () => `/books/deposit?project=${pid}`,
});

// A year typo on a job line: the same month and day in this year (last year when that is still in the future).
export function yearFix(iso, now = today()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return null;
  const md = iso.slice(5);
  const y = Number(now.slice(0, 4));
  for (const yy of [y, y - 1]) {
    const cand = `${yy}-${md}`;
    const t = new Date(`${cand}T12:00:00Z`);
    if (!Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === cand && cand <= addDays(now, 30) && cand !== iso) return cand;
  }
  return null;
}

async function jobCodes(scope) {
  return new Map((await q('SELECT id, job_code FROM field_jobs WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((r) => [n(r.id), r.job_code]));
}

// Every alert of the book, dismissed ones apart. opts.today pins the clock (tests).
export async function computeAlerts(scope, opts = {}) {
  const now = opts.today || today();
  const late = addDays(now, 30);
  const H = hrefs(scope.projectId);
  const W = [scope.workspaceId, scope.projectId];
  const codes = await jobCodes(scope);
  const code = (id) => (id ? codes.get(n(id)) || `job #${id}` : 'no job');
  const settings = await one('SELECT * FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const out = [];
  const add = (a) => out.push({ severity: 'medium', amount_cents: 0, href: null, fix: null, ...a });
  const live = !!settings?.backfill_from;

  // a, and e "paid but not posted": the record-level differences of Books vs Jobs.
  if (live) {
    const rec = await reconcile.reconcile(scope);
    for (const d of rec.differences) {
      if (d.excluded) continue; // listed under g with its reason
      const [, , word] = d.kind === 'expense' ? [null, null, 'Company expense'] : LINE[d.kind];
      const href = d.kind === 'expense' ? H.expense(d.id) : H.line(d.kind, d.job_id, d.id);
      const repost = d.pre_start ? null : { action: 'repost', label: 'Repost to Books', perm: 'books.close' };
      if (d.kind === 'ar_payment' && d.books_cents === 0 && !d.pre_start) {
        add({ key: `paid-unposted:${d.id}`, check: 'e', severity: 'high', what: `A/R line paid ${usd(d.jobs_cents)} but the payment is not in Books (${d.why})`, amount_cents: d.jobs_cents, record: `${word} #${d.id} on ${code(d.job_id)}`, href, fix: repost, source: { kind: 'ar', id: d.id } });
        continue;
      }
      add({
        key: `diff:${d.kind}:${d.id}`, check: 'a', severity: d.pre_start ? 'low' : 'high',
        what: `Jobs ${usd(d.jobs_cents)}, Books ${usd(d.books_cents)}: ${d.why}${d.pre_start ? '. If the date is a typo, fix it on the line and it posts' : ''}`,
        amount_cents: d.jobs_cents - d.books_cents, record: `${word} #${d.id}${d.kind === 'expense' ? '' : ` on ${code(d.job_id)}`}${d.date ? `, dated ${d.date}` : ''}`, href, fix: repost,
        source: { kind: d.kind === 'ar_payment' ? 'ar' : d.kind, id: d.id },
      });
    }
  }

  // b: dates outside the plausible range.
  const bad = (col) => `(${col} < ? OR ${col} > ?)`;
  const dateChecks = [
    { table: 'field_ar', col: 'invoice_date', amt: 'amount_cents', label: 'Invoice Date' },
    { table: 'field_costs', col: 'cost_date', amt: '(COALESCE(revenue_cents,0)+COALESCE(materials_cents,0)+COALESCE(sub_labor_cents,0)+COALESCE(employee_labor_cents,0))', label: 'Date' },
    { table: 'field_ap', col: 'invoice_date', amt: 'amount_cents', label: 'Invoice Date' },
    { table: 'field_ap', col: 'paid_at', amt: 'paid_cents', label: 'Paid date' },
    { table: 'field_company_expenses', col: 'invoice_date', amt: 'amount_cents', label: 'Invoice Date' },
    { table: 'field_company_expenses', col: 'paid_at', amt: 'paid_cents', label: 'Paid date' },
  ];
  for (const c of dateChecks) {
    const job = c.table === 'field_company_expenses' ? 'NULL' : 'job_id';
    const rows = await q(`SELECT id, ${job} AS job_id, ${c.col} AS on_date, ${c.amt} AS amt FROM ${c.table} WHERE workspace_id=? AND project_id=? AND ${bad(c.col)} ORDER BY id LIMIT 200`, [...W, EARLIEST, late]);
    for (const r of rows) {
      const on = day(r.on_date);
      const line = TABLE_LINE[c.table];
      const word = line ? LINE[line][2] : 'Company expense';
      const to = line && c.col !== 'paid_at' ? yearFix(on, now) : null;
      add({
        key: `date:${c.table}:${r.id}:${c.col}`, check: 'b', severity: 'high',
        what: `${c.label} ${on} is ${on < EARLIEST ? `before ${EARLIEST}` : 'more than 30 days ahead'}: a typo?`,
        amount_cents: n(r.amt), record: `${word} #${r.id}${line ? ` on ${code(r.job_id)}` : ''}`,
        href: line ? H.line(line, r.job_id, r.id) : H.expense(r.id),
        fix: to ? { action: 'fix-year', label: `Change to ${to}`, perm: 'money.edit', from: on, to } : null,
        source: { table: c.table, id: n(r.id), col: c.col, line: line === 'bill' ? 'ap' : line },
      });
    }
  }
  for (const r of await q(`SELECT id, number, issue_date, total_cents FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status IN ('issued','partial','paid') AND ${bad('issue_date')} LIMIT 200`, [...W, EARLIEST, late])) {
    add({ key: `date:crm_documents:${r.id}:issue_date`, check: 'b', severity: 'high', what: `Issue date ${day(r.issue_date)} is out of range: a typo?`, amount_cents: n(r.total_cents), record: `Invoice ${r.number || `#${r.id}`}`, href: H.doc(r.id) });
  }
  for (const r of await q(`SELECT id, document_id, received_on, amount_cents FROM crm_manual_payments WHERE workspace_id=? AND project_id=? AND ${bad('received_on')} LIMIT 200`, [...W, EARLIEST, late])) {
    add({ key: `date:crm_manual_payments:${r.id}:received_on`, check: 'b', severity: 'high', what: `Payment received ${day(r.received_on)} is out of range: a typo?`, amount_cents: n(r.amount_cents), record: `Payment #${r.id}`, href: H.doc(r.document_id) });
  }
  for (const r of await q(`SELECT j.id, j.entry_date, j.source_kind, (SELECT SUM(l.debit_cents) FROM books_journal_lines l WHERE l.journal_id=j.id) AS total FROM books_journal j
      WHERE j.workspace_id=? AND j.project_id=? AND j.source_kind IN ('manual','deposit') AND j.reversal_of_id=0 AND j.locked=0 AND ${bad('j.entry_date')} LIMIT 200`, [...W, EARLIEST, late])) {
    add({ key: `date:books_journal:${r.id}:entry_date`, check: 'b', severity: 'high', what: `Entry dated ${day(r.entry_date)} is out of range: a typo?`, amount_cents: n(r.total), record: `${r.source_kind === 'deposit' ? 'Deposit' : 'Manual entry'} #${r.id}`, href: H.entry(r.id) });
  }

  // c: entries on the import day instead of their own date.
  if (live) {
    for (const m of await reconcile.misdatedEntries(scope)) {
      const total = await one('SELECT SUM(debit_cents) AS t FROM books_journal_lines WHERE journal_id=?', [m.id]);
      add({ key: `misdated:${m.id}`, check: 'c', severity: 'medium', what: `Posted on ${m.have}; its record says ${m.want}`, amount_cents: n(total?.t), record: `Entry #${m.id} (${m.kind} #${m.source_id})`, href: H.entry(m.id), fix: { action: 'redate', label: `Re-date to ${m.want}`, perm: 'books.close' }, source: { kind: m.kind, id: m.source_id } });
    }
  }

  // d: Uncategorized balances.
  if (settings) {
    const WORD = { uncategorized_costs: 'Job Costing posts here until a bill or bank line settles it', uncategorized_income: 'income with no income account picked', uncategorized_expense: 'expenses with no expense account picked' };
    // Uncategorized balances follow the book's accounting basis (cash unless Settings says accrual). Job costs post
    // as both, so they show either way. An accrual-only uncategorized income balance stays off a cash book.
    for (const a of await charts.listAccounts(scope)) {
      if (!WORD[a.detail_type] || n(a.balance_cents) === 0) continue;
      add({ key: `uncat:${a.detail_type}`, check: 'd', severity: a.detail_type === 'uncategorized_costs' ? 'low' : 'medium', what: `${a.number} ${a.name} holds ${usd(a.balance_cents)}: ${WORD[a.detail_type]}`, amount_cents: n(a.balance_cents), record: `${a.number} ${a.name}`, href: H.account(a.id) });
    }
  }

  // e: overpaid lines and invoices, open A/R over 60 days.
  for (const r of await q('SELECT id, job_id, amount_cents, paid_cents FROM field_ar WHERE workspace_id=? AND project_id=? AND amount_cents > 0 AND COALESCE(paid_cents,0) > amount_cents LIMIT 200', W)) {
    add({ key: `overpaid:ar:${r.id}`, check: 'e', severity: 'high', what: `Paid ${usd(r.paid_cents)} on an A/R line of ${usd(r.amount_cents)}`, amount_cents: n(r.paid_cents) - n(r.amount_cents), record: `A/R line #${r.id} on ${code(r.job_id)}`, href: H.line('ar', r.job_id, r.id) });
  }
  for (const r of await q("SELECT id, number, total_cents, paid_cents, credited_cents FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status IN ('issued','partial','paid') AND paid_cents > total_cents - credited_cents LIMIT 200", W)) {
    add({ key: `overpaid:invoice:${r.id}`, check: 'e', severity: 'high', what: `Paid ${usd(r.paid_cents)} on an invoice of ${usd(n(r.total_cents) - n(r.credited_cents))}`, amount_cents: n(r.paid_cents) - (n(r.total_cents) - n(r.credited_cents)), record: `Invoice ${r.number || `#${r.id}`}`, href: H.doc(r.id) });
  }
  const old = addDays(now, -60);
  for (const r of await q('SELECT id, job_id, invoice_date, created_at, amount_cents, paid_cents FROM field_ar WHERE workspace_id=? AND project_id=? AND amount_cents > COALESCE(paid_cents,0) AND COALESCE(invoice_date, DATE(created_at)) < ? AND COALESCE(invoice_date, DATE(created_at)) >= ? ORDER BY id LIMIT 300', [...W, old, EARLIEST])) {
    add({ key: `aged:ar:${r.id}`, check: 'e', severity: 'medium', what: `Open ${usd(n(r.amount_cents) - n(r.paid_cents))} since ${day(r.invoice_date) || day(r.created_at)} (over 60 days)`, amount_cents: n(r.amount_cents) - n(r.paid_cents), record: `A/R line #${r.id} on ${code(r.job_id)}`, href: H.line('ar', r.job_id, r.id) });
  }
  for (const r of await q("SELECT id, number, issue_date, due_date, total_cents, paid_cents, credited_cents FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status IN ('issued','partial') AND total_cents - paid_cents - credited_cents > 0 AND COALESCE(due_date, issue_date) < ? LIMIT 300", [...W, old])) {
    const open = n(r.total_cents) - n(r.paid_cents) - n(r.credited_cents);
    add({ key: `aged:invoice:${r.id}`, check: 'e', severity: 'medium', what: `Open ${usd(open)}, due ${day(r.due_date) || day(r.issue_date)} (over 60 days)`, amount_cents: open, record: `Invoice ${r.number || `#${r.id}`}`, href: H.doc(r.id) });
  }

  // f: undeposited over 7 days.
  if (live && !Number(settings.payments_to_bank)) {
    const week = addDays(now, -7);
    for (const p of await deposits.undeposited(scope)) {
      if (!p.date || p.date >= week) continue;
      add({ key: `undeposited:${p.key}`, check: 'f', severity: 'medium', what: `${usd(p.amount_cents)} received ${p.date} is still in Undeposited Funds`, amount_cents: p.amount_cents, record: `${p.kind === 'payment' ? 'Payment' : 'A/R payment'} #${p.source_id}${p.job_code ? ` on ${p.job_code}` : ''}`, href: H.deposit() });
    }
  }

  // g: removed from Books.
  for (const x of await exclusions.listExclusions(scope)) {
    const total = x.journal_id ? await one('SELECT SUM(debit_cents) AS t FROM books_journal_lines WHERE journal_id=?', [x.journal_id]) : null;
    add({ key: `excluded:${x.source_kind}:${x.source_id}`, check: 'g', severity: 'low', what: `Removed from Books: ${x.reason}`, amount_cents: n(total?.t), record: `${x.source_kind} #${x.source_id}`, href: x.journal_id ? H.entry(x.journal_id) : null });
  }

  // h: job status vs money.
  const profit = await fstore.jobProfit(scope, { archived: true });
  for (const r of profit.rows) {
    if (['Paid', 'Completed'].includes(r.status) && n(r.billed_cents) === 0) add({ key: `nobill:${r.id}`, check: 'h', severity: 'medium', what: `Marked ${r.status} with $0 billed (no A/R line)`, amount_cents: n(r.price_cents), record: `${r.job_code}${r.customer_name ? ` (${r.customer_name})` : ''}`, href: H.job(r.id, 'ar') });
    if (r.sold && r.price_cents != null && n(r.total_cost_cents) > n(r.price_cents)) add({ key: `negative:${r.id}`, check: 'h', severity: 'medium', what: `Costs ${usd(r.total_cost_cents)} exceed the price ${usd(r.price_cents)}`, amount_cents: n(r.total_cost_cents) - n(r.price_cents), record: `${r.job_code}${r.customer_name ? ` (${r.customer_name})` : ''}`, href: H.job(r.id, 'costing') });
  }

  // i: duplicate-looking lines.
  const dups = [
    { table: 'field_ar', line: 'ar', amt: 'amount_cents', on: 'invoice_date' },
    { table: 'field_costs', line: 'cost', amt: '(COALESCE(revenue_cents,0)+COALESCE(materials_cents,0)+COALESCE(sub_labor_cents,0)+COALESCE(employee_labor_cents,0))', on: 'cost_date' },
    { table: 'field_ap', line: 'bill', amt: 'amount_cents', on: 'invoice_date' },
  ];
  for (const t of dups) {
    const A = (c) => c.replace(/(revenue_cents|materials_cents|sub_labor_cents|employee_labor_cents|amount_cents)/g, 'a.$1');
    const B = (c) => c.replace(/(revenue_cents|materials_cents|sub_labor_cents|employee_labor_cents|amount_cents)/g, 'b.$1');
    const rows = await q(`SELECT a.id AS a_id, b.id AS b_id, a.job_id, ${A(t.amt)} AS amt, COALESCE(a.${t.on}, DATE(a.created_at)) AS a_on, COALESCE(b.${t.on}, DATE(b.created_at)) AS b_on
      FROM ${t.table} a JOIN ${t.table} b ON b.job_id=a.job_id AND b.id>a.id AND b.workspace_id=a.workspace_id AND b.project_id=a.project_id AND ${B(t.amt)} = ${A(t.amt)}
        AND ABS(DATEDIFF(COALESCE(a.${t.on}, DATE(a.created_at)), COALESCE(b.${t.on}, DATE(b.created_at)))) <= 3
      WHERE a.workspace_id=? AND a.project_id=? AND ${A(t.amt)} <> 0 ORDER BY a.id LIMIT 200`, W);
    for (const r of rows) {
      const word = LINE[t.line][2];
      add({ key: `dup:${t.table}:${r.a_id}:${r.b_id}`, check: 'i', severity: 'medium', what: `Same amount ${usd(r.amt)} as ${word} #${r.a_id} (${day(r.a_on)}), ${day(r.b_on)}: entered twice?`, amount_cents: n(r.amt), record: `${word} #${r.b_id} on ${code(r.job_id)}`, href: H.line(t.line, r.job_id, r.b_id) });
    }
  }

  // Dismissed: hidden while the amount is the one dismissed.
  const dismissed = new Map((await q('SELECT alert_key, amount_cents, note, created_at FROM books_alert_dismissals WHERE workspace_id=? AND project_id=?', W)).map((r) => [r.alert_key, r]));
  const visible = []; const hidden = [];
  for (const a of out) {
    const d = dismissed.get(a.key);
    if (d && n(d.amount_cents) === n(a.amount_cents)) hidden.push({ ...a, dismissed_note: d.note, dismissed_at: d.created_at });
    else visible.push(a);
  }
  const rank = (a) => SEVERITIES.indexOf(a.severity);
  visible.sort((x, y) => rank(x) - rank(y) || x.check.localeCompare(y.check) || Math.abs(y.amount_cents) - Math.abs(x.amount_cents) || x.key.localeCompare(y.key));
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, visible.filter((a) => a.severity === s).length]));
  const result = { alerts: visible, dismissed: hidden, count: visible.length, counts, by_check: Object.fromEntries(Object.keys(CHECKS).map((k) => [k, visible.filter((a) => a.check === k).length])) };
  remember(scope.projectId, result.count);
  return result;
}

// ---- the badge: last count per project, kept in memory (the layout reads it; Books Home and Alerts refresh it) ----
const seen = new Map();
export function remember(projectId, count) { if (projectId) seen.set(Number(projectId), { count: Number(count) || 0, at: Date.now() }); }
export function cachedCount(projectId) { return projectId ? (seen.get(Number(projectId))?.count || 0) : 0; }
export async function count(scope) { return (await computeAlerts(scope)).count; }

// ---- dismiss / show again ----
export async function dismiss(scope, input) {
  const key = str(input.key, { max: 160, min: 1, label: 'Alert' });
  const note = str(input.note, { max: 255, min: 1, label: 'Note (why this is fine)' });
  const all = await computeAlerts(scope);
  const a = all.alerts.find((x) => x.key === key) || all.dismissed.find((x) => x.key === key);
  if (!a) fail(404, 'That alert is not open any more (fixed, or the record changed). Refresh the page.');
  await tx(async (db) => {
    await db.run(`INSERT INTO books_alert_dismissals (workspace_id, project_id, alert_key, amount_cents, note, user_id) VALUES (?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE amount_cents=VALUES(amount_cents), note=VALUES(note), user_id=VALUES(user_id), created_at=CURRENT_TIMESTAMP(3)`, [scope.workspaceId, scope.projectId, key, a.amount_cents, note, scope.userId ?? null]);
    await activity(db, scope, 'books.alert.dismissed', null, `${key}: ${note}`.slice(0, 255));
  });
  remember(scope.projectId, Math.max(0, cachedCount(scope.projectId) - 1));
  return { key, dismissed: true };
}
export async function undismiss(scope, input) {
  const key = str(input.key, { max: 160, min: 1, label: 'Alert' });
  await tx(async (db) => {
    await db.run('DELETE FROM books_alert_dismissals WHERE workspace_id=? AND project_id=? AND alert_key=?', [scope.workspaceId, scope.projectId, key]);
    await activity(db, scope, 'books.alert.shown', null, key);
  });
  return { key, dismissed: false };
}

// ---- one-click fixes: only an alert that is open now, through the writers that own the record ----
const POST_HOOK = {
  ar: (db, s, id) => hooks.arPosted(db, s, id), cost: (db, s, id) => hooks.costPosted(db, s, id), bill: (db, s, id) => hooks.billEntered(db, s, id),
  bill_payment: (db, s, id) => hooks.billPaid(db, s, id), expense: (db, s, id) => hooks.companyExpense(db, s, id), expense_payment: (db, s, id) => hooks.companyExpense(db, s, id), ar_payment: (db, s, id) => hooks.arPosted(db, s, id),
};
export async function fixOne(scope, input, { requirePerm = async () => {} } = {}) {
  const key = str(input.key, { max: 160, min: 1, label: 'Alert' });
  const all = await computeAlerts(scope);
  const a = all.alerts.find((x) => x.key === key) || all.dismissed.find((x) => x.key === key);
  if (!a) fail(404, 'That alert is not open any more (fixed, or the record changed). Refresh the page.');
  if (!a.fix) fail(409, 'This alert has no one-click fix. Open the record and change it there.');
  await requirePerm(a.fix.perm, a.fix.label);
  if (a.fix.action === 'repost' || a.fix.action === 'redate') {
    const fn = POST_HOOK[a.source.kind];
    if (!fn) fail(409, 'No posting hook for this record');
    await tx((db) => fn(db, scope, a.source.id));
  } else if (a.fix.action === 'fix-year') {
    const { table, id, col, line } = a.source;
    const row = await one(`SELECT job_id, ${col} AS on_date FROM ${table} WHERE id=? AND workspace_id=? AND project_id=?`, [id, scope.workspaceId, scope.projectId]);
    if (!row || day(row.on_date) !== a.fix.from) fail(409, 'The date changed since the alert was shown. Refresh the page.');
    const job = await one('SELECT revision FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [row.job_id, scope.workspaceId, scope.projectId]);
    await fstore.editLine(scope, { line, id, revision: job?.revision, [col]: a.fix.to, said: `Books Alerts: ${col === 'cost_date' ? 'Date' : 'Invoice Date'} ${a.fix.from} → ${a.fix.to} (year typo, fixed from Books › Alerts)` });
  } else fail(400, 'Unknown fix');
  const after = await computeAlerts(scope);
  return { key, fixed: !after.alerts.some((x) => x.key === key), count: after.count };
}
