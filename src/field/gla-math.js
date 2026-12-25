// src/field/gla-math.js - square footage (GLA) from the estimate's floor plans, pure. A room counts as living area unless its name says it is
// not (garage, porch, deck and the like) or the person unticked it; a plan is above grade unless its name says basement or lower level or the
// person marked it below grade. GLA = living rooms on above-grade plans. The drawn polygons are the INSIDE face of the walls, so two figures
// are given: inside (room areas added up) and to the outside of the walls (rooms grown by the exterior wall thickness, overlaps once).

import { offsetPolygon } from '../../public/field-sketch-shapes.js';

import { buildGlaHeadline, parseExplicitWallThickness } from './roofr-exterior-gla.js';
export const NON_LIVING = /\b(garage|carport|porch|deck|patio|balcony|terrace|attic|crawl\s*space|crawlspace|unfinished|open to below|shed|mechanical|furnace|boiler)\b/i;
export const BELOW_GRADE = /\b(basement|lower level|cellar|below grade)\b/i;
const r2 = (n) => Math.round(n * 100) / 100;

export function polygonArea(v) {
  let a = 0;
  for (let i = 0; i < v.length; i++) { const p = v[i]; const q = v[(i + 1) % v.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(a / 2);
}
export function polygonPerimeter(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) { const p = v[i]; const q = v[(i + 1) % v.length]; s += Math.hypot(q[0] - p[0], q[1] - p[1]); }
  return s;
}
// Width x depth when the outline is an axis-aligned rectangle, else null.
export function rectSize(v) {
  if (v.length !== 4) return null;
  const xs = [...new Set(v.map((p) => Math.round(p[0] * 1000)))]; const ys = [...new Set(v.map((p) => Math.round(p[1] * 1000)))];
  if (xs.length !== 2 || ys.length !== 2) return null;
  return [Math.abs(xs[1] - xs[0]) / 1000, Math.abs(ys[1] - ys[0]) / 1000];
}
export const defaultLiving = (name) => !NON_LIVING.test(String(name || ''));
export const defaultBelow = (planName) => BELOW_GRADE.test(String(planName || ''));

// Area covered by a set of polygons (overlaps counted once), by horizontal strips: for each strip centre the x-intervals inside any polygon
// are merged and summed. Exact in x; dy sets the error in y (a half-inch strip by default).
export const UNION_MAX_STRIPS = 4000; // a sketch corner can sit 100,000 ft away: bound the work so one odd sketch cannot stall the server
export function unionArea(polys, dy0 = 1 / 24) {
  const list = polys.filter((v) => Array.isArray(v) && v.length >= 3 && v.every((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])));
  if (!list.length) return 0;
  const yr = list.map((v) => { let lo = Infinity; let hi = -Infinity; for (const p of v) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; } return [lo, hi]; });
  // Only the heights some polygon reaches are swept, so a far-off corner costs nothing; strips get coarser only when the covered height itself is huge.
  const bands = [];
  for (const r of [...yr].sort((m, n) => m[0] - n[0])) {
    const last = bands[bands.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else bands.push([r[0], r[1]]);
  }
  const covered = bands.reduce((s, b) => s + (b[1] - b[0]), 0);
  if (!(covered > 0)) return 0;
  const dy = Math.max(dy0, covered / UNION_MAX_STRIPS);
  let area = 0;
  for (const [b0, b1] of bands) {
    const n = Math.ceil((b1 - b0) / dy);
    for (let k = 0; k < n; k++) {
      const y = b0 + (k + 0.5) * dy;
      const spans = [];
      for (let j = 0; j < list.length; j++) {
        if (y < yr[j][0] || y > yr[j][1]) continue;
        const v = list[j];
        const xs = [];
        for (let i = 0; i < v.length; i++) {
          const a = v[i]; const b = v[(i + 1) % v.length];
          if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) xs.push(a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
        }
        xs.sort((m, n) => m - n);
        for (let q = 0; q + 1 < xs.length; q += 2) spans.push([xs[q], xs[q + 1]]);
      }
      spans.sort((m, n) => m[0] - n[0]);
      let cur = null;
      for (const sp of spans) {
        if (!cur || sp[0] > cur[1]) { if (cur) area += cur[1] - cur[0]; cur = [...sp]; } else cur[1] = Math.max(cur[1], sp[1]);
      }
      if (cur) area += cur[1] - cur[0];
    }
  }
  return area * dy;
}
// To the outside of the walls: every room grown by the exterior wall thickness, then the union. Rooms that share an interior wall thinner
// than twice that thickness fill the wall between them; the outer edge lands on the outside face. A wall between a living room and a garage
// counts with the living side (the garage's figure is the floor's total minus living).
export function exteriorArea(rooms, wallIn) {
  const d = Math.max(0, Number(wallIn) || 0) / 12;
  return unionArea(rooms.map((r) => (d > 0 ? offsetPolygon(r.vertices, d) : r.vertices)));
}

// plans: [{ id, name, rooms: [{ area_id, name, vertices }] }];
// choices: { rooms: { [area_id]: bool living }, plans: { [plan_id]: bool below }, exterior_wall_in: number }
export function glaReport(plans, choices = {}) {
  const roomPick = choices.rooms || {}; const planPick = choices.plans || {};
  const wallIn = parseExplicitWallThickness(choices.exterior_wall_in);
  const floors = plans.map((p) => {
    const below = Object.prototype.hasOwnProperty.call(planPick, p.id) ? !!planPick[p.id] : defaultBelow(p.name);
    const rooms = p.rooms.map((r) => {
      const living = Object.prototype.hasOwnProperty.call(roomPick, r.area_id) ? !!roomPick[r.area_id] : defaultLiving(r.name);
      const area = polygonArea(r.vertices);
      return { area_id: r.area_id, name: r.name, vertices: r.vertices, living, area_sf: r2(area), perimeter_ft: r2(polygonPerimeter(r.vertices)), size: rectSize(r.vertices), corners: r.vertices.length };
    });
    const sum = (f) => r2(rooms.filter(f).reduce((s, x) => s + x.area_sf, 0));
    const extTotal = wallIn === null ? null : r2(exteriorArea(rooms, wallIn));
    const extLiving = wallIn === null ? null : r2(exteriorArea(rooms.filter((x) => x.living), wallIn));
    return { id: p.id, name: p.name, below, rooms, living_sf: sum((x) => x.living), non_living_sf: sum((x) => !x.living), total_sf: sum(() => true), ext_living_sf: extLiving, ext_non_living_sf: wallIn === null ? null : r2(Math.max(0, extTotal - extLiving)), ext_total_sf: extTotal };
  });
  const sum = (f, k) => r2(floors.filter(f).reduce((s, x) => s + x[k], 0));
  const inside = sum((f) => !f.below, 'living_sf');
  const headline = buildGlaHeadline(inside, { exteriorWallIn: wallIn, computeExteriorSqFt: () => sum((f) => !f.below, 'ext_living_sf') });
  return {
    ...headline,
    floors,
    gla_sf: inside,
    below_living_sf: sum((f) => f.below, 'living_sf'),
    non_living_sf: sum(() => true, 'non_living_sf'),
    total_sf: sum(() => true, 'total_sf'),
    gla_ext_sf: headline.outside_sqft,
    below_living_ext_sf: wallIn === null ? null : sum((f) => f.below, 'ext_living_sf'),
    non_living_ext_sf: wallIn === null ? null : sum(() => true, 'ext_non_living_sf'),
    total_ext_sf: wallIn === null ? null : sum(() => true, 'ext_total_sf'),
  };
}
