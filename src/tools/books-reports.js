// src/tools/books-reports.js — Books PR 3 report pages (spec "Routes and screens" /books/reports and report keys pl,
// pl-compare, pl-by-class|location|job, balance-sheet, cash-flow, ar-aging, ap-aging, sales-by-customer,
// expenses-by-vendor|account). Each page is a tool (REST/MCP too) on the books-report view: a date range or as-of date,
// the accrual/cash switch, and from the generic tool page ?format=json, ?format=csv&table=N and ?format=print
// (src/app.js:632-646). Every page needs books.view; amounts need money.view (moneyGate drops "$" columns, totals and
// KPIs; report() below also drops "%" columns, a ratio of amounts). Read-only: nothing here posts.
import { registerTool } from './registry.js';
import { gate, moneyGate } from './books.js';
import * as team from '../field/team.js';
import * as charts from '../books/charts.js';
import * as fin from '../books/financials.js';
import * as agings from '../books/agings.js';
import * as budgets from '../books/budgets.js';
import { jobChoices } from '../books/receipts.js';

// A real calendar day or nothing (2026-02-30 is not one).
const iso = (v) => {
  const d = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const t = new Date(`${d}T00:00:00Z`);
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== d ? null : d;
};
const today = () => new Date().toISOString().slice(0, 10);
// A named ?basis= wins; otherwise the book's Accounting basis (Books Settings, cash by default). Same rule as pageBasis in
// src/tools/books.js. The agings ignore it: A/R and A/P are accrual-only lines.
const pageBasis = async (s, raw) => charts.namedBasis(raw) || charts.accountingBasis(s);
export function rangeOf(qy) {
  const t = today();
  const from = iso(qy.from) || `${t.slice(0, 4)}-01-01`; const to = iso(qy.to) || t;
  return from <= to ? { from, to } : { from: to, to: from };
}
const $ = (c) => (c == null ? '' : charts.dollars(c));
const pct = (p) => (p == null ? '' : `${p}%`);
const blank = (r) => r.kind === 'heading' || r.kind === 'subheading';
const T1 = (title, columns, rows, totals = null) => ({ title, columns, rows, totals });
const amountCols = [{ key: 'line', label: 'Account', link: 'href' }, { key: 'amount', label: 'Amount $', align: 'right' }];
const regHref = (s, id, f) => `/books/account?project=${s.projectId}&id=${id}&basis=${f.basis}${f.from ? `&from=${f.from}` : ''}&to=${f.to || f.as_of}`;
const lineRows = (s, f, rows) => rows.map((r) => ({ href: r.account_id ? regHref(s, r.account_id, f) : '', line: r.label, amount: blank(r) ? '' : $(r.cents) }));

export const REPORT_LIST = [
  ['profit-loss', 'Profit and Loss', 'Income, cost of goods sold, gross profit, expenses and net income for a period.'],
  ['profit-loss-compare', 'P&L Comparison', 'A period beside the previous period or the same period last year, with the change.'],
  ['profit-loss-by-class', 'P&L by Class', 'One column per book (business) of this workspace, and a total.'],
  ['profit-loss-by-location', 'P&L by Location', 'One column per office location, and No location.'],
  ['profit-loss-by-job', 'P&L by Job', 'One column per job, and No job.'],
  ['balance-sheet', 'Balance Sheet', 'Assets, liabilities and equity on a date.'],
  ['cash-flow', 'Cash Flow', 'From net income to the change in the bank accounts: operating, investing, financing.'],
  ['ar-aging', 'A/R Aging', 'Open customer balances by days past due.'],
  ['ap-aging', 'A/P Aging', 'Open bills and unpaid company expenses by days past due.'],
  ['sales-by-customer', 'Sales by Customer', 'Income per customer for a period.'],
  ['expenses-by-vendor', 'Expenses by Vendor', 'Costs and expenses per supplier for a period.'],
  ['expenses-by-account', 'Expenses by Account', 'Costs and expenses per account with its share.'],
  ['trial-balance', 'Trial Balance', 'Every account with a balance on a date.'],
  ['general-ledger', 'General Ledger', 'Every line per account with running balances.'],
  ['journal-report', 'Journal Report', 'Every entry with its lines.'],
  ['reconcile', 'Books vs Jobs', 'The Jobs money pages against the ledger, per job.'],
  ['mileage', 'Mileage', 'Trips, business miles and the deduction for a year at the IRS rate of each trip date.'],
  ['1099', '1099 Summary', 'Bill payments per vendor marked for 1099 in a year, card payments apart, against the IRS threshold.'],
  ['budget-vs-actual', 'Budget vs Actual', 'Each income and expense account against its budget for a period, for the whole book or one job.'],
];

// One report page: books.view gate, a started book, the builder, then the money gate (and "%" columns with it).
// openSide ('ar'|'ap', aging pages only): an unstarted book makes the ledger aging read $0 while Accounts
// Receivable/Payable (source tables) shows real open money — the two pages silently disagreed (stress test
// #35b). The empty state now names the open total and links to it, so the pages can never disagree silently.
async function report(ctx, what, build, openSide = null) {
  const g = await gate(ctx, what);
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const st = await charts.settingsRow(s);
  if (!st || !st.backfill_from) {
    const vm = { state: 'empty', heading: 'This book is not set up yet.', message: 'Start this book first: Books › Settings sets up the chart and the back-fill start date.', actions: [{ label: 'Books settings', href: `/books/settings?project=${s.projectId}` }] };
    if (openSide && perms.money_view) {
      try {
        const { listOpenItems } = await import('../books/open-items.js');
        const oi = await listOpenItems(s, openSide, { state: 'open' }, today());
        const open = Number(oi.shown_balance_cents || 0);
        if (open > 0) {
          const page = openSide === 'ar' ? 'Accounts Receivable' : 'Accounts Payable';
          vm.message += ` This page reads the Books ledger, so it shows nothing until the book is set up. Your ${openSide === 'ar' ? 'invoices' : 'bills and expenses'} show $${$(open)} still open — see ${page}.`;
          vm.actions.unshift({ label: page, href: `/books/${openSide === 'ar' ? 'receivables' : 'payables'}?project=${s.projectId}` });
        }
      } catch { /* the setup message alone still stands */ }
    }
    return vm;
  }
  let vm;
  try { vm = await build(s, ctx.req.query, ctx); } catch (e) { if (!e.crm) throw e; return { state: 'empty', statusCode: e.statusCode, message: e.message }; }
  const out = moneyGate({ state: 'ok', view: 'books-report', ...vm }, perms);
  if (!perms.money_view) {
    for (const t of out.tables || []) {
      const drop = (t.columns || []).filter((c) => /%/.test(String(c.label))).map((c) => c.key);
      t.columns = (t.columns || []).filter((c) => !drop.includes(c.key));
      for (const r of t.rows || []) for (const k of drop) delete r[k];
    }
  }
  return out;
}
// Books of this workspace the viewer may see (class = the book, spec Decision 1): a chart set up and books.view.
async function visibleBooks(ctx, s) {
  const out = [];
  for (const p of ctx.projects || []) {
    const sc = { workspaceId: s.workspaceId, projectId: Number(p.id), userId: s.userId };
    if (!(await charts.settingsRow(sc))) continue;
    if (!(await team.permFlags(sc)).books_view) continue;
    out.push({ id: Number(p.id), name: p.name || p.domain || `Project ${p.id}` });
  }
  return out;
}

registerTool('books/reports', async (ctx) => {
  const g = await gate(ctx, 'Books reports');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const { from, to } = rangeOf(ctx.req.query);
  const basis = await pageBasis(s, ctx.req.query.basis);
  return {
    state: 'ok', view: 'books-report',
    tables: [T1('Reports', [{ key: 'name', label: 'Report', link: 'href' }, { key: 'about', label: 'What it shows' }], REPORT_LIST.map(([slug, name, about]) => ({ href: `/books/${slug}?project=${s.projectId}`, name, about })))],
    extra: { links: perms.money_view ? [{ label: 'Management pack (PDF)', href: `/books/reports/pack/${s.projectId}.pdf?from=${from}&to=${to}&basis=${basis}` }] : [] },
  };
}, { cost: 'local' });

registerTool('books/profit-loss', (ctx) => report(ctx, 'Profit and Loss', async (s, qy) => {
  const f = { ...rangeOf(qy), basis: await pageBasis(s, qy.basis) };
  const pl = await fin.profitAndLoss(s, f);
  return {
    kpis: [{ label: 'Income', value: `$${$(pl.total_income)}` }, { label: 'Gross profit', value: `$${$(pl.gross_profit)}` }, { label: 'Net income', value: `$${$(pl.net_income)}` }],
    tables: [T1(`Profit and Loss ${f.from} to ${f.to} (${f.basis} basis)`, amountCols, lineRows(s, f, fin.plRows(pl)), [{ label: 'Net Income $', value: $(pl.net_income) }])],
    extra: { filters: f, action: '/books/profit-loss', net_income_cents: Number(pl.net_income) },
  };
}), { cost: 'local' });

registerTool('books/profit-loss-compare', (ctx) => report(ctx, 'P&L comparison', async (s, qy) => {
  const f = { ...rangeOf(qy), basis: await pageBasis(s, qy.basis), compare: fin.COMPARES.includes(qy.compare) ? qy.compare : 'prior_period' };
  const c = await fin.plCompare(s, f);
  return {
    tables: [T1(`Profit and Loss ${f.from} to ${f.to} against ${c.prior.from} to ${c.prior.to} (${c.basis} basis)`,
      [{ key: 'line', label: 'Account' }, { key: 'cur', label: `${f.from} to ${f.to} $`, align: 'right' }, { key: 'prev', label: `${c.prior.from} to ${c.prior.to} $`, align: 'right' }, { key: 'change', label: 'Change $', align: 'right' }, { key: 'pct', label: 'Change %', align: 'right' }],
      c.rows.map((r) => (r.kind === 'heading' ? { line: r.label, cur: '', prev: '', change: '', pct: '' } : { line: r.label, cur: $(r.cur), prev: $(r.prev), change: $(r.change), pct: pct(r.pct) })))],
    extra: { filters: f, action: '/books/profit-loss-compare', prior: c.prior },
  };
}), { cost: 'local' });

for (const [slug, dim, title] of [['profit-loss-by-class', 'class', 'P&L by Class'], ['profit-loss-by-location', 'location', 'P&L by Location'], ['profit-loss-by-job', 'job', 'P&L by Job']]) {
  registerTool(`books/${slug}`, (ctx) => report(ctx, title, async (s, qy, c) => {
    const f = { ...rangeOf(qy), basis: await pageBasis(s, qy.basis) };
    const pv = await fin.plBy(s, { ...f, dim, books: dim === 'class' ? await visibleBooks(c, s) : [] });
    const cols = pv.columns;
    return {
      tables: [T1(`${title} ${f.from} to ${f.to} (${f.basis} basis)`,
        [{ key: 'line', label: 'Account' }, ...cols.map((x, i) => ({ key: `c${i}`, label: `${x.label} $`, align: 'right' })), { key: 'total', label: 'Total $', align: 'right' }],
        fin.pivotRows(pv).map((r) => ({ line: r.label, ...Object.fromEntries(cols.map((x, i) => [`c${i}`, blank(r) ? '' : $(r.by.get(x.key) || 0n)])), total: blank(r) ? '' : $(r.total) })))],
      extra: { filters: f, action: `/books/${slug}`, columns: cols },
    };
  }), { cost: 'local' });
}

registerTool('books/balance-sheet', (ctx) => report(ctx, 'Balance Sheet', async (s, qy) => {
  const f = { as_of: iso(qy.as_of) || today(), basis: await pageBasis(s, qy.basis) };
  const bs = await fin.balanceSheet(s, { asOf: f.as_of, basis: f.basis });
  return {
    kpis: [{ label: 'Total assets', value: `$${$(bs.total_assets)}` }, { label: 'Total liabilities', value: `$${$(bs.total_liabilities)}` }, { label: 'Equity', value: `$${$(bs.total_equity)}` }, { label: 'Balances', value: bs.balanced ? 'Yes' : 'No' }],
    tables: [{ ...T1(`Balance Sheet as of ${f.as_of} (${f.basis} basis)`, amountCols, lineRows(s, f, fin.bsRows(bs)), [{ label: 'Total Assets $', value: $(bs.total_assets) }, { label: 'Total Liabilities and Equity $', value: $(bs.total_liabilities_and_equity) }]),
      ...(f.basis === 'cash' ? { note: 'Cash basis: Accounts Receivable and Accounts Payable are recorded on the accrual basis only, so they show nothing here. Switch to Accrual to see them.' } : {}) }],
    extra: { filters: f, action: '/books/balance-sheet', balanced: bs.balanced, fiscal_year_start: bs.fiscal_year_start },
  };
}), { cost: 'local' });

registerTool('books/cash-flow', (ctx) => report(ctx, 'Cash Flow', async (s, qy) => {
  const f = { ...rangeOf(qy), basis: await pageBasis(s, qy.basis) };
  const cf = await fin.cashFlow(s, f);
  return {
    kpis: [{ label: 'Net change in cash', value: `$${$(cf.net_change)}` }, { label: 'Cash at end', value: `$${$(cf.closing_cash)}` }, { label: 'Ties to the bank accounts', value: cf.ties ? 'Yes' : 'No' }],
    tables: [T1(`Cash Flow ${f.from} to ${f.to} (${f.basis} basis)`, amountCols, lineRows(s, f, fin.cfRows(cf)), [{ label: 'Net change in cash $', value: $(cf.net_change) }])],
    extra: { filters: f, action: '/books/cash-flow', ties: cf.ties },
  };
}), { cost: 'local' });

for (const [slug, side, title, party] of [['ar-aging', 'ar', 'A/R Aging', 'Customer'], ['ap-aging', 'ap', 'A/P Aging', 'Vendor']]) {
  registerTool(`books/${slug}`, (ctx) => report(ctx, title, async (s, qy) => {
    const f = { as_of: iso(qy.as_of) || today() };
    const a = side === 'ar' ? await agings.arAging(s, { asOf: f.as_of }) : await agings.apAging(s, { asOf: f.as_of });
    const bcols = agings.BUCKETS.map((b) => ({ key: `b_${b}`, label: `${b} days $`, align: 'right' }));
    return {
      kpis: [{ label: 'Open items', value: a.items.length }, { label: `Total ${side === 'ar' ? 'A/R' : 'A/P'}`, value: `$${$(a.total)}` }],
      tables: [
        T1(`${title} summary as of ${f.as_of} (accrual: A/R and A/P have no cash basis)`, [{ key: 'party', label: party }, ...bcols, { key: 'total', label: 'Total $', align: 'right' }],
          a.parties.map((p) => ({ party: p.party, ...Object.fromEntries(agings.BUCKETS.map((b) => [`b_${b}`, $(p.buckets[b])])), total: $(p.total) })),
          [...agings.BUCKETS.map((b) => ({ label: `${b} days $`, value: $(a.totals[b]) })), { label: 'Total $', value: $(a.total) }]),
        T1(`${title} detail as of ${f.as_of}`, [{ key: 'party', label: party }, { key: 'ref', label: 'Reference' }, { key: 'date', label: 'Date' }, { key: 'due', label: 'Due' }, { key: 'days', label: 'Days past due', align: 'right' }, { key: 'bucket', label: 'Aging' }, { key: 'balance', label: 'Open balance $', align: 'right' }],
          a.items.map((i) => ({ party: i.party, ref: i.ref, date: i.date, due: i.due, days: i.days, bucket: i.bucket, balance: $(i.balance) }))),
      ],
      extra: { filters: f, action: `/books/${slug}`, buckets: agings.BUCKETS },
    };
  }, side), { cost: 'local' });
}

registerTool('books/sales-by-customer', (ctx) => report(ctx, 'Sales by Customer', async (s, qy) => {
  const f = { ...rangeOf(qy), basis: await pageBasis(s, qy.basis) };
  const r = await agings.salesByCustomer(s, f);
  return { tables: [T1(`Sales by Customer ${f.from} to ${f.to} (${f.basis} basis)`, [{ key: 'customer', label: 'Customer' }, { key: 'amount', label: 'Amount $', align: 'right' }], r.rows.map((x) => ({ customer: x.customer, amount: $(x.cents) })), [{ label: 'Total $', value: $(r.total) }])], extra: { filters: f, action: '/books/sales-by-customer' } };
}), { cost: 'local' });

registerTool('books/expenses-by-vendor', (ctx) => report(ctx, 'Expenses by Vendor', async (s, qy) => {
  const f = { ...rangeOf(qy), basis: await pageBasis(s, qy.basis) };
  const r = await agings.expensesByVendor(s, f);
  return { tables: [T1(`Expenses by Vendor ${f.from} to ${f.to} (${f.basis} basis)`, [{ key: 'vendor', label: 'Vendor' }, { key: 'amount', label: 'Amount $', align: 'right' }], r.rows.map((x) => ({ vendor: x.vendor, amount: $(x.cents) })), [{ label: 'Total $', value: $(r.total) }])], extra: { filters: f, action: '/books/expenses-by-vendor' } };
}), { cost: 'local' });

registerTool('books/expenses-by-account', (ctx) => report(ctx, 'Expenses by Account', async (s, qy) => {
  const f = { ...rangeOf(qy), basis: await pageBasis(s, qy.basis) };
  const r = await agings.expensesByAccount(s, f);
  return { tables: [T1(`Expenses by Account ${f.from} to ${f.to} (${f.basis} basis)`, [{ key: 'line', label: 'Account', link: 'href' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'pct', label: 'Share %', align: 'right' }], r.rows.map((x) => ({ href: regHref(s, x.id, f), line: `${x.number} ${x.name}`, amount: $(x.cents), pct: pct(x.pct) })), [{ label: 'Total $', value: $(r.total) }])], extra: { filters: f, action: '/books/expenses-by-account' } };
}), { cost: 'local' });

// Books PR 7a (report key budget-vs-actual): the budget (whole months) against the ledger (the exact range), per account.
registerTool('books/budget-vs-actual', (ctx) => report(ctx, 'Budget vs Actual', async (s, qy) => {
  const def = await budgets.defaultRange(s);
  let from = iso(qy.from) || def.from; let to = iso(qy.to) || def.to;
  if (from > to) [from, to] = [to, from];
  const f = { from, to, basis: await pageBasis(s, qy.basis), job_id: /^\d{1,18}$/.test(String(qy.job_id || '')) && Number(qy.job_id) > 0 ? String(Number(qy.job_id)) : '' };
  const r = await budgets.budgetVsActual(s, f);
  const jobs = await jobChoices(s);
  const job = f.job_id ? jobs.find((j) => String(j.id) === f.job_id) : null;
  const cell = (x, v) => (x.kind === 'heading' ? '' : v);
  return {
    kpis: [{ label: 'Net income budget', value: `$${$(r.totals.net.budget)}` }, { label: 'Net income actual', value: `$${$(r.totals.net.actual)}` }, { label: 'Over (under) budget', value: `$${$(r.totals.net.diff)}` }],
    tables: [{
      ...T1(`Budget vs Actual ${f.from} to ${f.to} (${r.basis} basis)${f.job_id ? `, job ${job ? job.job_code : `#${f.job_id}`}` : ''}`,
        [{ key: 'line', label: 'Account', link: 'href' }, { key: 'budget', label: 'Budget $', align: 'right' }, { key: 'actual', label: 'Actual $', align: 'right' }, { key: 'diff', label: 'Over (under) budget $', align: 'right' }, { key: 'pct', label: '% of budget', align: 'right' }],
        budgets.bvaRows(r).map((x) => ({ href: x.account_id ? regHref(s, x.account_id, f) : '', line: x.label, budget: cell(x, $(x.budget)), actual: cell(x, $(x.actual)), diff: cell(x, $(x.diff)), pct: cell(x, pct(x.pct)) }))),
      note: r.has_budget ? `Budget counts whole months: ${r.budget_months}. Actual counts ${f.from} to ${f.to}.` : `No budget for ${r.budget_months}${f.job_id ? ' on this job' : ''}. Type one on Books › Budgets.`,
    }],
    extra: { filters: f, action: '/books/budget-vs-actual', jobs, has_budget: r.has_budget, budget_months: r.budget_months, net: { budget_cents: Number(r.totals.net.budget), actual_cents: Number(r.totals.net.actual) } },
  };
}), { cost: 'local' });
