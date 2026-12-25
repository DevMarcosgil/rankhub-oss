// src/field/pdf-labels.js — edge length labels for the report's roof diagram (Roofr help center, "Measurement PDF vs. Dashboard
// View", 2026-10-31 read, row HC-04): the PDF diagram rounds every length to the whole foot and leaves out a label that does
// not fit along its edge (short dormer sides), while the exact feet and inches stay in the editor and the totals. Pure: the
// caller projects lng/lat to page points and measures text width with its font.
import { enuFeet, edgeLengthFt } from './geometry.js';

const DEG = 180 / Math.PI;
export const LABEL_GAP = 2;   // points between the edge and the text baseline
export const LABEL_PAD = 2;   // points of air on each side before a label counts as fitting

// edges: [{ id, a, b, length_ft }], project: ([lng, lat]) => [x, y] on the page (y up), textWidth: (text) => points at `size`.
// Returns [{ id, text, x, y, deg }] where x, y is the text start (pdf-lib draws from the baseline start) and deg the rotation.
export function diagramEdgeLabels(edges = [], { project, textWidth, size = 7 } = {}) {
  const out = [];
  for (const e of edges) {
    if (!e || !e.a || !e.b) continue;
    const ft = Number.isFinite(Number(e.length_ft)) ? Number(e.length_ft) : edgeLengthFt(e.a, e.b);
    const [en, nn] = enuFeet(e.a, e.b);
    if (!(Math.hypot(en, nn) > 0.05)) continue;
    const text = `${Math.round(ft)} ft`;
    const w = textWidth(text, size);
    const A = project(e.a), B = project(e.b);
    const dx = B[0] - A[0], dy = B[1] - A[1];
    const drawn = Math.hypot(dx, dy);
    if (w + 2 * LABEL_PAD > drawn) continue; // Roofr: a length that does not fit its edge is left off the diagram
    let deg = Math.atan2(dy, dx) * DEG;      // along the edge, counter-clockwise from the page x axis
    if (deg > 90) deg -= 180; else if (deg <= -90) deg += 180; // never upside down
    const ux = Math.cos(deg / DEG), uy = Math.sin(deg / DEG); // unit vector along the (readable) text direction
    const mx = (A[0] + B[0]) / 2, my = (A[1] + B[1]) / 2;
    // start half a label back along the edge, then LABEL_GAP points to the text's "up" side (the left normal of the reading direction)
    const x = mx - ux * (w / 2) - uy * LABEL_GAP, y = my - uy * (w / 2) + ux * LABEL_GAP;
    out.push({ id: String(e.id), text, x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100, deg: Math.round(deg * 10) / 10 });
  }
  return out;
}
