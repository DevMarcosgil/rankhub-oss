// public/field-sketch-math.js - the estimate sketch's pure geometry: polygon area and perimeter in feet, a drawn room as the input the
// room quantities take, drawn roof faces as a roof totals object. No DOM, no network, no clock: the browser sketch and the server
// (src/field/sketch-math.js re-exports this file) run the same code, and the quantity formulas themselves stay in
// src/field/estimating-math.js (roomQuantities, roofQuantities); the sketch only produces their inputs.
//
// A shape is a wire row of the plan editor: { id, type: 'area', vertices_pt: [[x,y],...] (feet), appearance: { closed, seg_tags, attrs } }.
// Segment i runs from vertex i to vertex i + 1 (the last one back to the first). attrs (all optional):
//   room:       { kind: 'room', name, ceiling_ft, ceiling_type, ceiling_area_sf, wall_in, subroom_of, openings: [{ seg, kind, w_ft, h_ft, at_ft, count }] }
//   roof face:  { kind: 'roof_face', name, pitch }          pitch = rise per 12
//   hole:       { kind: 'hole', parent }                    parent = the face id; a skylight or an opening in the roof
//   stair:      { kind: 'stair', stair_type, name, risers, rise_ft, run_ft, overhang_ft, ceiling_type, base_in,
//                 floor_surface_sf, floor_perimeter_ft }    the two quantities are typed; this file does not calculate them
import { parseLengthText } from './field-plan-state.js';
import { wasteTable, PITCH_MIN, PITCH_MAX, enuFeet, centroid as lngCentroid, openRing, SNAP_FT } from './field-geometry.js';

export { parseLengthText };

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const r6 = (n) => Math.round(Number(n) * 1e6) / 1e6;
const fin = (v, fb = 0) => { const n = Number(v); return Number.isFinite(n) ? n : fb; };
// A length that may arrive typed: a number is feet; text is read like the length box (12'6", 12.5, 150").
export function lengthOf(v, fb = 0) {
  if (typeof v === 'string') { const n = parseLengthText(v); return Number.isFinite(n) ? n : fb; }
  return fin(v, fb);
}

export const ROOF_EDGE_KEYS = { eave: 'eave_ft', rake: 'rake_ft', ridge: 'ridge_ft', hip: 'hip_ft', valley: 'valley_ft', step: 'step_ft', wall: 'wall_ft' };
export const SLOPED = ['rake', 'hip', 'valley']; // run down the roof plane: they get the slope factor; the rest are plan lengths

// ---------- polygons ----------
// Shoelace sum, positive when the vertices run counter-clockwise in a y-up frame (clockwise on screen, where y is down).
export function signedArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) { const a = pts[i]; const b = pts[(i + 1) % pts.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return s / 2;
}
export const polygonArea = (pts) => (pts.length >= 3 ? Math.abs(signedArea(pts)) : 0);
export function segmentLengths(pts, closed = true) {
  const n = closed && pts.length >= 3 ? pts.length : Math.max(0, pts.length - 1);
  return Array.from({ length: n }, (_, i) => { const a = pts[i]; const b = pts[(i + 1) % pts.length]; return Math.hypot(b[0] - a[0], b[1] - a[1]); });
}
export const perimeter = (pts) => segmentLengths(pts, true).reduce((t, l) => t + l, 0);
export function bounds(pts) {
  const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]);
  return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}
// Corners seen from inside the room: a convex vertex is an inside corner (a rectangle has 4), a reflex vertex is an outside corner.
export function cornerCounts(pts) {
  const orient = Math.sign(signedArea(pts));
  let inside = 0; let outside = 0;
  if (!orient) return { inside: 0, outside: 0 };
  for (let i = 0; i < pts.length; i++) {
    const p = pts[(i + pts.length - 1) % pts.length]; const c = pts[i]; const n = pts[(i + 1) % pts.length];
    const cross = (c[0] - p[0]) * (n[1] - c[1]) - (c[1] - p[1]) * (n[0] - c[0]);
    if (Math.abs(cross) < 1e-9) continue;
    if (Math.sign(cross) === orient) inside++; else outside++;
  }
  return { inside, outside };
}

// ---------- shape accessors ----------
const attrsOf = (s) => (s && s.appearance && typeof s.appearance.attrs === 'object' && s.appearance.attrs ? s.appearance.attrs : {});
const tagsOf = (s) => (Array.isArray(s?.appearance?.seg_tags) ? s.appearance.seg_tags : []);
const ptsOf = (s) => (s.vertices_pt || []).map((p) => [fin(p[0]), fin(p[1])]);
export const shapeKind = (s) => attrsOf(s).kind || 'room';

// ---------- rooms ----------
const OPEN = { door: { w: 3, h: 6 + 8 / 12, floor: true }, window: { w: 3, h: 4, floor: false }, opening: { w: 4, h: 6 + 8 / 12, floor: true } };
// One room shape -> the geometry roomQuantities reads: floor_sf and perimeter_ft from the polygon, ceiling, openings rows
// (kind, width_ft, height_ft, qty, to_floor) and one missing_walls row per segment tagged 'missing_wall' (width = the segment).
export function roomGeometry(shape, props = null) {
  const pts = ptsOf(shape);
  const a = attrsOf(shape);
  const tags = tagsOf(shape);
  const lens = segmentLengths(pts, true);
  const openings = (Array.isArray(a.openings) ? a.openings : []).filter((o) => OPEN[o?.kind]).map((o) => ({
    kind: o.kind, width_ft: r2(Math.max(0, lengthOf(o.w_ft, OPEN[o.kind].w))), height_ft: r2(Math.max(0, lengthOf(o.h_ft, OPEN[o.kind].h))),
    qty: Math.max(1, Math.min(50, Math.round(fin(o.count, 1)))), to_floor: o.to_floor === undefined ? OPEN[o.kind].floor : !!o.to_floor,
    casing_in: Math.max(0, fin(o.casing_in, fin(props && props.casing_in, 3.5))), seg: Number.isInteger(o.seg) ? o.seg : null,
  }));
  const missing = lens.map((l, i) => ({ seg: i, width_ft: r2(l), tag: tags[i] })).filter((m) => m.tag === 'missing_wall').map(({ seg, width_ft }) => ({ seg, width_ft }));
  const box = pts.length ? bounds(pts) : { w: 0, h: 0 };
  const geo = {
    polygon: pts.map((p) => [r6(p[0]), r6(p[1])]), floor_sf: r2(polygonArea(pts)), perimeter_ft: r2(lens.reduce((t, l) => t + l, 0)),
    length_ft: r2(Math.max(box.w, box.h)), width_ft: r2(Math.min(box.w, box.h)),
    height_ft: a.ceiling_ft === undefined || a.ceiling_ft === '' ? 8 : Math.max(0, lengthOf(a.ceiling_ft, 8)),
    openings, missing_walls: missing,
  };
  // Always present, so a saved sketch overwrites what an earlier form save left on the area.
  geo.ceiling_type = a.ceiling_type ? String(a.ceiling_type) : 'flat';
  geo.ceiling_area_sf = Math.max(0, fin(a.ceiling_area_sf));
  geo.wall_in = Math.max(0, fin(a.wall_in));
  geo.base_in = Math.max(0, fin(a.base_in, fin(props && props.base_in, 3.5)));
  geo.segment_ft = lens.map((l) => r2(l));
  const wb = a.wall_base && typeof a.wall_base === 'object' ? a.wall_base : {};
  geo.wall_base_in = lens.map((_, i) => (wb[i] === undefined || wb[i] === '' || !Number.isFinite(Number(wb[i])) ? null : Math.max(0, Number(wb[i]))));
  geo.blocks = (Array.isArray(a.blocks) ? a.blocks : []).filter((b) => b && Array.isArray(b.pts) && b.pts.length >= 3)
    .map((b) => ({ area_sf: r2(polygonArea(b.pts.map((p) => [fin(p[0]), fin(p[1])]))), h_ft: Math.max(0, fin(b.h_ft, 3)), from_floor_ft: Math.max(0, fin(b.from_floor_ft)) }));
  // Partition walls drawn inside the room (the draw-a-wall tool): each is a segment a -> b with its own height
  // (8 ft when none is stored). area_sf is ONE face (length x height); roomQuantities counts both faces.
  geo.partitions = (Array.isArray(a.partitions) ? a.partitions : [])
    .filter((p) => p && Array.isArray(p.a) && Array.isArray(p.b) && Number.isFinite(Number(p.a[0])) && Number.isFinite(Number(p.a[1])) && Number.isFinite(Number(p.b[0])) && Number.isFinite(Number(p.b[1])))
    .map((p) => {
      const a2 = [r6(Number(p.a[0])), r6(Number(p.a[1]))]; const b2 = [r6(Number(p.b[0])), r6(Number(p.b[1]))];
      const len = Math.hypot(b2[0] - a2[0], b2[1] - a2[1]);
      const h = p.height_ft === undefined || p.height_ft === '' ? 8 : Math.max(0, lengthOf(p.height_ft, 8));
      return { id: p.id ? String(p.id) : '', a: a2, b: b2, length_ft: r2(len), height_ft: r2(h), area_sf: r2(len * h) };
    })
    .filter((p) => p.length_ft > 0);
  geo.partitions_sf = r2(geo.partitions.reduce((t, p) => t + p.area_sf, 0));
  return geo;
}

// One stair symbol -> the geometry the stair quantities read. The polygon is the plan symbol only. Missing typed
// fields are null so a cleared box stays empty. Nothing here turns risers, rise or run into a surface or a perimeter.
const STAIR_KEYS = ['risers', 'rise_ft', 'run_ft', 'overhang_ft', 'ceiling_type', 'base_in', 'floor_surface_sf', 'floor_perimeter_ft'];
export function stairGeometry(shape) {
  const a = attrsOf(shape);
  const pts = ptsOf(shape);
  const geo = { shape_id: shape.id, stair_type: a.stair_type || null, polygon: pts.map((p) => [r6(p[0]), r6(p[1])]) };
  for (const k of STAIR_KEYS) geo[k] = a[k] === undefined || a[k] === null || a[k] === '' ? null : a[k];
  return geo;
}

// ---------- roofs ----------
function clampPitch(p) { return Math.min(PITCH_MAX, Math.max(PITCH_MIN, fin(p, 0))); }
export const slopeFactor = (pitch) => Math.sqrt(1 + (clampPitch(pitch) / 12) ** 2);
const edgeKey = (a, b) => { const ka = `${r6(a[0])},${r6(a[1])}`; const kb = `${r6(b[0])},${r6(b[1])}`; return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`; };

// Faces (roof_face shapes) and holes (hole shapes whose attrs.parent is a face id) -> totals for the whole roof and for each face.
// Face area = (plan area minus its holes) x slope factor f, f = sqrt(1 + (pitch/12)^2). Edges are summed by tag; rake, hip and valley
// take f, eave, ridge, step and wall stay plan lengths (as the imported measures do). A segment drawn by two faces (the ridge between
// two planes) is one edge: the first face in drawing order owns it, so the faces' totals add up to the roof's. An untagged segment
// counts for no edge until it is tagged.
export function roofTotals(shapes) {
  const faces = shapes.filter((s) => shapeKind(s) === 'roof_face');
  const holes = shapes.filter((s) => shapeKind(s) === 'hole');
  const seen = new Set();
  const rows = faces.map((face) => {
    const pts = ptsOf(face);
    const pitch = clampPitch(attrsOf(face).pitch);
    const f = slopeFactor(pitch);
    const mine = holes.filter((h) => attrsOf(h).parent === face.id);
    const plan = Math.max(0, polygonArea(pts) - mine.reduce((t, h) => t + polygonArea(ptsOf(h)), 0));
    const t = { area_sqft: 0, eave_ft: 0, rake_ft: 0, ridge_ft: 0, hip_ft: 0, valley_ft: 0, step_ft: 0, wall_ft: 0 };
    const addEdges = (ring, tags) => {
      segmentLengths(ring, true).forEach((len, i) => {
        const tag = tags[i];
        const key = ROOF_EDGE_KEYS[tag];
        if (!key) return;
        const k = edgeKey(ring[i], ring[(i + 1) % ring.length]);
        if (seen.has(k)) return;
        seen.add(k);
        t[key] += SLOPED.includes(tag) ? len * f : len;
      });
    };
    addEdges(pts, tagsOf(face));
    for (const h of mine) addEdges(ptsOf(h), tagsOf(h));
    t.area_sqft = plan * f;
    return { id: face.id, pitch, t };
  });
  const all = { area_sqft: 0, eave_ft: 0, rake_ft: 0, ridge_ft: 0, hip_ft: 0, valley_ft: 0, step_ft: 0, wall_ft: 0 };
  for (const { t } of rows) for (const k of Object.keys(all)) all[k] += t[k];
  const finish = (t, list) => {
    const out = {};
    for (const k of Object.keys(all)) out[k] = r2(t[k]);
    const by = new Map();
    for (const r of list) by.set(r.pitch, (by.get(r.pitch) || 0) + r.t.area_sqft);
    const by_pitch = [...by].sort((x, y) => x[0] - y[0]).map(([pitch, a]) => ({ pitch, area_sqft: r2(a), squares: r2(a / 100) }));
    const top = by_pitch.slice().sort((x, y) => y.area_sqft - x.area_sqft || x.pitch - y.pitch)[0];
    const { area_sqft, ...edges } = out;
    const totals = { area_sqft, squares: r2(area_sqft / 100), ...edges, facets: list.length, predominant_pitch: top ? `${top.pitch}/12` : null, by_pitch };
    return { ...totals, waste: wasteTable(totals).rows };
  };
  const perFace = new Map(rows.map((r) => [r.id, finish(r.t, [r])]));
  return { totals: finish(all, rows), perFace };
}

// ---------- the whole sketch ----------
// What a saved sketch means for the estimate: one entry per shape that becomes an area. geometry is the area's geometry (the server
// adds the measure link of a roof); kind is the area kind; parent_shape is the room a subroom joins.
export function sketchAreas(kind, shapes, props = null) {
  if (kind === 'roof') {
    const { totals, perFace } = roofTotals(shapes);
    return {
      totals,
      areas: shapes.filter((s) => shapeKind(s) === 'roof_face').map((s) => ({
        shape_id: s.id, kind: 'roof', name: attrsOf(s).name || '', area_id: attrsOf(s).area_id ?? null, parent_shape: null,
        geometry: { shape_id: s.id, pitch: clampPitch(attrsOf(s).pitch), sketch_totals: perFace.get(s.id) },
      })),
    };
  }
  if (kind === 'exterior') {
    const walls = shapes.filter((s) => shapeKind(s) === 'wall');
    return {
      totals: null,
      areas: walls.map((s, i) => ({
        shape_id: s.id, kind: 'exterior', name: attrsOf(s).name || '', area_id: attrsOf(s).area_id ?? null, parent_shape: null,
        geometry: exteriorGeometry(s, props, { footprint: i === 0 }),
      })),
    };
  }
  const rooms = shapes.filter((s) => shapeKind(s) === 'room').map((s) => ({
    shape_id: s.id, kind: 'room', name: attrsOf(s).name || '', area_id: attrsOf(s).area_id ?? null, parent_shape: attrsOf(s).subroom_of || null,
    geometry: { shape_id: s.id, ...roomGeometry(s, props) },
  }));
  const stairs = shapes.filter((s) => shapeKind(s) === 'stair').map((s) => ({
    shape_id: s.id, kind: 'stair', name: attrsOf(s).name || '', area_id: attrsOf(s).area_id ?? null, parent_shape: null,
    geometry: stairGeometry(s),
  }));
  return { totals: null, areas: [...rooms, ...stairs] };
}

// ---------- roof editing: points, presets, edge tags ----------
export const ROOF_TAGS = ['eave', 'rake', 'ridge', 'hip', 'valley', 'step', 'wall'];
export const DEFAULT_PITCH = 6;
const dist2 = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const unit = (v) => { const l = Math.hypot(v[0], v[1]); return l > 1e-9 ? [v[0] / l, v[1] / l] : null; };

// Ray casting; a point on the border counts as inside.
export function pointInPolygon(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]; const b = ring[j];
    const cross = (pt[0] - a[0]) * (b[1] - a[1]) - (pt[1] - a[1]) * (b[0] - a[0]);
    if (Math.abs(cross) < 1e-9 && pt[0] >= Math.min(a[0], b[0]) - 1e-9 && pt[0] <= Math.max(a[0], b[0]) + 1e-9 && pt[1] >= Math.min(a[1], b[1]) - 1e-9 && pt[1] <= Math.max(a[1], b[1]) + 1e-9) return true;
    if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}
// The area centroid of a polygon (the vertex mean when it has no area).
export function centroid(pts) {
  const a = signedArea(pts);
  if (Math.abs(a) < 1e-9) return pts.length ? [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length] : [0, 0];
  let cx = 0; let cy = 0;
  for (let i = 0; i < pts.length; i++) { const p = pts[i]; const q = pts[(i + 1) % pts.length]; const k = p[0] * q[1] - q[0] * p[1]; cx += (p[0] + q[0]) * k; cy += (p[1] + q[1]) * k; }
  return [cx / (6 * a), cy / (6 * a)];
}
// The face a hole belongs to: the first face (drawing order) that contains the hole's centre, else null.
export function holeParent(shapes, hole) {
  const c = centroid(ptsOf(hole));
  const face = shapes.find((s) => shapeKind(s) === 'roof_face' && s.id !== hole.id && pointInPolygon(c, ptsOf(s)));
  return face ? face.id : null;
}

// Preset roofs. Every preset is a list of wire rows (faces) with the tags already on them and attrs.slope_dir = the way water runs off
// the face (a unit vector in plan). length_ft runs along the eave and ridge, width_ft is the span across them; (x0, y0) is the top-left
// corner. Hip: the longer side carries the ridge (length - width); a square makes four triangles meeting in a point. Shed: the top edge
// is tagged ridge (the cap), the bottom edge eave, the sides rake; change the top to wall when it meets a wall.
/**
 * @param {string} kind
 * @param {{ width_ft?: unknown, length_ft?: unknown, pitch?: number, x0?: number, y0?: number, name?: string, idgen?: () => string }} [opts]
 */
export function roofPreset(kind, { width_ft, length_ft, pitch = DEFAULT_PITCH, x0 = 0, y0 = 0, name = '', idgen } = {}) {
  let w = Math.max(0, fin(width_ft)); let l = Math.max(0, fin(length_ft));
  if (!(w > 0) || !(l > 0)) return [];
  const p = Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(fin(pitch, DEFAULT_PITCH))));
  let n = 0;
  const id = typeof idgen === 'function' ? idgen : () => `f${(n += 1)}`;
  const pt = (x, y) => [r6(x0 + x), r6(y0 + y)];
  const face = (suffix, pts, tags, dir) => ({
    id: id(), type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: tags, attrs: { kind: 'roof_face', name: `${name || kind}${suffix ? ` ${suffix}` : ''}`.trim(), pitch: p, slope_dir: dir } },
  });
  if (kind === 'shed') {
    return [face('', [pt(0, 0), pt(l, 0), pt(l, w), pt(0, w)], ['ridge', 'rake', 'eave', 'rake'], [0, 1])];
  }
  if (kind === 'gable') {
    const h = w / 2;
    return [
      face('north', [pt(0, 0), pt(l, 0), pt(l, h), pt(0, h)], ['eave', 'rake', 'ridge', 'rake'], [0, -1]),
      face('south', [pt(0, h), pt(l, h), pt(l, w), pt(0, w)], ['ridge', 'rake', 'eave', 'rake'], [0, 1]),
    ];
  }
  if (kind === 'hip') {
    if (l < w) [l, w] = [w, l];
    const h = w / 2;
    const A = pt(0, 0); const B = pt(l, 0); const E = pt(l, w); const F = pt(0, w); const C = pt(l - h, h); const D = pt(h, h);
    if (l - w < 1e-9) { // a pyramid: the ridge is a point
      return [
        face('north', [A, B, C], ['eave', 'hip', 'hip'], [0, -1]),
        face('east', [B, E, C], ['eave', 'hip', 'hip'], [1, 0]),
        face('south', [E, F, C], ['eave', 'hip', 'hip'], [0, 1]),
        face('west', [F, A, C], ['eave', 'hip', 'hip'], [-1, 0]),
      ];
    }
    return [
      face('north', [A, B, C, D], ['eave', 'hip', 'ridge', 'hip'], [0, -1]),
      face('east', [B, E, C], ['eave', 'hip', 'hip'], [1, 0]),
      face('south', [E, F, D, C], ['eave', 'hip', 'ridge', 'hip'], [0, 1]),
      face('west', [F, A, D], ['eave', 'hip', 'hip'], [-1, 0]),
    ];
  }
  return [];
}

// ---- edge tags ----
const lockedOf = (s) => new Set((Array.isArray(attrsOf(s).tag_locked) ? attrsOf(s).tag_locked : []).map(Number).filter(Number.isInteger));
// The unit normal of segment i pointing out of the polygon (the sign of the shoelace sum says which side the inside is on).
export function outwardNormal(pts, i) {
  const a = pts[i]; const b = pts[(i + 1) % pts.length];
  const d = unit([b[0] - a[0], b[1] - a[1]]);
  if (!d) return null;
  return (signedArea(pts) > 0 ? [d[1], -d[0]] : [-d[1], d[0]]).map((v) => v + 0); // + 0: no -0
}
// The way a face drains, a unit vector in plan. From the edges tagged by hand first (a ridge: away from it; an eave: out through it), then
// from any tagged ridge or eave, then from the preset's own direction (attrs.slope_dir); null when the face tells nothing yet.
export function slopeDirection(face) {
  const pts = ptsOf(face);
  const tags = tagsOf(face);
  const locked = lockedOf(face);
  if (pts.length < 3) return null;
  const longest = (tag, only) => {
    let best = -1; let len = -1;
    for (let i = 0; i < pts.length; i++) {
      if (tags[i] !== tag || (only && !locked.has(i))) continue;
      const l = dist2(pts[i], pts[(i + 1) % pts.length]);
      if (l > len) { len = l; best = i; }
    }
    return best;
  };
  for (const only of [true, false]) {
    const ridge = longest('ridge', only);
    if (ridge >= 0) { const n = outwardNormal(pts, ridge); if (n) return [0 - n[0], 0 - n[1]]; }
    const eave = longest('eave', only);
    if (eave >= 0) { const n = outwardNormal(pts, eave); if (n) return n; }
  }
  const sd = attrsOf(face).slope_dir;
  return Array.isArray(sd) && sd.length === 2 ? unit([fin(sd[0]), fin(sd[1])]) : null;
}

// Tags for every unlocked edge of every roof face, from the faces' slope directions. A segment two faces share is: ridge when both faces
// run off it and it is level, hip when both run off it and it is inclined, valley when both run toward it, hip otherwise. An outer edge is
// an eave when it is square to the slope and the water leaves through it, a ridge when it is square to the slope at the top, a rake when
// it is closer to parallel. A face that tells nothing about its slope keeps its tags, but a neighbour's ridge, hip or valley on a shared
// edge is copied. Edges listed in attrs.tag_locked (set by hand) never change. Returns { faceId: tags[] } for the faces whose tags changed.
// (Both faces running off a hip's diagonal would read as a ridge by the plain "both slope away" test, so a ridge also has to be level.)
export function autoTagRoof(shapes) {
  const faces = shapes.filter((s) => shapeKind(s) === 'roof_face');
  const info = faces.map((f) => ({ f, pts: ptsOf(f), tags: tagsOf(f).slice(), locked: lockedOf(f), dir: null }));
  const edges = new Map();
  for (const fi of info) {
    while (fi.tags.length < fi.pts.length) fi.tags.push(null);
    fi.tags = fi.tags.slice(0, fi.pts.length).map((t) => (t == null || t === '' ? null : t));
    fi.pts.forEach((p, i) => { const k = edgeKey(p, fi.pts[(i + 1) % fi.pts.length]); if (!edges.has(k)) edges.set(k, []); edges.get(k).push({ fi, i }); });
  }
  for (let pass = 0; pass < 3; pass++) {
    for (const fi of info) fi.dir = slopeDirection({ ...fi.f, appearance: { ...fi.f.appearance, seg_tags: fi.tags } });
    for (const fi of info) {
      fi.pts.forEach((p, i) => {
        if (fi.locked.has(i)) return;
        const hits = edges.get(edgeKey(p, fi.pts[(i + 1) % fi.pts.length]));
        const n = outwardNormal(fi.pts, i);
        const other = hits.find((h) => h.fi !== fi);
        if (!other) {
          if (!fi.dir || !n) return;
          const c = fi.dir[0] * n[0] + fi.dir[1] * n[1];
          fi.tags[i] = Math.abs(c) >= Math.SQRT1_2 ? (c > 0 ? 'eave' : 'ridge') : 'rake';
          return;
        }
        const on = outwardNormal(other.fi.pts, other.i);
        if (!fi.dir || !other.fi.dir || !n || !on) {
          const theirs = other.fi.tags[other.i];
          if (['ridge', 'hip', 'valley'].includes(theirs)) fi.tags[i] = theirs;
          return;
        }
        const c1 = fi.dir[0] * n[0] + fi.dir[1] * n[1];
        const c2 = other.fi.dir[0] * on[0] + other.fi.dir[1] * on[1];
        const away = (c) => c < -0.1; const toward = (c) => c > 0.1;
        let tag = 'hip';
        if (away(c1) && away(c2)) tag = Math.abs(c1) > 0.99 && Math.abs(c2) > 0.99 ? 'ridge' : 'hip';
        else if (toward(c1) && toward(c2)) tag = 'valley';
        fi.tags[i] = tag;
      });
    }
  }
  const out = {};
  for (const fi of info) {
    const before = tagsOf(fi.f);
    if (fi.tags.some((t, i) => (t || null) !== (before[i] || null))) out[fi.f.id] = fi.tags;
  }
  return out;
}

// What the Quantities rail shows for one face: plan and sloped area, squares, pitch, and every edge (its tag, plan length, and the length
// as roofed: rake, hip and valley run down the plane, so they carry the slope factor). Holes cut from the plan area as in roofTotals.
export function faceReport(shapes, faceId) {
  const face = shapes.find((s) => s.id === faceId && shapeKind(s) === 'roof_face');
  if (!face) return null;
  const pts = ptsOf(face);
  const pitch = clampPitch(attrsOf(face).pitch);
  const f = slopeFactor(pitch);
  const holes = shapes.filter((s) => shapeKind(s) === 'hole' && attrsOf(s).parent === face.id);
  const plan = Math.max(0, polygonArea(pts) - holes.reduce((t, h) => t + polygonArea(ptsOf(h)), 0));
  const tags = tagsOf(face);
  const edges = segmentLengths(pts, true).map((len, i) => {
    const tag = ROOF_EDGE_KEYS[tags[i]] ? tags[i] : null;
    return { seg: i, tag, plan_ft: r2(len), ft: r2(tag && SLOPED.includes(tag) ? len * f : len) };
  });
  return { id: face.id, name: attrsOf(face).name || '', pitch, slope_factor: r6(f), plan_sf: r2(plan), sloped_sf: r2(plan * f), squares: r2((plan * f) / 100), holes: holes.length, edges };
}

// ---------- roof plan extras ----------
// Geometry only, built from what the sketch already does: a hole subtracts its plan area (roofTotals), a gable is the
// preset split (two runs, equal when each is half the span), and a length is a length the person typed. No pitch factor
// beyond slopeFactor. 200 ft is the same cap cleanSketch already uses for an opening length.
export const HOLE_KINDS = ['skylight', 'opening', 'triangle'];
const HOLE_NAME = { skylight: 'Skylight', opening: 'Opening', triangle: 'Triangle opening' };
const LENGTH_CAP_FT = 200;

function cloneShape(s) {
  const attrs = { ...attrsOf(s) };
  if (Array.isArray(attrs.tag_locked)) attrs.tag_locked = attrs.tag_locked.slice();
  if (Array.isArray(attrs.slope_dir)) attrs.slope_dir = attrs.slope_dir.slice();
  return { ...s, vertices_pt: ptsOf(s).map((p) => [p[0], p[1]]), appearance: { ...(s.appearance || {}), closed: true, seg_tags: tagsOf(s).slice(), attrs } };
}
function posLength(v, label) {
  const n = lengthOf(v, NaN);
  if (!Number.isFinite(n) || n <= 0 || n > LENGTH_CAP_FT) return { error: `${label} must be a length greater than 0 and at most ${LENGTH_CAP_FT} ft.` };
  return { n };
}
function blank(v) { return v === undefined || v === null || (typeof v === 'string' && v.trim() === ''); }
function wholePitch(v) {
  if (blank(v)) return { error: 'Type a pitch (rise per 12).' };
  const n = Number(v);
  if (!Number.isInteger(n) || n < PITCH_MIN || n > PITCH_MAX) return { error: `Pitch is a whole number from ${PITCH_MIN} to ${PITCH_MAX} (rise per 12).` };
  return { n };
}
function asPoint(x, y) {
  if (blank(x) || blank(y)) return null; // a blank is not 0: Number('') would put the point on the corner
  const px = Number(x); const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  return [r6(px), r6(py)];
}
function faceById(shapes, id) {
  return shapes.find((s) => String(s.id) === String(id) && shapeKind(s) === 'roof_face') || null;
}
function orient(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
function properCross(p1, p2, p3, p4) {
  const d1 = orient(p3, p4, p1); const d2 = orient(p3, p4, p2); const d3 = orient(p1, p2, p3); const d4 = orient(p1, p2, p4);
  const side = (d) => (d > 1e-9 ? 1 : d < -1e-9 ? -1 : 0);
  return side(d1) * side(d2) === -1 && side(d3) * side(d4) === -1;
}
// The hole sits in the face: every corner is inside (the border counts) and no edge cuts across a face edge.
function ringHolds(face, hole) {
  if (hole.length < 3 || hole.some((p) => !pointInPolygon(p, face))) return false;
  for (let i = 0; i < hole.length; i++) for (let j = 0; j < face.length; j++) {
    if (properCross(hole[i], hole[(i + 1) % hole.length], face[j], face[(j + 1) % face.length])) return false;
  }
  return polygonArea(hole) > 1e-6;
}
function axisRect(at, w, d) {
  const x = at[0]; const y = at[1]; const hw = w / 2; const hd = d / 2;
  return [[r6(x - hw), r6(y - hd)], [r6(x + hw), r6(y - hd)], [r6(x + hw), r6(y + hd)], [r6(x - hw), r6(y + hd)]];
}
function axisTriangle(at, w, d) {
  const x = at[0]; const y = at[1]; const hw = w / 2; const hd = d / 2;
  return [[r6(x - hw), r6(y + hd)], [r6(x + hw), r6(y + hd)], [r6(x), r6(y - hd)]];
}
// A gable whose ridge is not centred: run A is the plan depth of the first face, run B of the second. Equal runs are the
// ordinary gable (each run is half the span). Length runs along the eave and the ridge. Tags match roofPreset('gable').
function gableFaces({ length, spanA, spanB, pitch, x0, y0, name, idgen }) {
  const pt = (x, y) => [r6(x0 + x), r6(y0 + y)];
  const face = (suffix, pts, tags, dir) => ({
    id: idgen(), type: 'area', vertices_pt: pts,
    appearance: { closed: true, seg_tags: tags, attrs: { kind: 'roof_face', name: `${name} ${suffix}`.trim(), pitch, slope_dir: dir } },
  });
  const l = length; const h = spanA; const w = spanA + spanB;
  return [
    face('A', [pt(0, 0), pt(l, 0), pt(l, h), pt(0, h)], ['eave', 'rake', 'ridge', 'rake'], [0, -1]),
    face('B', [pt(0, h), pt(l, h), pt(l, w), pt(0, w)], ['ridge', 'rake', 'eave', 'rake'], [0, 1]),
  ];
}
function addCornerTo(shapes, req) {
  const face = faceById(shapes, req.face_id);
  if (!face) return { ok: false, error: 'That roof face is not on this plan.' };
  const n = face.vertices_pt.length;
  const seg = Number(req.seg);
  if (!Number.isInteger(seg) || seg < 0 || seg >= n) return { ok: false, error: 'That edge is not on this face.' };
  const a = face.vertices_pt[seg]; const b = face.vertices_pt[(seg + 1) % n];
  const pt = req.at === 'middle' ? [r6((a[0] + b[0]) / 2), r6((a[1] + b[1]) / 2)] : asPoint(req.x, req.y);
  if (!pt) return { ok: false, error: 'The corner needs a point in feet.' };
  if (pt[0] < 0 || pt[1] < 0) return { ok: false, error: 'A corner stays on the sheet (zero or more).' };
  const tags = tagsOf(face).slice();
  while (tags.length < n) tags.push(null);
  const tag = tags[seg] ?? null;
  tags.splice(seg, 1, tag, tag);
  const verts = face.vertices_pt.map((p) => [p[0], p[1]]);
  verts.splice(seg + 1, 0, pt);
  const locks = (Array.isArray(face.appearance.attrs.tag_locked) ? face.appearance.attrs.tag_locked : []).map(Number).filter(Number.isInteger);
  const tag_locked = [...new Set(locks.map((k) => (k > seg ? k + 1 : k)).concat(locks.includes(seg) ? [seg + 1] : []))].sort((x, y) => x - y);
  const next = { ...face, vertices_pt: verts, appearance: { ...face.appearance, seg_tags: tags, attrs: { ...face.appearance.attrs, tag_locked } } };
  return { ok: true, markups: shapes.map((s) => (s.id === face.id ? next : s)), select: face.id };
}
function addHole(shapes, req, idgen) {
  const kind = req.hole_kind;
  if (!HOLE_KINDS.includes(kind)) return { ok: false, error: 'Hole kind must be skylight, opening or triangle.' };
  const face = faceById(shapes, req.face_id);
  if (!face) return { ok: false, error: 'That roof face is not on this plan.' };
  const width = posLength(req.width_ft, 'Width'); if (width.error) return width;
  const depth = posLength(req.depth_ft, 'Depth'); if (depth.error) return depth;
  const at = asPoint(req.x, req.y);
  if (!at) return { ok: false, error: 'Tap inside the roof face.' };
  const pts = kind === 'triangle' ? axisTriangle(at, width.n, depth.n) : axisRect(at, width.n, depth.n);
  if (!ringHolds(ptsOf(face), pts)) return { ok: false, error: 'That opening does not fit inside the face. Use a smaller size or tap further inside.' };
  const id = idgen();
  const hole = { id, type: 'area', vertices_pt: pts, appearance: { closed: true, seg_tags: pts.map(() => null), attrs: { kind: 'hole', hole_kind: kind, name: HOLE_NAME[kind], parent: face.id } } };
  return { ok: true, markups: [...shapes, hole], select: id };
}
function addDormer(shapes, req, idgen) {
  const face = faceById(shapes, req.face_id);
  if (!face) return { ok: false, error: 'That roof face is not on this plan.' };
  const width = posLength(req.width_ft, 'Dormer width'); if (width.error) return width;
  const depth = posLength(req.depth_ft, 'Dormer depth'); if (depth.error) return depth;
  const pitch = wholePitch(req.pitch); if (pitch.error) return pitch;
  const at = asPoint(req.x, req.y);
  if (!at) return { ok: false, error: 'Tap inside the roof face.' };
  const x0 = at[0] - depth.n / 2; const y0 = at[1] - width.n / 2;
  const holePts = [[r6(x0), r6(y0)], [r6(x0 + depth.n), r6(y0)], [r6(x0 + depth.n), r6(y0 + width.n)], [r6(x0), r6(y0 + width.n)]];
  if (x0 < -1e-9 || y0 < -1e-9) return { ok: false, error: 'The dormer would leave the sheet. Tap further inside.' };
  if (!ringHolds(ptsOf(face), holePts)) return { ok: false, error: 'The dormer does not fit inside that face.' };
  const hole = { id: idgen(), type: 'area', vertices_pt: holePts, appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'hole', hole_kind: 'dormer', name: 'Dormer opening', parent: face.id, dormer_of: face.id } } };
  const faces = gableFaces({ length: depth.n, spanA: width.n / 2, spanB: width.n / 2, pitch: pitch.n, x0, y0, name: 'Dormer', idgen });
  for (const f of faces) f.appearance.attrs.dormer_of = face.id;
  return { ok: true, markups: [...shapes, hole, ...faces], select: faces[0].id };
}
function addUnequal(shapes, req, idgen) {
  const length = posLength(req.length_ft, 'Length'); if (length.error) return length;
  const runA = posLength(req.run_a_ft, 'Rafter run A'); if (runA.error) return runA;
  const runB = posLength(req.run_b_ft, 'Rafter run B'); if (runB.error) return runB;
  const pitch = wholePitch(req.pitch); if (pitch.error) return pitch;
  let x0 = 0; let y0 = 0;
  if (!(req.x === undefined || req.x === '' || req.y === undefined || req.y === '')) {
    const at = asPoint(req.x, req.y);
    if (!at) return { ok: false, error: 'The corner needs a point in feet.' };
    if (at[0] < 0 || at[1] < 0) return { ok: false, error: 'A corner stays on the sheet (zero or more).' };
    x0 = at[0]; y0 = at[1];
  }
  const name = req.name ? String(req.name).trim().slice(0, 100) : 'Unequal';
  const faces = gableFaces({ length: length.n, spanA: runA.n, spanB: runB.n, pitch: pitch.n, x0, y0, name: name || 'Unequal', idgen });
  return { ok: true, markups: [...shapes, ...faces], select: faces[0].id };
}
// The host face carries its holes (parent) and its dormer pieces (dormer_of). A selected dormer face moves on its own.
function roofGroup(shapes, ids) {
  const set = new Set(ids.map(String).filter((id) => shapes.some((s) => String(s.id) === id)));
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of shapes) {
      if (set.has(String(s.id))) continue;
      const a = attrsOf(s);
      if ((a.parent && set.has(String(a.parent))) || (a.dormer_of && set.has(String(a.dormer_of)))) { set.add(String(s.id)); grew = true; }
    }
  }
  return set;
}
function mapVector(v, op, deg) {
  let x = v[0]; let y = v[1];
  if (op === 'mirror') x = -x;
  else if (op === 'flip') y = -y;
  else {
    const t = ((deg % 360) + 360) % 360;
    const c = t === 90 ? 0 : t === 180 ? -1 : t === 270 ? 0 : Math.cos((t * Math.PI) / 180);
    const s = t === 90 ? 1 : t === 180 ? 0 : t === 270 ? -1 : Math.sin((t * Math.PI) / 180);
    const nx = x * c - y * s; const ny = x * s + y * c; x = nx; y = ny;
  }
  return [x, y];
}
function transformRoof(shapes, req) {
  const op = req.transform || req.how;
  if (!['mirror', 'flip', 'rotate'].includes(op)) return { ok: false, error: 'Transform must be mirror, flip or rotate.' };
  let deg = 90;
  if (op === 'rotate' && req.degrees !== undefined && req.degrees !== '') {
    deg = Number(req.degrees);
    if (!Number.isFinite(deg)) return { ok: false, error: 'Rotate needs a number of degrees.' };
  }
  const ids = [].concat(req.face_id ?? [], req.ids ?? []).flat().filter((id) => id !== undefined && id !== null && id !== '');
  if (!ids.length) return { ok: false, error: 'Select a roof face.' };
  const set = roofGroup(shapes, ids);
  if (![...set].some((id) => shapes.some((s) => String(s.id) === id && (shapeKind(s) === 'roof_face' || shapeKind(s) === 'hole')))) return { ok: false, error: 'Select a roof face.' };
  const owned = shapes.filter((s) => set.has(String(s.id)));
  const pts = owned.flatMap((s) => ptsOf(s));
  const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2; const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const mapPt = (p) => { const v = mapVector([p[0] - cx, p[1] - cy], op, deg); return [r6(cx + v[0]), r6(cy + v[1])]; };
  let moved = shapes.map((s) => {
    if (!set.has(String(s.id))) return s;
    const c = cloneShape(s);
    c.vertices_pt = ptsOf(s).map(mapPt);
    const sd = attrsOf(s).slope_dir;
    if (Array.isArray(sd) && sd.length === 2) { const u = unit(mapVector([fin(sd[0]), fin(sd[1])], op, deg)); if (u) c.appearance.attrs.slope_dir = u.map((n) => r6(n)); }
    return c;
  });
  let minX = Infinity; let minY = Infinity;
  for (const s of moved) if (set.has(String(s.id))) for (const p of s.vertices_pt) { minX = Math.min(minX, p[0]); minY = Math.min(minY, p[1]); }
  const sx = minX < 0 ? -minX : 0; const sy = minY < 0 ? -minY : 0;
  if (sx || sy) moved = moved.map((s) => (set.has(String(s.id)) ? { ...s, vertices_pt: s.vertices_pt.map((p) => [r6(p[0] + sx), r6(p[1] + sy)]) } : s));
  return { ok: true, markups: moved, select: String(ids[0]) };
}
function applyProperties(props, req) {
  const next = { ...props };
  if (req.name !== undefined) {
    const name = String(req.name ?? '').trim().slice(0, 120);
    if (name) next.name = name; else delete next.name;
  }
  if (req.pitch !== undefined && req.pitch !== '') {
    const p = wholePitch(req.pitch); if (p.error) return p;
    next.pitch = p.n;
  }
  const label = { soffit_width_ft: 'Soffit width', fascia_height_ft: 'Fascia height' };
  for (const key of ['soffit_width_ft', 'fascia_height_ft']) {
    if (req[key] === undefined) continue;
    if (req[key] === '' || req[key] === null) { delete next[key]; continue; }
    const n = Number(req[key]);
    if (!Number.isFinite(n) || n < 0 || n > LENGTH_CAP_FT) return { error: `${label[key]} must be from 0 to ${LENGTH_CAP_FT} ft.` };
    next[key] = Math.round(n * 1000) / 1000;
  }
  return { ok: true, props: next };
}
function nearPt(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]) <= SNAP_FT; }
// Facet rings are lng/lat. The same local east-north feet the measure uses (enuFeet), with north toward the top of the
// sheet, then shifted so the plan sits on the origin. Edge tags are copied when the measure stored one this sketch
// already sums (eave, rake, ridge, hip, valley, step, wall).
function fromMeasure(shapes, req, idgen) {
  const list = (Array.isArray(req.facets) ? req.facets : []).filter((f) => f && Array.isArray(f.ring) && openRing(f.ring).length >= 3);
  if (!list.length) return { ok: false, error: 'That measure has no facets to draw.' };
  const rings = list.map((f) => openRing(f.ring));
  const origin = lngCentroid(rings.flat());
  const toSheet = (ll) => { const [e, n] = enuFeet(origin, [Number(ll[0]), Number(ll[1])]); return [e, -n]; };
  const raw = rings.map((r) => r.map(toSheet));
  let minX = Infinity; let minY = Infinity;
  for (const r of raw) for (const p of r) { if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return { ok: false, error: 'A facet corner is not a lng, lat pair.' }; minX = Math.min(minX, p[0]); minY = Math.min(minY, p[1]); }
  const shift = (p) => [r6(p[0] - minX), r6(p[1] - minY)];
  const feet = raw.map((r) => r.map(shift));
  const edges = (Array.isArray(req.edges) ? req.edges : []).map((e) => (e && e.a && e.b ? { a: shift(toSheet(e.a)), b: shift(toSheet(e.b)), type: e.type } : null)).filter(Boolean);
  const tagFor = (p, q) => { const hit = edges.find((e) => (nearPt(e.a, p) && nearPt(e.b, q)) || (nearPt(e.a, q) && nearPt(e.b, p))); return hit && ROOF_TAGS.includes(hit.type) ? hit.type : null; };
  const hasFace = shapes.some((s) => shapeKind(s) === 'roof_face');
  const yes = req.replace === true || req.replace === 1 || req.replace === '1' || req.replace === 'true';
  if (hasFace && !yes) return { ok: false, status: 409, error: 'This roof plan already has faces. Send replace true to replace them with the measure.' };
  const kept = hasFace ? [] : shapes.filter((s) => shapeKind(s) !== 'hole');
  const markups = list.map((f, i) => {
    const pitch = wholePitch(f.pitch ?? 0);
    if (pitch.error) return null;
    const pts = feet[i];
    const az = Number(f.azimuth_deg);
    const dir = Number.isFinite(az) ? unit([Math.sin(az * Math.PI / 180), -Math.cos(az * Math.PI / 180)]) : null;
    const name = f.dormer ? `Dormer ${i + 1}` : (f.name ? String(f.name).slice(0, 120) : `Facet ${i + 1}`);
    return {
      id: idgen(), type: 'area', vertices_pt: pts,
      appearance: {
        closed: true, seg_tags: pts.map((p, k) => tagFor(p, pts[(k + 1) % pts.length])),
        attrs: { kind: 'roof_face', name, pitch: pitch.n, ...(dir ? { slope_dir: dir.map((n) => r6(n)) } : {}), ...(f.dormer ? { dormer: true } : {}), measure_facet_id: f.id ? String(f.id).slice(0, 40) : undefined },
      },
    };
  });
  if (markups.some((m) => !m)) return { ok: false, error: 'A facet pitch is not a whole number from 0 to 18.' };
  return { ok: true, markups: [...kept, ...markups], select: markups[0].id };
}

// One roof-plan edit. data is the sketch document { markups, props, units, grid_ft }. The caller saves it.
// op: corner, hole, dormer, unequal, transform, properties, from-measure.
export function editRoofDocument(data, req = {}, idgen) {
  const nextId = typeof idgen === 'function' ? idgen : (() => { let n = 0; return () => `n${++n}`; })();
  const base = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  // Bound the drawing before any shape is copied (cleanSketch holds the same limits when it is saved).
  if (Array.isArray(base.markups) && base.markups.length > 200) return { ok: false, error: 'A sketch holds at most 200 shapes.' };
  if (Array.isArray(base.markups) && base.markups.some((m) => m && Array.isArray(m.vertices_pt) && m.vertices_pt.length > 200)) return { ok: false, error: 'A shape holds at most 200 corners.' };
  let markups = (Array.isArray(base.markups) ? base.markups : []).map(cloneShape);
  let props = { ...(base.props && typeof base.props === 'object' && !Array.isArray(base.props) ? base.props : {}) };
  const op = req.op;
  let out;
  if (op === 'corner') out = addCornerTo(markups, req);
  else if (op === 'hole') out = addHole(markups, req, nextId);
  else if (op === 'dormer') out = addDormer(markups, req, nextId);
  else if (op === 'unequal') out = addUnequal(markups, req, nextId);
  else if (op === 'transform') out = transformRoof(markups, req);
  else if (op === 'properties') out = applyProperties(props, req);
  else if (op === 'from-measure') out = fromMeasure(markups, req, nextId);
  else return { ok: false, error: 'Unknown roof edit.' };
  if (!out || out.ok === false || out.error) return { ok: false, status: out && out.status, error: (out && out.error) || 'That roof edit failed.' };
  if (out.markups) markups = out.markups;
  if (out.props) props = out.props;
  if (markups.length > 200) return { ok: false, error: 'A sketch holds at most 200 shapes.' };
  return {
    ok: true, select: out.select || null,
    data: { ...base, markups, props, units: base.units === 'ft' ? 'ft' : 'ftin', grid_ft: Number(base.grid_ft) > 0 && Number(base.grid_ft) <= 100 ? Number(base.grid_ft) : 0.5 },
  };
}

// ---------- exterior plan ----------
// An elevation is a closed wall. Its area is the polygon (the same shoelace the floor uses). Openings are the rows
// exteriorQuantities already subtracts. Footprint and building perimeter live on the plan and are written on the first
// wall only, so a line that follows them is not counted once per wall.
const LEVELS = ['floor', 'roof', 'drawn'];
export function exteriorGeometry(shape, props = null, { footprint = false } = {}) {
  const pts = ptsOf(shape);
  const a = attrsOf(shape);
  const openings = (Array.isArray(a.openings) ? a.openings : []).filter((o) => OPEN[o?.kind]).map((o) => ({
    kind: o.kind,
    width_ft: r2(Math.max(0, lengthOf(o.w_ft, OPEN[o.kind].w))),
    height_ft: r2(Math.max(0, lengthOf(o.h_ft, OPEN[o.kind].h))),
    qty: Math.max(1, Math.min(50, Math.round(fin(o.count, 1)))),
  }));
  const geo = {
    shape_id: shape.id,
    polygon: pts.map((p) => [r6(p[0]), r6(p[1])]),
    wall_area_sf: r2(polygonArea(pts)),
    openings,
    level: LEVELS.includes(a.level) ? a.level : 'drawn',
    footprint_sf: 0,
    perimeter_ft: 0,
  };
  if (footprint && props) {
    geo.footprint_sf = r2(Math.max(0, fin(props.footprint_sf)));
    geo.perimeter_ft = r2(Math.max(0, fin(props.perimeter_ft)));
  }
  return geo;
}

// The height already stored on the room, else the height stored on the floor plan. A blank stays blank.
function storedCeiling(room, props) {
  const own = attrsOf(room).ceiling_ft;
  if (own !== undefined && own !== null && own !== '' && lengthOf(own, 0) > 0) return lengthOf(own, 0);
  const plan = props && props.ceiling_ft;
  if (plan !== undefined && plan !== null && plan !== '' && lengthOf(plan, 0) > 0) return lengthOf(plan, 0);
  return null;
}
// Bottom edge is segment 0. y grows down the sheet, so the base sits at the larger y.
function elevationRect(x, width, height) {
  return [[r6(x), r6(height)], [r6(x + width), r6(height)], [r6(x + width), 0], [r6(x), 0]];
}
function copiedOpenings(room, seg, idgen) {
  return (Array.isArray(attrsOf(room).openings) ? attrsOf(room).openings : []).filter((o) => o && o.seg === seg && OPEN[o.kind]).map((o) => {
    const row = {
      id: idgen(), seg: 0, kind: o.kind,
      w_ft: r2(Math.max(0, lengthOf(o.w_ft, OPEN[o.kind].w))),
      h_ft: r2(Math.max(0, lengthOf(o.h_ft, OPEN[o.kind].h))),
      count: Math.max(1, Math.min(50, Math.round(fin(o.count, 1)))),
    };
    if (o.at_ft !== undefined && o.at_ft !== '') row.at_ft = r2(Math.max(0, lengthOf(o.at_ft, 0)));
    return row;
  });
}
const yes = (v) => v === true || v === 1 || v === '1' || v === 'true';

// Elevations from a saved floor plan and, when a height is typed, from roof edges tagged wall.
// A wall used by two rooms is interior. A missing wall is not a wall. A subroom's own walls are not exterior.
// Nothing here is a new quantity formula: each elevation is a rectangle, and exteriorQuantities does the rest.
/**
 * @param {{ floor?: any, roof?: any, existing?: any }} [plans]
 * @param {any} [req]
 * @param {(() => string) | undefined} [idgen]
 */
export function exteriorFromPlans({ floor, roof, existing } = {}, req = {}, idgen) {
  let n = 0;
  const nextId = typeof idgen === 'function' ? idgen : () => `w${++n}`;
  const floorShapes = Array.isArray(floor?.markups) ? floor.markups : [];
  const rooms = floorShapes.filter((s) => shapeKind(s) === 'room' && ptsOf(s).length >= 3);
  if (!rooms.length) return { ok: false, error: 'Draw a floor plan and save it first.' };
  const rawH = req.roof_wall_height_ft;
  let roofH = 0;
  if (rawH !== undefined && rawH !== null && String(rawH).trim() !== '') {
    const h = lengthOf(rawH, NaN);
    if (!Number.isFinite(h) || h < 0 || h > 60) return { ok: false, error: 'Roof wall height must be a length from 0 to 60 ft.' };
    if (h > 0) roofH = h;
  }
  const have = (Array.isArray(existing?.markups) ? existing.markups : []).some((s) => shapeKind(s) === 'wall');
  if (have && !yes(req.replace)) return { ok: false, status: 409, error: 'This exterior plan already has walls. Send replace true to replace them.' };
  const counts = new Map();
  const rows = [];
  // A subroom sits inside a room. Its edges are not walls of the building, and an edge flush with an outside wall must not make that wall look shared.
  for (const room of rooms) {
    if (attrsOf(room).subroom_of) continue;
    const pts = ptsOf(room);
    const tags = tagsOf(room);
    const lens = segmentLengths(pts, true);
    for (let i = 0; i < pts.length; i++) {
      const key = edgeKey(pts[i], pts[(i + 1) % pts.length]);
      counts.set(key, (counts.get(key) || 0) + 1);
      if (tags[i] !== 'missing_wall') rows.push({ room, seg: i, key, len: lens[i] });
    }
  }
  const picked = rows.filter((r) => counts.get(r.key) === 1 && r.len > 0.01);
  const skipped = [];
  const markups = [];
  const names = new Map();
  let x = 0;
  const gap = 2;
  let perimeter = 0;
  for (const row of picked) {
    const height = storedCeiling(row.room, floor?.props);
    const roomName = attrsOf(row.room).name || 'Room';
    if (!(height > 0)) { skipped.push(roomName); continue; }
    const count = (names.get(roomName) || 0) + 1;
    names.set(roomName, count);
    const openings = copiedOpenings(row.room, row.seg, nextId);
    markups.push({
      id: nextId(), type: 'area', vertices_pt: elevationRect(x, row.len, height),
      appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'wall', name: `${roomName} ${count}`.slice(0, 120), level: 'floor', openings } },
    });
    perimeter += row.len;
    x += row.len + gap;
  }
  const faces = (Array.isArray(roof?.markups) ? roof.markups : []).filter((s) => shapeKind(s) === 'roof_face' && ptsOf(s).length >= 3);
  let roofWalls = 0;
  if (roofH > 0) {
    for (const face of faces) {
      const pts = ptsOf(face);
      const tags = tagsOf(face);
      const lens = segmentLengths(pts, true);
      const faceName = attrsOf(face).name || 'Roof';
      lens.forEach((len, i) => {
        if (tags[i] !== 'wall' || !(len > 0.01)) return;
        roofWalls += 1;
        markups.push({
          id: nextId(), type: 'area', vertices_pt: elevationRect(x, len, roofH),
          appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'wall', name: `${faceName} wall ${roofWalls}`.slice(0, 120), level: 'roof', openings: [] } },
        });
        x += len + gap;
      });
    }
  }
  if (!markups.length) {
    const who = [...new Set(skipped)];
    return { ok: false, error: who.length ? `No exterior wall has a ceiling height. Set it on: ${who.join(', ')}.` : 'The floor plan has no exterior wall to draw.' };
  }
  if (markups.length > 200) return { ok: false, error: 'A sketch holds at most 200 shapes.' };
  // A replace makes new shape ids. A wall that is still there, in the same order and with the same name, keeps the area the lines already point at.
  if (yes(req.replace)) {
    const oldWalls = (Array.isArray(existing?.markups) ? existing.markups : []).filter((s) => shapeKind(s) === 'wall');
    markups.forEach((m, i) => {
      const prev = oldWalls[i];
      if (!prev || (attrsOf(prev).name || '') !== (attrsOf(m).name || '')) return;
      const aid = attrsOf(prev).area_id;
      if (aid != null && aid !== '') m.appearance.attrs.area_id = aid;
    });
  }
  const inside = rooms.filter((s) => !attrsOf(s).subroom_of).reduce((t, s) => t + polygonArea(ptsOf(s)), 0);
  const note = [
    skipped.length ? `No ceiling height, so these rooms were left out: ${[...new Set(skipped)].join(', ')}.` : '',
    faces.length && !(roofH > 0) ? 'The roof plan was read. No roof wall was drawn, because no roof wall height was typed.' : '',
    roofWalls ? `${roofWalls} roof wall${roofWalls === 1 ? '' : 's'} at the typed height.` : '',
  ].filter(Boolean).join(' ');
  // The footprint is typed, never worked out here, so a replace keeps the one already on the plan.
  const typedFootprint = existing?.props?.footprint_sf;
  const props = {
    ...(typedFootprint !== undefined && typedFootprint !== null && String(typedFootprint).trim() !== '' && Number.isFinite(Number(typedFootprint)) && Number(typedFootprint) >= 0 ? { footprint_sf: Number(typedFootprint) } : {}),
    perimeter_ft: r2(perimeter),
    footprint_suggest_sf: r2(inside),
    levels: faces.length ? ['floor', 'roof'] : ['floor'],
    ...(roofH > 0 ? { roof_wall_height_ft: r2(roofH) } : {}),
  };
  return { ok: true, note, skipped: [...new Set(skipped)], data: { markups, units: 'ftin', grid_ft: 0.5, props } };
}
