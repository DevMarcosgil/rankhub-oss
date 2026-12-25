// src/field/roofr-platform-fee.js — 2026 Roofr & JobNimbus (JN-110) feature:
// Automatic platform / processing fee pass-through (off | pass_through | absorb | build_in)
// using exact integer-cent math.

import { q, one } from '../db.js';
import { fail, str } from '../crm/store.js';

export const FEE_MODES = Object.freeze(['off', 'pass_through', 'absorb', 'build_in']);

export function normalizePlatformFeePolicy(input = {}) {
  const mode = String(input.mode || 'off').trim().toLowerCase();
  if (!FEE_MODES.includes(mode)) fail(400, 'Fee mode must be off, pass_through, absorb, or build_in');
  const rateBp = Math.max(0, Math.min(1000, Math.round(Number(input.rate_bp ?? input.rateBp ?? 0) || 0))); // max 10.00%
  const flatCents = Math.max(0, Math.min(50000, Math.round(Number(input.flat_cents ?? input.flatCents ?? 0) || 0)));
  const rawCap = input.cap_cents ?? input.capCents;
  const capCents = rawCap != null && rawCap !== '' ? Math.max(0, Math.round(Number(rawCap))) : null;
  const lineLabel = str(input.line_label ?? input.lineLabel ?? 'Processing & platform fee', { max: 120 }).trim() || 'Processing & platform fee';
  return { mode, rate_bp: rateBp, flat_cents: flatCents, cap_cents: capCents, line_label: lineLabel };
}

/**
 * Pure integer-cent fee calculation.
 * - `off` / `absorb`: customer pays 0 extra fee line.
 * - `pass_through`: adds `(subtotal * rate_bp / 10000) + flat_cents` (capped if cap_cents set).
 * - `build_in`: gross-up so net after `(total * rate + flat)` equals `subtotal`.
 */
export function computePlatformFee(subtotalCents, policyInput) {
  const sub = Math.max(0, Math.round(Number(subtotalCents || 0)));
  const p = normalizePlatformFeePolicy(policyInput);
  if (sub === 0 || p.mode === 'off' || p.mode === 'absorb') {
    return { fee_cents: 0, total_cents: sub, line: null, mode: p.mode };
  }

  let fee = 0;
  if (p.mode === 'pass_through') {
    fee = Math.round((sub * p.rate_bp) / 10000) + p.flat_cents;
  } else if (p.mode === 'build_in') {
    const r = p.rate_bp / 10000;
    if (r >= 0.99) fail(400, 'Invalid fee rate');
    const grossed = Math.round((sub + p.flat_cents) / (1 - r));
    fee = Math.max(0, grossed - sub);
  }
  if (p.cap_cents != null) fee = Math.min(fee, p.cap_cents);

  return {
    fee_cents: fee,
    total_cents: sub + fee,
    mode: p.mode,
    line: fee > 0 ? { description: p.line_label, quantity: 1, unit_price_cents: fee, total_cents: fee, taxable: false, is_platform_fee: true } : null,
  };
}

export async function getPlatformFeePolicy(scope) {
  const row = await one(
    'SELECT * FROM field_platform_fee_policies WHERE workspace_id=? AND project_id=? LIMIT 1',
    [scope.workspaceId, scope.projectId],
  );
  if (!row) return normalizePlatformFeePolicy({ mode: 'off' });
  return normalizePlatformFeePolicy(row);
}

export async function savePlatformFeePolicy(scope, input) {
  const p = normalizePlatformFeePolicy(input);
  await q(
    `INSERT INTO field_platform_fee_policies (workspace_id, project_id, mode, rate_bp, flat_cents, cap_cents, line_label, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       mode=VALUES(mode), rate_bp=VALUES(rate_bp), flat_cents=VALUES(flat_cents),
       cap_cents=VALUES(cap_cents), line_label=VALUES(line_label), updated_by=VALUES(updated_by)`,
    [scope.workspaceId, scope.projectId, p.mode, p.rate_bp, p.flat_cents, p.cap_cents, p.line_label, scope.userId || null],
  );
  return getPlatformFeePolicy(scope);
}
