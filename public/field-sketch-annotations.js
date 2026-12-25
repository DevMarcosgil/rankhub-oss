// public/field-sketch-annotations.js
// Marks on an estimate plan: text, callout, line, arrow, rectangle, ellipse, pen, highlighter, and a photo.
// A mark is not a room or a roof face and it never changes a quantity. The page draws these objects and the
// server stores the same ones cleanAnnotationList returns. No DOM and no network. Coordinates are feet.

export const ANNOTATION_KINDS = ['text', 'callout', 'line', 'arrow', 'rect', 'ellipse', 'pen', 'highlighter', 'photo'];
export const STROKE_PX = [1, 2, 4, 8];
export const FONT_PX = [12, 14, 18, 24];
export const DEFAULT_STROKE_PX = 2;
export const DEFAULT_FONT_PX = 14;
export const DEFAULT_COLOR = '#111827';
export const MAX_ANNOTATIONS = 200;
export const MAX_TEXT = 500;
export const MAX_STROKE_POINTS = 200;
export const MIN_BOX_FT = 0.25;
export const COORD_LIMIT = 100000;
// How a highlighter is painted. These are display choices on this page, not figures from the desktop app.
export const HIGHLIGHTER_ALPHA = 0.45;
export const HIGHLIGHTER_WIDTH_FACTOR = 6;

const r6 = (n) => Math.round(n * 1e6) / 1e6;
const HEX = /^#[0-9a-fA-F]{6}$/;
const BOX_KINDS = new Set(['text', 'callout', 'rect', 'ellipse', 'photo']);
const TEXT_KINDS = new Set(['text', 'callout']);
const FILL_KINDS = new Set(['text', 'callout', 'rect', 'ellipse']);

function num(v) {
  if (typeof v === 'string' && v.trim() === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}
function point(v, label) {
  const n = num(v);
  if (!Number.isFinite(n) || Math.abs(n) > COORD_LIMIT) return { error: `${label} is not a point in feet` };
  return { n: r6(n) };
}
function span(v, label) {
  const n = num(v);
  if (!Number.isFinite(n) || n < MIN_BOX_FT || n > COORD_LIMIT) return { error: `${label} must be at least ${MIN_BOX_FT} ft` };
  return { n: r6(n) };
}

// The list the server will store. `error` is a sentence for a 400. Unknown keys are dropped.
export function cleanAnnotationList(list) {
  if (!Array.isArray(list)) return { error: 'Annotations must be a list' };
  if (list.length > MAX_ANNOTATIONS) return { error: `A plan holds at most ${MAX_ANNOTATIONS} marks.` };
  const seen = new Set();
  const annotations = [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    const at = `Mark ${i + 1}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${at} is not an object` };
    const id = raw.id == null ? '' : String(raw.id).trim();
    if (!id || id.length > 80) return { error: `${at} needs an id` };
    if (seen.has(id)) return { error: `${at}: id ${id} is used twice` };
    seen.add(id);
    if (!ANNOTATION_KINDS.includes(raw.kind)) return { error: `${at}: kind must be ${ANNOTATION_KINDS.join(', ')}` };
    const color = raw.color == null || raw.color === '' ? DEFAULT_COLOR : String(raw.color);
    if (!HEX.test(color)) return { error: `${at}: color must be #rrggbb` };
    const stroke = raw.stroke_px == null || raw.stroke_px === '' ? DEFAULT_STROKE_PX : Number(raw.stroke_px);
    if (!STROKE_PX.includes(stroke)) return { error: `${at}: stroke must be ${STROKE_PX.join(', ')}` };
    const out = { id, kind: raw.kind, color: color.toLowerCase(), stroke_px: stroke };
    if (raw.fill != null && raw.fill !== '' && FILL_KINDS.has(raw.kind)) {
      const fill = String(raw.fill);
      if (!HEX.test(fill)) return { error: `${at}: fill must be #rrggbb or empty` };
      out.fill = fill.toLowerCase();
    }
    if (raw.kind === 'line' || raw.kind === 'arrow') {
      const x = point(raw.x, `${at} x`); if (x.error) return x;
      const y = point(raw.y, `${at} y`); if (y.error) return y;
      const x2 = point(raw.x2, `${at} x2`); if (x2.error) return x2;
      const y2 = point(raw.y2, `${at} y2`); if (y2.error) return y2;
      if (Math.hypot(x2.n - x.n, y2.n - y.n) < MIN_BOX_FT) return { error: `${at} is too short` };
      out.x = x.n; out.y = y.n; out.x2 = x2.n; out.y2 = y2.n;
    } else if (raw.kind === 'pen' || raw.kind === 'highlighter') {
      if (!Array.isArray(raw.points) || raw.points.length < 2 || raw.points.length > MAX_STROKE_POINTS) return { error: `${at} needs 2 to ${MAX_STROKE_POINTS} points` };
      const points = [];
      for (let k = 0; k < raw.points.length; k++) {
        const p = raw.points[k];
        if (!Array.isArray(p) || p.length < 2) return { error: `${at}: point ${k + 1} is not a pair` };
        const x = point(p[0], `${at} point ${k + 1}`); if (x.error) return x;
        const y = point(p[1], `${at} point ${k + 1}`); if (y.error) return y;
        points.push([x.n, y.n]);
      }
      out.points = points;
    } else if (BOX_KINDS.has(raw.kind)) {
      const x = point(raw.x, `${at} x`); if (x.error) return x;
      const y = point(raw.y, `${at} y`); if (y.error) return y;
      const w = span(raw.w, `${at} width`); if (w.error) return w;
      const h = span(raw.h, `${at} height`); if (h.error) return h;
      out.x = x.n; out.y = y.n; out.w = w.n; out.h = h.n;
      if (raw.kind === 'photo') {
        const doc = Number(raw.doc_id);
        if (!Number.isInteger(doc) || doc <= 0) return { error: `${at}: photo needs a document id` };
        out.doc_id = doc;
      }
      if (TEXT_KINDS.has(raw.kind)) {
        const text = raw.text == null ? '' : String(raw.text);
        if (text.length > MAX_TEXT) return { error: `${at}: text is too long` };
        out.text = text;
        const font = raw.font_px == null || raw.font_px === '' ? DEFAULT_FONT_PX : Number(raw.font_px);
        if (!FONT_PX.includes(font)) return { error: `${at}: font size must be ${FONT_PX.join(', ')}` };
        out.font_px = font;
        out.bold = raw.bold === true;
        out.italic = raw.italic === true;
      }
      if (raw.kind === 'callout') {
        const lx = point(raw.leader_x, `${at} leader`); if (lx.error) return lx;
        const ly = point(raw.leader_y, `${at} leader`); if (ly.error) return ly;
        out.leader_x = lx.n;
        out.leader_y = ly.n;
      }
    }
    annotations.push(out);
  }
  return { annotations };
}

// A drag on the sheet, before it is cleaned. `a` is the press, `b` is the release, both [x, y] in feet.
export function boxAnnotation(kind, a, b, format = {}, id = 'draft') {
  const x = Math.min(a[0], b[0]);
  const y = Math.min(a[1], b[1]);
  const w = Math.abs(b[0] - a[0]);
  const h = Math.abs(b[1] - a[1]);
  const base = { id, kind, ...format };
  if (kind === 'line' || kind === 'arrow') return { ...base, x: a[0], y: a[1], x2: b[0], y2: b[1] };
  if (kind === 'callout') return { ...base, x, y, w, h, leader_x: a[0], leader_y: a[1], text: format.text || '' };
  if (kind === 'text') return { ...base, x, y, w, h, text: format.text || '' };
  return { ...base, x, y, w, h };
}
export function strokeAnnotation(kind, points, format = {}, id = 'draft') {
  return { id, kind, points: points.map((p) => [p[0], p[1]]), ...format };
}

export function anchorOf(a) {
  if (!a) return [0, 0];
  if (a.kind === 'line' || a.kind === 'arrow') return [(Number(a.x) + Number(a.x2)) / 2, (Number(a.y) + Number(a.y2)) / 2];
  if (a.kind === 'pen' || a.kind === 'highlighter') return (a.points && a.points[0]) || [0, 0];
  return [Number(a.x) + Number(a.w) / 2, Number(a.y) + Number(a.h) / 2];
}

function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function hits(a, pt, tol) {
  const x = pt[0]; const y = pt[1];
  if (a.kind === 'line' || a.kind === 'arrow') return distToSeg(x, y, a.x, a.y, a.x2, a.y2) <= tol;
  if (a.kind === 'pen' || a.kind === 'highlighter') {
    const pts = a.points || [];
    for (let i = 1; i < pts.length; i++) if (distToSeg(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= tol) return true;
    return false;
  }
  if (a.kind === 'ellipse') {
    const rx = a.w / 2; const ry = a.h / 2;
    if (!(rx > 0) || !(ry > 0)) return false;
    const dx = (x - (a.x + rx)) / rx; const dy = (y - (a.y + ry)) / ry;
    return dx * dx + dy * dy <= 1;
  }
  return x >= a.x - tol && x <= a.x + a.w + tol && y >= a.y - tol && y <= a.y + a.h + tol;
}

// The top mark under the point (the last one in the list is painted last). tolFt is the reach, in feet.
export function hitAnnotation(list, pt, tolFt = 0) {
  const tol = Number(tolFt) > 0 ? Number(tolFt) : 0;
  const rows = Array.isArray(list) ? list : [];
  for (let i = rows.length - 1; i >= 0; i--) if (hits(rows[i], pt, tol)) return rows[i].id;
  return null;
}

function inPoly(pt, poly) {
  if (!Array.isArray(poly) || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0]; const yi = poly[i][1]; const xj = poly[j][0]; const yj = poly[j][1];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Ids whose anchor sits inside the lasso. Rooms are not in this list.
export function lassoHits(list, polygon) {
  return (Array.isArray(list) ? list : []).filter((a) => inPoly(anchorOf(a), polygon)).map((a) => a.id);
}

// Pen and highlighter strokes the eraser path comes within radiusFt of. Other kinds stay.
export function eraseInk(list, path, radiusFt) {
  const rows = Array.isArray(list) ? list : [];
  const r = Number(radiusFt);
  if (!(r > 0) || !Array.isArray(path) || !path.length) return rows.slice();
  return rows.filter((a) => {
    if (a.kind !== 'pen' && a.kind !== 'highlighter') return true;
    for (const p of a.points || []) for (const e of path) if (Math.hypot(p[0] - e[0], p[1] - e[1]) <= r) return false;
    return true;
  });
}

const SHIFT_X = new Set(['x', 'x2', 'leader_x']);
const SHIFT_Y = new Set(['y', 'y2', 'leader_y']);
export function translateAnnotation(a, dx, dy) {
  const sx = r6(Number(dx) || 0); const sy = r6(Number(dy) || 0);
  const out = { ...a };
  for (const k of SHIFT_X) if (k in out) out[k] = r6(Number(out[k]) + sx);
  for (const k of SHIFT_Y) if (k in out) out[k] = r6(Number(out[k]) + sy);
  if (Array.isArray(out.points)) out.points = out.points.map((p) => [r6(p[0] + sx), r6(p[1] + sy)]);
  return out;
}

function screenBox(toScreen, a) {
  const p = toScreen([a.x, a.y]); const q = toScreen([a.x + a.w, a.y + a.h]);
  if (!p || !q) return null;
  const x = Math.min(p[0], q[0]); const y = Math.min(p[1], q[1]);
  return { x, y, w: Math.abs(q[0] - p[0]), h: Math.abs(q[1] - p[1]) };
}
function wrapLines(ctx, text, maxW) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (line && ctx.measureText(next).width > maxW) { lines.push(line); line = w; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

// Paint marks in CSS pixels. `toScreen` maps a foot point to the sheet. `imageOf(docId)` is an Image or null.
export function drawAnnotations(ctx, annotations, { toScreen, selected = [], draft = null, imageOf = () => null, alpha = HIGHLIGHTER_ALPHA, highlighterFactor = HIGHLIGHTER_WIDTH_FACTOR } = {}) {
  if (!ctx || typeof toScreen !== 'function') return;
  const rows = [...(Array.isArray(annotations) ? annotations : []), ...(draft ? [draft] : [])];
  const picked = new Set(selected);
  for (const a of rows) {
    if (!a || !a.kind) continue;
    ctx.save();
    const ink = HEX.test(String(a.color || '')) ? a.color : DEFAULT_COLOR;
    const sw = STROKE_PX.includes(Number(a.stroke_px)) ? Number(a.stroke_px) : DEFAULT_STROKE_PX;
    ctx.strokeStyle = ink;
    ctx.fillStyle = ink;
    ctx.lineWidth = sw;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (a.kind === 'pen' || a.kind === 'highlighter') {
      const pts = (a.points || []).map((p) => toScreen(p)).filter(Boolean);
      if (pts.length >= 2) {
        if (a.kind === 'highlighter') { ctx.globalAlpha = alpha; ctx.lineWidth = sw * highlighterFactor; }
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.stroke();
      }
    } else if (a.kind === 'line' || a.kind === 'arrow') {
      const p = toScreen([a.x, a.y]); const q = toScreen([a.x2, a.y2]);
      if (p && q) {
        ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke();
        if (a.kind === 'arrow') {
          const ang = Math.atan2(q[1] - p[1], q[0] - p[0]);
          const size = 8 + sw;
          ctx.beginPath();
          ctx.moveTo(q[0], q[1]);
          ctx.lineTo(q[0] - size * Math.cos(ang - 0.45), q[1] - size * Math.sin(ang - 0.45));
          ctx.lineTo(q[0] - size * Math.cos(ang + 0.45), q[1] - size * Math.sin(ang + 0.45));
          ctx.closePath();
          ctx.fill();
        }
      }
    } else if (BOX_KINDS.has(a.kind) && Number(a.w) > 0 && Number(a.h) > 0) {
      const box = screenBox(toScreen, a);
      if (box) {
        if (a.kind === 'callout') {
          const tip = toScreen([a.leader_x, a.leader_y]);
          const mid = toScreen([a.x + a.w / 2, a.y + a.h / 2]);
          if (tip && mid) { ctx.beginPath(); ctx.moveTo(tip[0], tip[1]); ctx.lineTo(mid[0], mid[1]); ctx.stroke(); }
        }
        if (a.kind === 'ellipse') {
          ctx.beginPath();
          ctx.ellipse(box.x + box.w / 2, box.y + box.h / 2, Math.max(1, box.w / 2), Math.max(1, box.h / 2), 0, 0, Math.PI * 2);
          if (a.fill) { ctx.fillStyle = a.fill; ctx.fill(); }
          ctx.strokeStyle = ink; ctx.stroke();
        } else if (a.kind === 'photo') {
          const img = imageOf(a.doc_id);
          if (img) ctx.drawImage(img, box.x, box.y, box.w, box.h);
          else { ctx.setLineDash([4, 3]); ctx.strokeRect(box.x, box.y, box.w, box.h); ctx.setLineDash([]); }
        } else {
          if (a.fill) { ctx.fillStyle = a.fill; ctx.fillRect(box.x, box.y, box.w, box.h); }
          ctx.strokeStyle = ink; ctx.strokeRect(box.x, box.y, box.w, box.h);
        }
        if (TEXT_KINDS.has(a.kind)) {
          ctx.fillStyle = ink;
          ctx.font = `${a.italic ? 'italic ' : ''}${a.bold ? '700 ' : ''}${FONT_PX.includes(Number(a.font_px)) ? a.font_px : DEFAULT_FONT_PX}px system-ui, sans-serif`;
          ctx.textBaseline = 'top';
          ctx.beginPath(); ctx.rect(box.x, box.y, box.w, box.h); ctx.clip();
          const lines = wrapLines(ctx, a.text || '', Math.max(4, box.w - 6));
          const size = FONT_PX.includes(Number(a.font_px)) ? a.font_px : DEFAULT_FONT_PX;
          lines.forEach((line, i) => ctx.fillText(line, box.x + 3, box.y + 3 + i * (size + 2)));
        }
        if (picked.has(a.id)) {
          ctx.save();
          ctx.setLineDash([4, 3]); ctx.strokeStyle = '#1d4ed8'; ctx.lineWidth = 1;
          ctx.strokeRect(box.x - 3, box.y - 3, box.w + 6, box.h + 6);
          ctx.restore();
        }
      }
    }
    ctx.restore();
  }
}
