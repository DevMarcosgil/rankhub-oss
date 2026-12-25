// src/books/pack.js — the management pack PDF (spec "Routes and screens" /books/reports/pack/:id.pdf): a cover with the
// summary, then Profit and Loss, Balance Sheet (as of the period end), Cash Flow, and the A/R and A/P aging summaries.
// Drawn on the shared Flow cursor (src/field/pdf.js) with @cantoo/pdf-lib. Budget vs Actual (Books PR 7a) follows Cash
// Flow when the period's months (36 at most) have a whole-book budget. Deterministic: the PDF's own dates are the period end, so the
// same book and period give the same bytes. Read-only; nothing is sent.
import { newDoc, Flow } from '../field/pdf.js';
import { dollars } from './charts.js';
import * as fin from './financials.js';
import * as agings from './agings.js';
import * as budgets from './budgets.js';

const $ = (c) => `$${dollars(c)}`;
const COLS = [{ label: 'Account', w: 0.7, align: 'left' }, { label: 'Amount', w: 0.3, align: 'right' }];
const lineRows = (rows) => rows.map((r) => [r.kind === 'account' ? `   ${r.label}` : r.label, r.kind === 'heading' || r.kind === 'subheading' ? '' : $(r.cents)]);

export async function packPdf(scope, { from, to, basis = 'accrual', bookName = '' }) {
  fin.checkRange(from, to);
  const b = fin.basisOf(basis);
  const pl = await fin.profitAndLoss(scope, { from, to, basis: b });
  const bs = await fin.balanceSheet(scope, { asOf: to, basis: b });
  const cf = await fin.cashFlow(scope, { from, to, basis: b });
  const ar = await agings.arAging(scope, { asOf: to });
  const ap = await agings.apAging(scope, { asOf: to });
  // Budget vs Actual is optional and capped at 36 months; a longer pack leaves the page out instead of failing.
  const bva = budgets.monthsBetween(from, to).length <= 36 ? await budgets.budgetVsActual(scope, { from, to, basis: b }) : { has_budget: false };
  const ctx = await newDoc({ title: `Management pack - ${bookName} - ${from} to ${to}`, at: `${to}T00:00:00Z` });
  const f = new Flow(ctx, `${bookName}  ·  Management pack ${from} to ${to}  ·  ${b} basis`);
  f.h1('Management pack');
  f.text(bookName, { font: ctx.bold });
  f.muted(`Period ${from} to ${to}  ·  ${b} basis  ·  Balance Sheet and agings as of ${to}`);
  f.rule();
  f.table([{ label: 'Summary', w: 0.7, align: 'left' }, { label: 'Amount', w: 0.3, align: 'right' }], [
    ['Income', $(pl.total_income)], ['Gross profit', $(pl.gross_profit)], ['Net income', $(pl.net_income)],
    ['Total assets', $(bs.total_assets)], ['Total liabilities', $(bs.total_liabilities)], ['Total equity', $(bs.total_equity)],
    ['Net change in cash', $(cf.net_change)], ['Cash at end of period', $(cf.closing_cash)], ['Open A/R', $(ar.total)], ['Open A/P', $(ap.total)],
  ]);
  f.space();
  f.muted('Read from the RankHub Books ledger. Accrual reads accrual and both lines; cash reads cash and both lines. A/R and A/P agings are accrual.');
  f.addPage(); f.h2(`Profit and Loss, ${from} to ${to}`); f.table(COLS, lineRows(fin.plRows(pl)));
  f.addPage(); f.h2(`Balance Sheet as of ${to}`); f.table(COLS, lineRows(fin.bsRows(bs)));
  if (!bs.balanced) { f.space(); f.muted('This Balance Sheet does not balance. Open Books > Alerts.'); }
  f.addPage(); f.h2(`Cash Flow, ${from} to ${to}`); f.table(COLS, lineRows(fin.cfRows(cf)));
  if (bva.has_budget) {
    f.addPage(); f.h2(`Budget vs Actual, ${from} to ${to}`);
    f.muted(`Budget counts whole months: ${bva.budget_months}.`);
    f.table([{ label: 'Account', w: 0.4, align: 'left' }, { label: 'Budget', w: 0.2, align: 'right' }, { label: 'Actual', w: 0.2, align: 'right' }, { label: 'Over (under)', w: 0.2, align: 'right' }],
      budgets.bvaRows(bva).map((r) => [r.kind === 'account' ? `   ${r.label}` : r.label, ...(r.kind === 'heading' ? ['', '', ''] : [$(r.budget), $(r.actual), $(r.diff)])]));
  }
  for (const [title, a, who] of [[`A/R Aging as of ${to}`, ar, 'Customer'], [`A/P Aging as of ${to}`, ap, 'Vendor']]) {
    f.addPage(); f.h2(title);
    const cols = [{ label: who, w: 0.28, align: 'left' }, ...agings.BUCKETS.map((x) => ({ label: `${x} days`, w: 0.14, align: 'right' })), { label: 'Total', w: 0.16, align: 'right' }];
    f.table(cols, [...a.parties.map((p) => [p.party, ...agings.BUCKETS.map((x) => $(p.buckets[x])), $(p.total)]), ['Total', ...agings.BUCKETS.map((x) => $(a.totals[x])), $(a.total)]]);
  }
  f.finish();
  return ctx.doc.save({ useObjectStreams: false });
}
