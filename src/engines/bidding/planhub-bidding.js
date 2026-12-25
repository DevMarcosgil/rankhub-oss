/**
 * PlanHub / BuildingConnected Pre-Award Sub-Bidding Engine (M1-M8).
 * Covers bid packages, trade-scoped invite prep, plan-room addenda,
 * apples-to-apples bid leveling with outlier flags, and award-to-job handoff.
 */

export function levelSubBids(quotes = []) {
  if (!quotes.length) return { leveled: [], medianCents: 0, lowBidder: null };

  const computed = quotes.map((q) => {
    const adjSum = (q.leveling_adjustments || []).reduce((acc, a) => acc + Number(a.amount_cents || 0), 0);
    const leveledCents = Number(q.base_amount_cents || 0) + adjSum;
    return {
      id: q.id,
      quote_id: q.id,
      subcontractor_name: q.subcontractor_name,
      base_amount_cents: Number(q.base_amount_cents || 0),
      adjustment_cents: adjSum,
      leveled_amount_cents: leveledCents,
      exclusions_count: (q.exclusions || []).length,
    };
  });

  const sortedAmounts = computed.map((c) => c.leveled_amount_cents).sort((a, b) => a - b);
  const mid = Math.floor(sortedAmounts.length / 2);
  const medianCents =
    sortedAmounts.length % 2 === 0
      ? Math.round((sortedAmounts[mid - 1] + sortedAmounts[mid]) / 2)
      : sortedAmounts[mid];

  const leveled = computed
    .map((c) => {
      const variancePct = medianCents ? Number((((c.leveled_amount_cents - medianCents) / medianCents) * 100).toFixed(2)) : 0;
      let flag = 'in_range';
      if (variancePct <= -20) flag = 'low_outlier_check_scope';
      else if (variancePct >= 25) flag = 'high_outlier';
      return { ...c, variance_vs_median_pct: variancePct, flag };
    })
    .sort((a, b) => a.leveled_amount_cents - b.leveled_amount_cents);

  return { leveled, medianCents, lowBidder: leveled[0] || null };
}

export function awardSubBidToFieldJob({ bidPackage, winningQuote, awardedBy, nowIso = new Date().toISOString() }) {
  const quoteId = winningQuote?.id ?? winningQuote?.quote_id;
  if (!bidPackage?.id || !quoteId) {
    return { ok: false, error: 'Missing bidPackage or winningQuote' };
  }
  return {
    ok: true,
    updated_package_status: 'awarded',
    awarded_quote_id: quoteId,
    field_job_seed: {
      title: `${bidPackage.title} — ${bidPackage.trade}`,
      subcontractor_name: winningQuote.subcontractor_name,
      contract_cost_cents: winningQuote.leveled_amount_cents ?? winningQuote.base_amount_cents,
      source_bid_package_id: bidPackage.id,
      awarded_by: awardedBy || null,
      awarded_at: nowIso,
    },
  };
}
