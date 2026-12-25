// src/field/jn-override-total.js — JobNimbus parity JN-072 (#1 missing software gap):
// Override total price on an estimate/proposal and proportionally rebalance eligible
// line items in exact integer cents, preserving locked/zero lines and allocating
// remaining pennies by fractional share.

import { rebalanceLinesToTarget } from './jn-price-override.js';
import { fail } from '../crm/store.js';

/**
 * Pure line-item rebalancer.
 * Each line: { id, quantity, unit_price_cents, total_cents?, locked?: boolean }
 * Returns { lines, previous_total_cents, target_total_cents, delta_cents, rebalanced_count }.
 */
export function rebalanceLinesToTargetTotal(lines = [], targetTotalCents) {
  const target = Math.round(Number(targetTotalCents));
  if (!Number.isFinite(target) || target < 0) {
    fail(400, 'Target total must be a non-negative integer amount in cents');
  }
  if (!Array.isArray(lines) || !lines.length) {
    fail(400, 'At least one line item is required to override total price');
  }

  const normalized = lines.map((l) => {
    const qty = Number(l.quantity ?? l.qty ?? 1);
    const unit = Math.round(Number(l.unit_price_cents ?? 0));
    const total = l.total_cents != null ? Math.round(Number(l.total_cents)) : Math.round(qty * unit);
    return {
      ...l,
      quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
      unit_price_cents: unit,
      total_cents: total,
      locked: Boolean(l.locked),
    };
  });

  // Share the 2026 largest-remainder allocator. Applying the whole drift to
  // one line could make that line negative on a small target with many lines.
  const count = normalized.filter(l => !l.locked && l.total_cents > 0).length;
  if (!count) fail(400, 'No unlocked positive-value line items are available to rebalance');
  const allocated = rebalanceLinesToTarget(normalized.map(line => ({
    ...line, qty: line.quantity, locked: line.locked || line.total_cents <= 0,
  })), target);
  const updated = normalized.map((line, index) => {
    if (line.locked || line.total_cents <= 0) return line;
    const amount = allocated.lines[index];
    return { ...line, previous_total_cents: line.total_cents, total_cents: amount.new_total_cents, unit_price_cents: amount.new_unit_price_cents };
  });
  return { ...allocated, lines: updated, rebalanced_count: count };
}
