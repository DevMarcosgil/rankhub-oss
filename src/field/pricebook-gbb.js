// src/field/pricebook-gbb.js — Track 2: Visual Pricebook & Good/Better/Best Builder
// Extends field_catalog + estimate_assemblies (Mig 491).
// Strict guardrail: never invents prices or unit costs — null/missing prices stay null
// and flag `unpriced: true` until the owner enters real figures.

import { q } from '../db.js';
import { fail, str } from '../crm/store.js';

export const GBB_TIERS = Object.freeze(['good', 'better', 'best']);

/**
 * Evaluates a package's total cost, total price, gross margin %, and margin-floor status.
 * If any item has null cost or price, returns unpriced=true without inventing numbers.
 */
export function evaluatePackageMargin({ items = [], targetMarginPct = 35 } = {}) {
  const floor = Math.max(0, Math.min(95, Number(targetMarginPct ?? 35)));
  if (!Array.isArray(items) || !items.length) {
    return {
      unpriced: true,
      total_cost_cents: null,
      total_price_cents: null,
      gross_profit_cents: null,
      gross_margin_pct: null,
      target_margin_pct: floor,
      below_floor: false,
    };
  }

  let totalCost = 0;
  let totalPrice = 0;
  for (const it of items) {
    const qty = Number(it.qty ?? it.quantity ?? 1);
    if (it.unit_price_cents == null || it.unit_cost_cents == null) {
      return {
        unpriced: true,
        total_cost_cents: null,
        total_price_cents: null,
        gross_profit_cents: null,
        gross_margin_pct: null,
        target_margin_pct: floor,
        below_floor: false,
      };
    }
    const qVal = Number.isFinite(qty) && qty > 0 ? qty : 1;
    totalCost += Math.round(qVal * Number(it.unit_cost_cents));
    totalPrice += Math.round(qVal * Number(it.unit_price_cents));
  }

  const profit = totalPrice - totalCost;
  const marginPct = totalPrice > 0 ? Math.round((profit / totalPrice) * 1000) / 10 : 0;

  return {
    unpriced: false,
    total_cost_cents: totalCost,
    total_price_cents: totalPrice,
    gross_profit_cents: profit,
    gross_margin_pct: marginPct,
    target_margin_pct: floor,
    below_floor: marginPct < floor,
  };
}

/**
 * Orders Good / Better / Best packages for 390px kitchen-table selling cards
 * and computes step-up deltas from the Good tier (when priced).
 */
export function buildGbbPresentationCards(packages = []) {
  const order = { good: 0, better: 1, best: 2 };
  const sorted = [...(packages || [])]
    .filter((p) => GBB_TIERS.includes(String(p.tier || '').toLowerCase()))
    .sort((a, b) => order[String(a.tier).toLowerCase()] - order[String(b.tier).toLowerCase()]);

  const evaluated = sorted.map((p) => {
    const math = evaluatePackageMargin({ items: p.items || [], targetMarginPct: p.target_margin_pct ?? 35 });
    return {
      group_key: String(p.group_key || ''),
      tier: String(p.tier).toLowerCase(),
      title: String(p.title || p.tier),
      subtitle: String(p.subtitle || ''),
      bullets: Array.isArray(p.bullets) ? p.bullets.map((b) => String(b)) : [],
      is_recommended: Boolean(p.is_recommended),
      ...math,
    };
  });

  const goodBase = evaluated.find((c) => c.tier === 'good' && !c.unpriced);
  return evaluated.map((c) => ({
    ...c,
    delta_from_good_cents:
      goodBase && !c.unpriced && c.tier !== 'good'
        ? c.total_price_cents - goodBase.total_price_cents
        : null,
  }));
}

export async function savePricebookPackage(scope, input = {}) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');

  const groupKey = str(input.group_key || '', 80).trim();
  const tier = String(input.tier || 'good').trim().toLowerCase();
  const title = str(input.title || '', 160).trim();
  if (!groupKey) fail(400, 'group_key is required');
  if (!GBB_TIERS.includes(tier)) fail(400, 'tier must be good, better, or best');
  if (!title) fail(400, 'Package title is required');

  const subtitle = str(input.subtitle || '', 240).trim();
  const bullets = Array.isArray(input.bullets) ? input.bullets.map((b) => String(b).trim()).filter(Boolean) : [];
  const items = Array.isArray(input.items) ? input.items : [];
  const targetMarginPct = Math.max(0, Math.min(95, Number(input.target_margin_pct ?? 35)));

  await q(
    `INSERT INTO field_pricebook_packages
      (workspace_id, project_id, group_key, tier, title, subtitle, bullets_json, items_json, target_margin_pct, is_recommended, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       title=VALUES(title), subtitle=VALUES(subtitle), bullets_json=VALUES(bullets_json),
       items_json=VALUES(items_json), target_margin_pct=VALUES(target_margin_pct),
       is_recommended=VALUES(is_recommended), updated_by=VALUES(updated_by)`,
    [workspaceId, projectId, groupKey, tier, title, subtitle, JSON.stringify(bullets), JSON.stringify(items), targetMarginPct, input.is_recommended ? 1 : 0, userId],
  );
  return evaluatePackageMargin({ items, targetMarginPct });
}
