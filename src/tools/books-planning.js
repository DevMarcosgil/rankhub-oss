// src/tools/books-planning.js — Books PR 7a pages (spec "Routes and screens" /books/budgets/:year, /books/forecast,
// /books/recurring): the budget grid (this task), recurring entries (Task 5) and the cash forecast (Task 7). Budget vs
// Actual is a report page in src/tools/books-reports.js. Every page is all amounts, so it needs books.view AND
// money.view (payGate); an assigned-only login gets 403 (each page covers the whole book, as the 1099 page). Writes:
//   books.edit   the budget grid, paste, copy last year (Task 5: recurring entries, Create now, Skip; Task 7: assumptions)
// Nothing here sends or pays anything.
import { registerTool } from './registry.js';
import * as charts from '../books/charts.js';
import { perform } from './books.js';
import { payGate } from './books-payables.js';
import { visibleJobIds } from '../field/job-access.js';
import { jobChoices } from '../books/receipts.js';
import * as budgets from '../books/budgets.js';
import * as recurring from '../books/recurring.js';
import * as forecast from '../books/forecast.js';
import * as ledger from '../books/ledger.js';
import { businessDay } from '../field/store.js';

export const TABS = [['budgets', 'Budgets'], ['budget-vs-actual', 'Budget vs Actual'], ['forecast', 'Cash forecast'], ['recurring', 'Recurring']];
export const planHead = (pid, active) => ({ title: 'Planning', tabs: TABS.map(([slug, label]) => ({ label, href: `/books/${slug}?project=${pid}`, active: slug === active })), actions: [] });
export function noBook(pid) {
  const links = [{ label: 'Open Books Settings', href: `/books/settings?project=${pid}` }];
  return { state: 'empty', message: 'Set up Books for this project first.', actions: links, extra: { links } };
}
export async function planGate(ctx, what) {
  const g = await payGate(ctx, what);
  if (g.vm) return g;
  if (await visibleJobIds(g.s)) return { vm: { state: 'empty', statusCode: 403, message: `${what} covers the whole book; your role sees assigned jobs only.` } };
  return g;
}
const jobParam = (v) => (/^\d{1,18}$/.test(String(v || '')) && Number(v) > 0 ? Number(v) : 0);
const yearParam = (v) => (/^\d{4}$/.test(String(v || '')) ? String(v) : '');
const sum = (xs) => xs.reduce((a, b) => a + b, 0n);

registerTool('books/budgets', async (ctx) => {
  const g = await planGate(ctx, 'Budgets');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const qy = ctx.req.query;
  const here = (r) => `/books/budgets?project=${s.projectId}&year=${(r && r.fiscal_year) || yearParam(qy.year)}${jobParam(qy.job_id) ? `&job_id=${jobParam(qy.job_id)}` : ''}`;
  const outcome = await perform(ctx, perms, {
    'save-grid': { perm: 'books.edit', run: (b) => budgets.saveGrid(s, b), done: 'Budget saved.', to: here },
    paste: { perm: 'books.edit', run: (b) => budgets.pasteGrid(s, b), done: 'Pasted rows saved.', to: here },
    'copy-last-year': { perm: 'books.edit', run: (b) => budgets.copyLastYear(s, b), done: 'Copied from last year. Accounts already budgeted this year were kept.', to: here },
  }, here());
  if (!(await charts.settingsRow(s))) return { ...noBook(s.projectId), ...outcome };
  let grid;
  try { grid = await budgets.readGrid(s, { year: yearParam(qy.year), job_id: jobParam(qy.job_id) || '' }); } catch (e) { if (!e.crm) throw e; return { state: 'empty', statusCode: e.statusCode, message: e.message, ...outcome }; }
  const $ = (c) => charts.dollars(c);
  const fy = grid.fiscal_year;
  return {
    state: 'ok', view: 'books-budgets', head: planHead(s.projectId, 'budgets'), ...outcome,
    kpis: [{ label: 'Income budget', value: `$${$(sum(grid.totals.income))}` }, { label: 'Expense budget', value: `$${$(sum(grid.totals.expense))}` }, { label: 'Net income budget', value: `$${$(sum(grid.totals.net))}` }],
    tables: [{
      title: `Budget, fiscal ${fy}`,
      columns: [{ key: 'account', label: 'Account' }, ...grid.months.map((m, i) => ({ key: `m${i + 1}`, label: `${m} $`, align: 'right' })), { key: 'total', label: 'Total $', align: 'right' }, { key: 'note', label: 'Note' }],
      rows: grid.lines.map((l) => ({ account: `${l.number} ${l.name}`, ...Object.fromEntries(l.months.map((c, i) => [`m${i + 1}`, $(c)])), total: $(l.total), note: l.note })),
      totals: [{ label: 'Income $', value: $(sum(grid.totals.income)) }, { label: 'Expenses $', value: $(sum(grid.totals.expense)) }, { label: 'Net income $', value: $(sum(grid.totals.net)) }],
    }],
    extra: {
      perms, pid: s.projectId, year: fy, years: [fy - 1, fy, fy + 1], months: grid.months, job_id: grid.dims.job_id, jobs: await jobChoices(s), has_budget: grid.has_budget,
      lines: grid.lines.map((l) => ({ account_id: l.account_id, number: l.number, name: l.name, section: l.section, active: l.active, months: l.months.map(Number), total: Number(l.total), note: l.note })),
      totals: { income: grid.totals.income.map(Number), expense: grid.totals.expense.map(Number), net: grid.totals.net.map(Number) },
    },
  };
}, { cost: 'local' });

// ---------- Recurring entries (Task 5): /books/recurring. `?id=` edits one, `?kind=bill|expense|journal` picks the new
// form. Scheduled entries post on their dates through the daily run (src/books/recurring.js); a reminder only shows as
// Due; Create now and Skip are a person pressing a button.
const idParam = (v) => (/^\d{1,18}$/.test(String(v || '')) ? Number(v) : 0);
const RECORD_HREF = { ap: (pid, id) => `/books/bill?project=${pid}&kind=ap&id=${id}`, expense: (pid, id) => `/books/bill?project=${pid}&kind=expense&id=${id}`, journal: (pid, id) => `/books/journal-entry?project=${pid}&id=${id}` };
const RECORD_WORD = { ap: 'Bill', expense: 'Company expense', journal: 'Journal entry' };

registerTool('books/recurring', async (ctx) => {
  const g = await planGate(ctx, 'Recurring entries');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const id = idParam(ctx.req.query.id);
  const back = `/books/recurring?project=${s.projectId}`;
  const toList = () => back;
  const outcome = await perform(ctx, perms, {
    'add-recurring': { perm: 'books.edit', run: (b) => recurring.createRecurring(s, b), done: 'Recurring entry saved.', to: toList },
    'update-recurring': { perm: 'books.edit', run: (b) => recurring.updateRecurring(s, { ...b, id }), done: 'Saved.', to: toList },
    'delete-recurring': { perm: 'books.edit', run: () => recurring.deleteRecurring(s, { id }), done: 'Deleted. What it already made stays in the books.', to: toList },
    pause: { perm: 'books.edit', run: (b) => recurring.setActive(s, b, false), done: 'Paused.', to: toList },
    resume: { perm: 'books.edit', run: (b) => recurring.setActive(s, b, true), done: 'Resumed from the next date on or after today.', to: toList },
    'create-now': { perm: 'books.edit', run: (b) => recurring.createNow(s, b), done: 'Created.', to: toList },
    skip: { perm: 'books.edit', run: (b) => recurring.skipNext(s, b), done: 'Skipped to the next date.', to: toList },
  }, back);
  if (!(await charts.settingsRow(s))) return { ...noBook(s.projectId), ...outcome };
  let edit = null;
  if (id && ctx.req.method !== 'POST') {
    try { const r = await recurring.getRecurring(s, id); edit = { ...r, amount_cents: Number(r.amount_cents) }; } catch (e) { if (!e.crm) throw e; return { state: 'empty', statusCode: e.statusCode, message: e.message }; }
  }
  const today = businessDay().date;
  const [list, choices] = await Promise.all([recurring.listRecurring(s, { today }), recurring.formChoices(s)]);
  const kind = edit ? edit.kind : (recurring.KINDS.includes(String(ctx.req.query.kind)) ? String(ctx.req.query.kind) : 'expense');
  return {
    state: 'ok', view: 'books-recurring', head: planHead(s.projectId, 'recurring'), ...outcome,
    kpis: [{ label: 'Recurring entries', value: list.rows.length }, { label: 'Reminders due', value: list.due_reminders }, { label: 'Errors', value: list.errors }],
    tables: [
      {
        title: 'Recurring entries',
        columns: [{ key: 'name', label: 'Name', link: 'href' }, { key: 'kind', label: 'Type' }, { key: 'mode', label: 'Mode' }, { key: 'schedule', label: 'Repeats' }, { key: 'next_on', label: 'Next' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'last_run_on', label: 'Last made' }, { key: 'status', label: 'Status' }],
        rows: list.rows.map((r) => ({ href: `${back}&id=${r.id}`, name: r.name, kind: recurring.KIND_LABELS[r.kind], mode: recurring.MODE_LABELS[r.mode], schedule: r.schedule, next_on: r.next_on || '', amount: charts.dollars(r.amount_cents), last_run_on: r.last_run_on || '', status: r.status })),
      },
      {
        title: 'Created from recurring entries',
        columns: [{ key: 'occurrence_on', label: 'Date' }, { key: 'name', label: 'Recurring entry' }, { key: 'record', label: 'Made', link: 'href' }],
        rows: list.runs.map((u) => ({ occurrence_on: u.occurrence_on, name: u.name, record: `${RECORD_WORD[u.record_kind] || u.record_kind} #${u.record_id}`, href: RECORD_HREF[u.record_kind] ? RECORD_HREF[u.record_kind](s.projectId, u.record_id) : '' })),
      },
    ],
    extra: {
      perms, pid: s.projectId, today, edit, kind, kinds: recurring.KINDS, kind_labels: recurring.KIND_LABELS, modes: recurring.MODES, mode_labels: recurring.MODE_LABELS, choices, manual_rows: ledger.MANUAL_ROWS,
      rows: list.rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) })),
    },
  };
}, { cost: 'local' });

// ---------- Cash forecast (Task 7): /books/forecast. `?as_of=` forecasts as of another day; every cell lists its sources.
const dayParam = (v) => {
  const s = String(v || '');
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s ? s : null;
};
const bucketOut = (b) => ({ label: b.label, from: b.from, to: b.to, opening_cents: Number(b.opening_cents), inflow_cents: Number(b.inflow_cents), outflow_cents: Number(b.outflow_cents), net_cents: Number(b.net_cents), closing_cents: Number(b.closing_cents), sources: b.sources.map((x) => ({ kind: x.kind, date: x.date, ref: x.ref, party: x.party, cents: Number(x.cents) })) });

registerTool('books/forecast', async (ctx) => {
  const g = await planGate(ctx, 'The cash forecast');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const outcome = await perform(ctx, perms, {
    'save-assumptions': { perm: 'books.edit', run: (b) => forecast.saveAssumptions(s, b), done: 'Assumptions saved.' },
  }, `/books/forecast?project=${s.projectId}`);
  const st = await charts.settingsRow(s);
  if (!st) return { ...noBook(s.projectId), ...outcome };
  if (!st.backfill_from) return { state: 'empty', message: 'Start this book first: Books › Settings sets up the chart and the back-fill start date.', extra: { links: [{ label: 'Books Settings', href: `/books/settings?project=${s.projectId}` }] }, ...outcome };
  const asOf = dayParam(ctx.req.query.as_of) || businessDay().date;
  const f = await forecast.forecast(s, { today: asOf });
  const $ = (c) => charts.dollars(c);
  const cols = [{ key: 'label', label: 'Period' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'opening', label: 'Opening $', align: 'right' }, { key: 'inflow', label: 'In $', align: 'right' }, { key: 'outflow', label: 'Out $', align: 'right' }, { key: 'net', label: 'Net $', align: 'right' }, { key: 'closing', label: 'Closing $', align: 'right' }];
  const rowOf = (b) => ({ label: b.label, from: b.from, to: b.to, opening: $(b.opening_cents), inflow: $(b.inflow_cents), outflow: $(b.outflow_cents), net: $(b.net_cents), closing: $(b.closing_cents) });
  const a = f.assumptions;
  return {
    state: 'ok', view: 'books-forecast', head: planHead(s.projectId, 'forecast'), ...outcome,
    kpis: [
      { label: 'Cash today', value: `$${$(f.opening.cents)}` },
      { label: 'Lowest weekly balance', value: `$${$(f.lowest.closing_cents)}`, sub: f.lowest.label },
      { label: 'After the last week', value: `$${$(f.weekly[f.weekly.length - 1].closing_cents)}` },
      { label: 'After 12 months', value: `$${$(f.monthly[f.monthly.length - 1].closing_cents)}` },
    ],
    tables: [
      { title: `Weekly, ${f.weekly.length} weeks from ${asOf}`, columns: cols, rows: f.weekly.map(rowOf) },
      { title: `12 months from ${asOf.slice(0, 7)}`, columns: cols, rows: f.monthly.map(rowOf) },
      { title: 'Cash today', columns: [{ key: 'ref', label: 'Account' }, { key: 'amount', label: 'Balance $', align: 'right' }], rows: f.opening.sources.map((x) => ({ ref: x.ref, amount: $(x.cents) })) },
    ],
    extra: {
      perms, pid: s.projectId, as_of: asOf, end: f.end, pay_on: forecast.PAY_ON, max_weeks: forecast.MAX_WEEKS,
      assumptions: { horizon_weeks: a.horizon_weeks, collect_pct: String(a.collect_pct_bp / 100), collect_pct_bp: a.collect_pct_bp, ar_slip_days: a.ar_slip_days, ap_pay_on: a.ap_pay_on, include_recurring: a.include_recurring, saved: !!a.saved },
      opening_cents: Number(f.opening.cents), weekly: f.weekly.map(bucketOut), monthly: f.monthly.map(bucketOut), later: { count: f.later.count, cents: Number(f.later.cents) },
    },
  };
}, { cost: 'local' });
