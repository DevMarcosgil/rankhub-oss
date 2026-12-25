// Financial statement totals come from Books. CRM invoice face values include
// sales tax and must never be added to the ledger's recognized income.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { settingsRow } from '../books/charts.js';
import { addDays, balanceSheet, cashFlow, checkRange, priorRange, profitAndLoss } from '../books/financials.js';

const keys = s => [s.workspaceId, s.projectId];
export const localToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
export const percent = (part, total) => BigInt(total) > 0n
  ? Number((BigInt(part) * 1000n + (BigInt(part) < 0n ? -1n : 1n) * (BigInt(total) / 2n)) / BigInt(total)) / 10 : null;

export function boardPeriod(query, today = localToday()) {
  const { basis = 'default', compare = 'prior_period' } = query;
  let { from, to } = query;
  if (from == null && to == null) { from = today.slice(0, 8) + '01'; to = today; }
  if (typeof from !== 'string' || typeof to !== 'string' || !['default', 'accrual', 'cash'].includes(basis) ||
      !['prior_year', 'prior_period'].includes(compare)) fail(400, 'Choose two dates, a report basis and a comparison.');
  checkRange(from, to);
  if (from < '1901-01-01' || to > '9998-12-31' || to > addDays(from, 365)) {
    fail(400, 'Choose a reporting period of at most 366 days.');
  }
  return { from, to, basis, compare, prior: priorRange(from, to, compare) };
}

const sum = rows => rows.reduce((acc, row) => acc + row.cents, 0n);
async function statements(scope, range, basis) {
  const opts = { from: range.from, to: range.to, basis };
  const [pl, cf, bs] = await Promise.all([
    profitAndLoss(scope, opts), cashFlow(scope, opts), balanceSheet(scope, { asOf: range.to, basis }),
  ]);
  const currentAssets = sum(bs.assets.filter(a => a.group !== 'Fixed assets'));
  const currentLiabilities = sum(bs.liabilities.filter(a => a.group === 'Current liabilities'));
  return {
    income: String(pl.total_income), cogs: String(pl.total_cogs), gross: String(pl.gross_profit),
    expenses: String(pl.total_expenses), profit: String(pl.net_income),
    grossMargin: percent(pl.gross_profit, pl.total_income), margin: percent(pl.net_income, pl.total_income),
    opening: String(cf.opening_cash), operating: String(cf.operating_total), investing: String(cf.investing_total),
    financing: String(cf.financing_total), netChange: String(cf.net_change), closing: String(cf.closing_cash), ties: cf.ties,
    assets: String(bs.total_assets), liabilities: String(bs.total_liabilities), equity: String(bs.total_equity),
    workingCapital: String(currentAssets - currentLiabilities), balanced: bs.balanced,
  };
}

async function booksSnapshot(scope, period, enabled) {
  if (!enabled) return { status: 'disabled' };
  const settings = await settingsRow(scope);
  if (!settings?.backfill_from) return { status: 'setup' };
  const start = settings.backfill_from instanceof Date ? settings.backfill_from.toISOString().slice(0, 10) : settings.backfill_from;
  const basis = period.basis === 'default' ? settings.accounting_basis === 'accrual' ? 'accrual' : 'cash' : period.basis;
  if (period.to < start) return { status: 'outside', start, basis };
  const current = await statements(scope, period, basis);
  const prior = period.prior.from < start ? null : await statements(scope, period.prior, basis);
  return { status: 'ready', start, basis, current, prior, partial: period.from < start };
}

const issued = "d.kind='invoice' AND d.status IN ('issued','partial','paid')";
async function invoices(scope, { from, to }) {
  const where = `d.workspace_id=? AND d.project_id=? AND ${issued} AND d.issue_date BETWEEN ? AND ?`;
  const args = [...keys(scope), from, to];
  // Nothing in the report converts other currencies, silently or otherwise.
  const [stats, top] = await Promise.all([
    one(`SELECT COUNT(CASE WHEN d.currency='USD' THEN 1 END) AS invoices,
      COUNT(CASE WHEN d.currency<>'USD' THEN 1 END) AS excluded,
      COUNT(DISTINCT CASE WHEN d.currency='USD' THEN d.contact_id END) AS customers,
      SUM(CASE WHEN d.currency='USD' THEN d.total_cents ELSE 0 END) AS billed,
      COUNT(CASE WHEN d.currency='USD' AND d.created_by=? THEN 1 END) AS authored,
      COUNT(CASE WHEN d.currency='USD' AND d.created_by IS NOT NULL THEN 1 END) AS attributed
      FROM crm_documents d WHERE ${where}`, [scope.userId, ...args]),
    q(`SELECT d.contact_id, c.name, SUM(d.total_cents) AS billed
      FROM crm_documents d LEFT JOIN crm_contacts c
        ON c.id=d.contact_id AND c.workspace_id=d.workspace_id AND c.project_id=d.project_id
      WHERE ${where} AND d.currency='USD'
      GROUP BY d.contact_id, c.name ORDER BY billed DESC, d.contact_id LIMIT 5`, args),
  ]);
  const billed = String(stats.billed ?? 0);
  const leading = top.map(c => ({ id: c.contact_id, name: c.name || 'Former customer', billed: String(c.billed), share: percent(c.billed, billed) }));
  return {
    billed, invoices: stats.invoices, customers: stats.customers, excluded: stats.excluded,
    average: stats.invoices ? String((BigInt(billed) + BigInt(stats.invoices) / 2n) / BigInt(stats.invoices)) : null,
    authored: stats.authored, attributed: stats.attributed, ownerShare: percent(stats.authored, stats.attributed),
    leading, topFiveShare: percent(top.reduce((total, r) => total + BigInt(r.billed), 0n), billed),
  };
}

async function monthlyInvoices(scope, { from, to }) {
  const rows = await q(`SELECT DATE_FORMAT(d.issue_date,'%Y-%m') AS period_month, SUM(d.total_cents) AS billed
    FROM crm_documents d WHERE d.workspace_id=? AND d.project_id=? AND ${issued} AND d.currency='USD'
      AND d.issue_date BETWEEN ? AND ? GROUP BY period_month ORDER BY period_month`, [...keys(scope), from, to]);
  const values = new Map(rows.map(row => [row.period_month, String(row.billed)]));
  const peak = rows.reduce((max, row) => BigInt(row.billed) > max ? BigInt(row.billed) : max, 0n);
  const cursor = new Date(from.slice(0, 7) + '-01T00:00:00Z');
  const months = [];
  while (cursor.toISOString().slice(0, 7) <= to.slice(0, 7)) {
    const month = cursor.toISOString().slice(0, 7);
    const billed = values.get(month) || '0';
    months.push({ month, billed, scale: percent(billed, peak) || 0 });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

async function openInvoices(scope, today) {
  const balance = 'GREATEST(0, d.total_cents-d.paid_cents-d.credited_cents)';
  const row = await one(`SELECT SUM(${balance}) AS outstanding,
      SUM(CASE WHEN d.due_date<? THEN ${balance} ELSE 0 END) AS overdue,
      SUM(CASE WHEN d.due_date<? THEN ${balance} ELSE 0 END) AS aged,
      SUM(CASE WHEN d.due_date IS NULL THEN ${balance} ELSE 0 END) AS undated
    FROM crm_documents d WHERE d.workspace_id=? AND d.project_id=? AND ${issued} AND d.currency='USD'`,
  [today, addDays(today, -30), ...keys(scope)]);
  return { open: String(row.outstanding ?? 0), overdue: String(row.overdue ?? 0), aged: String(row.aged ?? 0), undated: String(row.undated ?? 0) };
}

function questions({ books, receivables, sales }) {
  const rows = [];
  if (books.status !== 'ready' || books.partial) rows.push('Confirm the reporting period is fully covered before relying on earnings.');
  if (books.current) {
    if (!books.current.ties || !books.current.balanced) rows.push('Resolve the statement mismatch with your bookkeeper before sharing the pack.');
    if (BigInt(books.current.operating) < 0n) rows.push('Operating cash fell. Which collections or commitments change next month’s cash needs?');
    if (BigInt(books.current.workingCapital) < 0n) rows.push('Current liabilities exceed current assets. Review the next payment dates.');
    if (books.prior && BigInt(books.current.profit) < BigInt(books.prior.profit)) rows.push('Profit declined. Compare direct costs and overhead with the earlier period.');
  }
  if (BigInt(receivables.overdue)) rows.push('Who will follow up on overdue invoices, and by when?');
  if (sales.current.leading[0]?.share >= 25) rows.push('One customer represents at least a quarter of billings. Review renewal and transfer terms.');
  if (sales.current.ownerShare >= 50) rows.push('You created at least half the attributed invoices. Can another person complete a full billing cycle?');
  if (!sales.current.invoices) rows.push('Check the selected dates and invoice coverage before interpreting customer risk.');
  return rows;
}

export async function boardMetrics(scope, period, enabled, today) {
  const [books, current, prior, receivables, months] = await Promise.all([
    booksSnapshot(scope, period, enabled), invoices(scope, period), invoices(scope, period.prior), openInvoices(scope, today), monthlyInvoices(scope, period),
  ]);
  const snapshot = { books, sales: { current, prior }, receivables, months };
  return { ...snapshot, questions: questions(snapshot) };
}

// Read-only sell-side worksheet. A buyer may accept different adjustments.
// No ledger classification is guessed from an account name. Each adjustment
// is supplied explicitly and tied to notes in this response only.
export const earningsInputs = [
  ['interest', 'Interest expense'], ['income_tax', 'Entity income tax expense'],
  ['depreciation', 'Depreciation and amortization'], ['owner_pay', 'Owner compensation expensed'],
  ['replacement', 'Replacement management cost'], ['nonrecurring', 'Other nonrecurring expenses'],
  ['gains', 'Exceptional gains or income'],
];

export function trailingPeriod(books, period, today) {
  const to = period.to > today ? today : period.to;
  const from = addDays(priorRange(to, to, 'prior_year').from, 1);
  return { from, to, available: books.status === 'ready' && books.start <= from };
}

export async function earningsBridge(scope, dates, input) {
  if (!dates.available) fail(409, 'Start Books and confirm coverage for the trailing 12 months.');
  const values = {};
  for (const [key, label] of earningsInputs) {
    const value = input[key];
    if (typeof value !== 'string' || !/^\d{1,12}(\.\d{1,2})?$/.test(value)) fail(400, label + ' requires a nonnegative amount with up to two decimals.');
    const [whole, fraction = ''] = value.split('.');
    values[key] = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  }
  if (typeof input.support !== 'string' || !input.support.trim() || input.support.length > 1500) {
    fail(400, 'Describe the supporting records in up to 1,500 characters.');
  }
  const { net_income: net } = await profitAndLoss(scope, { from: dates.from, to: dates.to, basis: 'accrual' });
  const ebitda = net + values.interest + values.income_tax + values.depreciation;
  const normalized = ebitda + values.owner_pay - values.replacement + values.nonrecurring - values.gains;
  return {
    from: dates.from, to: dates.to, net: String(net), ebitda: String(ebitda), normalized: String(normalized),
    support: input.support.trim(), adjustments: Object.fromEntries(earningsInputs.map(([key]) => [key, String(values[key])])),
  };
}
