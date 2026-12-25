// src/field/estimator-core.js — the Instant Estimator's pure rules (migration 258). No database, no network, no defaults:
// every number that can reach a homeowner is built here from values the owner typed, and only when all three gates hold.
//   1. the accuracy gate passes   (the workspace has at least GATE_REQUIRED measures with accuracy='verified')
//   2. the owner typed a price    (a low and a high price per roofing square for that material and slope band)
//   3. a roof area exists         (a drawn measure for that address)
// Money is integer cents. A square is 100 sq ft of roof surface.
import { REQUIRED } from './measure-gate.js';

export const GATE_REQUIRED = REQUIRED; // 4, the same number runGate() needs before it writes 'verified'
export const MATERIALS = { shingle: 'Shingle', metal: 'Metal', tpo: 'TPO', pvc: 'PVC' };
export const BANDS = { low: 'Low slope (up to 4/12)', medium: 'Medium slope (5/12 to 8/12)', steep: 'Steep (9/12 and up)' };
export const LOCK_REASONS = ['gate', 'no_price', 'no_area', 'no_choice'];
export const MAX_CENTS_PER_SQ = 100000000; // one million dollars a square in cents: a typo guard, not a price

export function bandOfPitch(pitch) {
  const p = Number(pitch);
  if (!Number.isFinite(p) || p < 0) return null;
  return p <= 4 ? 'low' : p <= 8 ? 'medium' : 'steep';
}

// The slope band of a measure's totals: the band holding the most roof area (totals.by_pitch = [{ pitch, area_sqft }]).
export function bandOfTotals(totals) {
  const by = Array.isArray(totals?.by_pitch) ? totals.by_pitch : [];
  const share = {};
  for (const b of by) { const band = bandOfPitch(b.pitch); if (band) share[band] = (share[band] || 0) + Number(b.area_sqft || 0); }
  const top = Object.entries(share).sort((a, b) => b[1] - a[1])[0];
  return top && top[1] > 0 ? top[0] : null;
}

// "450", "450.5" and a leading dollar sign with commas are read as dollars and returned as whole cents; anything else is null. No floating-point money.
export function centsOfDollars(text) {
  const s = String(text ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 100 + Number(((m[2] || '') + '00').slice(0, 2));
}

export const squaresOf = (areaSqft) => Number(areaSqft) / 100;

// area × price per square, rounded to a whole cent. Both ends are integers or the call throws.
export function priceRange({ areaSqft, lowCentsPerSq, highCentsPerSq }) {
  const area = Number(areaSqft);
  if (!(area > 0) || !Number.isFinite(area)) throw new Error('A roof area above 0 is required');
  for (const v of [lowCentsPerSq, highCentsPerSq]) if (!Number.isSafeInteger(v) || v <= 0 || v > MAX_CENTS_PER_SQ) throw new Error('Prices are whole cents above 0');
  if (highCentsPerSq < lowCentsPerSq) throw new Error('The high price cannot be below the low price');
  const squares = squaresOf(area);
  return { squares: Math.round(squares * 100) / 100, low_cents: Math.round(squares * lowCentsPerSq), high_cents: Math.round(squares * highCentsPerSq) };
}

// The one decision. `gate` is a boolean, `price` is the owner's row ({ low_cents_per_sq, high_cents_per_sq }) or null, `area`
// is { area_sqft } or null. Returns { show: true, range } or { show: false, reason }. Checked in order: gate, choice, price, area.
export function decide({ gate, price, area, material, band }) {
  if (!gate) return { show: false, reason: 'gate' };
  if (!MATERIALS[material] || !BANDS[band]) return { show: false, reason: 'no_choice' };
  const low = price ? Number(price.low_cents_per_sq) : NaN; const high = price ? Number(price.high_cents_per_sq) : NaN;
  if (!price || !Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low <= 0) return { show: false, reason: 'no_price' };
  if (!area || !(Number(area.area_sqft) > 0)) return { show: false, reason: 'no_area' };
  return { show: true, range: priceRange({ areaSqft: area.area_sqft, lowCentsPerSq: low, highCentsPerSq: high }) };
}

export const normAddress = (a) => String(a ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function parseQuestions(text) {
  return String(text ?? '').split(/\r?\n/).map((l) => l.trim().slice(0, 120)).filter(Boolean).slice(0, 5);
}
