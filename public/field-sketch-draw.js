// public/field-sketch-draw.js - paints one room the way the desktop estimating app does: a grey wall band outside the inside face, blue dimension
// lines with arrows inside each wall, the room name, the ceiling-height box, real door, window and opening symbols, dashed missing walls and square
// handles on the selected room. It only draws on the 2D context it is given, in screen pixels. Node tests pass a recording context.
import { signedArea, wallBands, wallThicknessFt, offsetPolygon, wallMidpoints, labelPoint, cornerAngles, blockSize, MISSING } from './field-sketch-shapes.js';

export const COLORS = { wall: '#bdbdbd', edge: '#3a3a3a', floor: '#f4f4f4', selected: '#cbd8fb', selectedWall: '#1f2fc4', dim: '#1f2fc4', ink: '#111111', handle: '#ffffff', angle: '#c0182b', block: '#a9e79a', blockEdge: '#2f7a2a', partition: '#8a5a00' };
const DIM_INSET_PX = 12;
const MIN_DIM_LINE_PX = 44; // shorter walls show the number only
const MIN_DIM_TEXT_PX = 22;
const MIN_WALL_PX = 6; // a 4 in wall still reads as a wall when zoomed far out
const HANDLE_PX = 7;

function path(ctx, pts, close = true) {
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
  if (close) ctx.closePath();
}
function line(ctx, a, b) { ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
const unit = (a, b) => { const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / d, (b[1] - a[1]) / d, d]; };

function arrow(ctx, tip, dir, size = 6) {
  const nx = -dir[1]; const ny = dir[0];
  path(ctx, [tip, [tip[0] - dir[0] * size + nx * size * 0.45, tip[1] - dir[1] * size + ny * size * 0.45], [tip[0] - dir[0] * size - nx * size * 0.45, tip[1] - dir[1] * size - ny * size * 0.45]]);
  ctx.fill();
}
function rotatedText(ctx, text, at, dir, paper) {
  let angle = Math.atan2(dir[1], dir[0]);
  if (angle > Math.PI / 2 + 1e-6 || angle <= -Math.PI / 2 + 1e-6) angle += Math.PI;
  ctx.save();
  ctx.translate(at[0], at[1]);
  ctx.rotate(angle);
  const w = ctx.measureText ? ctx.measureText(text).width : text.length * 7;
  if (paper) { ctx.fillStyle = paper; ctx.fillRect(-w / 2 - 3, -8, w + 6, 16); ctx.fillStyle = COLORS.dim; }
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

// Inside-pointing unit normal of a screen edge; `sign` comes from the polygon's winding in screen space.
function inward(u, sign) { return sign >= 0 ? [-u[1], u[0]] : [u[1], -u[0]]; }

function drawDimensions(ctx, pts, lengths, sign, text, floor, { arrows = true, outside = false } = {}) {
  ctx.font = '600 13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  ctx.strokeStyle = COLORS.dim;
  ctx.fillStyle = COLORS.dim;
  pts.forEach((a, i) => {
    const b = pts[(i + 1) % pts.length];
    const [ux, uy, len] = unit(a, b);
    if (len < MIN_DIM_TEXT_PX) return;
    const toward = inward([ux, uy], sign);
    const n = outside ? [-toward[0], -toward[1]] : toward;
    const p = [a[0] + n[0] * DIM_INSET_PX, a[1] + n[1] * DIM_INSET_PX];
    const q = [b[0] + n[0] * DIM_INSET_PX, b[1] + n[1] * DIM_INSET_PX];
    const mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    if (len >= MIN_DIM_LINE_PX) {
      line(ctx, p, q);
      if (arrows) {
        arrow(ctx, p, [-ux, -uy]);
        arrow(ctx, q, [ux, uy]);
      }
    }
    rotatedText(ctx, text(lengths[i]), mid, [ux, uy], len >= MIN_DIM_LINE_PX ? floor : null);
    ctx.fillStyle = COLORS.dim;
  });
  ctx.textBaseline = 'alphabetic';
}

// One door, window or opening: a gap cut in the wall band, then its symbol.
function drawOpening(ctx, o, a, b, oa, ob, paper, { picked = false, text = null, inward = null } = {}) {
  const [ux, uy, len] = unit(a, b);
  const feet = o.wall_ft > 0 ? len / o.wall_ft : 0;
  if (!feet) return;
  const from = Math.max(0, Math.min(len, (Number.isFinite(o.at_ft) ? o.at_ft : (o.wall_ft - o.w_ft) / 2) * feet));
  const to = Math.max(from, Math.min(len, from + o.w_ft * feet));
  const on = (s, t) => [s[0] + (t[0] - s[0]) * 1, s[1] + (t[1] - s[1]) * 1];
  void on;
  const tIn = (d) => [a[0] + ux * d, a[1] + uy * d];
  const tOut = (d) => { const k = d / len; return [oa[0] + (ob[0] - oa[0]) * k, oa[1] + (ob[1] - oa[1]) * k]; };
  const p = tIn(from); const q = tIn(to); const po = tOut(from); const qo = tOut(to);
  ctx.fillStyle = paper;
  path(ctx, [p, q, qo, po]);
  ctx.fill();
  ctx.lineWidth = picked ? 2 : 1;
  ctx.strokeStyle = picked ? COLORS.selectedWall : COLORS.edge;
  line(ctx, p, po);
  line(ctx, q, qo);
  if (o.kind === 'window') {
    line(ctx, p, q);
    line(ctx, po, qo);
    line(ctx, [(p[0] + po[0]) / 2, (p[1] + po[1]) / 2], [(q[0] + qo[0]) / 2, (q[1] + qo[1]) / 2]);
  } else if (o.kind === 'door') {
    // The leaf is a thin double line standing about 20 degrees off the wall, from the hinge, like the app. Hinge a = the wall's first end, b = its second; swing in = into the room.
    const out = [po[0] - p[0], po[1] - p[1]];
    const d = Math.hypot(out[0], out[1]) || 1;
    const swingOut = o.swing === 'out';
    const face = swingOut ? [out[0] / d, out[1] / d] : [-out[0] / d, -out[1] / d];
    const hingeB = o.hinge === 'b';
    const base = swingOut ? (hingeB ? qo : po) : (hingeB ? q : p);
    const along = hingeB ? [-ux, -uy] : [ux, uy];
    const w = to - from;
    const COS = 0.94; const SIN = 0.342;
    const tip = [base[0] + (along[0] * COS + face[0] * SIN) * w, base[1] + (along[1] * COS + face[1] * SIN) * w];
    const nudge = [face[0] * 2.5, face[1] * 2.5];
    ctx.lineWidth = 1;
    line(ctx, base, tip);
    line(ctx, [base[0] + nudge[0], base[1] + nudge[1]], [tip[0] + nudge[0], tip[1] + nudge[1]]);
    line(ctx, tip, [tip[0] + nudge[0], tip[1] + nudge[1]]);
  } else {
    ctx.save();
    ctx.setLineDash([4, 3]);
    line(ctx, p, q);
    line(ctx, po, qo);
    ctx.restore();
  }
  // Selected: the distance left on the wall each side and the width, inside the room, like the app's readout.
  if (picked && text && inward) {
    ctx.save();
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = COLORS.selectedWall;
    const at = (dist, off) => [a[0] + ux * dist + inward[0] * off, a[1] + uy * dist + inward[1] * off];
    const before = from / feet; const after = (len - to) / feet;
    if (from > 14) rotatedText(ctx, text(before), at(from / 2, 11), [ux, uy], null);
    if (len - to > 14) rotatedText(ctx, text(after), at((to + len) / 2, 11), [ux, uy], null);
    rotatedText(ctx, text(o.w_ft), at((from + to) / 2, 11), [ux, uy], null);
    ctx.restore();
  }
}

// A partition wall drawn inside the room (the draw-a-wall tool): a heavy line with end caps and its length along it.
// Picked: the line turns the selection colour and its end handles show.
function drawPartition(ctx, p, { toScreen, text, showDims, picked }) {
  const a = toScreen(p.a); const b = toScreen(p.b);
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = picked ? COLORS.selectedWall : COLORS.partition;
  ctx.lineWidth = picked ? 5 : 4;
  line(ctx, a, b);
  ctx.lineWidth = 2;
  for (const e of [a, b]) { ctx.beginPath(); ctx.moveTo(e[0], e[1] - 5); ctx.lineTo(e[0], e[1] + 5); ctx.stroke(); }
  ctx.restore();
  if (picked) {
    ctx.fillStyle = COLORS.handle;
    ctx.strokeStyle = COLORS.edge;
    ctx.lineWidth = 1;
    for (const e of [a, b]) { ctx.beginPath(); ctx.arc(e[0], e[1], 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
  }
  if (showDims) {
    const len = Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1]);
    if (len > 0) {
      ctx.font = '500 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = COLORS.dim;
      rotatedText(ctx, text(len), [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 9], [b[0] - a[0], b[1] - a[1]], null);
    }
  }
}

// A block: a green box with its width along the bottom, its depth up the side and H and its height at the top left, like the app.
function drawBlock(ctx, b, { toScreen, text, showDims, picked }) {
  const pts = b.pts.map(toScreen);
  ctx.fillStyle = COLORS.block;
  path(ctx, pts);
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = COLORS.blockEdge;
  ctx.stroke();
  const size = blockSize(b);
  if (showDims) {
    ctx.font = '500 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = COLORS.dim;
    const lift = (a, c, k) => { const [ux, uy] = unit(a, c); return [(a[0] + pts[(pts.indexOf(a) + 1) % 4][0]) / 2 + ux * k, (a[1] + pts[(pts.indexOf(a) + 1) % 4][1]) / 2 + uy * k]; };
    rotatedText(ctx, text(size.w), lift(pts[2], pts[1], 9), [pts[3][0] - pts[2][0], pts[3][1] - pts[2][1]], null);
    ctx.fillStyle = COLORS.dim;
    rotatedText(ctx, text(size.d), lift(pts[1], pts[0], 9), [pts[2][0] - pts[1][0], pts[2][1] - pts[1][1]], null);
    ctx.fillStyle = COLORS.dim;
    ctx.fillText(`H${text(b.h_ft)}`, pts[0][0] + 16, pts[0][1] + 11);
    ctx.textBaseline = 'alphabetic';
  }
  if (picked) {
    ctx.fillStyle = COLORS.handle;
    ctx.strokeStyle = COLORS.edge;
    pts.forEach((p, i) => {
      const q = pts[(i + 1) % 4];
      for (const h of [p, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]]) { ctx.fillRect(h[0] - HANDLE_PX / 2, h[1] - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX); ctx.strokeRect(h[0] - HANDLE_PX / 2, h[1] - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX); }
    });
  }
}

// m: a markup ({ vertices_pt, seg_tags, attrs }). opts: { toScreen(pt), scale (px per ft), selected, seg (selected wall or null), showDims, showNames,
// paper (the sheet colour), text(feet) -> label, lengths (wall lengths in feet) }.
export function drawRoom(ctx, m, opts) {
  const { toScreen, scale = 20, selected = false, seg = null, showDims = true, showNames = true, paper = '#ffffff', text = String } = opts;
  const v = m.vertices_pt;
  if (!v || v.length < 3) return;
  const n = v.length;
  const thick = Math.max(wallThicknessFt(m.attrs), MIN_WALL_PX / Math.max(scale, 0.001));
  const pts = v.map(toScreen);
  const bands = wallBands(v, thick).map((q) => q.map(toScreen));
  const outer = offsetPolygon(v, thick).map(toScreen);
  let area = 0;
  for (let i = 0; i < n; i++) { const p = pts[i]; const q = pts[(i + 1) % n]; area += p[0] * q[1] - q[0] * p[1]; }
  const lengths = opts.lengths || v.map((p, i) => { const q = v[(i + 1) % n]; return Math.hypot(q[0] - p[0], q[1] - p[1]); });
  const floor = selected ? COLORS.selected : COLORS.floor;
  ctx.save();
  ctx.lineJoin = 'miter';
  ctx.lineCap = 'butt';
  // Floor, then one band per wall so a missing wall can simply leave its band out.
  ctx.fillStyle = floor;
  path(ctx, pts);
  if (!opts.transparent) ctx.fill();
  bands.forEach((band, i) => {
    if (m.seg_tags?.[i] === MISSING) return;
    ctx.fillStyle = seg === i && selected ? COLORS.selectedWall : COLORS.wall;
    path(ctx, band);
    ctx.fill();
  });
  // Outlines: solid on standing walls, dashed across a missing one.
  ctx.lineWidth = 1;
  ctx.strokeStyle = COLORS.edge;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    if (m.seg_tags?.[i] === MISSING) {
      ctx.save();
      ctx.setLineDash([3, 3]);
      line(ctx, pts[i], pts[j]);
      line(ctx, outer[i], outer[j]);
      if (seg === i && selected) { ctx.strokeStyle = COLORS.selectedWall; ctx.lineWidth = 3; line(ctx, pts[i], pts[j]); }
      ctx.restore();
    } else {
      line(ctx, pts[i], pts[j]);
      line(ctx, outer[i], outer[j]);
    }
    if (m.seg_tags?.[i] !== MISSING || m.seg_tags?.[(i - 1 + n) % n] !== MISSING) line(ctx, pts[i], outer[i]);
  }
  // Doors, windows, openings.
  for (const o of Array.isArray(m.attrs?.openings) ? m.attrs.openings : []) {
    if (!(o.seg >= 0 && o.seg < n)) continue;
    const j = (o.seg + 1) % n;
    const nx = pts[o.seg][0] - outer[o.seg][0]; const ny = pts[o.seg][1] - outer[o.seg][1]; const nd = Math.hypot(nx, ny) || 1;
    drawOpening(ctx, { ...o, wall_ft: lengths[o.seg] }, pts[o.seg], pts[j], outer[o.seg], outer[j], paper, { picked: selected && opts.opening === o.id, text, inward: [nx / nd, ny / nd] });
  }
  for (const b of Array.isArray(m.attrs?.blocks) ? m.attrs.blocks : []) drawBlock(ctx, b, { toScreen, text, showDims, picked: selected && opts.block === b.id });
  for (const p of Array.isArray(m.attrs?.partitions) ? m.attrs.partitions : []) drawPartition(ctx, p, { toScreen, text, showDims, picked: selected && opts.partition === p.id });
  const arrows = opts.showArrows !== false;
  if (showDims && !(selected && opts.edit === 'vertex')) drawDimensions(ctx, pts, lengths, area, text, floor, { arrows });
  if (opts.showExterior) {
    // Outside faces: the length is measured on the real wall thickness, not the thicker line a zoomed-out sheet draws.
    const faces = offsetPolygon(v, wallThicknessFt(m.attrs));
    const outerLengths = faces.map((p, i) => { const q = faces[(i + 1) % n]; return Math.hypot(q[0] - p[0], q[1] - p[1]); });
    drawDimensions(ctx, outer, outerLengths, area, text, paper, { arrows, outside: true });
  }
  // The room name at the middle, the ceiling height in a small box at the lower right inside corner.
  const [cx, cy] = toScreen(labelPoint(v));
  const wide = Math.max(...pts.map((p) => p[0])) - Math.min(...pts.map((p) => p[0]));
  const high = Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (opts.showArea) {
    ctx.save();
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = COLORS.ink;
    ctx.fillText(`${Math.round(Math.abs(signedArea(v)) * 100) / 100} SF`, cx, cy + 16);
    ctx.restore();
  }
  if (showNames && m.attrs?.name) {
    ctx.font = '500 14px system-ui, sans-serif';
    ctx.fillStyle = COLORS.ink;
    ctx.fillText(String(m.attrs.name), cx, cy);
    if (m.attrs.subroom_of && opts.parentName) {
      ctx.font = '400 11px system-ui, sans-serif';
      ctx.fillText(`subroom of ${opts.parentName}`, cx, cy + 15);
    }
  }
  if (showDims && wide > 70 && high > 56) {
    const corner = pts.reduce((best, p) => (p[0] + p[1] > best[0] + best[1] ? p : best), pts[0]);
    const label = text(Number(m.attrs?.ceiling_ft) > 0 ? Number(m.attrs.ceiling_ft) : 8);
    ctx.font = '500 11px system-ui, sans-serif';
    const w = (ctx.measureText ? ctx.measureText(label).width : label.length * 6) + 6;
    const x = corner[0] - w - 22; const y = corner[1] - 34;
    ctx.fillStyle = floor;
    ctx.fillRect(x, y, w, 15);
    ctx.lineWidth = 1;
    ctx.strokeStyle = COLORS.dim;
    ctx.strokeRect(x, y, w, 15);
    ctx.fillStyle = COLORS.dim;
    ctx.fillText(label, x + w / 2, y + 8);
  }
  ctx.textBaseline = 'alphabetic';
  if (selected && opts.handles !== false) {
    // opts.edit: null shows corners and wall middles; segment and buildout only the wall middles; vertex round handles and the corner angles.
    const edit = opts.edit || null;
    const mids = wallMidpoints(v).map(toScreen);
    const handles = edit === 'segment' || edit === 'buildout' ? mids : [...pts, ...mids];
    ctx.fillStyle = COLORS.handle;
    ctx.strokeStyle = COLORS.edge;
    ctx.lineWidth = 1;
    for (const p of handles) {
      if (edit === 'vertex') {
        ctx.beginPath();
        ctx.arc(p[0], p[1], HANDLE_PX / 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        const w = edit === 'buildout' ? HANDLE_PX + 3 : HANDLE_PX;
        ctx.fillRect(p[0] - w / 2, p[1] - HANDLE_PX / 2, w, HANDLE_PX);
        ctx.strokeRect(p[0] - w / 2, p[1] - HANDLE_PX / 2, w, HANDLE_PX);
      }
    }
    if (edit === 'vertex') {
      const cen = toScreen(labelPoint(v));
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = COLORS.angle;
      cornerAngles(v).forEach((deg, i) => {
        const [ux, uy] = unit(pts[i], cen);
        ctx.fillText(deg.toFixed(1), pts[i][0] + ux * 26, pts[i][1] + uy * 26);
      });
      ctx.textBaseline = 'alphabetic';
    }
  }
  ctx.restore();
}

// A stairway symbol: the outline and its type name. No tread count is drawn, because a count would look like a calculated riser number.
export function drawStair(ctx, m, { toScreen, selected = false, label = 'Stairway', showNames = true } = {}) {
  const pts = (m.vertices_pt || []).map(toScreen);
  if (pts.length < 3) return;
  path(ctx, pts);
  ctx.fillStyle = selected ? '#ddd6fe' : '#f5f3ff';
  ctx.fill();
  ctx.lineWidth = selected ? 3 : 2;
  ctx.strokeStyle = '#5b21b6';
  ctx.stroke();
  if (!showNames) return;
  const c = pts.reduce((s, p) => [s[0] + p[0], s[1] + p[1]], [0, 0]).map((n) => n / pts.length);
  ctx.fillStyle = COLORS.ink;
  ctx.font = '700 13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, c[0], c[1]);
}

// The other plan of this estimate, drawn faintly under this one (View > Superimpose). Nothing on it can be picked.
export function drawSuperimposed(ctx, shapes, at, { color = '#7c3aed' } = {}) {
  ctx.save();
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const s of shapes || []) {
    const v = s.vertices_pt;
    if (!Array.isArray(v) || v.length < 3) continue;
    const pts = v.map(at);
    ctx.globalAlpha = 0.08;
    path(ctx, pts);
    ctx.fill();
    ctx.globalAlpha = 0.75;
    path(ctx, pts);
    ctx.stroke();
    if (s.name) ctx.fillText(String(s.name), pts.reduce((t, p) => t + p[0], 0) / pts.length, pts.reduce((t, p) => t + p[1], 0) / pts.length);
  }
  ctx.restore();
}
