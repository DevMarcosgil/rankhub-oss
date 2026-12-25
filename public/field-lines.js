// public/field-lines.js — pure geometry for the roof measure "Draw lines" mode (no DOM, no Node built-ins, no map library).
// A line is { id, a: [lng, lat], b: [lng, lat], type?: one of EDGE_TYPES }. Lines are NOT a polygon: they sit in the draft until
// a loop of them closes, then the loop becomes a facet ring (same shape the Draw facet mode makes) and the lines' types move into
// the page's edge-type map under the shared edge ids (edgeKey). Open lines never count toward area. Lengths are plan feet.
import { EDGE_TYPES, SNAP_FT, edgeKey, edgeLengthFt, enuFeet, offsetLngLat, isSimpleRing, planAreaSqft, openRing, deriveEdges, sameSegment } from './field-geometry.js';

export const SNAP_PX = 8;       // a click within this many screen pixels of an existing line end lands on it
export const MIN_LINE_FT = 0.5; // shorter than this is a mis-tap, not a line
export const MAX_LINE_FT = 2000;
export const MAX_LINES = 200;

const near = (p, q, ft = SNAP_FT) => edgeLengthFt(p, q) <= ft;
const pt = (p) => [Number(p[0]), Number(p[1])];

export const lengthFt = (a, b) => edgeLengthFt(a, b);
export const lineColor = (type, colors, untagged) => (EDGE_TYPES.includes(type) && colors && colors[type]) || untagged;
// Roofr help center HC-08b (DIY article, 2026-10-31): while a line is drawn it is white when square to the line it continues
// (0, 90 or 180 degrees, within SQUARE_TOL) and yellow on any other angle; a placed line keeps its type colour. pal = { untagged, angled }.
export const SQUARE_TOL = 1.5;
export function rubberColor(lines, pending, cursor, pal) {
  if (!pending || !cursor) return pal.untagged;
  const [rx, ry] = enuFeet(pending, cursor);
  if (!(Math.hypot(rx, ry) > 0.05)) return pal.untagged;
  const prev = (lines || []).find((l) => same(l.b, pending) || same(l.a, pending));
  if (!prev) return pal.untagged;
  const other = same(prev.b, pending) ? prev.a : prev.b;
  const [px, py] = enuFeet(pending, other);
  const turn = Math.abs(((Math.atan2(rx, ry) - Math.atan2(px, py)) * 180 / Math.PI) % 90);
  return Math.min(turn, 90 - turn) <= SQUARE_TOL ? pal.untagged : pal.angled;
}
const same = (p, q) => p && q && p[0] === q[0] && p[1] === q[1];
export const setLineType = (lines, id, type) => lines.map((l) => {
  if (l.id !== id) return l;
  if (type == null || type === '') { const { type: _drop, ...rest } = l; return rest; }
  if (!EDGE_TYPES.includes(type)) throw new Error(`Edge type must be one of: ${EDGE_TYPES.join(', ')}`);
  return { ...l, type };
});

// The click lands on the nearest existing end within radiusPx screen pixels (project: [lng, lat] → { x, y }), else stays put.
export function snapEnd(p, ends, project, radiusPx = SNAP_PX) {
  const at = project(p); let best = null, bestD = radiusPx;
  for (const e of ends) { const q = project(e); const d = Math.hypot(q.x - at.x, q.y - at.y); if (d <= bestD) { best = e; bestD = d; } }
  return best ? pt(best) : pt(p);
}
export const endsOf = (lines, facets = []) => [...lines.flatMap((l) => [l.a, l.b]), ...facets.flatMap((f) => openRing(f.ring))];

export function addLine(lines, id, a, b, type) {
  if (lines.length >= MAX_LINES) throw new Error(`At most ${MAX_LINES} open lines; close some into shapes first.`);
  const len = lengthFt(a, b);
  if (len < MIN_LINE_FT) throw new Error(`That line is under ${MIN_LINE_FT} ft long.`);
  if (len > MAX_LINE_FT) throw new Error(`That line is over ${MAX_LINE_FT} ft long.`);
  return [...lines, { id, a: pt(a), b: pt(b), ...(EDGE_TYPES.includes(type) ? { type } : {}) }];
}

function graph(lines, facets = []) {
  const nodes = [];
  const idx = (p) => { let i = nodes.findIndex((n) => near(n, p)); if (i < 0) { nodes.push(pt(p)); i = nodes.length - 1; } return i; };
  const edges = lines.map((l) => ({ id: l.id, u: idx(l.a), v: idx(l.b) }));
  // Sides of closed facets are segments too: a new facet may share one, and then it is the same segment, not a copy.
  facets.forEach((f, fi) => { const r = openRing(f.ring); r.forEach((p, i) => edges.push({ id: `f${fi}:${i}`, u: idx(p), v: idx(r[(i + 1) % r.length]) })); });
  return { nodes, edges };
}

// ---- point / segment helpers in local feet ----
function toXY(o, p) { return enuFeet(o, p); }
export function pointSegment(p, a, b) { // closest point on a-b to p: { d (ft), t (0..1), q ([lng,lat]) }
  const [bx, by] = toXY(a, b), [px, py] = toXY(a, p), l2 = bx * bx + by * by;
  const t = l2 ? Math.min(1, Math.max(0, (px * bx + py * by) / l2)) : 0;
  const q = offsetLngLat(a, bx * t, by * t);
  return { d: Math.hypot(px - bx * t, py - by * t), t, q };
}
function pointInRing(p, ring) { // even-odd, local feet
  const o = ring[0], xy = ring.map((r) => toXY(o, r)), [x, y] = toXY(o, p); let inside = false;
  for (let i = 0, j = xy.length - 1; i < xy.length; j = i++) {
    const [xi, yi] = xy[i], [xj, yj] = xy[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const onBoundary = (p, ring, ft = SNAP_FT) => ring.some((a, i) => pointSegment(p, a, ring[(i + 1) % ring.length]).d <= ft);
function interiorPoint(ring) {
  const n = ring.length, c = ring.reduce((m, p) => [m[0] + p[0] / n, m[1] + p[1] / n], [0, 0]);
  if (pointInRing(c, ring) && !onBoundary(c, ring)) return c;
  for (let i = 0; i < n; i++) { const a = ring[(i + n - 1) % n], b = ring[i], d = ring[(i + 1) % n]; const t = [(a[0] + b[0] + d[0]) / 3, (a[1] + b[1] + d[1]) / 3]; if (pointInRing(t, ring) && !onBoundary(t, ring)) return t; }
  return null;
}
// Fills must not overlap: a ring overlaps a facet when a corner of one is strictly inside the other, or an inside point of one is inside the other.
export function overlapsFacets(ring, facets) {
  const r = openRing(ring);
  for (const f of facets) {
    const fr = openRing(f.ring);
    const strictIn = (p, poly) => pointInRing(p, poly) && !onBoundary(p, poly);
    if (fr.some((p) => strictIn(p, r)) || r.some((p) => strictIn(p, fr))) return true;
    const a = interiorPoint(r), b = interiorPoint(fr);
    if ((a && pointInRing(a, fr)) || (b && pointInRing(b, r))) return true;
  }
  return false;
}

// The shortest loop through line `id` over lines AND the sides of closed facets, or null. { ring (open, ordered), lineIds (ring side i = lineIds[i]) }.
// null too when the loop would overlap a closed facet (a diagonal across an existing facet, or a loop around two facets).
export function findLoopFor(lines, id, facets = []) {
  const { nodes, edges } = graph(lines, facets);
  const e = edges.find((k) => k.id === id);
  if (!e || e.u === e.v) return null;
  const prev = new Map([[e.v, null]]); const queue = [e.v];
  while (queue.length && !prev.has(e.u)) {
    const n = queue.shift();
    for (const k of edges) {
      if (k === e) continue;
      const m = k.u === n ? k.v : k.v === n ? k.u : -1;
      if (m >= 0 && !prev.has(m)) { prev.set(m, { from: n, edge: k.id }); queue.push(m); }
    }
  }
  if (!prev.has(e.u)) return null;
  const path = [e.u], used = [];
  for (let n = e.u; prev.get(n); n = prev.get(n).from) { used.push(prev.get(n).edge); path.push(prev.get(n).from); }
  const order = path.reverse(); // v … u
  const ring = [nodes[e.u], ...order.slice(0, -1).map((n) => nodes[n])];
  if (ring.length < 3 || !isSimpleRing(ring) || planAreaSqft(ring) <= 0 || overlapsFacets(ring, facets)) return null;
  return { ring, lineIds: [e.id, ...used.reverse()] };
}
export function findAnyLoop(lines, facets = []) {
  for (const l of lines) { const r = findLoopFor(lines, l.id, facets); if (r) return r; }
  return null;
}

// A loop becomes a facet ring. The lines used leave the draft; their types are returned keyed by the facet edge id.
export function applyClosure(lines, loop) {
  const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
  const edgeTypes = {};
  loop.ring.forEach((p, i) => {
    const t = byId[loop.lineIds[i]]?.type;
    if (t) edgeTypes[edgeKey(p, loop.ring[(i + 1) % loop.ring.length])] = t;
  });
  const gone = new Set(loop.lineIds);
  return { lines: lines.filter((l) => !gone.has(l.id)), ring: loop.ring.map(pt), edgeTypes };
}

// "Close shape" on an open chain (a path of 3 or more corners): the one new line joining its two loose ends, or null.
export function closeChain(lines, seedId) {
  const { nodes, edges } = graph(lines);
  const seed = edges.find((k) => k.id === seedId) || edges[edges.length - 1];
  if (!seed) return null;
  const comp = new Set([seed.u, seed.v]); let grew = true;
  while (grew) { grew = false; for (const k of edges) if ((comp.has(k.u) || comp.has(k.v)) && !(comp.has(k.u) && comp.has(k.v))) { comp.add(k.u); comp.add(k.v); grew = true; } }
  const mine = edges.filter((k) => comp.has(k.u));
  const deg = new Map(); for (const k of mine) { deg.set(k.u, (deg.get(k.u) || 0) + 1); deg.set(k.v, (deg.get(k.v) || 0) + 1); }
  const loose = [...deg].filter(([, d]) => d === 1).map(([n]) => n);
  if (comp.size < 3 || loose.length !== 2 || [...deg.values()].some((d) => d > 2)) return null;
  return { a: nodes[loose[0]], b: nodes[loose[1]] };
}

// One sentence for the page when lines are left open.
export function openHint(lines) {
  if (!lines.length) return '';
  const n = lines.length;
  return `${n} open ${n === 1 ? 'line is' : 'lines are'} not a closed shape; no area counted. Join the ends or press Close shape.`;
}

// Resize: the far end (b) of a line moves along the line's own direction until it is `ft` feet long.
export function endAtLength(a, b, ft) {
  const len = lengthFt(a, b), want = Number(ft);
  if (!(len > 0)) throw new Error('That line has no direction yet.');
  if (!Number.isFinite(want) || want < MIN_LINE_FT || want > MAX_LINE_FT) throw new Error(`Length must be between ${MIN_LINE_FT} and ${MAX_LINE_FT} ft.`);
  const [e, n] = enuFeet(a, b); const k = want / len;
  return offsetLngLat(a, e * k, n * k);
}

// Move every line end and facet corner that sits on `from` (within tolFt) to `to`. Returns new arrays; inputs are untouched.
export function movePoints(state, from, to, tolFt = SNAP_FT) {
  const mv = (p) => (near(p, from, tolFt) ? pt(to) : p);
  return {
    lines: state.lines.map((l) => ({ ...l, a: mv(l.a), b: mv(l.b) })),
    facets: state.facets.map((f) => ({ ...f, ring: f.ring.map(mv) })),
    edgeTypes: retagEdges(state.edgeTypes || {}, from, to, tolFt),
  };
}
// Edge ids are made from their two corners, so a moved corner renames the edges that touch it; the tags follow.
export function retagEdges(edgeTypes, from, to, tolFt = SNAP_FT) {
  const out = {};
  for (const [key, type] of Object.entries(edgeTypes)) {
    const ends = key.split('|').map((s) => s.split(',').map(Number));
    if (ends.length !== 2 || ends.some((p) => p.length !== 2 || p.some((v) => !Number.isFinite(v)))) { out[key] = type; continue; }
    out[edgeKey(...ends.map((p) => (near(p, from, tolFt) ? to : p)))] = type;
  }
  return out;
}
export const facetsValid = (facets) => facets.every((f) => isSimpleRing(f.ring) && planAreaSqft(f.ring) > 0);

// Draft lines as the server stores them in the draft settings (bounded, numbers only).
export function cleanLines(v) {
  const ok = (p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(Number(n)));
  return (Array.isArray(v) ? v : []).filter((l) => l && typeof l.id === 'string' && ok(l.a) && ok(l.b)).slice(0, MAX_LINES)
    .map((l) => ({ id: l.id.slice(0, 64), a: pt(l.a), b: pt(l.b), ...(EDGE_TYPES.includes(l.type) ? { type: l.type } : {}) }));
}

// The map features for the facet edges. The color is looked up from the edge's current type on every render, so a tag change shows.
export const edgeFeatures = (edges, colors, untagged, selectedId, widthOf) => edges.map((e) => ({
  type: 'Feature',
  properties: { id: e.id, type: e.type, color: lineColor(e.type, colors, untagged), width: widthOf(e, e.id === selectedId) },
  geometry: { type: 'LineString', coordinates: [e.a, e.b] },
}));

// Delete one line (2026-10-31, Marcos: "the ability to delete a single line"). An open draft line goes by its id. A side of
// one facet opens that facet back into draft lines: its other sides keep their tags (the derived ones too, so an untagged
// outer side stays an eave), the missing side is redrawn and the shape closes again. A side shared by two facets merges them
// into one ring; the first facet keeps its pitch and LiDAR fit. A merge that would cross itself is refused. The deleted side
// leaves the tag map. Returns { lines, facets, edgeTypes, opened, merged }; inputs are untouched.
export function deleteEdge(state, id, tolFt = SNAP_FT) {
  const lines = state.lines || [], facets = state.facets || [], edgeTypes = { ...(state.edgeTypes || {}) };
  if (lines.some((l) => l.id === id)) return { lines: lines.filter((l) => l.id !== id), facets, edgeTypes, opened: false, merged: false };
  const parse = (k) => { const e = String(k).split('|').map((s) => s.split(',').map(Number)); return e.length === 2 && e.every((p) => p.length === 2 && p.every(Number.isFinite)) ? e : null; };
  const ends = parse(id);
  if (!ends) throw new Error('No line with that id.');
  const same = (p, q) => (near(p, ends[0], tolFt) && near(q, ends[1], tolFt)) || (near(p, ends[1], tolFt) && near(q, ends[0], tolFt));
  const owners = [];
  facets.forEach((f, fi) => { const r = openRing(f.ring); r.forEach((p, i) => { if (same(p, r[(i + 1) % r.length])) owners.push({ fi, i, r }); }); });
  if (!owners.length) throw new Error('No line with that id.');
  for (const k of Object.keys(edgeTypes)) { const e = parse(k); if (e && same(e[0], e[1])) delete edgeTypes[k]; }
  if (owners.length === 1) {
    const { fi, i, r } = owners[0];
    const typed = deriveEdges(facets, state.edgeTypes || {});
    const out = [...lines];
    r.forEach((p, j) => {
      if (j === i) return;
      const q = r[(j + 1) % r.length];
      const e = typed.find((k) => sameSegment(k, p, q, tolFt));
      out.push({ id: `${facets[fi].id}:${j}`, a: pt(p), b: pt(q), ...(e && EDGE_TYPES.includes(e.type) ? { type: e.type } : {}) });
    });
    return { lines: out, facets: facets.filter((_, k) => k !== fi), edgeTypes, opened: true, merged: false };
  }
  const [A, B] = owners;
  const rot = (o) => [...o.r.slice(o.i + 1), ...o.r.slice(0, o.i + 1)]; // starts just after the shared side and ends on it
  const a = rot(A); let b = rot(B);
  if (!near(b[0], a[a.length - 1], tolFt)) b = b.slice().reverse(); // the two facets may run the same way round
  const ring = [...a, ...b.slice(1, -1)].map(pt);
  if (!isSimpleRing([...ring, ring[0]]) || planAreaSqft(ring) <= 0) throw new Error('Joining those two facets would make a shape that crosses itself.');
  const merged = { ...facets[A.fi], ring: [...ring, ring[0]] };
  return { lines, facets: facets.map((f, k) => (k === A.fi ? merged : f)).filter((_, k) => k !== B.fi), edgeTypes, opened: false, merged: true };
}
