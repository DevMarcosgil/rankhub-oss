/**
 * Pack D Item #1 — One True Plan Bundle Reconciliation Adapter.
 * Single source of truth for Free / Pro ($49) / Agency ($149) per workspace.
 * Flat per-workspace pricing: NO credit meters, NO per-seat pricing.
 */

export const PLAN_BUNDLE = Object.freeze({
  free: Object.freeze({
    key: 'free',
    name: 'Free',
    monthlyCents: 0,
    pricingModel: 'flat_per_workspace',
    hasCreditMeter: false,
    hasPerSeatPricing: false,
    limits: Object.freeze({
      projects: 1,
      aiRequestsPerDay: 25,
      childWorkspaces: 0,
    }),
    apps: Object.freeze(['today', 'jobs', 'schedule', 'customers', 'capture']),
  }),
  pro: Object.freeze({
    key: 'pro',
    name: 'Pro',
    monthlyCents: 4900,
    pricingModel: 'flat_per_workspace',
    hasCreditMeter: false,
    hasPerSeatPricing: false,
    limits: Object.freeze({
      projects: 10,
      aiRequestsPerDay: 500,
      childWorkspaces: 0,
    }),
    apps: Object.freeze([
      'today', 'jobs', 'schedule', 'customers', 'calls',
      'capture', 'money', 'grow', 'ask', 'all_tools',
    ]),
  }),
  agency: Object.freeze({
    key: 'agency',
    name: 'Agency',
    monthlyCents: 14900,
    pricingModel: 'flat_per_workspace',
    hasCreditMeter: false,
    hasPerSeatPricing: false,
    limits: Object.freeze({
      projects: 100,
      aiRequestsPerDay: 2500,
      childWorkspaces: 25,
    }),
    apps: Object.freeze([
      'today', 'jobs', 'schedule', 'customers', 'calls',
      'capture', 'money', 'grow', 'ask', 'all_tools',
    ]),
  }),
});

export function normalizePlanKey(rawKey) {
  const k = String(rawKey || 'free').trim().toLowerCase();
  if (k === 'pro' || k === 'starter' || k === 'contractor') return 'pro';
  if (k === 'agency' || k === 'enterprise' || k === 'white_label') return 'agency';
  return 'free';
}

/**
 * Reconciles a workspace's plan row + legacy app grant overrides into one effective plan object.
 */
export function resolveWorkspacePlan(planKey, legacyGrantOverrides = []) {
  const canonical = normalizePlanKey(planKey);
  const base = PLAN_BUNDLE[canonical];
  const appSet = new Set(base.apps);

  for (const ov of legacyGrantOverrides || []) {
    if (!ov || !ov.app_key) continue;
    const appKey = String(ov.app_key).trim().toLowerCase();
    if (ov.granted === 1 || ov.granted === true) appSet.add(appKey);
    if (ov.granted === 0 || ov.granted === false) appSet.delete(appKey);
  }

  return Object.freeze({
    ...base,
    effectiveApps: Object.freeze([...appSet]),
    reconciledFrom: 'plan_bundle_v1',
  });
}

export function hasAppGrant(effectivePlan, appKey) {
  if (!effectivePlan || !Array.isArray(effectivePlan.effectiveApps)) return false;
  return effectivePlan.effectiveApps.includes(String(appKey || '').trim().toLowerCase());
}

export function checkPlanLimit(effectivePlan, metricKey, currentCount) {
  const limit = effectivePlan?.limits?.[metricKey];
  if (typeof limit !== 'number') return { allowed: true, limit: null, remaining: null };
  const used = Number(currentCount || 0);
  return {
    allowed: used < limit,
    limit,
    used,
    remaining: Math.max(0, limit - used),
  };
}
