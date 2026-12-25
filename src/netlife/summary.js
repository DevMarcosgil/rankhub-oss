// Net Life — summary math (brief §NL.2.1/§NL.2.5/§NL.2.7): the dual heroes
// (net worth + wheel), safe-to-spend, and the numbers both shells and the
// harness tools render. Pure functions over plain rows; the store assembles
// the rows. Integer cents everywhere.

export const SEGMENTS = ['health', 'money', 'career', 'family', 'romance', 'fun', 'growth', 'home'];

// Net worth from the accounts' CURRENT balances; movers come from balance
// snapshots (latest vs previous per account), ranked by absolute change —
// the "what changed and why" strip on the hero.
export function netWorth(accounts, snapshots) {
  let assets = 0;
  let liabilities = 0;
  for (const a of accounts || []) {
    if (a.kind === 'liability') liabilities += Math.round(a.balance_cents) || 0;
    else assets += Math.round(a.balance_cents) || 0;
  }
  const byAccount = new Map();
  for (const s of snapshots || []) {
    if (!byAccount.has(s.account_id)) byAccount.set(s.account_id, []);
    byAccount.get(s.account_id).push(s);
  }
  const movers = [];
  for (const [accountId, list] of byAccount) {
    const sorted = [...list].sort((a, b) => String(a.captured_at).localeCompare(String(b.captured_at)));
    if (sorted.length < 2) continue;
    const change = Math.round(sorted[sorted.length - 1].balance_cents) - Math.round(sorted[sorted.length - 2].balance_cents);
    if (change !== 0) movers.push({ account_id: accountId, change_cents: change });
  }
  movers.sort((a, b) => Math.abs(b.change_cents) - Math.abs(a.change_cents));
  return { net_worth_cents: assets - liabilities, assets_cents: assets, liabilities_cents: liabilities, movers };
}

// Safe-to-spend (brief §NL.2.5): what can leave the account today without
// breaking the plan = cash on hand − debt minimums due this cycle −
// sinking-fund amounts due this cycle − budget money already spent this
// cycle (spent budget is spoken for; it is not available twice).
export function safeToSpend({ cash_cents = 0, minimums_cents = 0, sinking_due_cents = 0, budget_spent_cents = 0, budget_total_cents = 0 } = {}) {
  const safe = Math.round(cash_cents) - Math.round(minimums_cents) - Math.round(sinking_due_cents) - Math.round(budget_spent_cents);
  return {
    safe_to_spend_cents: safe,
    cash_cents: Math.round(cash_cents),
    minimums_cents: Math.round(minimums_cents),
    sinking_due_cents: Math.round(sinking_due_cents),
    budget_spent_cents: Math.round(budget_spent_cents),
    budget_total_cents: Math.round(budget_total_cents),
    is_negative: safe < 0,
  };
}

// Wheel summary: latest rating per segment, the balance (mean of rated
// segments), and the flat spot — the lowest segment; ties break to the one
// that has sat at that score the longest (longest unmoved), so the Coach
// and the UI name the segment that is actually stuck, not the newest dip.
export function wheelSummary(ratings, today) {
  const bySegment = new Map();
  for (const r of ratings || []) {
    if (!bySegment.has(r.segment)) bySegment.set(r.segment, []);
    bySegment.get(r.segment).push(r);
  }
  const segments = [];
  let latestOverall = null;
  for (const segment of SEGMENTS) {
    const list = [...(bySegment.get(segment) || [])].sort((a, b) => String(a.rated_on).localeCompare(String(b.rated_on)));
    const latest = list[list.length - 1] || null;
    let since = null;
    if (latest) {
      since = latest.rated_on;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].satisfaction === latest.satisfaction) since = list[i].rated_on;
        else break;
      }
      if (!latestOverall || String(latest.rated_on) > String(latestOverall)) latestOverall = latest.rated_on;
    }
    segments.push({ segment, satisfaction: latest ? latest.satisfaction : null, rated_on: latest ? latest.rated_on : null, at_score_since: since });
  }
  const rated = segments.filter((s) => s.satisfaction !== null);
  const balance = rated.length ? Math.round((rated.reduce((s, x) => s + x.satisfaction, 0) / rated.length) * 10) / 10 : null;
  let flat = null;
  for (const s of rated) {
    if (!flat || s.satisfaction < flat.satisfaction || (s.satisfaction === flat.satisfaction && String(s.at_score_since) < String(flat.at_score_since))) flat = s;
  }
  const days = latestOverall && today ? Math.round((Date.parse(today) - Date.parse(latestOverall)) / 86400000) : null;
  return { segments, balance, flat_spot: flat, days_since_rerate: days };
}
