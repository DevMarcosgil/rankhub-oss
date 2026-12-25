// Pure same-sheet takeoff scale classifier. It does not persist a scale or opt a sheet in.
// Markup points and active rectangles are unrotated, relative to the effective PDF CropBox.
import { dimensionGeometry } from './field-plan-math.js';

export const VIEWPORT_LIMITS = Object.freeze({
  regions: 16, vertices: 5000, holes: 64, checks: 250000, coordinate: 10000000, factor: 1000000,
});
export const VIEWPORT_EDGE_EPS = 1e-6; // PDF units, not canvas/raster pixels

const edge = VIEWPORT_EDGE_EPS;
const has = (value, cap) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= cap;
const coordinate = n => has(n, VIEWPORT_LIMITS.coordinate);
const point = p => Array.isArray(p) && p.length === 2 && coordinate(p[0]) && coordinate(p[1]);
const quad = a => Array.isArray(a) && a.length === 4 && [a[0], a[1], a[2], a[3]].every(coordinate);
const positiveFactor = f => has(f, VIEWPORT_LIMITS.factor) && f > 0;
const box = a => quad(a) && a[2] - a[0] > 2 * edge && a[3] - a[1] > 2 * edge;
const inPage = (a, crop) => crop[0] <= a[0] && crop[1] <= a[1] && a[2] <= crop[2] && a[3] <= crop[3];
const strictlyIn = (a, b) => b[0] + edge < a[0] && b[1] + edge < a[1] && a[2] < b[2] - edge && a[3] < b[3] - edge;
const apart = (a, b, epsilon = edge) => a[2] < b[0] - epsilon || b[2] < a[0] - epsilon || a[3] < b[1] - epsilon || b[3] < a[1] - epsilon;
const failure = reason => ({ ok: false, reason });
const scopeResult = (scope, ft_per_pt = null, region_id = null) => ({ scope, ft_per_pt, region_id });
const unsupported = reason => ({ ...scopeResult('unsupported'), reason });
const prepared = new WeakSet();
const overflow = Symbol('viewport work limit');

// /VP/BBox uses absolute default user space. Region activation is a separate decision;
// this helper only suggests normalized geometry, and never uses a raster transform or /Rotate.
export function normalizeViewportBox(raw, effectiveCrop) {
  if (!quad(raw) || !box(effectiveCrop)) return failure('invalid-box');
  const bounds = [Math.min(raw[0], raw[2]), Math.min(raw[1], raw[3]), Math.max(raw[0], raw[2]), Math.max(raw[1], raw[3])];
  if (!box(bounds)) return failure('invalid-box');
  if (!inPage(bounds, effectiveCrop)) return failure('outside-crop');
  const relative = bounds.map((n, i) => n - effectiveCrop[i % 2]);
  return box(relative) ? { ok: true, bbox_pt: relative } : failure('invalid-box');
}

// Only explicit, already confirmed viewport_scales is read. PDF /VP candidates and the
// legacy scale.viewport_id are deliberately ignored. A prepared snapshot is immutable.
export function prepareViewportScales(page) {
  const raw = page?.viewport_scales;
  const originalDefault = page?.scale?.ft_per_pt;
  const readDefault = typeof originalDefault === 'number' || typeof originalDefault === 'string' ? Number(originalDefault) : NaN;
  const defaultFactor = Number.isFinite(readDefault) && readDefault > 0 ? readDefault : null;
  if (raw != null && (raw.version !== 1 || !Array.isArray(raw.regions))) return failure('invalid-config');
  const records = raw?.regions || [];
  if (records.length > VIEWPORT_LIMITS.regions) return failure('region-limit');
  let pageBox = null;
  const regions = [];
  if (records.length) {
    if (!positiveFactor(defaultFactor)) return failure('missing-or-invalid-default');
    if (!box(page.crop_box)) return failure('invalid-crop');
    pageBox = [0, 0, page.crop_box[2] - page.crop_box[0], page.crop_box[3] - page.crop_box[1]];
    if (!box(pageBox)) return failure('invalid-crop');
    const ids = new Set();
    for (const row of records) {
      if (!row || typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{1,48}$/.test(row.id) || ids.has(row.id) ||
          !box(row.bbox_pt) || !inPage(row.bbox_pt, pageBox) || !positiveFactor(row.ft_per_pt)) return failure('invalid-region');
      if (regions.some(r => !apart(r.bbox_pt, row.bbox_pt))) return failure('overlapping-regions');
      ids.add(row.id);
      regions.push(Object.freeze({ id: row.id, bbox_pt: Object.freeze([...row.bbox_pt]), ft_per_pt: row.ft_per_pt }));
    }
  }
  const context = Object.freeze({ defaultFactor, pageBox: pageBox && Object.freeze(pageBox), regions: Object.freeze(regions) });
  prepared.add(context);
  return { ok: true, context };
}

function bounds(points) {
  const out = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    out[0] = Math.min(out[0], x);
    out[1] = Math.min(out[1], y);
    out[2] = Math.max(out[2], x);
    out[3] = Math.max(out[3], y);
  }
  return out;
}

function segmentHitsBox(a, b, rect) {
  let min = 0, max = 1;
  for (let i = 0; i < 2; i++) {
    const d = b[i] - a[i], lo = rect[i] - edge, hi = rect[i + 2] + edge;
    if (!d) { if (a[i] < lo || a[i] > hi) return false; continue; }
    const t1 = (lo - a[i]) / d, t2 = (hi - a[i]) / d;
    min = Math.max(min, Math.min(t1, t2));
    max = Math.min(max, Math.max(t1, t2));
    if (min > max) return false;
  }
  return true;
}

function inRing([x, y], ring, tick) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    tick();
    const a = ring[i], b = ring[j];
    if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

const turn = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const same = (a, b) => a[0] === b[0] && a[1] === b[1];
function segment(a, b) { return { a, b, bounds: bounds([a, b]) }; }
function segments(points, closed) {
  const out = [];
  for (let i = 1; i < points.length; i++) out.push(segment(points[i - 1], points[i]));
  if (closed) out.push(segment(points.at(-1), points[0]));
  return out;
}

function validRings(rings, tick) {
  const sets = rings.map(ring => segments(ring, true));
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r], e = sets[r];
    let twiceArea = 0;
    for (let i = 0; i < e.length; i++) {
      const { a, b } = e[i], c = e[(i + 1) % e.length].b;
      if (same(a, b) || (turn(a, b, c) === 0 && (a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1]) > 0)) return false;
      const [x, y] = ring[0]; // translated origin to improve small-ring precision
      twiceArea += (a[0] - x) * (b[1] - y) - (b[0] - x) * (a[1] - y);
      for (let j = i + 2; j < e.length; j++) {
        if (i === 0 && j === e.length - 1) continue;
        tick();
        if (intersects(e[i], e[j])) return false;
      }
      for (let s = 0; s < r; s++) {
        for (const other of sets[s]) {
          tick();
          if (intersects(e[i], other)) return false;
        }
      }
    }
    if (twiceArea === 0) return false;
    if (!r) continue;
    if (!inRing(ring[0], rings[0], tick)) return false;
    for (let s = 1; s < r; s++) {
      if (inRing(ring[0], rings[s], tick) || inRing(rings[s][0], ring, tick)) return false;
    }
  }
  return true;
}

function intersects(s, t) {
  if (apart(s.bounds, t.bounds, 0)) return false;
  return Math.sign(turn(s.a, s.b, t.a)) * Math.sign(turn(s.a, s.b, t.b)) <= 0 &&
    Math.sign(turn(t.a, t.b, s.a)) * Math.sign(turn(t.a, t.b, s.b)) <= 0;
}

function classify(context, markup, tick) {
  const { type, vertices_pt: pts } = markup || {};
  const attrs = markup?.attrs ?? markup?.appearance?.attrs ?? {};
  const kind = attrs.path_kind;
  if (type === 'count' || (type === 'area' && attrs.space_name) || (type === 'length' && kind === 'angle')) {
    return scopeResult('not_dimensional');
  }
  if (type !== 'length' && type !== 'area') return unsupported('invalid-markup');
  if (!context.regions.length) {
    return context.defaultFactor === null ? scopeResult('unscaled') : scopeResult('default', context.defaultFactor);
  }
  const curved = type === 'length' && ['diameter', 'radius', 'sector'].includes(kind);
  if ((type === 'area' && kind != null) || (type === 'length' && kind != null && !curved && !['perimeter', 'polylength'].includes(kind))) {
    return unsupported('invalid-markup');
  }
  const closed = type === 'area' || kind === 'perimeter' || markup?.closed === true || markup?.appearance?.closed === true;
  const cutouts = attrs.cutouts === undefined ? [] : attrs.cutouts;
  if (!Array.isArray(pts) || pts.length < (closed ? 3 : 2) || !Array.isArray(cutouts) || (cutouts.length && type !== 'area')) return unsupported('invalid-markup');
  if (pts.length > VIEWPORT_LIMITS.vertices || cutouts.length > VIEWPORT_LIMITS.holes) return unsupported('work-limit');
  let seen = pts.length;
  for (const hole of cutouts) {
    if (!Array.isArray(hole) || hole.length < 3) return unsupported('invalid-markup');
    seen += hole.length;
    if (seen > VIEWPORT_LIMITS.vertices) return unsupported('work-limit');
  }
  for (const ring of [pts, ...cutouts]) {
    for (const p of ring) if (!point(p)) return unsupported('invalid-markup');
  }
  let bb = bounds(pts);
  if (curved) {
    const g = dimensionGeometry(kind, pts);
    if (!g) return unsupported('invalid-markup');
    const [x, y] = g.center, r = g.radius;
    // Bound the complete disk, even for a sector. This intentionally refuses some valid
    // disjoint curves instead of claiming proof from the visible control points alone.
    bb = [Math.min(bb[0], x - r), Math.min(bb[1], y - r), Math.max(bb[2], x + r), Math.max(bb[3], y + r)];
  }
  if (!inPage(bb, context.pageBox)) return unsupported('outside-crop');
  if (type === 'area' && !validRings([pts, ...cutouts], tick)) return unsupported('invalid-markup');

  const paths = curved ? [] : segments(pts, closed);
  let match = null;
  for (const region of context.regions) {
    tick();
    const rect = region.bbox_pt;
    if (apart(bb, rect)) continue;
    if (strictlyIn(bb, rect)) { match = region; continue; }
    if (curved) return unsupported('curve-boundary-unproven');
    for (const { a, b } of paths) {
      tick();
      if (segmentHitsBox(a, b, rect)) return unsupported('crosses-viewport');
    }
    // A viewport completely surrounded by a polygon has no intersecting edges, even
    // though its interior is covered. A viewport inside a cutout is unsupported in v1.
    if (type === 'area' && inRing(rect.slice(0, 2), pts, tick)) return unsupported('crosses-viewport');
  }
  return match ? scopeResult('viewport', match.ft_per_pt, match.id) : scopeResult('default', context.defaultFactor);
}

export function resolveViewportScale(context, markup) {
  if (!prepared.has(context)) return unsupported('invalid-config');
  let work = 0;
  const tick = () => { if (++work > VIEWPORT_LIMITS.checks) throw overflow; };
  try {
    return classify(context, markup, tick);
  } catch (e) {
    if (e !== overflow) throw e;
    return unsupported('work-limit');
  }
}

// Reference-only spatial guard. Existing calibration math still validates real distance and units.
export function validateViewportReference(context, p1, p2, regionId = null) {
  if (!prepared.has(context)) return failure('invalid-config');
  if (!point(p1) || !point(p2) || same(p1, p2)) return failure('invalid-reference');
  if (context.pageBox && !inPage(bounds([p1, p2]), context.pageBox)) return failure('outside-crop');
  if (regionId !== null && !context.regions.some(r => r.id === regionId)) return failure('unknown-region');
  const result = resolveViewportScale(context, { type: 'length', vertices_pt: [p1, p2] });
  if (result.scope === 'unsupported') return failure(result.reason);
  if (result.region_id !== regionId) return failure('reference-outside-target');
  return { ok: true };
}
