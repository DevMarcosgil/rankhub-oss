// Invoice forms and invoice totals use the same project policy as Field settings.
import { q, one } from '../db.js';
import { fail, str } from '../crm/store.js';
import { computePlatformFee } from './roofr-platform-fee.js';

export const FEE_METHODS = ['card', 'ach', 'cash', 'check', 'other'];
export const DEFAULT_FEE_POLICY = Object.freeze({
  enabled: false, label: 'Platform & processing fee', percent_bp: 0, flat_cents: 0, cap_cents: null, applies_to_methods: ['card'],
});

export function normalizeFeePolicy(input = {}) {
  const mode = input.mode ?? (['on', '1', 'true'].includes(String(input.enabled ?? '').toLowerCase()) ? 'pass_through' : 'off');
  if (!['off', 'absorb', 'pass_through', 'build_in'].includes(mode)) fail(400, 'Choose a valid fee policy.');
  const raw = input.applies_to_methods ?? ['card'];
  const methods = [...new Set((Array.isArray(raw) ? raw : String(raw).split(/[,\s]+/)).map(m => String(m).toLowerCase()).filter(Boolean))];
  if (!methods.length || methods.some(m => !FEE_METHODS.includes(m))) fail(400, 'Choose a supported payment method.');
  const bp = Number(input.percent_bp ?? input.rate_bp ?? Math.round(Number(input.percent || 0) * 100));
  const flat = Number(input.flat_cents || 0);
  const cap = input.cap_cents == null || input.cap_cents === '' ? null : Number(input.cap_cents);
  if (!Number.isSafeInteger(bp) || bp < 0 || bp > 1000 || !Number.isSafeInteger(flat) || flat < 0 || flat > 50000 ||
      (cap !== null && (!Number.isSafeInteger(cap) || cap < 0))) fail(400, 'Enter a valid fee rate, flat amount and cap.');
  return { mode, enabled: ['build_in', 'pass_through'].includes(mode), label: str(input.label || input.line_label || DEFAULT_FEE_POLICY.label, { max: 120 }).trim() || DEFAULT_FEE_POLICY.label,
    percent_bp: bp, flat_cents: flat, cap_cents: cap, applies_to_methods: methods };
}

export function calculatePlatformFeeLine(subtotalCents, input, { paymentMethod = 'card' } = {}) {
  const p = normalizeFeePolicy(input);
  if (!p.enabled || !p.applies_to_methods.includes(String(paymentMethod).toLowerCase())) return null;
  const result = computePlatformFee(subtotalCents, { mode: p.mode, rate_bp: p.percent_bp, flat_cents: p.flat_cents, cap_cents: p.cap_cents, line_label: p.label });
  return result.line ? { description: p.label, amount_cents: result.fee_cents, percent_bp: p.percent_bp, flat_cents: p.flat_cents, cap_cents: p.cap_cents } : null;
}

export async function getInvoiceFeePolicy(scope, db = { get: one }) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Choose a project.');
  const row = await db.get('SELECT * FROM field_platform_fee_policies WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return normalizeFeePolicy(row || DEFAULT_FEE_POLICY);
}

export async function saveInvoiceFeePolicy(scope, input) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Choose a project.');
  const p = normalizeFeePolicy(input);
  await q(`INSERT INTO field_platform_fee_policies (workspace_id, project_id, mode, line_label, rate_bp, flat_cents, cap_cents, applies_to_methods, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE mode=VALUES(mode), line_label=VALUES(line_label), rate_bp=VALUES(rate_bp),
    flat_cents=VALUES(flat_cents), cap_cents=VALUES(cap_cents), applies_to_methods=VALUES(applies_to_methods), updated_by=VALUES(updated_by)`,
  [scope.workspaceId, scope.projectId, p.mode, p.label, p.percent_bp, p.flat_cents, p.cap_cents, p.applies_to_methods.join(','), scope.userId ?? null]);
  return getInvoiceFeePolicy(scope);
}
