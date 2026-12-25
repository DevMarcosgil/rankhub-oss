// src/field/jn-price-override.js — JobNimbus parity gap JN-072:
// Override total price on an estimate/proposal and proportionally rebalance
// unlocked lines in exact integer cents (largest-remainder penny distribution)
// so line totals always sum exactly to the target total.

import { q } from '../db.js';
import { fail } from '../crm/store.js';

/**
 * Pure proportional line rebalancer.
 * Locked lines keep their exact `total_cents`; unlocked lines scale proportionally
 * to hit `targetTotalCents` exactly (zero rounding drift).
 */
export function rebalanceLinesToTarget(lines = [], targetTotalCents) {
  const target = Math.round(Number(targetTotalCents));
  if (!Number.isFinite(target) || target < 0) fail(400, 'Target total must be a non-negative integer in cents');
  if (!Array.isArray(lines) || !lines.length) fail(400, 'At least one line item is required');

  const lockedSum = lines
    .filter((l) => Boolean(l.locked))
    .reduce((sum, l) => sum + Math.round(Number(l.total_cents || 0)), 0);

  if (target < lockedSum) {
    fail(400, 'Target total cannot be lower than the sum of locked line items');
  }

  const unlocked = lines
    .map((l, idx) => ({ idx, line: l, base: Math.max(0, Math.round(Number(l.total_cents || 0))) }))
    .filter((x) => !x.line.locked);

  if (!unlocked.length) {
    if (target !== lockedSum) fail(400, 'Unlock at least one line item to override the total price');
    return {
      previous_total_cents: lockedSum,
      target_total_cents: target,
      delta_cents: 0,
      lines: lines.map((l) => ({ ...l, new_total_cents: Math.round(Number(l.total_cents || 0)) })),
    };
  }

  const unlockedBaseSum = unlocked.reduce((s, x) => s + x.base, 0);
  const previousTotal = lockedSum + unlockedBaseSum;
  const remainingTarget = target - lockedSum;

  // Compute exact unrounded shares + largest-remainder distribution
  const shares = unlocked.map((x) => {
    const exact = unlockedBaseSum > 0
      ? (x.base / unlockedBaseSum) * remainingTarget
      : remainingTarget / unlocked.length;
    const floored = Math.floor(exact);
    return { ...x, floored, remainder: exact - floored };
  });

  let penniesLeft = remainingTarget - shares.reduce((s, x) => s + x.floored, 0);
  const byRemainder = [...shares].sort((a, b) => b.remainder - a.remainder || a.idx - b.idx);
  for (let i = 0; i < penniesLeft; i++) {
    byRemainder[i % byRemainder.length].floored += 1;
  }

  const allocatedByIdx = new Map(shares.map((s) => [s.idx, s.floored]));
  const nextLines = lines.map((l, idx) => {
    const prev = Math.round(Number(l.total_cents || 0));
    const nextTotal = l.locked ? prev : allocatedByIdx.get(idx);
    const qty = Number(l.qty || 1);
    const nextUnit = qty > 0 ? Math.round(nextTotal / qty) : nextTotal;
    return {
      ...l,
      previous_total_cents: prev,
      new_total_cents: nextTotal,
      new_unit_price_cents: nextUnit,
    };
  });

  return {
    previous_total_cents: previousTotal,
    target_total_cents: target,
    delta_cents: target - previousTotal,
    lines: nextLines,
  };
}

export async function logPriceOverride(scope, { entityKind = 'proposal', entityId, previousTotalCents, targetTotalCents }) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  await q(
    `INSERT INTO field_price_overrides
      (workspace_id, project_id, entity_kind, entity_id, previous_total_cents, target_total_cents, delta_cents, applied_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [workspaceId, projectId, entityKind === 'estimate' ? 'estimate' : 'proposal', Number(entityId), previousTotalCents, targetTotalCents, targetTotalCents - previousTotalCents, userId],
  );
}
