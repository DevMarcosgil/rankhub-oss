// SEO Fix Plan sheet — pure view-model shapers (SEO_FIX_ENGINE lane, migration 715).
// The SEO Optimizer's Fix Plan sheet (views/partials/seo-fix-plan-sheet.ejs) drives
// POST /api/seo/fix-plans/{generate,execute,verify} (src/routes/seo-fix-engine-plugin.js).
// These functions only rename and count what those endpoints and the crawl already
// recorded — they never invent a value, and the generate response's one-time
// approval token is deliberately never carried into a renderable shape.

/**
 * Map crawl_issues rows (the optimizer tool's shape: { ruleId, severity, url, detail })
 * into the generate endpoint's issues[] ({ id, url, current_title? }). The compiler
 * (src/seo/fix-engine.js) reads item.id plus optional fields; the only optional field
 * this lane can supply honestly is the page title the same crawl recorded, attached
 * as current_title so title actions compile from real data. Everything else the
 * compiler needs (proposed alt text, redirect targets, geo) is left absent — the
 * compiler drops what it cannot build without inventing data. Rows without a rule
 * id or a URL cannot compile to anything and are dropped here.
 */
export function shapeFixPlanIssues(issues, titles) {
  const out = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    const id = issue?.ruleId || issue?.id || null;
    const url = issue?.url || null;
    if (!id || !url) continue;
    const row = { id, url };
    const title = titles?.[url]?.title;
    if (title) row.current_title = title;
    out.push(row);
  }
  return out;
}

/** Generate response -> the sheet's plan summary. Token intentionally excluded. */
export function shapePlanView(res) {
  const actions = (Array.isArray(res?.actions) ? res.actions : []).map((a) => ({
    type: a.action_type || '',
    target: a.target_url || '',
    pillar: a.pillar || '',
    adapter: a.adapter || '',
    risk: a.risk_tier || '',
  }));
  return {
    planId: res?.fix_plan_id ?? null,
    actionsCount: Number.isInteger(res?.actions_count) ? res.actions_count : actions.length,
    actions,
  };
}

/**
 * Execute response -> per-action rows plus totals counted from the returned
 * statuses. A live attempt the engine kept dark comes back as dry_run_ok rows
 * flagged ship_dark_blocked; liveBlocked surfaces that verbatim instead of
 * letting the sheet claim anything was applied.
 */
export function shapeExecuteView(res) {
  const rows = (Array.isArray(res?.results) ? res.results : []).map((r) => ({
    actionId: r.action_id ?? null,
    type: r.action_type || '',
    status: r.status || '',
    note: r.error || r.reason || (r.ship_dark_blocked ? 'ship_dark_blocked' : null),
  }));
  const byStatus = {};
  let failed = 0;
  for (const row of rows) {
    byStatus[row.status] = (byStatus[row.status] || 0) + 1;
    if (row.status === 'failed') failed += 1;
  }
  return {
    planId: res?.fix_plan_id ?? null,
    dryRun: res?.dry_run !== false,
    liveBlocked: rows.some((r) => r.note === 'ship_dark_blocked'),
    rows,
    totals: { total: rows.length, failed, byStatus },
  };
}

/** Verify response -> per-action verdicts plus pass/fail totals. */
export function shapeVerifyView(res) {
  const checks = (Array.isArray(res?.checks) ? res.checks : []).map((c) => ({
    actionId: c.action_id ?? null,
    target: c.target_url || '',
    passed: c.passed === true,
    failures: Array.isArray(c.failures) ? c.failures : [],
  }));
  return {
    planId: res?.fix_plan_id ?? null,
    verified: res?.verified === true,
    checks,
    totals: {
      total: checks.length,
      passed: checks.filter((c) => c.passed).length,
      failed: checks.filter((c) => !c.passed).length,
    },
  };
}
