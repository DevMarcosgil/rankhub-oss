// public/photo-editor-core.js — lane 4 (photo detail, 2026-10-04). Pure helpers for the annotation editor, shared by
// the browser (public/photo-editor.js imports this as an ES module from /static/) and test/photo-editor.core.test.js.
// Annotations are vector ops in IMAGE-RELATIVE coordinates (0..1 of the photo's width/height), so they re-render on
// any display size: { type, color, size, points: [[x, y], ...], text? }. size is a fraction of the image width.
//   draw      freehand stroke (many points)        polyline  clicked points
//   arrow     [from, to]                            circle    [center, point on the edge]
//   rect      [corner, opposite corner]             text      [anchor] + text
//   stamp     [anchor] + text (the timestamp)       logo      [anchor] + text (workspace name badge)

export const TOOLS = ['draw', 'polyline', 'arrow', 'circle', 'rect', 'text', 'stamp', 'logo'];
export const SIZES = { thin: 0.004, medium: 0.008, thick: 0.016 };

const round = (n) => Math.round(n * 10000) / 10000;
const clamp01 = (n) => (n < 0 ? 0 : n > 1 ? 1 : n);

// Pixel point on a w×h surface → image-relative [x, y] in 0..1 (clamped, 4 decimals).
export function normalize(pt, w, h) {
  if (!(w > 0) || !(h > 0)) throw new Error('normalize needs a positive width and height');
  return [round(clamp01(pt[0] / w)), round(clamp01(pt[1] / h))];
}
// Image-relative [x, y] → pixel point on a w×h surface.
export function denormalize(pt, w, h) {
  return [pt[0] * w, pt[1] * h];
}
export const normalizeAll = (pts, w, h) => pts.map((p) => normalize(p, w, h));
export const denormalizeAll = (pts, w, h) => pts.map((p) => denormalize(p, w, h));

// Stroke width in pixels for an op drawn on a surface w pixels wide (never under 1 px).
export const strokePx = (size, w) => Math.max(1, (Number(size) || SIZES.medium) * w);

// Two points of an arrow head at `to`, pointing away from `from`.
export function arrowHead(from, to, len) {
  const ang = Math.atan2(to[1] - from[1], to[0] - from[0]);
  const spread = Math.PI / 7;
  return [
    [to[0] - len * Math.cos(ang - spread), to[1] - len * Math.sin(ang - spread)],
    [to[0] - len * Math.cos(ang + spread), to[1] - len * Math.sin(ang + spread)],
  ];
}
// { x, y, w, h } from two corners in any order.
export function rectFrom(a, b) {
  return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(a[0] - b[0]), h: Math.abs(a[1] - b[1]) };
}
export const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Undo/redo over a list of ops. push() clears the redo stack; undo() moves the last op to redo; redo() puts it back.
export class History {
  constructor(ops = []) { this.ops = Array.isArray(ops) ? ops.slice() : []; this.redoStack = []; }
  push(op) { this.ops.push(op); this.redoStack = []; return this; }
  undo() { if (!this.ops.length) return null; const op = this.ops.pop(); this.redoStack.push(op); return op; }
  redo() { if (!this.redoStack.length) return null; const op = this.redoStack.pop(); this.ops.push(op); return op; }
  clear() { if (this.ops.length) { this.redoStack = this.ops.slice().reverse(); this.ops = []; } return this; }
  get canUndo() { return this.ops.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  toJSON() { return this.ops.slice(); }
}

// Is this op worth keeping (a click without a drag makes a zero-size shape)?
export function isMeaningful(op) {
  if (!op || !TOOLS.includes(op.type)) return false;
  const p = op.points || [];
  if (['text', 'stamp', 'logo'].includes(op.type)) return p.length === 1 && String(op.text || '').trim() !== '';
  if (op.type === 'draw' || op.type === 'polyline') return p.length >= 2;
  return p.length === 2 && distance(p[0], p[1]) > 0.002;
}

// Edits ("Save as new photo"): output size after a quarter-turn rotation.
export function rotatedSize(w, h, deg) {
  const q = (((Math.round(deg / 90) % 4) + 4) % 4);
  return q % 2 ? { w: h, h: w } : { w, h };
}
// Crop rect in image-relative units → integer source pixels, clamped to the image.
export function cropPixels(rel, w, h) {
  const x = Math.max(0, Math.round(clamp01(rel.x) * w));
  const y = Math.max(0, Math.round(clamp01(rel.y) * h));
  const cw = Math.max(1, Math.min(w - x, Math.round(rel.w * w)));
  const ch = Math.max(1, Math.min(h - y, Math.round(rel.h * h)));
  return { x, y, w: cw, h: ch };
}
// CSS/canvas filter string for the brightness/contrast/saturation sliders (100 = unchanged).
export function filterString({ brightness = 100, contrast = 100, saturation = 100 } = {}) {
  const n = (v) => Math.max(0, Math.min(300, Number(v) || 0));
  return `brightness(${n(brightness)}%) contrast(${n(contrast)}%) saturate(${n(saturation)}%)`;
}
// "2026-10-04 14:05" in local time for the timestamp stamp.
export function stampText(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// Bytes of a base64 data URL's payload.
export function dataUrlBytes(url) {
  const b64 = String(url).replace(/^data:[^,]*,/, '');
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

// Draws ops onto a 2D context sized w×h. Fonts and badge colors come from the caller (token-derived).
export function renderOps(ctx, ops, w, h, { font = 'sans-serif', badgeInk = 'white' } = {}) {
  for (const op of ops || []) {
    const pts = denormalizeAll(op.points || [], w, h);
    const lw = strokePx(op.size, w);
    ctx.save();
    ctx.strokeStyle = op.color; ctx.fillStyle = op.color; ctx.lineWidth = lw; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (op.type === 'draw' || op.type === 'polyline') {
      ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.stroke();
    } else if (op.type === 'arrow' && pts.length === 2) {
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); ctx.lineTo(pts[1][0], pts[1][1]); ctx.stroke();
      const [l, r] = arrowHead(pts[0], pts[1], lw * 4 + 6);
      ctx.beginPath(); ctx.moveTo(pts[1][0], pts[1][1]); ctx.lineTo(l[0], l[1]); ctx.lineTo(r[0], r[1]); ctx.closePath(); ctx.fill();
    } else if (op.type === 'circle' && pts.length === 2) {
      ctx.beginPath(); ctx.arc(pts[0][0], pts[0][1], distance(pts[0], pts[1]), 0, Math.PI * 2); ctx.stroke();
    } else if (op.type === 'rect' && pts.length === 2) {
      const r = rectFrom(pts[0], pts[1]); ctx.strokeRect(r.x, r.y, r.w, r.h);
    } else if (['text', 'stamp', 'logo'].includes(op.type) && pts.length === 1) {
      const px = Math.max(12, lw * 5);
      ctx.font = `${op.type === 'logo' ? '700 ' : ''}${px}px ${font}`;
      ctx.textBaseline = 'top';
      if (op.type === 'text') { ctx.fillText(op.text || '', pts[0][0], pts[0][1]); }
      else {
        const pad = px * 0.4; const tw = ctx.measureText(op.text || '').width;
        ctx.fillRect(pts[0][0], pts[0][1], tw + pad * 2, px + pad * 2);
        ctx.fillStyle = badgeInk; ctx.fillText(op.text || '', pts[0][0] + pad, pts[0][1] + pad);
      }
    }
    ctx.restore();
  }
}
