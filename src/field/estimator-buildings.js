// An address-level aerial measurement cannot establish the dimensions of individual
// structures. Store this result as one versioned property estimate, separate from a measure.
import { BAND_LABEL, FOOTPRINT_MAX, FOOTPRINT_MIN, buildCards, roofFromFootprint, roofNumbers } from './estimator-pages.js';
import { fail } from '../crm/store.js';

export function financingDetails(flow) {
  return flow.financing_on && flow.financing_months && flow.financing_apr_bp != null
    ? { months: Number(flow.financing_months), aprBp: Number(flow.financing_apr_bp) } : null;
}

export function priceBuildings(est, structures, stories, gate, version = 1) {
  const { flow, materials } = est;
  const buildings = structures.map(({ name, footprint, pitch }) => {
    if (footprint != null && (footprint < FOOTPRINT_MIN || footprint > FOOTPRINT_MAX))
      fail(400, 'Each ground-floor area must be between ' + FOOTPRINT_MIN + ' and ' + FOOTPRINT_MAX + ' square feet.');
    const shape = footprint && pitch ? roofFromFootprint(footprint, pitch) : null;
    return { name, footprint, pitch, label: BAND_LABEL[pitch] || 'Pitch unknown', sqft: shape?.area_sqft ?? null, factor: shape?.factor ?? null };
  });
  const results = { buildings, building_version: version, stories };
  const held = reason => ({ decision: { show: false, reason }, results, roofSqft: null, roofSource: null, band: '' });
  if (!gate) return held('gate');
  if (!flow?.typed_footprint || buildings.some(b => !b.footprint)) return held('no_area');
  if (buildings.some(b => !b.pitch)) return held('no_choice');
  const roofSqft = buildings.reduce((n, b) => n + b.sqft, 0);
  const cards = buildCards({
    materials, buildings, stories, rangeLowerPct: flow.range_lower_pct, rangeUpperPct: flow.range_upper_pct,
    rounding: flow.rounding, financing: { on: flow.financing_on, months: flow.financing_months, apr_bp: flow.financing_apr_bp }
  });
  if (!cards.length) return held('no_price');
  const pitches = new Set(buildings.map(b => b.pitch));
  const band = pitches.size === 1 ? buildings[0].pitch : '';
  const roof = roofNumbers({ area_sqft: roofSqft, band, source: 'typed' });
  if (!band) roof.slope = 'Multiple slopes';
  const range = { low_cents: Math.min(...cards.map(c => c.low_cents)), high_cents: Math.max(...cards.map(c => c.high_cents)) };
  return {
    decision: { show: true, range }, roofSqft, roofSource: 'typed', band, results: {
      ...results, cards, roof,
      financing: financingDetails(flow), financing_url: flow.financing_on ? flow.financing_url : ''
    }
  };
}
