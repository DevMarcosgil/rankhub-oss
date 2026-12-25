// HOVER summarized JSON (published on developers.hover.to as version=summarized_json).
// Totals only. The file has no corners, so this does not draw a roof. Ridges and hips are one
// number in the file (ridges_hips.length) and stay one number here. Flashing is not copied onto
// wall flashing: the file does not say which edge it is.
import { fail } from '../crm/store.js';

const MAX_BYTES = 2 * 1024 * 1024;
const round2 = (n) => Math.round(n * 100) / 100;
const bad = (msg) => fail(400, `Not a readable HOVER summarized JSON file: ${msg}`);

function numberOf(v, label) {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').trim());
  if (!Number.isFinite(n)) bad(`${label} is not a number`);
  return n;
}

function lengthOf(block, label) {
  if (block == null) return null;
  if (typeof block !== 'object' || Array.isArray(block)) bad(`${label} is not an object`);
  if (!Object.prototype.hasOwnProperty.call(block, 'length') || block.length == null || block.length === '') return null;
  const n = numberOf(block.length, `${label}.length`);
  if (n < 0) bad(`${label}.length is below 0`);
  return round2(n);
}

function pitchOf(raw) {
  const s = String(raw ?? '').trim();
  const m = /^(\d+(?:\.\d+)?)(?:\s*\/\s*12)?$/.exec(s);
  if (!m) bad(`pitch "${s.slice(0, 20)}" is not a rise per 12`);
  const rise = Math.round(Number(m[1]));
  if (rise < 0 || rise > 24) bad(`pitch ${rise}/12 is outside 0-24`);
  return rise;
}

export function parseHoverSummarized(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  if (!buf.length) bad('the file is empty');
  if (buf.length > MAX_BYTES) fail(413, 'The JSON file must be 2 MB or less');
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const trimmed = text.trim();
  if (!trimmed) bad('the file is empty');
  if (trimmed.startsWith('<')) bad('this reader takes HOVER summarized JSON, not an XML file');
  let data;
  try { data = JSON.parse(trimmed); } catch { bad('it is not JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) bad('the JSON root is not an object');
  const roof = data.roof;
  if (!roof || typeof roof !== 'object' || Array.isArray(roof)) bad('it has no roof object');
  const facets = roof.roof_facets;
  if (!facets || typeof facets !== 'object' || Array.isArray(facets)) bad('it has no roof.roof_facets');
  const area = numberOf(facets.area, 'roof.roof_facets.area');
  if (!(area > 0) || area > 1e7) bad('roof.roof_facets.area must be above 0');
  const pitches = [];
  if (roof.pitch != null) {
    if (!Array.isArray(roof.pitch)) bad('roof.pitch is not a list');
    for (const row of roof.pitch) {
      if (!row || typeof row !== 'object') bad('a pitch row is not an object');
      const rise = pitchOf(row.roof_pitch);
      const rowArea = numberOf(row.area, 'roof.pitch.area');
      if (rowArea < 0) bad('a pitch area is below 0');
      pitches.push({ pitch: rise, area_sqft: round2(rowArea), squares: round2(rowArea / 100) });
    }
  }
  return {
    area: round2(area),
    facet_count: facets.total == null || facets.total === '' ? null : numberOf(facets.total, 'roof.roof_facets.total'),
    eave_ft: lengthOf(roof.gutters_eaves, 'roof.gutters_eaves'),
    rake_ft: lengthOf(roof.rakes, 'roof.rakes'),
    valley_ft: lengthOf(roof.valleys, 'roof.valleys'),
    step_ft: lengthOf(roof.step_flashing, 'roof.step_flashing'),
    ridges_hips_ft: lengthOf(roof.ridges_hips, 'roof.ridges_hips'),
    flashing_ft: lengthOf(roof.flashing, 'roof.flashing'),
    pitches,
    waste_factor: roof.waste_factor && typeof roof.waste_factor === 'object' ? roof.waste_factor : null,
    rest: data,
  };
}

const ZERO_KEYS = ['area_sqft', 'squares', 'eave_ft', 'rake_ft', 'ridge_ft', 'hip_ft', 'valley_ft', 'step_ft', 'wall_ft', 'transition_ft', 'parapet_ft', 'curb_ft'];

export function buildHoverMeasure(parsed, { filename = 'hover.json', sha256 = null } = {}) {
  const totals = Object.fromEntries(ZERO_KEYS.map((k) => [k, 0]));
  totals.area_sqft = parsed.area;
  totals.squares = round2(parsed.area / 100);
  const optional = ['eave_ft', 'rake_ft', 'valley_ft', 'step_ft'];
  const absent = [];
  for (const k of optional) {
    if (parsed[k] == null) { totals[k] = null; absent.push(k); }
    else totals[k] = parsed[k];
  }
  // The file does not split ridges from hips. Leave both at 0 and keep the combined length beside them.
  totals.ridges_hips_ft = parsed.ridges_hips_ft;
  if (parsed.ridges_hips_ft == null) absent.push('ridges_hips_ft');
  totals.flashing_ft = parsed.flashing_ft;
  if (parsed.flashing_ft == null) absent.push('flashing_ft');
  const by_pitch = parsed.pitches.slice().sort((a, b) => a.pitch - b.pitch);
  let pitched = 0;
  let flat = 0;
  for (const row of by_pitch) {
    if (row.pitch === 0) flat += row.area_sqft;
    else pitched += row.area_sqft;
  }
  if (!by_pitch.length) pitched = parsed.area;
  totals.area_pitched_sqft = round2(pitched);
  totals.area_flat_sqft = round2(flat);
  totals.squares_pitched = round2(pitched / 100);
  totals.squares_flat = round2(flat / 100);
  const top = by_pitch.slice().sort((a, b) => b.area_sqft - a.area_sqft || a.pitch - b.pitch)[0];
  totals.predominant_pitch = top ? `${top.pitch}/12` : null;
  totals.by_pitch = by_pitch;
  totals.facets = 0;
  totals.waste = null;
  const pitchSum = round2(by_pitch.reduce((s, r) => s + r.area_sqft, 0));
  const walls = parsed.rest.area && typeof parsed.rest.area === 'object' ? parsed.rest.area : null;
  return {
    facets: [],
    edges: [],
    totals,
    waste_pct_recommended: null,
    meta: {
      vendor: 'hover',
      format: 'summarized_json',
      geometry: 'none',
      filename: String(filename || 'hover.json').replace(/[\u0000-\u001f]/g, ' ').slice(0, 120),
      sha256,
      facet_count: parsed.facet_count,
      absent,
      unsplit: ['ridge_ft', 'hip_ft'],
      mapping: {
        'roof.roof_facets.area': 'area_sqft',
        'roof.gutters_eaves.length': 'eave_ft',
        'roof.rakes.length': 'rake_ft',
        'roof.valleys.length': 'valley_ft',
        'roof.step_flashing.length': 'step_ft',
        'roof.ridges_hips.length': 'ridges_hips_ft',
        'roof.flashing.length': 'flashing_ft',
      },
      pitch_area_sqft: pitchSum,
      pitch_area_gap: by_pitch.length ? round2(parsed.area - pitchSum) : null,
      waste_factor: parsed.waste_factor,
      walls,
      openings: parsed.rest.openings ?? null,
      siding_waste: parsed.rest.siding_waste ?? null,
      trim: parsed.rest.trim ?? null,
      roofline: parsed.rest.roofline ?? null,
      corners: parsed.rest.corners ?? null,
    },
  };
}
