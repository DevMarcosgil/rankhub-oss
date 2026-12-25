// public/field-labels.js — pure helpers for the measure editor's on-map labels (no map, no DOM; tested in Node).
// Roofr prints a length on every edge ("25ft 6in", turned along the line) and the pitch over the area on every facet
// ("3/12" / "308 sqft"); the T1 side-by-side (2026-10-31) made those the reference look. field-measure-labels.js draws them.
import { enuFeet, centroid, openRing, planAreaSqft, trueArea, edgeLengthFt } from './field-geometry.js';

const RAD = Math.PI / 180;

// 25.49 -> "25ft 6in"; whole feet -> "10ft"; under a foot -> "4in"; inches round and carry (9.99 -> "10ft").
export function ftIn(ft) {
  if (ft == null || !Number.isFinite(Number(ft))) return '';
  const total = Math.round(Math.abs(Number(ft)) * 12);
  const feet = Math.floor(total / 12), inch = total % 12;
  if (feet === 0 && inch > 0) return `${inch}in`;
  return inch ? `${feet}ft ${inch}in` : `${feet}ft`;
}

// Length text for a label: Roofr's ft-in by default, or decimal feet ('25.5 ft') when the toolbar's ft/in toggle is off.
export function lengthText(ft, units = 'ftin') {
  if (ft == null || !Number.isFinite(Number(ft))) return '';
  return units === 'ft' ? `${Math.abs(Number(ft)).toFixed(1)} ft` : ftIn(ft);
}

// Keep a label's rotation within (-90, 90] so the text never reads upside down.
export function readableRotation(deg) {
  let r = ((((Number(deg) || 0) + 90) % 180) + 180) % 180 - 90;
  if (r === -90) r = 90;
  return r;
}

// One label per edge (facet sides and open draft lines alike): the midpoint, the ft-in text and the rotation, in degrees
// clockwise from the screen x axis with the map north up (MapLibre Marker rotation with rotationAlignment 'map').
export function edgeLabels(edges = [], { units = 'ftin' } = {}) {
  const out = [];
  for (const e of edges) {
    if (!e || !e.a || !e.b) continue;
    const [x, y] = enuFeet(e.a, e.b);
    const plan = Math.hypot(x, y);
    if (!(plan > 0.05)) continue;
    const ft = Number.isFinite(Number(e.length_ft)) ? Number(e.length_ft) : edgeLengthFt(e.a, e.b);
    const bearing = Math.atan2(x, y) / RAD; // clockwise from north
    out.push({ id: String(e.id), type: e.type || null, at: [(e.a[0] + e.b[0]) / 2, (e.a[1] + e.b[1]) / 2], text: lengthText(ft, units), rotation: readableRotation(bearing - 90) });
  }
  return out;
}

// One label per facet at its centroid: the pitch ("3/12", or "flat") over the roof area in whole square feet.
export function facetLabels(facets = []) {
  const out = [];
  for (const f of facets) {
    const ring = openRing(f?.ring || []);
    if (ring.length < 3) continue;
    const pitch = Number(f.pitch ?? 0);
    const area = Number.isFinite(Number(f.area_sqft)) ? Number(f.area_sqft) : trueArea(planAreaSqft(ring), pitch);
    out.push({ id: String(f.id), at: centroid(ring), lines: [pitch > 0 ? `${pitch}/12` : 'flat', `${Math.round(area).toLocaleString('en-US')} sq ft`] });
  }
  return out;
}
