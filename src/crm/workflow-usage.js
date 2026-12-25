// Premium-step meter (GHL-416) and the owner's own bundles (GHL-417). A premium step is one that reaches a provider or
// runs code: webhooks, Google Sheets, Slack, marketplace app actions, Google Analytics / Ads, Meta audiences and
// conversions, custom code. Every time one runs for real (never in Test workflow, never when it is blocked) the project's
// counter for the month goes up by one. The owner may type a per-execution rate and a mark-up to show what a customer
// would be charged, and define monthly bundles (included executions, price, overage). Nothing is seeded: with no rate
// and no bundle the page only counts. Collecting money for it needs a payment processor account, which does not exist yet.
//
// Imports nothing from workflows.js, so the engine can meter without a cycle.
export const monthKey = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

// Inside the step's transaction.
export async function meterIn(db, scope, actionKey, at = new Date()) {
  await db.run('INSERT INTO crm_workflow_usage (workspace_id, project_id, period, action_key, n) VALUES (?,?,?,?,1) ON DUPLICATE KEY UPDATE n=n+1', [scope.workspaceId, scope.projectId, monthKey(at), String(actionKey).slice(0, 48)]);
}

// Pure. usage: [{ action_key, n }]; rebill: { per_execution_cents, markup_pct } | null; bundle: { name, included_executions, monthly_cents, overage_cents } | null.
// All money is in whole cents; a missing rate is null, never zero.
export function summarizeUsage(usage, rebill, bundle) {
  const total = usage.reduce((s, r) => s + Number(r.n || 0), 0);
  const out = { total, by_action: usage.map((r) => ({ action_key: r.action_key, n: Number(r.n) })).sort((a, b) => b.n - a.n), rate_cents: null, charge_cents: null, bundle: null };
  const per = rebill?.per_execution_cents;
  if (per != null && Number.isFinite(Number(per))) {
    const pct = Math.max(0, Number(rebill.markup_pct) || 0);
    out.rate_cents = Math.round(Number(per) * (100 + pct) / 100);
    out.charge_cents = total * out.rate_cents;
  }
  if (bundle) {
    const included = Number(bundle.included_executions) || 0;
    const over = Math.max(0, total - included);
    out.bundle = { name: bundle.name, included, used: total, remaining: Math.max(0, included - total), overage: over, overage_cents: over * (Number(bundle.overage_cents) || 0), monthly_cents: Number(bundle.monthly_cents) || 0 };
    out.bundle.total_cents = out.bundle.monthly_cents + out.bundle.overage_cents;
  }
  return out;
}
