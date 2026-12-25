// src/field/roofr-exterior-gla.js — Roofr parity fix (PR #542 review finding):
// Removes the unsourced 6-inch exterior wall default from headline square footage.
// Headline GLA stays "Inside the walls" until the user explicitly enters a wall
// thickness (> 0 and <= 24 inches), preventing invented area numbers.

export const MIN_WALL_IN = 0.5;
export const MAX_WALL_IN = 24;

/**
 * Parses an explicit exterior wall thickness in inches.
 * Returns null when omitted/blank/zero — NEVER invents a 6-inch default.
 */
export function parseExplicitWallThickness(raw) {
  if (raw == null) return null;
  const n = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
  if (n === 0) return null;
  if (!Number.isFinite(n) || n < MIN_WALL_IN || n > MAX_WALL_IN) {
    throw new Error(`Exterior wall thickness must be between ${MIN_WALL_IN} and ${MAX_WALL_IN} inches`);
  }
  return Math.round(n * 100) / 100;
}

/**
 * Builds the dual GLA summary (inside vs. outside the walls) without inventing
 * an unsourced wall thickness.
 *
 * @param {number} insideSqFt - Measured interior floor area sum
 * @param {object} opts
 * @param {number|string|null} opts.exteriorWallIn - Explicit user-entered wall thickness (inches)
 * @param {(wallIn: number) => number} opts.computeExteriorSqFt - Geometry union calculator (from gla-math.js)
 */
export function buildGlaHeadline(insideSqFt, { exteriorWallIn = null, computeExteriorSqFt = null } = {}) {
  const inside = Math.max(0, Math.round(Number(insideSqFt || 0) * 100) / 100);
  const wallIn = parseExplicitWallThickness(exteriorWallIn);

  if (wallIn == null || typeof computeExteriorSqFt !== 'function') {
    return {
      headline_sqft: inside,
      headline_basis: 'inside_walls',
      headline_label: 'Inside the walls',
      inside_sqft: inside,
      outside_sqft: null,
      exterior_wall_in: null,
      note: 'Enter an explicit exterior wall thickness to calculate outside-wall square footage.',
    };
  }

  const outside = Math.max(0, Math.round(Number(computeExteriorSqFt(wallIn) || 0) * 100) / 100);
  return {
    headline_sqft: outside,
    headline_basis: 'outside_walls',
    headline_label: `Outside the walls (${wallIn}" wall)`,
    inside_sqft: inside,
    outside_sqft: outside,
    exterior_wall_in: wallIn,
    note: `Includes ${wallIn}-inch exterior walls entered on this estimate.`,
  };
}
