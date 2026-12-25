/**
 * RankHub Pre-Launch Security Hardening — Billing Integrity, Entitlement Quotas,
 * and Idempotency Guard.
 */

const VALID_CURRENCIES = new Set(['USD', 'CAD', 'EUR', 'GBP', 'AUD']);
const MAX_SINGLE_CHARGE_CENTS = 100_000_000;

export function validateMonetaryCents({ amountCents, currency = 'USD', allowZero = false, maxCents = MAX_SINGLE_CHARGE_CENTS }) {
  const n = Number(amountCents);
  const curr = String(currency || '').trim().toUpperCase();

  if (!VALID_CURRENCIES.has(curr)) {
    return { ok: false, code: 'BILLING_INVALID_CURRENCY' };
  }
  if (!Number.isSafeInteger(n) || (allowZero ? n < 0 : n <= 0) || n > maxCents) {
    return { ok: false, code: 'BILLING_INVALID_AMOUNT' };
  }
  return { ok: true, amountCents: n, currency: curr };
}

export function computeVerifiedLineTotal(lines = [], { taxBps = 0 } = {}) {
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > 500) {
    const err = new Error('Line items must be a non-empty array of up to 500 items.');
    err.code = 'BILLING_INVALID_LINES';
    throw err;
  }
  const bps = Number(taxBps);
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 2500) {
    const err = new Error('Tax rate must be 0..2500 basis points (0%..25%).');
    err.code = 'BILLING_INVALID_TAX';
    throw err;
  }

  let subtotalCents = 0;
  for (const line of lines) {
    const qty = Number(line?.quantity);
    const unit = Number(line?.unit_cents);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 100_000) {
      const err = new Error('Line item quantity must be > 0 and <= 100,000.');
      err.code = 'BILLING_INVALID_QTY';
      throw err;
    }
    if (!Number.isSafeInteger(unit) || unit < 0 || unit > MAX_SINGLE_CHARGE_CENTS) {
      const err = new Error('Line item unit_cents must be a non-negative integer.');
      err.code = 'BILLING_INVALID_UNIT_PRICE';
      throw err;
    }
    const lineTotal = Math.round(qty * unit);
    subtotalCents += lineTotal;
    if (subtotalCents > MAX_SINGLE_CHARGE_CENTS) {
      const err = new Error('Computed total exceeds maximum charge ceiling.');
      err.code = 'BILLING_OVERFLOW';
      throw err;
    }
  }

  const taxCents = Math.round((subtotalCents * bps) / 10_000);
  return { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

export function createIdempotencyGuard({ ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  const seen = new Map();

  return {
    claim({ workspaceId, scope, key, nowMs = Date.now() }) {
      const k = String(key || '').trim();
      if (!k || k.length > 128) {
        return { claimed: false, code: 'IDEMPOTENCY_KEY_INVALID' };
      }
      const composite = `${Number(workspaceId)}:${String(scope)}:${k}`;
      const existing = seen.get(composite);
      if (existing && existing.expiresAtMs > nowMs) {
        return { claimed: false, code: 'IDEMPOTENCY_DUPLICATE', previousResult: existing.result };
      }
      seen.set(composite, { expiresAtMs: nowMs + ttlMs, result: null });
      return { claimed: true, composite };
    },

    complete(composite, result) {
      const rec = seen.get(composite);
      if (rec) rec.result = result;
    },
  };
}
