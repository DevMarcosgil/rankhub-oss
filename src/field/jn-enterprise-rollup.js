// src/field/jn-enterprise-rollup.js — JobNimbus parity JN-271 & Fall 2026 Enterprise Roll-Up:
// Pure multi-location / multi-workspace roll-up aggregator with strict permission enforcement.

import { fail } from '../crm/store.js';

/**
 * Aggregates branch/location KPIs into a single Enterprise roll-up table.
 * Enforces `canViewMoney` so crew/restricted seats never see dollar figures.
 */
export function buildEnterpriseRollup(locationRows = [], { canViewMoney = false } = {}) {
  if (!canViewMoney) {
    fail(403, 'money.view permission is required to view Enterprise financial roll-ups');
  }

  const branches = [];
  const totals = {
    jobs_count: 0,
    sold_revenue_cents: 0,
    open_ar_cents: 0,
    actual_cost_cents: 0,
    gross_profit_cents: 0,
    gross_margin_pct: 0,
  };

  for (const r of locationRows) {
    const jobsCount = Math.max(0, Math.round(Number(r.jobs_count || 0)));
    const sold = Math.round(Number(r.sold_revenue_cents || 0));
    const ar = Math.round(Number(r.open_ar_cents || 0));
    const cost = Math.round(Number(r.actual_cost_cents || 0));
    const profit = sold - cost;
    const marginPct = sold > 0 ? Math.round((profit / sold) * 1000) / 10 : 0;

    branches.push({
      location_id: Number(r.location_id ?? r.id ?? 0),
      name: String(r.name || 'Main branch'),
      jobs_count: jobsCount,
      sold_revenue_cents: sold,
      open_ar_cents: ar,
      actual_cost_cents: cost,
      gross_profit_cents: profit,
      gross_margin_pct: marginPct,
    });

    totals.jobs_count += jobsCount;
    totals.sold_revenue_cents += sold;
    totals.open_ar_cents += ar;
    totals.actual_cost_cents += cost;
  }

  totals.gross_profit_cents = totals.sold_revenue_cents - totals.actual_cost_cents;
  totals.gross_margin_pct =
    totals.sold_revenue_cents > 0
      ? Math.round((totals.gross_profit_cents / totals.sold_revenue_cents) * 1000) / 10
      : 0;

  return { branches, totals };
}
