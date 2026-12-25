// Internal projects may be numerous, but external API spend always has a cap.
import { one } from './db.js';

// apps: the app keys a subscription on this plan carries when billing names none (program P1 entitlements, 2026-10-07;
// the one source of truth for every grant since the products were priced (Phase 0, Dec 2026). internal has all six (pm, Property Management, since 2026-10-12; never in a customer bundle).
//
// Dec 22, 2026 (owner open-source pivot, superseding the Dec 16 rental model and the
// Dec 19 note that used to sit here): the SOLD model is -- self-host FREE and open
// source (AGPL-3.0, monthly voluntary donation ask, any amount; donating unlocks
// nothing), hosted $37/mo flat. The old rental tiers (selfhosted $300/mo, hosted
// $500/mo) and the old ladder (free/pro/agency/brain at $0/$49/$149/$299) are dead as
// offers: the legacy keys stay because live subscriptions, the GHL webhook contract
// and stored workspace rows still name them, but they are marked `legacy` and are not
// offered on any public signup or checkout surface. `free` remains the plan a
// workspace falls back to when a subscription ends (suspend, never delete).
export const PLANS = {
  free: { label: 'Free', priceUsd: 0, projects: 1, keywords: 10, pages: 100, dataUsdPerMonth: 1, whiteLabel: false, apps: ['seo'], legacy: true },
  pro: { label: 'Pro', priceUsd: 49, projects: 5, keywords: 500, pages: 1000, dataUsdPerMonth: 15, whiteLabel: false, apps: ['seo', 'crm', 'field'], legacy: true },
  agency: { label: 'Agency', priceUsd: 149, projects: 25, keywords: 2500, pages: 10000, dataUsdPerMonth: 60, whiteLabel: true, apps: ['seo', 'crm', 'field'], legacy: true },
  // Harness + Brain (harness spec Appendix C, Dec 2026): the top plan — the agency bundle of apps plus the
  // harness layer and the Brain. Same app bundle as agency on purpose: what it adds is harness depth
  // (src/harness/entitlements.js), not more apps. Stripe checkout does not sell it yet (pro/agency only).
  brain: { label: 'Harness + Brain', priceUsd: 299, projects: 50, keywords: 5000, pages: 25000, dataUsdPerMonth: 120, whiteLabel: true, apps: ['seo', 'crm', 'field'], legacy: true },
  // The current model (Dec 22, 2026): the whole harness -- every customer app plus the
  // full harness layer and Brain (src/harness/entitlements.js). Self-hosted = the customer
  // runs the free open-source code (AGPL-3.0) in their own container/VPS space with their
  // own AI, price $0 (a voluntary monthly donation is asked, never charged); hosted = we
  // run it for them for $37/mo (sold by src/signup-billing.js behind PAID_SIGNUP). The tier
  // is a service distinction, not an entitlement distinction, so the bundles are identical.
  selfhosted: { label: 'Self-Hosted (Free, Open Source)', priceUsd: 0, projects: 100, keywords: 10000, pages: 25000, dataUsdPerMonth: 120, whiteLabel: true, apps: ['seo', 'crm', 'field', 'concierge', 'books', 'pm'] },
  hosted: { label: 'Hosted', priceUsd: 37, projects: 100, keywords: 10000, pages: 25000, dataUsdPerMonth: 120, whiteLabel: true, apps: ['seo', 'crm', 'field', 'concierge', 'books', 'pm'] },
  internal: { label: 'Internal', priceUsd: 0, projects: 1000, keywords: 100000, pages: 2000, dataUsdPerMonth: internalMonthlyLimit(), whiteLabel: true, apps: ['seo', 'crm', 'field', 'concierge', 'books', 'pm'] },
};

// The tiers the public PAID signup sells: hosted only. Self-hosted is free and open
// source -- there is nothing to charge for it, so it never enters a checkout.
// Everything else in PLANS is legacy or internal.
export const RENTAL_TIERS = ['hosted'];

export function planFor(workspace) {
  return PLANS[workspace?.plan] || PLANS.free;
}

function internalMonthlyLimit() {
  const limit = Number(process.env.DATA_INTERNAL_MONTHLY_LIMIT_USD ?? 100);
  return Number.isFinite(limit) && limit >= 0 ? limit : 100;
}

export async function monthSpend(workspaceId) {
  const r = await one('SELECT COALESCE(SUM(cost_usd),0) AS spent FROM usage_ledger WHERE workspace_id = ? AND ts >= ?', [workspaceId, monthStartUtc()]);
  return Number(r?.spent || 0);
}

export function monthStartUtc(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

// Pure check used by the adapter and the tests. Returns {ok, reason}.
export function canSpend(plan, spentSoFar, nextCost) {
  const cap = plan.dataUsdPerMonth;
  if (![cap, spentSoFar, nextCost].every(Number.isFinite) || Math.min(cap, spentSoFar, nextCost) < 0) return { ok: false, reason: 'Invalid spending allowance or cost.' };
  if (spentSoFar + nextCost > cap) return { ok: false, reason: `Monthly data cap reached ($${cap.toFixed(2)} on the ${plan.label} plan). Spent $${spentSoFar.toFixed(4)} this month.` };
  return { ok: true };
}

export function withinCap(plan, key, current) {
  const cap = plan[key];
  if (cap === Infinity) return { ok: true };
  if (current >= cap) return { ok: false, reason: `${plan.label} plan allows ${cap} ${key}.` };
  return { ok: true };
}
