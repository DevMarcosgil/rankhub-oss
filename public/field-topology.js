// public/field-topology.js — one segment, shared by everything that uses it (pure: no DOM, no map library).
// Where two facets meet there is ONE segment. Corners placed near an existing corner reuse it; a segment that copies or lies along an
// existing one is refused; a crossing splits both segments at the crossing; a corner landing on a segment splits that segment.
// The page keeps facet rings and open lines (the saved shape does not change); this module derives the topology from them
// (vertices, segments with the facets that use them, facets as ordered segment ids) and keeps new work from ever doubling a side.
import { SNAP_FT, edgeKey, edgeLengthFt, enuFeet, offsetLngLat, isSimpleRing, planAreaSqft, openRing } from './field-geometry.js';
import { SNAP_PX, MIN_LINE_FT, MAX_LINE_FT, MAX_LINES, lengthFt } from './field-lines.js';

export const WELD_FT = 2;   // corners this close are the same corner (a few pixels at survey zoom)
const ON_FT = 0.15;         // a point this close to a segment lies on it
const near = (p, q, ft = SNAP_FT) => edgeLengthFt(p, q) <= ft;
const pt = (p) => [Number(p[0]), Number(p[1])];
const vkey = (p) => `${Number(p[0]).toFixed(7)},${Number(p[1]).toFixed(7)}`;

export function pointSegment(p, a, b) { // closest point on a-b to p: { d (ft), t (0..1), q ([lng, lat]) }
  const [bx, by] = enuFeet(a, b), [px, py] = enuFeet(a, p), l2 = bx * bx + by * by;
  const t = l2 ? Math.min(1, Math.max(0, (px * bx + py * by) / l2)) : 0;
  return { d: Math.hypot(px - bx * t, py - by * t), t, q: offsetLngLat(a, bx * t, by * t) };
}

// Every segment in play: open lines and the sides of closed facets.
export function allSegments(state) {
  const out = state.lines.map((l) => ({ a: l.a, b: l.b, line: l.id }));
  state.facets.forEach((f, fi) => { const r = openRing(f.ring); r.forEach((p, i) => out.push({ a: p, b: r[(i + 1) % r.length], facet: fi, i })); });
  return out;
}
// The point on any segment nearest a tap, within radiusPx on screen (a tap on the middle of a line ends a new line ON it).
export function nearestOnSegments(p, state, project, radiusPx = SNAP_PX) {
  const at = project(p); let best = null, bestD = radiusPx;
  for (const s of allSegments(state)) { const r = pointSegment(p, s.a, s.b); const q = project(r.q); const d = Math.hypot(q.x - at.x, q.y - at.y); if (d <= bestD) { best = r.q; bestD = d; } }
  return best ? pt(best) : null;
}

// Put a corner X on every segment it lies inside of: both halves keep the type, rings gain the corner, open lines become two lines.
export function insertVertex(state, X) {
  const interior = (a, b) => pointSegment(X, a, b).d <= ON_FT && !near(X, a, ON_FT) && !near(X, b, ON_FT);
  const tags = { ...(state.edgeTypes || {}) };
  const retag = (a, b) => { const k = edgeKey(a, b); if (tags[k]) { const t = tags[k]; delete tags[k]; tags[edgeKey(a, X)] = t; tags[edgeKey(X, b)] = t; } };
  const lines = [];
  for (const l of state.lines) {
    if (interior(l.a, l.b)) lines.push({ ...l, id: `${l.id}.1`, a: l.a, b: pt(X) }, { ...l, id: `${l.id}.2`, a: pt(X), b: l.b });
    else lines.push(l);
  }
  const facets = state.facets.map((f) => {
    const r = openRing(f.ring), out = [];
    r.forEach((p, i) => { out.push(p); const q = r[(i + 1) % r.length]; if (interior(p, q)) { out.push(pt(X)); retag(p, q); } });
    return out.length === r.length ? f : { ...f, ring: out };
  });
  return { lines, facets, edgeTypes: tags };
}

// Add one drawn segment a-b to { lines, facets, edgeTypes }. Throws a sentence when it must be refused.
export function addSegment(state, id, a, b) {
  const len = lengthFt(a, b);
  if (len < MIN_LINE_FT) throw new Error(`That line is under ${MIN_LINE_FT} ft long.`);
  if (len > MAX_LINE_FT) throw new Error(`That line is over ${MAX_LINE_FT} ft long.`);
  if (state.lines.length >= MAX_LINES) throw new Error(`At most ${MAX_LINES} open lines; close some into shapes first.`);
  const [bx, by] = enuFeet(a, b);
  const segs = allSegments(state);
  for (const s of segs) {
    if ((near(s.a, a) && near(s.b, b)) || (near(s.a, b) && near(s.b, a))) throw new Error('That line is already drawn; the two facets share it.');
    // collinear overlap: both ends of the old segment sit on the new one's line and their stretches overlap by more than a hair
    const [sx, sy] = enuFeet(a, s.a), [tx, ty] = enuFeet(a, s.b);
    const perp = (x, y) => Math.abs(bx * y - by * x) / len;
    if (perp(sx, sy) <= 0.3 && perp(tx, ty) <= 0.3) {
      const along = (x, y) => (x * bx + y * by) / len; // feet along a→b
      const lo = Math.max(0, Math.min(along(sx, sy), along(tx, ty))), hi = Math.min(len, Math.max(along(sx, sy), along(tx, ty)));
      if (hi - lo > 0.3) throw new Error('That line runs along one already drawn; use the existing line.');
    }
  }
  let cur = { lines: state.lines, facets: state.facets, edgeTypes: state.edgeTypes || {} };
  const cuts = [];
  for (const s of segs) { // crossings away from the ends
    const [sx, sy] = enuFeet(a, s.a), [tx, ty] = enuFeet(a, s.b);
    const dx = tx - sx, dy = ty - sy, den = bx * dy - by * dx;
    if (Math.abs(den) < 1e-9) continue;
    const t = (sx * dy - sy * dx) / den, u = (sx * by - sy * bx) / den;
    if (t > ON_FT / len && t < 1 - ON_FT / len && u > ON_FT / Math.hypot(dx, dy) && u < 1 - ON_FT / Math.hypot(dx, dy)) {
      const X = offsetLngLat(a, bx * t, by * t);
      cuts.push({ t, p: X }); cur = insertVertex(cur, X);
    }
  }
  for (const E of [a, b]) cur = insertVertex(cur, E); // an end that lands inside a segment splits it
  for (const s of allSegments(cur)) for (const v of [s.a, s.b]) { // an existing corner on the new segment splits the new one
    const r = pointSegment(v, a, b);
    if (r.d <= 0.3 && r.t > ON_FT / len && r.t < 1 - ON_FT / len && !cuts.some((c) => near(c.p, v, 0.3))) cuts.push({ t: r.t, p: pt(v) });
  }
  cuts.sort((p, q) => p.t - q.t);
  const pts = [pt(a), ...cuts.map((c) => c.p), pt(b)], added = [];
  for (let i = 0; i + 1 < pts.length; i++) if (lengthFt(pts[i], pts[i + 1]) >= MIN_LINE_FT / 2) added.push({ id: i === 0 ? id : `${id}.${i}`, a: pts[i], b: pts[i + 1] });
  return { lines: [...cur.lines, ...added], facets: cur.facets, edgeTypes: cur.edgeTypes, ids: added.map((l) => l.id) };
}

// Corners within tolFt are one corner. The same boundary drawn twice a few pixels apart becomes one shared side and the tag on either
// copy follows. A facet that would collapse or cross itself keeps its own corners.
// A facet just drawn or moved: each corner within the join distance of a neighbour's corner lands exactly on it, so the side they
// share is one edge and not two (measure 46, 2026-11-02: an end 0.57 ft off counted an 88 ft ridge twice). A ring that would
// collapse or cross itself stays as drawn.
export function snapRingToFacets(ring, otherRings, tolFt = WELD_FT) {
  const r = openRing(ring);
  const corners = otherRings.flatMap((o) => openRing(o));
  const out = r.map((p) => {
    let best = null, bestFt = tolFt;
    for (const c of corners) { const ft = lengthFt(c, p); if (ft <= bestFt) { best = c; bestFt = ft; } }
    return best ? pt(best) : p;
  });
  const distinct = new Set(out.map((p) => `${p[0]},${p[1]}`)).size === out.length;
  return distinct && isSimpleRing(out) && planAreaSqft(out) > 0 ? out : r;
}

export function weldFacets(facets, edgeTypes = {}, tolFt = WELD_FT) {
  const reps = [];
  const rep = (p) => { const r = reps.find((q) => near(q, p, tolFt)); if (r) return r; reps.push(pt(p)); return reps[reps.length - 1]; };
  let changed = false;
  const out = facets.map((f) => {
    const r = openRing(f.ring), w = r.map(rep).filter((p, i, arr) => i === 0 || p !== arr[i - 1]);
    if (w.length > 1 && w[0] === w[w.length - 1]) w.pop();
    if (w.length < 3 || !isSimpleRing(w) || planAreaSqft(w) <= 0) return f;
    if (w.some((p, i) => p[0] !== r[i]?.[0] || p[1] !== r[i]?.[1]) || w.length !== r.length) changed = true;
    return { ...f, ring: w.map(pt) };
  });
  const tags = {};
  for (const [k, t] of Object.entries(edgeTypes)) {
    const ends = k.split('|').map((s) => s.split(',').map(Number));
    if (ends.length !== 2 || ends.some((p) => p.length !== 2 || p.some((v) => !Number.isFinite(v)))) { tags[k] = t; continue; }
    const nk = edgeKey(...ends.map((p) => reps.find((q) => near(q, p, tolFt)) || p));
    if (!tags[nk] || (tags[nk] === 'ridge' || tags[nk] === 'eave') && t !== tags[nk]) tags[nk] = t; // a real tag beats a default-looking one
  }
  return { facets: out, edgeTypes: tags, changed };
}

// One vertex per distinct corner, one segment per distinct side (a shared side exactly once, listing every facet that uses it),
// facets as ordered segment ids. Totals read segments, so a shared side is never counted twice.
export function topologyOf(facets, lines = [], edgeTypes = {}) {
  const vertices = new Map(), segments = new Map();
  const vid = (p) => { const k = vkey(p); if (!vertices.has(k)) vertices.set(k, { id: `v${vertices.size + 1}`, p: pt(p) }); return vertices.get(k).id; };
  const seg = (a, b, facet, type) => {
    const k = edgeKey(a, b);
    if (!segments.has(k)) segments.set(k, { id: k, a: vid(a), b: vid(b), type: edgeTypes[k] || null, facet_ids: [], length_ft: lengthFt(a, b) });
    const s = segments.get(k);
    if (facet && !s.facet_ids.includes(facet)) s.facet_ids.push(facet);
    if (type) s.type = type;
    return s.id;
  };
  const fs = facets.map((f) => { const r = openRing(f.ring); return { id: f.id, segments: r.map((p, i) => seg(p, r[(i + 1) % r.length], f.id)) }; });
  lines.forEach((l) => seg(l.a, l.b, null, l.type));
  return { vertices: [...vertices.values()], segments: [...segments.values()], facets: fs };
}

// Style layers that must stay above Terra Draw's own outlines, in order. Returns the ids to move to the top ([] when already there).
export function raiseOrder(styleLayerIds, ours) {
  const mine = ours.filter((id) => styleLayerIds.includes(id));
  const tail = styleLayerIds.slice(styleLayerIds.length - mine.length);
  return mine.every((id, i) => tail[i] === id) ? [] : mine;
}
