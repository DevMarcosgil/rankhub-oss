// public/field-geometry.js — pure roof geometry shared by the browser (import './field-geometry.js' from /static/) and the
// server (src/field/geometry.js re-exports this file). No DOM, no Node built-ins, no DB. Coordinates in are WGS84 [lng, lat];
// lengths out are feet (international foot, 0.3048 m) and areas square feet. Spec: roofr-chain-design Stage A "Math";
// shapes: roofr-contracts §4. Distances use a local east-north plane around the ring centroid with the WGS84 ellipsoid's
// radii of curvature (N for east, M for north) — exact to better than 0.02 ft on a 3,600 ft span (checked against Vincenty).
// Measurement contract (2026-10-30, Roofr parity RF-01; docs/re/roofr/walk-2026-10-30/HOW-IT-WORKS-estimator.md 1a): fourteen
// named fields in three unit groups. Linear feet: ten edge lengths. Square feet and squares: the pitched roof area and the
// flat roof area, each stored in both units (squares = sqft / 100; linkAreas keeps the pair equal). area_sqft and squares
// stay as the totals (pitched + flat) that every older reader, KPI, per-square price and waste table uses. A catalog item
// maps to one or more fields of ONE group and sums them (src/field/catalog.js quantityOf).
export const MEASURE_GROUPS = {
  lf: ['eave_ft', 'valley_ft', 'wall_ft', 'step_ft', 'curb_ft', 'ridge_ft', 'rake_ft', 'hip_ft', 'transition_ft', 'parapet_ft'],
  sqft: ['area_pitched_sqft', 'area_flat_sqft', 'area_sqft'],
  squares: ['squares_pitched', 'squares_flat', 'squares'],
};
export const GROUP_UNIT = { lf: 'ft', sqft: 'sqft', squares: 'squares' };
export const GROUP_LABEL = { lf: 'Linear feet', sqft: 'Square feet', squares: 'Squares (100 sqft)' };
export const MEASURE_FIELDS = [...MEASURE_GROUPS.lf, 'area_pitched_sqft', 'area_flat_sqft', 'squares_pitched', 'squares_flat']; // the fourteen of the contract
// Every key a measurement stores. The first eleven are the pre-2026-10-30 list in its old order (CSV header, forms,
// older rows keep their shape); the five after them are the additions. A later addition goes at the end.
export const LEGACY_MEASURE_KEYS = ['area_sqft', 'squares', 'eave_ft', 'rake_ft', 'ridge_ft', 'hip_ft', 'valley_ft', 'step_ft', 'wall_ft', 'transition_ft', 'parapet_ft'];
export const MEASURE_KEYS = [...LEGACY_MEASURE_KEYS, 'curb_ft', 'area_pitched_sqft', 'area_flat_sqft', 'squares_pitched', 'squares_flat'];
export const groupOfKey = k => Object.keys(MEASURE_GROUPS).find(g => MEASURE_GROUPS[g].includes(k)) || null;
export const EDGE_TYPES = ['eave', 'rake', 'ridge', 'hip', 'valley', 'step', 'wall', 'transition', 'parapet', 'curb']; // step = step flashing, wall = wall flashing, curb = curb flashing (last: the 1-9 keyboard shortcuts keep their edge)
export const PITCH_MIN = 0, PITCH_MAX = 18; // rise per 12, integers; 0 = flat
export const SLOPED_EDGES = ['rake', 'hip', 'valley']; // get the pitch correction; the rest are measured as drawn
export const BASE_EDGES = ['step', 'wall', 'transition', 'parapet', 'curb']; // horizontal lines a facet can run downhill across when it has no eave
export const PITCH_SOURCES = ['drawn', 'lidar', 'unverified'];
export const FT_PER_M = 1 / 0.3048;
export const SNAP_FT = 0.5;

const A = 6378137, F = 1 / 298.257223563, E2 = F * (2 - F), RAD = Math.PI / 180;

export const round2 = n => Math.round(Number(n) * 100) / 100;
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export function metersPerDegree(lat) {
  const s = Math.sin(lat * RAD), d = 1 - E2 * s * s;
  const N = A / Math.sqrt(d), M = A * (1 - E2) / Math.pow(d, 1.5);
  return { lon: RAD * N * Math.cos(lat * RAD), lat: RAD * M };
}
export function openRing(ring) {
  const r = (Array.isArray(ring) ? ring : []).map(p => [Number(p[0]), Number(p[1])]);
  if (r.length > 1) { const a = r[0], b = r[r.length - 1]; if (a[0] === b[0] && a[1] === b[1]) r.pop(); }
  return r;
}
export function centroid(ring) {
  const r = openRing(ring); let x = 0, y = 0;
  for (const p of r) { x += p[0]; y += p[1]; }
  return r.length ? [x / r.length, y / r.length] : [0, 0];
}
export function enuFeet(origin, pt) {
  const k = metersPerDegree(origin[1]);
  return [(pt[0] - origin[0]) * k.lon * FT_PER_M, (pt[1] - origin[1]) * k.lat * FT_PER_M];
}
export function offsetLngLat(origin, eastFt, northFt) {
  const k = metersPerDegree(origin[1]);
  return [origin[0] + eastFt / FT_PER_M / k.lon, origin[1] + northFt / FT_PER_M / k.lat];
}
export function planAreaSqft(ring) {
  const r = openRing(ring); if (r.length < 3) return 0;
  const o = centroid(r); const xy = r.map(p => enuFeet(o, p)); let s = 0;
  for (let i = 0; i < xy.length; i++) { const [x1, y1] = xy[i], [x2, y2] = xy[(i + 1) % xy.length]; s += x1 * y2 - x2 * y1; }
  return Math.abs(s) / 2;
}
export function slopeFactor(pitch) { const p = pitch == null ? 0 : Number(pitch); return Math.sqrt(1 + (p / 12) ** 2); }
export function trueArea(planSqft, pitch) { return Number(planSqft) * slopeFactor(pitch); }
// True edge length: plan length x sqrt(1 + ((pitch/12) cos phi)^2), phi = angle between the edge's plan bearing and the facet's
// downslope azimuth (|cos|, direction of travel does not matter). Rake parallel to the fall = full slope factor, eave = 1.
// Azimuth unknown -> the full factor (the rake case).
export function edgeLengthFt(a, b, pitch = null, downslopeAzimuthDeg = null) {
  const [x, y] = enuFeet(a, b); const plan = Math.hypot(x, y);
  if (pitch == null) return plan;
  if (downslopeAzimuthDeg == null || !Number.isFinite(Number(downslopeAzimuthDeg))) return plan * slopeFactor(pitch);
  if (plan === 0) return 0;
  const bearing = Math.atan2(x, y); const c = Math.abs(Math.cos(bearing - Number(downslopeAzimuthDeg) * RAD));
  return plan * Math.sqrt(1 + ((Number(pitch) / 12) * c) ** 2);
}
export function snapVertex(pt, ring, ft = SNAP_FT) {
  for (const v of openRing(ring)) if (edgeLengthFt(v, pt) <= ft) return [v[0], v[1]];
  return pt;
}
function cross(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
function segmentsCross(p1, p2, p3, p4) {
  const d1 = cross(p3, p4, p1), d2 = cross(p3, p4, p2), d3 = cross(p1, p2, p3), d4 = cross(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
export function isSimpleRing(ring) {
  const r = openRing(ring), n = r.length; if (n < 3) return false;
  const o = centroid(r); const xy = r.map(p => enuFeet(o, p));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (j === i + 1 || (i === 0 && j === n - 1)) continue; // adjacent segments share a vertex by design
    if (segmentsCross(xy[i], xy[(i + 1) % n], xy[j], xy[(j + 1) % n])) return false;
  }
  return true;
}
function longestEdge(xy) {
  let best = 0, len = -1;
  for (let i = 0; i < xy.length; i++) { const j = (i + 1) % xy.length; const l = Math.hypot(xy[j][0] - xy[i][0], xy[j][1] - xy[i][1]); if (l > len) { len = l; best = i; } }
  return best;
}
// Downslope direction of a facet: perpendicular to its eave when one is given ([a, b] lng/lat), else to its longest edge (the
// eave, on nearly every roof), pointing away from the facet's centroid. Degrees clockwise from north; 0 = water runs north.
// Roofr's slopeDirection is the eave normal (T1 side-by-side 2026-10-31), which is why a tagged eave wins over the longest side.
export function azimuthDeg(ring, eave = null) {
  const r = openRing(ring); if (r.length < 3) return 0;
  const o = centroid(r); const xy = r.map(p => enuFeet(o, p));
  let a, b;
  if (eave && eave.length === 2) { a = enuFeet(o, eave[0]); b = enuFeet(o, eave[1]); }
  else { const i = longestEdge(xy), j = (i + 1) % xy.length; a = xy[i]; b = xy[j]; }
  const dx = b[0] - a[0], dy = b[1] - a[1];
  if (dx === 0 && dy === 0) return 0;
  const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  let nx = dy, ny = -dx; // one of the two normals; the centroid is at (0, 0) in these coordinates
  if (nx * mid[0] + ny * mid[1] < 0) { nx = -nx; ny = -ny; }
  return Math.round(((Math.atan2(nx, ny) / RAD) + 360) % 360 * 10) / 10;
}
// The azimuth a facet's edges are corrected against: a LiDAR fit keeps its own; a drawn facet falls toward its longest side
// tagged eave (explicit tags only, so an untagged drawing behaves as before), else toward its longest side.
export function facetAzimuthDeg(f, edges = [], typeById = {}) {
  if (f?.pitch_source === 'lidar' && f.azimuth_deg !== null && Number.isFinite(Number(f.azimuth_deg))) return Number(f.azimuth_deg);
  const ring = f?.ring || [];
  // The longest eave of the facet gives the downslope. An explicit 'eave' tag wins over the derived default (outer side =
  // eave, shared side = ridge); the default still counts when nothing is tagged, so a save with no tags and a later pitch
  // job that reads the stored types agree (final1 CI 2026-10-31: 0 at save, 180 after the LiDAR run on the same facet).
  const longest = (pick) => { let best = null, len = -1; for (const e of edges) { if (!pick(e) || !(e.facet_ids || []).includes(f?.id)) continue; const l = edgeLengthFt(e.a, e.b); if (l > len) { len = l; best = e; } } return best; };
  const best = longest((e) => typeById[e.id] === 'eave') || longest((e) => !EDGE_TYPES.includes(typeById[e.id]) && e.type === 'eave');
  if (best) return azimuthDeg(ring, [best.a, best.b]);
  // No eave: the eave line is step or wall flashing because a lower roof butts into that wall (T6 side-by-side 2026-10-31,
  // the main roof's east face: the longest side, a hip, became the base and that hip came out 1.4 ft longer than Roofr's).
  // Flashing, transition, parapet and curb edges are measured as drawn, i.e. horizontal, so the longest one is the base;
  // a facet with only a ridge (tagged or shared) runs downhill away from it. The longest side stays the last resort.
  const base = longest((e) => BASE_EDGES.includes(typeById[e.id]));
  if (base) return azimuthDeg(ring, [base.a, base.b]);
  const ridge = longest((e) => typeById[e.id] === 'ridge') || longest((e) => !EDGE_TYPES.includes(typeById[e.id]) && e.type === 'ridge');
  if (ridge) return Math.round((azimuthDeg(ring, [ridge.a, ridge.b]) + 180) % 360 * 10) / 10;
  return azimuthDeg(ring);
}
// Facet ids must be UUID v4: the editor's draw library (Terra Draw) refuses any other feature id ("Feature must match the id
// strategy"), seen live when facets were saved through the API with ids r1..r4 (T1 side-by-side 2026-10-31). Keep a UUID, mint one otherwise.
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function ensureUuid(id) {
  if (typeof id === 'string' && UUID4.test(id)) return id;
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3) | 8).toString(16); });
}
export function edgeKey(a, b) {
  const f = p => `${Number(p[0]).toFixed(7)},${Number(p[1]).toFixed(7)}`;
  const [s, t] = [f(a), f(b)].sort();
  return `${s}|${t}`;
}
const nearPt = (p, q, ft) => edgeLengthFt(p, q) <= ft;
export function sameSegment(e, a, b, ft = SNAP_FT) { return (nearPt(e.a, a, ft) && nearPt(e.b, b, ft)) || (nearPt(e.a, b, ft) && nearPt(e.b, a, ft)); }
// Every ring segment is an edge; two segments whose endpoints coincide within SNAP_FT merge into one edge shared by two
// facets. Types come from typeById (edge id → type); a shared edge defaults to ridge, an outer edge to eave. Sloped edge
// lengths carry the steepest adjacent facet's pitch.
export function deriveEdges(facets, typeById = {}) {
  /** @type {Array<{ a: number[], b: number[], facet_ids: any[], id?: string, type?: string }>} */
  const edges = [];
  for (const f of facets) {
    const r = openRing(f.ring);
    for (let i = 0; i < r.length; i++) {
      const a = r[i], b = r[(i + 1) % r.length];
      const hit = edges.find(e => sameSegment(e, a, b));
      if (hit) { if (!hit.facet_ids.includes(f.id)) hit.facet_ids.push(f.id); }
      else edges.push({ a: [a[0], a[1]], b: [b[0], b[1]], facet_ids: [f.id] });
    }
  }
  const byId = Object.fromEntries(facets.map(f => [f.id, f]));
  for (const e of edges) { e.id = edgeKey(e.a, e.b); e.type = EDGE_TYPES.includes(typeById[e.id]) ? typeById[e.id] : (e.facet_ids.length > 1 ? 'ridge' : 'eave'); }
  const azOf = Object.fromEntries(facets.map(f => [f.id, facetAzimuthDeg(f, edges, typeById)]));
  return edges.map(e => {
    const id = e.id;
    const type = e.type;
    // Only SLOPED_EDGES (rake, hip, valley) run down the roof plane; each is corrected per adjacent facet through its angle to
    // that facet's downslope azimuth (facetAzimuthDeg), and an edge shared by two facets takes the larger of the two factors,
    // as Roofr does (T1 side-by-side 2026-10-31: both of its valley multipliers equalled the steeper-projected facet). Every
    // other type (eave, ridge, step, wall, transition, parapet) is measured as drawn (spec roofr-chain-design SLOPED_EDGES).
    let length = edgeLengthFt(e.a, e.b);
    if (SLOPED_EDGES.includes(type)) {
      const plan = length;
      const factors = e.facet_ids.map(fid => { const f = byId[fid]; return plan > 0 ? edgeLengthFt(e.a, e.b, Number(f?.pitch ?? 0), azOf[fid]) / plan : 1; });
      length = plan * Math.max(1, ...factors);
    }
    return { id, type, a: e.a, b: e.b, length_ft: round2(length), facet_ids: e.facet_ids };
  });
}
// Waste rows for the report: 0, 10, the recommendation, 12, 15, 17, 20 percent (sorted, no duplicates). Recommended waste =
// clamp(5 + 0.6 × (hip_ft + valley_ft) / eave_ft × 10, 8, 22), 2 dp — more hips and valleys per foot of eave mean more cuts.
// No eave (or none drawn yet) → the floor, 8. Marcos can override per proposal.
export function wasteTable(totals) {
  const eave = Number(totals.eave_ft || 0), cuts = Number(totals.hip_ft || 0) + Number(totals.valley_ft || 0), area = Number(totals.area_sqft || 0);
  const recommended = eave > 0 ? clamp(round2(5 + 0.6 * (cuts / eave) * 10), 8, 22) : 8;
  const pcts = [...new Set([0, 10, recommended, 12, 15, 17, 20])].sort((x, y) => x - y);
  return { recommended, rows: pcts.map(pct => ({ pct, recommended: pct === recommended, area_sqft: round2(area * (1 + pct / 100)), squares: round2(area * (1 + pct / 100) / 100) })) };
}
function byPitchOf(facets) {
  const by = new Map();
  for (const f of facets) { const p = Number(f.pitch ?? 0); by.set(p, (by.get(p) || 0) + Number(f.area_sqft || 0)); }
  return [...by].sort((x, y) => x[0] - y[0]).map(([pitch, area]) => ({ pitch, area_sqft: round2(area), squares: round2(area / 100) }));
}
function predominant(by_pitch) {
  const top = by_pitch.slice().sort((x, y) => y.area_sqft - x.area_sqft || x.pitch - y.pitch)[0];
  return top ? `${top.pitch}/12` : null;
}
// Roofr lane 4: the report's area lines. A facet may carry two flags (true or absent, never stored as false): two_story (a roof
// plane above the first storey, harder to reach) and two_layer (a second layer of shingles to tear off). flat = pitch 0/12,
// pitched = everything else; the four numbers are true roof-surface sq ft and live beside the totals, not in MEASURE_KEYS,
// so nothing that loops over MEASURE_KEYS (CSV header, gate, catalog measure keys) changes.
export const AREA_LINE_KEYS = ['area_flat_sqft', 'area_pitched_sqft', 'area_two_story_sqft', 'area_two_layer_sqft'];
export function areaLines(facets = []) {
  const a = { area_flat_sqft: 0, area_pitched_sqft: 0, area_two_story_sqft: 0, area_two_layer_sqft: 0 };
  for (const f of facets) {
    const sq = Number(f.area_sqft || 0);
    if (Number(f.pitch ?? 0) === 0) a.area_flat_sqft += sq; else a.area_pitched_sqft += sq;
    if (f.two_story === true) a.area_two_story_sqft += sq;
    if (f.two_layer === true) a.area_two_layer_sqft += sq;
  }
  for (const k of AREA_LINE_KEYS) a[k] = round2(a[k]);
  return a;
}
export function totalsOf(facets, edges) {
  const t = Object.fromEntries(MEASURE_KEYS.map(k => [k, 0]));
  for (const f of facets) t.area_sqft += Number(f.area_sqft || 0);
  for (const e of edges) { const k = `${e.type}_ft`; if (k in t) t[k] += Number(e.length_ft || 0); }
  for (const k of MEASURE_KEYS) t[k] = round2(t[k]);
  t.squares = round2(t.area_sqft / 100);
  // The contract's area fields: pitched (any pitch above 0/12) and flat, in sq ft and in squares.
  const al = areaLines(facets);
  t.area_pitched_sqft = al.area_pitched_sqft; t.area_flat_sqft = al.area_flat_sqft;
  t.squares_pitched = round2(al.area_pitched_sqft / 100); t.squares_flat = round2(al.area_flat_sqft / 100);
  const by_pitch = byPitchOf(facets);
  const flagged = facets.some(f => f.two_story === true || f.two_layer === true); // plain one-story, one-layer measures keep the exact old totals shape
  return { ...t, ...(flagged ? areaLines(facets) : {}), facets: facets.length, predominant_pitch: predominant(by_pitch), by_pitch, waste: wasteTable(t).rows };
}
// The area group, linked. Pitched and flat each take their sq ft when given (above 0), else their squares × 100; a record
// with only the old totals (area_sqft or squares) puts them on the pitched side, or on the flat side when the roof is 0/12
// (the flat option, a by_pitch bucket at 0, or predominant_pitch '0/12'). area_sqft and squares then read pitched + flat.
// Pure, 2 dp, never throws; every number out is 0 or more.
export function linkAreas(t = {}, { flat = null } = {}) {
  const n = k => { const v = Number(String(t?.[k] ?? '').replace(/,/g, '')); return Number.isFinite(v) && v > 0 ? v : 0; };
  let pitched = n('area_pitched_sqft') || n('squares_pitched') * 100;
  let flatSq = n('area_flat_sqft') || n('squares_flat') * 100;
  if (!pitched && !flatSq) {
    const total = n('area_sqft') || n('squares') * 100;
    const buckets = Array.isArray(t?.by_pitch) ? t.by_pitch : [];
    if (total && buckets.length) {
      const f = buckets.filter(b => Number(b.pitch) === 0).reduce((a, b) => a + Number(b.area_sqft || 0), 0);
      flatSq = Math.min(total, Math.max(0, f)); pitched = total - flatSq;
    } else if (total) {
      const isFlat = flat != null ? !!flat : String(t?.predominant_pitch || '') === '0/12';
      if (isFlat) flatSq = total; else pitched = total;
    }
  }
  const out = { area_pitched_sqft: round2(pitched), area_flat_sqft: round2(flatSq) };
  out.area_sqft = round2(out.area_pitched_sqft + out.area_flat_sqft);
  out.squares = round2(out.area_sqft / 100); out.squares_pitched = round2(out.area_pitched_sqft / 100); out.squares_flat = round2(out.area_flat_sqft / 100);
  return out;
}
// A stored or typed totals record read on the current contract. An older row (eleven keys, maybe the lane-4 area lines)
// gains the linked area fields and, when it is a complete measure (every legacy key present), curb_ft 0: nothing could be
// drawn as a curb before the type existed. A sparse record (a template preview's typed numbers) stays sparse, so a field
// that was not typed still reads "not measured". null, a non-object or a record with no measure key at all → null.
export function normalizeTotals(t) {
  const has = k => t[k] != null && String(t[k]).trim() !== '';
  if (!t || typeof t !== 'object' || !MEASURE_KEYS.some(has)) return null;
  const out = { ...t };
  if ([...MEASURE_GROUPS.sqft, ...MEASURE_GROUPS.squares].some(has)) Object.assign(out, linkAreas(t));
  if (out.curb_ft == null && LEGACY_MEASURE_KEYS.every(k => t[k] != null)) out.curb_ft = 0;
  return out;
}
// Typed totals (source 'manual'): any of MEASURE_KEYS as numbers ≥ 0 (strings accepted). The area group is linked
// (linkAreas): pitched / flat in sq ft or squares, and the old area_sqft / squares pair still works (it counts as pitched,
// or as flat with pitch 0). An optional single pitch becomes the pitched by_pitch bucket; a flat area adds the 0/12 bucket.
// Throws Error('<key> …') on bad input.
export function manualTotals(input = {}) {
  const t = Object.fromEntries(MEASURE_KEYS.map(k => [k, 0]));
  for (const k of MEASURE_KEYS) {
    if (input[k] === undefined || input[k] === null || String(input[k]).trim() === '') continue;
    const n = Number(String(input[k]).replace(/,/g, ''));
    if (!Number.isFinite(n) || n < 0 || n > 10000000) throw new Error(`${k} must be a number of 0 or more`);
    t[k] = round2(n);
  }
  let pitch = null;
  if (input.pitch !== undefined && input.pitch !== null && String(input.pitch).trim() !== '') {
    const p = Number(input.pitch);
    if (!Number.isInteger(p) || p < PITCH_MIN || p > PITCH_MAX) throw new Error(`Pitch must be a whole number from ${PITCH_MIN} to ${PITCH_MAX}`);
    pitch = p;
  }
  Object.assign(t, linkAreas(t, { flat: pitch == null ? null : pitch === 0 }));
  const by_pitch = [];
  if (t.area_flat_sqft > 0) by_pitch.push({ pitch: 0, area_sqft: t.area_flat_sqft, squares: t.squares_flat });
  if (pitch != null) {
    const b = by_pitch.find(x => x.pitch === pitch);
    if (b) { b.area_sqft = round2(b.area_sqft + t.area_pitched_sqft); b.squares = round2(b.area_sqft / 100); }
    else by_pitch.push({ pitch, area_sqft: t.area_pitched_sqft, squares: t.squares_pitched });
  }
  by_pitch.sort((a, b) => a.pitch - b.pitch);
  return { ...t, facets: 0, predominant_pitch: predominant(by_pitch), by_pitch, waste: wasteTable(t).rows };
}
// Browser-made corners carry at most 9 decimals (~0.1 mm): the vendored Terra Draw refuses more in addFeatures.
const deg9 = p => [Math.round(p[0] * 1e9) / 1e9, Math.round(p[1] * 1e9) / 1e9];
// Reflect a ring across the line through its longest edge: the other half of a gable in one click.
export function mirrorRing(ring) {
  const r = openRing(ring); if (r.length < 3) return r;
  const o = centroid(r); const xy = r.map(p => enuFeet(o, p));
  const i = longestEdge(xy), j = (i + 1) % xy.length;
  const [px, py] = xy[i]; const dx = xy[j][0] - px, dy = xy[j][1] - py; const l2 = dx * dx + dy * dy || 1;
  return xy.map(([x, y]) => {
    const t = ((x - px) * dx + (y - py) * dy) / l2; const fx = px + t * dx, fy = py + t * dy; // foot of the perpendicular
    return deg9(offsetLngLat(o, 2 * fx - x, 2 * fy - y));
  }).reverse(); // reversing keeps the winding direction after a reflection
}
export function offsetRing(ring, eastFt, northFt) {
  const r = openRing(ring); const o = centroid(r);
  return r.map(p => { const [x, y] = enuFeet(o, p); return deg9(offsetLngLat(o, x + eastFt, y + northFt)); });
}
// r12 BQ-27: grid snap for the DIY draw tool. Every corner moves to the nearest point of a square grid of stepFt feet
// anchored at `origin` (the job location) and turned with the map: bearingDeg is the map's rotation, so the grid lines
// stay parallel to the screen edges after "Rotate". Pure; the server never snaps (it saves what was drawn).
export function snapToGrid(ring, origin, stepFt = 1, bearingDeg = 0) {
  const step = Number(stepFt); if (!(step > 0)) return openRing(ring);
  const t = (Number(bearingDeg) || 0) * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
  return openRing(ring).map(p => {
    const [e, n] = enuFeet(origin, p);
    const u = Math.round((e * c - n * s) / step) * step, v = Math.round((e * s + n * c) / step) * step; // screen axes
    return deg9(offsetLngLat(origin, u * c + v * s, -u * s + v * c));
  });
}
// Roofr lane 1: turn one facet about its own centroid. deg is clockwise seen from above (a compass turn); the ring is moved on
// the local east-north plane, so the plan area stays the same to well under 0.01 sq ft. 0 degrees (or a bad number) leaves it as drawn.
export function rotateRing(ring, deg) {
  const r = openRing(ring); if (r.length < 3) return r;
  const a = (Number(deg) || 0) * RAD; if (!a) return r;
  const o = centroid(r), c = Math.cos(a), s = Math.sin(a);
  return r.map(p => { const [x, y] = enuFeet(o, p); return deg9(offsetLngLat(o, x * c + y * s, -x * s + y * c)); });
}
// r12 BQ-27: "Apply pitch to all facets". Locked facets keep theirs; a changed facet becomes a drawn pitch again.
export function applyPitchToAll(facets, pitch) {
  const p = Number(pitch);
  if (!Number.isInteger(p) || p < PITCH_MIN || p > PITCH_MAX) return facets;
  return facets.map(f => (f.pitch_locked ? f : { ...f, pitch: p, pitch_source: 'drawn', lidar: null, pitch_drawn: null }));
}
// Roofr side-by-side G6 (2026-10-31): the Facets panel lists every pitch in use with how many facets sit on it and their
// area, flattest first; each row gets an "apply to all" control. Area is the computed slope area when present, else 0.
// Roofr help center HC-08a (2026-10-31): "Delete pitch" / "Delete all pitches". RankHub has no unset pitch, so a deleted pitch is
// 0/12 (flat, plan area), drawn and unlocked. ids = the facets to clear (their lock is the user's own click, so it is lifted);
// no ids = every unlocked facet, the same rule as applyPitchToAll.
export function clearPitch(facets, ids = null) {
  const pick = ids ? new Set(ids.map(String)) : null;
  return (facets || []).map((f) => {
    if (pick ? !pick.has(String(f.id)) : f.pitch_locked) return f;
    return { ...f, pitch: 0, pitch_source: 'drawn', lidar: null, pitch_drawn: null, pitch_locked: false };
  });
}
export function pitchSummary(facets) {
  const by = new Map();
  for (const f of facets || []) {
    const p = Number(f.pitch); if (!Number.isInteger(p)) continue;
    const row = by.get(p) || { pitch: p, count: 0, area_sqft: 0 };
    row.count += 1; row.area_sqft = Math.round((row.area_sqft + (Number(f.area_sqft) || 0)) * 100) / 100;
    by.set(p, row);
  }
  return [...by.values()].sort((a, b) => a.pitch - b.pitch);
}
// Roofr side-by-side G7 (2026-10-31): Roofr's layer list (All layers / A / B) hides the other layers while one roof is drawn
// over another. RankHub's layer is the facet's structure (blank = Main). structureNames: Main first, then each name once,
// alphabetically. layerFacets: the facets on one structure; '*' (or no layer) is every facet.
export function structureNames(facets) {
  const names = new Set(['']);
  for (const f of facets || []) names.add(String(f?.structure || '').trim());
  return [...names].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
}
export function layerFacets(facets, layer) {
  const list = facets || [];
  if (layer == null || layer === '*') return list;
  return list.filter((f) => String(f?.structure || '').trim() === layer);
}
