/**
 * RankHub ROS — Year-End CPA & Tax Summary Pack Engine (Money App)
 * Node 22 ESM (Node 18+ compatible) | Zero external dependencies
 *
 * Aggregates project-scoped income, job costs, subcontractor payouts, and mileage
 * into a plain-English summary + RFC-4180 CSV export for the contractor's accountant.
 * Never invents tax rates or IRS mileage rates — caller supplies `mileageRateCents` if desired.
 */

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function fmtUsd(cents) {
  const n = toInt(cents);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n) / 100;
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildTaxPackSummary({
  projectId,
  taxYear = new Date().getFullYear(),
  companyName = '',
  paidInvoices = [],
  expenses = [],
  subPayouts = [],
  mileageLogs = [],
  mileageRateCents = null, // null-honest: never invent IRS rate unless configured
} = {}) {
  const pid = toInt(projectId);
  if (pid <= 0) {
    return { ok: false, error: 'Active company project ID is required.' };
  }

  const yr = String(taxYear);
  const inScope = (row) => {
    if (!row || toInt(row.project_id ?? row.project) !== pid) return false;
    const d = String(row.paid_at || row.date || row.created_at || '');
    return !d || d.startsWith(yr);
  };

  const scopedInvoices = (Array.isArray(paidInvoices) ? paidInvoices : []).filter(inScope);
  const scopedExpenses = (Array.isArray(expenses) ? expenses : []).filter(inScope);
  const scopedSubs = (Array.isArray(subPayouts) ? subPayouts : []).filter(inScope);
  const scopedMiles = (Array.isArray(mileageLogs) ? mileageLogs : []).filter(inScope);

  // An invoice can have a net refund in a year after the original payment.
  const grossIncomeCents = scopedInvoices.reduce((s, r) => s + toInt(r.amount_cents), 0);
  const jobExpensesCents = scopedExpenses.reduce((s, r) => s + Math.max(0, toInt(r.amount_cents)), 0);
  const subPayoutCents = scopedSubs.reduce((s, r) => s + Math.max(0, toInt(r.amount_cents)), 0);
  const totalMiles = scopedMiles.reduce((s, r) => s + Math.max(0, Number(r.miles) || 0), 0);

  const hasRate = mileageRateCents != null && Number.isFinite(Number(mileageRateCents)) && Number(mileageRateCents) > 0;
  // Books records the effective rate and rounded cents per trip. A year can span more than one rate.
  const recorded = scopedMiles.length > 0 && scopedMiles.every(m => Number.isSafeInteger(m.deduction_cents) && m.deduction_cents >= 0);
  const mileageDeductionCents = recorded ? scopedMiles.reduce((sum, m) => sum + m.deduction_cents, 0)
    : hasRate ? Math.round(totalMiles * Number(mileageRateCents)) : null;

  const totalTrackedExpensesCents = jobExpensesCents + subPayoutCents + (mileageDeductionCents || 0);
  const netBeforeTaxCents = grossIncomeCents - totalTrackedExpensesCents;

  return {
    ok: true,
    project_id: pid,
    tax_year: toInt(taxYear),
    company_name: String(companyName || '').trim() || 'Your Company',
    counts: {
      paid_invoices: scopedInvoices.length,
      expenses: scopedExpenses.length,
      subcontractor_payouts: scopedSubs.length,
      mileage_trips: scopedMiles.length,
    },
    totals: {
      gross_income_cents: grossIncomeCents,
      gross_income_display: fmtUsd(grossIncomeCents),
      job_expenses_cents: jobExpensesCents,
      job_expenses_display: fmtUsd(jobExpensesCents),
      subcontractor_payouts_cents: subPayoutCents,
      subcontractor_payouts_display: fmtUsd(subPayoutCents),
      total_miles: Math.round(totalMiles * 10) / 10,
      mileage_deduction_cents: mileageDeductionCents,
      mileage_deduction_display: mileageDeductionCents != null ? fmtUsd(mileageDeductionCents) : 'Set IRS rate in Settings',
      total_tracked_expenses_cents: totalTrackedExpensesCents,
      total_tracked_expenses_display: fmtUsd(totalTrackedExpensesCents),
      net_before_tax_cents: netBeforeTaxCents,
      net_before_tax_display: fmtUsd(netBeforeTaxCents),
    },
    disclaimer: 'Summary of your recorded RankHub entries for your accountant or CPA. Not tax advice.',
  };
}

export function formatTaxPackCsv(summary, ledger = null) {
  if (!summary || !summary.ok) return '';
  const rows = [
    ['Section', 'Metric', 'Value', 'Count'],
    ['Company', 'Business Name', summary.company_name, ''],
    ['Company', 'Tax Year', String(summary.tax_year), ''],
    ...(ledger?.started && ledger.totals ? [
      ['Cash basis', 'Income', `$${ledger.totals.income}`, ''],
      ['Cash basis', 'Cost of goods sold', `$${ledger.totals.costs}`, ''],
      ['Cash basis', 'Expenses', `$${ledger.totals.expenses}`, ''],
      ['Cash basis', 'Net income', `$${ledger.totals.net}`, ''],
    ] : []),
    ['Activity', 'Invoice payments less reversals (including sales tax)', summary.totals.gross_income_display, String(summary.counts.paid_invoices)],
    ['Activity', 'Company expenses and bills without a vendor', summary.totals.job_expenses_display, String(summary.counts.expenses)],
    ['Activity', 'Vendor payouts', summary.totals.subcontractor_payouts_display, String(summary.counts.subcontractor_payouts)],
    ['Mileage', 'Business Miles Logged', `${summary.totals.total_miles} mi`, String(summary.counts.mileage_trips)],
    ['Mileage', 'Estimated Mileage Deduction', summary.totals.mileage_deduction_display, ''],
  ];
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
