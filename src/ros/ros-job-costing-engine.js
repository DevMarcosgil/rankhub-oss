/**
 * RankHub ROS — Job Costing, Profit Margin & Quick Receipt Engine
 * Node 22 ESM | Zero external dependencies | Null-honest (zero invented prices)
 *
 * Replaces "GP AFTER LABOR" jargon with plain-English Job Profit,
 * Cost Breakdown, and 2-tap receipt/material entry tied to a job.
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';

export const EXPENSE_CATEGORIES = Object.freeze([
  'materials',
  'labor',
  'subcontractor',
  'disposal_permit',
  'fuel_mileage',
  'other',
]);

export function computeJobProfitSummary({
  quoted_cents = null,
  materials_cents = 0,
  labor_cents = 0,
  sub_cents = 0,
  other_cents = 0,
} = {}) {
  const mat = Number.isInteger(materials_cents) ? materials_cents : 0;
  const lab = Number.isInteger(labor_cents) ? labor_cents : 0;
  const sub = Number.isInteger(sub_cents) ? sub_cents : 0;
  const oth = Number.isInteger(other_cents) ? other_cents : 0;
  const totalCostCents = mat + lab + sub + oth;

  const hasQuote = Number.isInteger(quoted_cents) && quoted_cents > 0;
  const profitCents = hasQuote ? quoted_cents - totalCostCents : null;
  const marginPct = hasQuote ? Math.round((profitCents / quoted_cents) * 100) : null;

  let health = 'unpriced';
  let healthLabel = 'Add a job price to see profit';
  if (hasQuote) {
    if (profitCents < 0) {
      health = 'loss';
      healthLabel = 'Costs are higher than the quoted price';
    } else if (marginPct < 20) {
      health = 'tight';
      healthLabel = 'Tight profit margin — double-check costs';
    } else {
      health = 'healthy';
      healthLabel = 'Healthy job profit';
    }
  }

  return {
    quoted_cents: hasQuote ? quoted_cents : null,
    quoted_display: formatNullHonestMoney(hasQuote ? quoted_cents : null),
    total_cost_cents: totalCostCents,
    total_cost_display: formatNullHonestMoney(totalCostCents, { emptyLabel: '$0.00' }),
    profit_cents: profitCents,
    profit_display: profitCents === null ? 'Not priced' : formatNullHonestMoney(profitCents),
    margin_pct: marginPct,
    margin_display: marginPct === null ? '—' : `${marginPct}%`,
    health,
    health_label: healthLabel,
    breakdown: [
      { key: 'materials', label: 'Materials', cents: mat, display: formatNullHonestMoney(mat, { emptyLabel: '$0.00' }) },
      { key: 'labor', label: 'Labor', cents: lab, display: formatNullHonestMoney(lab, { emptyLabel: '$0.00' }) },
      { key: 'subcontractor', label: 'Subcontractors', cents: sub, display: formatNullHonestMoney(sub, { emptyLabel: '$0.00' }) },
      { key: 'other', label: 'Permits & Other', cents: oth, display: formatNullHonestMoney(oth, { emptyLabel: '$0.00' }) },
    ],
  };
}

export function validateExpenseQuickEntry(input = {}) {
  const project = Number(input.project);
  const jobId = input.job_id ? Number(input.job_id) : null;
  const amountCents = Number(input.amount_cents);
  const category = String(input.category || 'materials').trim().toLowerCase();
  const vendor = sanitizeContractorCopy(input.vendor || '').slice(0, 100);

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (jobId !== null && (!Number.isInteger(jobId) || jobId <= 0)) {
    return { valid: false, error: 'Pick a valid job or leave unassigned.' };
  }
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return { valid: false, error: 'Enter a receipt amount greater than $0.00.' };
  }
  if (!EXPENSE_CATEGORIES.includes(category)) {
    return { valid: false, error: 'Pick a valid cost category.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      job_id: jobId,
      category,
      vendor: vendor || 'Supplier',
      amount_cents: amountCents,
      note: sanitizeContractorCopy(input.note || '').slice(0, 300),
    },
  };
}
