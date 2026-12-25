// public/field-plan-math.js - pure scale, length, area and totals math for plan takeoff. No DOM, no Node imports: the browser
// and the server (via src/field/plan-scale.js) import this same file. PDF space is points: 72 pt per inch.

import { slopeFactor } from './field-geometry.js';

const dimensionPoints = new Map([['diameter', 2], ['radius', 2], ['sector', 3], ['angle', 3]]);
export const dimensionSize = kind => dimensionPoints.get(kind) || 0;

export function dimensionGeometry(kind, points) {
  if (!dimensionSize(kind) || points.length !== dimensionSize(kind)) return null;
  const [a, b, c] = points;
  const center = kind === 'angle' ? b : kind === 'diameter' ? [(a[0]+b[0])/2, (a[1]+b[1])/2] : a;
  const rim = kind === 'angle' ? a : b;
  const radius = Math.hypot(rim[0]-center[0], rim[1]-center[1]);
  if (!radius || (c && c[0] === center[0] && c[1] === center[1])) return null;
  const start = Math.atan2(rim[1]-center[1], rim[0]-center[0]);
  const delta = c ? Math.atan2(c[1]-center[1], c[0]-center[0]) - start : 0;
  const sweep = Math.atan2(Math.sin(delta), Math.cos(delta));
  return { center, radius, start, sweep, degrees: Math.abs(sweep) * 180 / Math.PI };
}

export const COUNT_STYLES = ['circle', 'check', 'square', 'diamond', 'triangle'];

const PT_PER_IN = 72;
const FT_PER_M = 3.28084;

// Feet in one of each unit.
function toFt(value, unit) {
  switch (unit) {
    case 'ft': return value;
    case 'in': return value / 12;
    case 'm': return value * FT_PER_M;
    case 'cm': return (value * FT_PER_M) / 100;
    case 'mm': return (value * FT_PER_M) / 1000;
    default: return NaN;
  }
}

export function slopePitch(slope) {
  if (!Number.isFinite(slope?.value) || slope.value < 0) return NaN;
  if (slope.unit === 'pitch') return slope.value;
  if (slope.unit === 'grade') return slope.value * 0.12;
  if (slope.unit === 'degrees' && slope.value < 90) return Math.tan(slope.value * Math.PI / 180) * 12;
  return NaN;
}

export function slopeInUnit(pitch, unit) {
  if (unit === 'grade') return pitch / 0.12;
  if (unit === 'degrees') return Math.atan(pitch / 12) * 180 / Math.PI;
  return pitch;
}

export function planSlopeFactor(slope) {
  const pitch = slopePitch(slope);
  return Number.isFinite(pitch) ? slopeFactor(pitch) : 1;
}

// Depth retains its entered unit even when the length caption or page scale changes.
export function depthFeet(depth) {
  if (!Number.isFinite(depth?.value) || depth.value <= 0 || depth.value > 999999999) return NaN;
  return toFt(depth.value, depth.unit);
}

export function depthQuantities(type, lengthFt, areaSqft, depth) {
  const feet = depthFeet(depth);
  if (!Number.isFinite(feet) || !['length', 'area'].includes(type)) return {};
  const base = type === 'length' ? lengthFt : areaSqft;
  // Use the same three-decimal measurement stored in the plan row for previews and exports.
  const quantity = base == null ? null : Number(((Math.round(Number(base) * 1000) / 1000) * feet).toFixed(3));
  return type === 'length' ? { wall_area_sqft: quantity } : { volume_cuft: quantity };
}

const UNIT_ALIASES = { ft: 'ft', foot: 'ft', feet: 'ft', "'": 'ft', in: 'in', inch: 'in', inches: 'in', '"': 'in', m: 'm', meter: 'm', meters: 'm', metre: 'm', metres: 'm', cm: 'cm', mm: 'mm' };

function finitePoint(p) {
  return Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

// Two clicked points on the plan plus the real distance between them -> feet per PDF point.
export function calibratePoints(p1, p2, refLen, refUnit) {
  if (!finitePoint(p1) || !finitePoint(p2)) throw new Error('Pick two points on the plan to set the scale.');
  const dist = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  if (dist < 2) throw new Error('Pick two points at least 2 pt apart (zoom in and click farther apart).');
  const len = Number(refLen);
  if (!Number.isFinite(len) || len <= 0) throw new Error('Enter the real length between the two points as a number above zero.');
  const unit = String(refUnit || '').toLowerCase();
  if (!['ft', 'in', 'm', 'cm', 'mm'].includes(unit)) throw new Error('Unit must be ft, in, m, cm or mm.');
  const ref_ft = toFt(len, unit);
  return { ft_per_pt: ref_ft / dist, ref_ft };
}

// "1/8" or "12.5" or "3" -> number, else NaN.
function parseNumber(s) {
  const frac = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(s);
  if (frac) return Number(frac[1]) / Number(frac[2]);
  return /^\d+(?:\.\d+)?$/.test(s) ? Number(s) : NaN;
}

// One side of a scale ("1/8 in", "20ft", "1/4\"", "100", or the title-block feet-inches forms "1'-0\"", "20' 6\"", "1'")
// -> { value, unit|null }, or null. Feet-inches come back in feet.
function parseSide(text) {
  const t = text.trim();
  const fi = /^(\d+(?:\.\d+)?)\s*'\s*(?:-\s*)?(?:(\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)\s*")?$/.exec(t);
  if (fi) {
    const inches = fi[2] === undefined ? 0 : parseNumber(fi[2]);
    return Number.isFinite(inches) ? { value: Number(fi[1]) + inches / 12, unit: 'ft' } : null;
  }
  const m = /^(\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)\s*([a-z]+|'|")?$/.exec(t);
  if (!m) return null;
  const value = parseNumber(m[1]);
  if (!Number.isFinite(value)) return null;
  if (m[2] === undefined) return { value, unit: null };
  const unit = UNIT_ALIASES[m[2]];
  return unit ? { value, unit } : null;
}

// "1/8 in = 1 ft", "1 in = 20 ft", "1/4\" = 1'", "1:100", "1 cm = 1 m" -> feet per PDF point.
export function parseRatio(text) {
  const bad = () => new Error(`Could not read the scale "${String(text ?? '').trim()}". Try 1 in = 20 ft, 1/8 in = 1 ft or 1:100.`);
  const raw = String(text ?? '').toLowerCase().trim();
  const parts = raw.split(/[=:]/);
  if (parts.length !== 2) throw bad();
  const drawn = parseSide(parts[0]);
  const real = parseSide(parts[1]);
  if (!drawn || !real || drawn.value <= 0 || real.value <= 0) throw bad();
  // Unitless on both sides ("1:100") means the same unit on both; one side bare is not a scale.
  if ((drawn.unit === null) !== (real.unit === null)) throw bad();
  const drawnUnit = drawn.unit || 'in';
  const realUnit = real.unit || 'in';
  const drawnIn = drawnUnit === 'in' ? drawn.value : toFt(drawn.value, drawnUnit) * 12;
  const ft_per_pt = toFt(real.value, realUnit) / (drawnIn * PT_PER_IN);
  if (!Number.isFinite(ft_per_pt) || ft_per_pt <= 0) throw bad();
  return { ft_per_pt, normalized_text: ratioText(ft_per_pt) };
}

const cleanInt = (n) => Math.abs(n - Math.round(n)) < 1e-6;

// Display string for a scale. Whole ft-per-inch of 10 or more reads "1 in = 20 ft"; a small whole number reads the
// architect way ("1/8 in = 1 ft"); anything else is "1 in = 12.5 ft" with at most 2 decimals.
export function ratioText(ftPerPt) {
  const ftPerIn = ftPerPt * PT_PER_IN;
  if (cleanInt(ftPerIn) && Math.round(ftPerIn) >= 1) {
    const n = Math.round(ftPerIn);
    if (n === 1) return '1 in = 1 ft';
    return n < 10 ? `1/${n} in = 1 ft` : `1 in = ${n} ft`;
  }
  return `1 in = ${Number(ftPerIn.toFixed(2))} ft`;
}

// Polyline length in feet.
export function lengthFt(verticesPt, ftPerPt) {
  let pt = 0;
  for (let i = 1; i < verticesPt.length; i++) {
    pt += Math.hypot(verticesPt[i][0] - verticesPt[i - 1][0], verticesPt[i][1] - verticesPt[i - 1][1]);
  }
  return pt * ftPerPt;
}

export function isPlanRing(m) {
  return m.type === 'area' || (m.type === 'length' && m.attrs?.path_kind === 'perimeter');
}

// Vertical travel is a real-world distance; changing the drawing scale changes only the horizontal path.
export function pathLengthFt(vertices, ftPerPt, attrs = {}) {
  const kind = attrs?.path_kind;
  if (dimensionSize(kind)) {
    const g = dimensionGeometry(kind, vertices);
    if (!g || kind === 'angle') return null;
    return g.radius * ftPerPt * (kind === 'diameter' ? 2 : 1);
  }
  const horizontal = lengthFt(vertices, ftPerPt);
  if (attrs?.path_kind === 'polylength') return horizontal + (Number.isFinite(attrs.rise_drop_ft) ? attrs.rise_drop_ft : 0);
  if (attrs?.path_kind !== 'perimeter' || vertices.length < 3) return horizontal * planSlopeFactor(attrs?.slope);
  const first = vertices[0], last = vertices[vertices.length - 1];
  return horizontal + Math.hypot(first[0] - last[0], first[1] - last[1]) * ftPerPt;
}

// Twice the signed area and the corresponding first moments. Translate to the first
// vertex before multiplying, so small shapes keep their precision far from the origin.
function ringMoments(ring) {
  const [ox, oy] = ring[0] || [0, 0];
  let twice = 0, mx = 0, my = 0;
  for (let i = 0; i < ring.length; i++) {
    const next = ring[(i + 1) % ring.length];
    const x = ring[i][0] - ox, y = ring[i][1] - oy;
    const nx = next[0] - ox, ny = next[1] - oy;
    const cross = x * ny - nx * y;
    twice += cross;
    mx += (x + nx) * cross;
    my += (y + ny) * cross;
  }
  const area = Math.abs(twice) / 2;
  return { area, x: area ? ox + mx / (3 * twice) : ox, y: area ? oy + my / (3 * twice) : oy };
}

export function areaSqft(ring, scale, holes = [], slope) {
  const net = ringMoments(ring).area - holes.reduce((sum, h) => sum + ringMoments(h).area, 0);
  return Math.max(0, net) * scale * scale * planSlopeFactor(slope);
}

export function areaCentroid(ring, holes = []) {
  const outer = ringMoments(ring);
  let net = outer.area, x = 0, y = 0;
  for (const hole of holes) {
    const h = ringMoments(hole);
    net -= h.area;
    x += (outer.x - h.x) * h.area;
    y += (outer.y - h.y) * h.area;
  }
  return net > 0 ? [outer.x + x / net, outer.y + y / net] : null;
}

export function pointInPlanRing(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

const side = (a,b,c) => Math.sign((b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]));
function crossingEdges(rings) {
  const edges = [];
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i+1) % ring.length];
      if (a[0] === b[0] && a[1] === b[1]) return true;
      const c = ring[(i+2) % ring.length];
      if (side(a,b,c) === 0 && (a[0]-b[0])*(c[0]-b[0]) + (a[1]-b[1])*(c[1]-b[1]) > 0) return true;
      edges.push({ a, b, i, ring, left: Math.min(a[0],b[0]), right: Math.max(a[0],b[0]), low: Math.min(a[1],b[1]), high: Math.max(a[1],b[1]) });
    }
  }
  edges.sort((a,b) => a.left - b.left);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    for (let j = i+1; j < edges.length && edges[j].left <= e.right; j++) {
      const f = edges[j], diff = Math.abs(e.i-f.i);
      if (e.ring === f.ring && (diff === 1 || diff === e.ring.length-1)) continue;
      if (f.low > e.high || f.high < e.low) continue;
      if (side(e.a,e.b,f.a)*side(e.a,e.b,f.b) <= 0 && side(f.a,f.b,e.a)*side(f.a,f.b,e.b) <= 0) return true;
    }
  }
  return false;
}

export function cutoutError(outer, holes) {
  if (!Array.isArray(holes)) return 'Cutouts must be a list of polygons.';
  if (!holes.length) return '';
  const rings = [outer, ...holes];
  if (rings.some(r => !Array.isArray(r) || r.length < 3 || !r.every(finitePoint) || !ringMoments(r).area)) return 'Each boundary needs a nonzero area and at least three points.';
  if (crossingEdges(rings)) return 'Boundaries must not cross or touch.';
  for (const hole of holes) {
    if (!pointInPlanRing(hole[0], outer)) return 'Draw the cutout inside the outer boundary.';
    if (holes.some(other => other !== hole && pointInPlanRing(hole[0], other))) return 'Cutouts must not overlap.';
  }
  return '';
}

export function spaceBoundaryError(rings) {
  if (rings.some(r => r.length < 3 || !ringMoments(r).area)) return 'A space needs a polygon with a nonzero area.';
  return crossingEdges(rings) ? 'Space boundaries must not cross or touch.' : '';
}

// The first control point assigns a measurement. Each count marker has its own location.
export function planQuantityTotals(rows) {
  const spaces = rows.filter(r => r.space_name);
  if (!spaces.length) return totalsBySubject(rows);
  const marks = rows.filter(r => !r.space_name);
  const pages = new Map(), buckets = [];
  for (const r of spaces) {
    if (!pages.has(r.page_id)) pages.set(r.page_id, []);
    const bucket = { page_id: r.page_id, name: r.space_name, ring: r.vertices_pt, area: ringMoments(r.vertices_pt).area, rows: [] };
    pages.get(r.page_id).push(bucket);
    buckets.push(bucket);
  }
  for (const list of pages.values()) list.sort((a,b) => a.area - b.area);
  const outside = new Map();
  function bucketFor(pageId, point) {
    const found = pages.get(pageId)?.find(s => pointInPlanRing(point, s.ring));
    if (found) return found;
    if (!outside.has(pageId)) outside.set(pageId, { page_id: pageId, name: null, rows: [] });
    return outside.get(pageId);
  }
  for (const r of marks) {
    if (!r.vertices_pt.length) continue;
    if (r.type === 'count') {
      for (const pt of r.vertices_pt) bucketFor(r.page_id, pt).rows.push({ subject: r.subject, count_n: 1 });
    } else bucketFor(r.page_id, r.vertices_pt[0]).rows.push(r);
  }
  const groups = [...buckets, ...outside.values()].sort((a,b) =>
    a.page_id - b.page_id || Number(!a.name) - Number(!b.name) || (a.name || '').localeCompare(b.name || ''));
  return { ...totalsBySubject(marks), by_space: groups.map(g => ({ page_id: g.page_id, name: g.name, ...totalsBySubject(g.rows) })) };
}

const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : 0);

// markups: [{ type, subject, value_ft, value_sqft, count_n }] -> per-subject sums (sorted by subject) and document totals.
export function totalsBySubject(markups) {
  const map = new Map();
  const depthTotals = {};
  let length_ft = 0;
  let area_sqft = 0;
  let count = 0;
  for (const m of markups || []) {
    const subject = String(m.subject ?? '');
    let row = map.get(subject);
    if (!row) { row = { subject, length_ft: 0, area_sqft: 0, count: 0 }; map.set(subject, row); }
    const l = num(m.value_ft);
    const a = num(m.value_sqft);
    for (const field of ['volume_cuft', 'wall_area_sqft']) {
      if (m[field] == null) continue;
      row[field] = (row[field] || 0) + m[field];
      depthTotals[field] = (depthTotals[field] || 0) + m[field];
    }
    const c = num(m.count_n);
    row.length_ft += l; row.area_sqft += a; row.count += c;
    length_ft += l; area_sqft += a; count += c;
  }
  const by_subject = [...map.values()].sort((x, y) => x.subject.localeCompare(y.subject));
  return { by_subject, length_ft, area_sqft, count, ...depthTotals };
}
