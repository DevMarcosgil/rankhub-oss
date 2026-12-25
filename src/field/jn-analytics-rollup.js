// src/field/jn-analytics-rollup.js — JobNimbus Fall 2026 Analytics & Enterprise Roll-Up:
// Pre-built contractor KPI rollup across Sales, Workflow bottlenecks, A/R, and
// Profit Tracker — plus side-by-side multi-branch / multi-project roll-up comparison.

/**
 * Pure rollup builder so both DB loaders and unit tests share exact KPI math.
 * All money values are integer cents; percentages are rounded to 1 decimal place.
 */
export function buildBranchAnalyticsRollup(branchRecords = [], { stallThresholdDays = 14, now = new Date() } = {}) {
  const nowMs = now.getTime();
  const stallMs = Math.max(1, Number(stallThresholdDays || 14)) * 86_400_000;

  const branches = branchRecords.map((b) => {
    const jobs = Array.isArray(b.jobs) ? b.jobs : [];
    let wonCount = 0;
    let openCount = 0;
    let lostCount = 0;
    let stalledCount = 0;
    let revenueCents = 0;
    let costCents = 0;
    let arOutstandingCents = 0;

    for (const j of jobs) {
      const kind = String(j.kind || 'open').toLowerCase();
      const price = Math.round(Number(j.price_cents || 0));
      const cost = Math.round(Number(j.cost_cents || 0));
      const ar = Math.max(0, Math.round(Number(j.outstanding_cents || 0)));

      if (kind === 'won' || kind === 'done') {
        wonCount += 1;
        revenueCents += price;
        costCents += cost;
      } else if (kind === 'lost') {
        lostCount += 1;
      } else {
        openCount += 1;
        const changedAt = j.status_changed_at ? new Date(j.status_changed_at).getTime() : NaN;
        if (Number.isFinite(changedAt) && nowMs - changedAt >= stallMs) {
          stalledCount += 1;
        }
      }
      arOutstandingCents += ar;
    }

    const decided = wonCount + lostCount;
    const closeRatePct = decided > 0 ? Math.round((wonCount / decided) * 1000) / 10 : 0;
    const grossProfitCents = revenueCents - costCents;
    const grossMarginPct = revenueCents > 0 ? Math.round((grossProfitCents / revenueCents) * 1000) / 10 : 0;

    return {
      branch_id: b.branch_id,
      branch_name: String(b.branch_name || 'Main'),
      total_jobs: jobs.length,
      open_jobs: openCount,
      won_jobs: wonCount,
      lost_jobs: lostCount,
      stalled_jobs: stalledCount,
      close_rate_pct: closeRatePct,
      revenue_cents: revenueCents,
      cost_cents: costCents,
      gross_profit_cents: grossProfitCents,
      gross_margin_pct: grossMarginPct,
      ar_outstanding_cents: arOutstandingCents,
    };
  });

  const totals = branches.reduce(
    (acc, b) => ({
      total_jobs: acc.total_jobs + b.total_jobs,
      open_jobs: acc.open_jobs + b.open_jobs,
      won_jobs: acc.won_jobs + b.won_jobs,
      lost_jobs: acc.lost_jobs + b.lost_jobs,
      stalled_jobs: acc.stalled_jobs + b.stalled_jobs,
      revenue_cents: acc.revenue_cents + b.revenue_cents,
      cost_cents: acc.cost_cents + b.cost_cents,
      gross_profit_cents: acc.gross_profit_cents + b.gross_profit_cents,
      ar_outstanding_cents: acc.ar_outstanding_cents + b.ar_outstanding_cents,
    }),
    { total_jobs: 0, open_jobs: 0, won_jobs: 0, lost_jobs: 0, stalled_jobs: 0, revenue_cents: 0, cost_cents: 0, gross_profit_cents: 0, ar_outstanding_cents: 0 },
  );

  const totalDecided = totals.won_jobs + totals.lost_jobs;
  totals.close_rate_pct = totalDecided > 0 ? Math.round((totals.won_jobs / totalDecided) * 1000) / 10 : 0;
  totals.gross_margin_pct = totals.revenue_cents > 0 ? Math.round((totals.gross_profit_cents / totals.revenue_cents) * 1000) / 10 : 0;

  return { branches, totals };
}
