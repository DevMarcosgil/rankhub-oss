// src/field/roofr-estimator-compat.js — Roofr parity fix (PR #654 regressions):
// 1. Dual-hash replay check so replaying an estimator submission against a receipt
//    created with the pre-change hash (before `structures` was added) succeeds
//    instead of returning 409.
// 2. Legacy-compatible JSON view formatter so existing JSON clients/tests do not
//    gain unexpected extra keys (`request_key`, `chosen`) when unpriced.
// 3. Financing monthly-payment calculator (pure, never invents term or APR).

import crypto from 'node:crypto';

function sha256Json(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

export function computeLegacyEstimateHash({
  name,
  email,
  phone,
  address,
  material,
  bandIn,
  stories,
  answers,
  typedAnswers,
  footprint,
  terms,
  sms,
}) {
  return sha256Json({
    name,
    email,
    phone,
    address,
    material,
    bandIn,
    stories,
    answers,
    typedAnswers,
    footprint,
    terms: !!terms,
    sms,
  });
}

export function computeCurrentEstimateHash(payload) {
  const {
    name,
    email,
    phone,
    address,
    material,
    bandIn,
    stories,
    answers,
    typedAnswers,
    footprint,
    structures = [],
    terms,
    sms,
  } = payload;
  return sha256Json({
    name,
    email,
    phone,
    address,
    material,
    bandIn,
    stories,
    answers,
    typedAnswers,
    footprint,
    structures,
    terms: !!terms,
    sms,
  });
}

/**
 * Matches an incoming submission against a stored `prior.payload_hash`.
 * Accepts either the current hash (with `structures`) or the legacy pre-change
 * hash (without `structures`) when `structures` is empty or only mirrors `bandIn`.
 */
export function matchesPriorEstimateHash(priorHash, payload) {
  if (!priorHash) return false;
  const current = computeCurrentEstimateHash(payload);
  if (priorHash === current) return true;

  const structures = Array.isArray(payload.structures) ? payload.structures : [];
  const mirrorsSingleBand =
    structures.length === 0 ||
    (structures.length === 1 &&
      structures[0]?.name === 'Building 1' &&
      String(structures[0]?.pitch || '') === String(payload.bandIn || '') &&
      structures[0]?.footprint == null);

  if (mirrorsSingleBand) {
    const legacy = computeLegacyEstimateHash(payload);
    if (priorHash === legacy) return true;
  }
  return false;
}

/**
 * Formats the public estimator response while preserving legacy JSON keys
 * when `includeRequestKeyWhenUnpriced` is false (legacy JSON API behavior).
 */
export function formatEstimatorView(r, moneyFn, { includeRequestKeyWhenUnpriced = false } = {}) {
  const out = {
    received: true,
    price: r.price ? { low: moneyFn(r.price.low_cents), high: moneyFn(r.price.high_cents) } : null,
  };
  if (r.results?.buildings) {
    out.buildings = r.results.buildings;
    out.building_version = r.results.building_version;
    out.stories = r.results.stories;
    out.request_key = r.request_key;
    out.chosen = r.chosen_material || null;
  }
  if (r.results?.cards?.length) {
    if (r.results.financing) out.financing = r.results.financing;
    out.cards = r.results.cards.map((c) => ({
      name: c.name,
      description: c.description,
      low: moneyFn(c.low_cents),
      high: moneyFn(c.high_cents),
      monthly_low: c.monthly_low_cents != null ? moneyFn(c.monthly_low_cents) : null,
      monthly_high: c.monthly_high_cents != null ? moneyFn(c.monthly_high_cents) : null,
    }));
    out.roof = r.results.roof || null;
    out.financing_url = r.results.financing_url || '';
    out.request_key = r.request_key;
    out.chosen = r.chosen_material || null;
  } else if (includeRequestKeyWhenUnpriced) {
    out.request_key = r.request_key || '';
    out.chosen = r.chosen_material || null;
  }
  return out;
}

/**
 * Standard amortized monthly payment in integer cents from principal cents,
 * term in months, and APR in basis points (e.g. 650 = 6.50%).
 * Returns null if term or APR is blank/invalid — never invents a rate.
 */
export function calculateMonthlyPaymentCents(principalCents, months, aprBasisPoints) {
  const p = Number(principalCents);
  const n = Number(months);
  if (!Number.isSafeInteger(p) || p <= 0) return null;
  if (!Number.isInteger(n) || n < 1 || n > 360) return null;
  if (aprBasisPoints == null || String(aprBasisPoints).trim() === '') return null;
  const bp = Number(aprBasisPoints);
  if (!Number.isInteger(bp) || bp < 0 || bp > 5000) return null;

  if (bp === 0) return Math.round(p / n);
  const r = bp / 10000 / 12;
  const factor = Math.pow(1 + r, n);
  return Math.round((p * r * factor) / (factor - 1));
}
