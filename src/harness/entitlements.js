// Harness packaging — the entitlement layer (harness spec Appendix C, approved Dec 14, 2026).
//
// PLANS (src/plans.js) stays the source of truth for caps, prices and app bundles. This module is the one
// place that maps a plan to the HARNESS layer it carries — the features the waves build: the Brief (Wave 1),
// the assurance work log + verification export (Wave 2), the Policy Engine (Wave 3), SOPs (Wave 5) and the
// Brain (Wave 6) — plus the display labels the tiers sell under (Tools / Harness / Harness + Brain) and
// work-log retention as plan data.
//
// Doctrine (Appendix C): tiers are cut by harness depth, never by usage — no credit meter, no per-seat
// pricing. The resolver is INERT in this wave: no existing tool calls it, so nothing changes behavior until
// a wave's tool asks. Display labels apply only while HARNESS_PACKAGING is on; with the flag off every
// surface keeps the PLANS labels, byte for byte.
import { PLANS } from '../plans.js';
import { config } from '../config.js';

export const HARNESS_FEATURES = ['brief', 'worklog', 'policy', 'sops', 'brain'];

export const HARNESS_FEATURE_LABELS = {
  brief: 'The Brief — your AI starts every session knowing the business',
  worklog: 'Assurance work log — a hash-chained record of what your AI did, with a verification export',
  policy: 'Policy Engine — signing authority, action tiers and per-run budget envelopes',
  sops: 'SOPs — your procedures, loadable by your AI',
  brain: 'The Brain — your business knowledge store, kept in sync',
};

// Retention is a tier lever, not a meter: the work log is kept 90 days on Harness and ~7 years on
// Harness + Brain. 0 = the plan carries no work log at all.
export const WORKLOG_RETENTION_DAYS_BRAIN = 7 * 365; // 2555
export const WORKLOG_RETENTION_DAYS = { free: 0, pro: 0, agency: 90, brain: WORKLOG_RETENTION_DAYS_BRAIN, selfhosted: WORKLOG_RETENTION_DAYS_BRAIN, hosted: WORKLOG_RETENTION_DAYS_BRAIN, internal: WORKLOG_RETENTION_DAYS_BRAIN };

const PLAN_HARNESS_FEATURES = {
  free: [],
  pro: [], // Tools: the body without the harness layer
  agency: ['brief', 'worklog', 'policy', 'sops'],
  brain: [...HARNESS_FEATURES],
  // The rental tiers (Dec 19, 2026): the rent buys the whole harness, Brain included.
  selfhosted: [...HARNESS_FEATURES],
  hosted: [...HARNESS_FEATURES],
  internal: [...HARNESS_FEATURES], // the owner's own workspace is never diminished by packaging
};

// Display labels while HARNESS_PACKAGING is on. Plan ids never change; PLANS keeps the billing labels.
const PLAN_DISPLAY_LABELS = { free: 'Free', pro: 'Tools', agency: 'Harness', brain: 'Harness + Brain', selfhosted: 'Self-Hosted', hosted: 'Hosted', internal: 'Internal' };

export function packagingEnabled() {
  return !!config.harnessPackagingEnabled;
}

const knownPlan = (plan) => (PLANS[plan] ? plan : 'free');
const planOf = (workspaceOrPlan) => knownPlan(typeof workspaceOrPlan === 'string' ? workspaceOrPlan : workspaceOrPlan?.plan);

export function harnessFeaturesFor(plan) {
  return [...(PLAN_HARNESS_FEATURES[knownPlan(plan)] || [])];
}

export function hasHarnessFeature(plan, feature) {
  return HARNESS_FEATURES.includes(feature) && harnessFeaturesFor(plan).includes(feature);
}

export function worklogRetentionDays(plan) {
  return WORKLOG_RETENTION_DAYS[knownPlan(plan)] ?? 0;
}

// The single resolver the waves will call: { plan, features, worklogRetentionDays } for a plan id or a
// workspace row. Unknown plans resolve to free — never to more than free.
export function entitlementsFor(workspaceOrPlan) {
  const plan = planOf(workspaceOrPlan);
  return { plan, features: harnessFeaturesFor(plan), worklogRetentionDays: worklogRetentionDays(plan) };
}

// The label a surface should print for a plan right now: the packaging label while the flag is on, the
// PLANS label otherwise.
export function displayLabel(plan) {
  const p = knownPlan(plan);
  return packagingEnabled() ? (PLAN_DISPLAY_LABELS[p] || PLANS[p].label) : PLANS[p].label;
}

// The full catalog for pricing/plan surfaces: PLANS caps and prices (money also carried as integer cents)
// joined with the harness layer each plan carries.
export function planCatalog() {
  return Object.keys(PLANS).map((id) => {
    const base = PLANS[id];
    return {
      id,
      label: displayLabel(id),
      baseLabel: base.label,
      priceUsd: base.priceUsd,
      priceCents: Math.round(base.priceUsd * 100),
      projects: base.projects,
      keywords: base.keywords,
      pages: base.pages,
      dataUsdPerMonth: base.dataUsdPerMonth,
      whiteLabel: base.whiteLabel,
      apps: [...base.apps],
      harnessFeatures: harnessFeaturesFor(id),
      worklogRetentionDays: worklogRetentionDays(id),
    };
  });
}
