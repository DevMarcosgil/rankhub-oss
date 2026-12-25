// public/field-plan-canvas.js - the plan takeoff editor's canvas layer: pan, zoom, draw, hit-test. It owns the pixels and nothing
// else: state lives in field-plan-state.js (getState/dispatch come in through opts), saving lives in field-plan.js.
//
// The BACKGROUND is pluggable so a floor-plan estimate editor can use a blank grid in feet instead of a raster:
//   background = {
//     size(page)            -> { w, h } in world units, or null while the sheet has nothing to show
//     toWorld(pt, page)     -> [wx, wy]   PDF point (see field-plan-coords.js) -> world
//     fromWorld(w, page)    -> [x, y]     inverse of toWorld
//     draw(ctx, page, redraw)             paint the sheet in world units (ctx is already scaled and translated); call redraw() once
//                                         if the picture arrives later
//   }
// imageBackground() is the raster version used by the plan takeoff page. A grid background is the other lane's to write.
import { dimensionSize, dimensionGeometry, planSlopeFactor, isPlanRing, pointInPlanRing, areaCentroid } from './field-plan-math.js';
import { ptToPx, pxToPt, rasterSize } from './field-plan-coords.js';
import { ftPerPtOf, measurementCaption, markupLengthText } from './field-plan-state.js';
import { readableRotation } from './field-labels.js';

const SLOP_PX = 6; // finger movement under this is a tap, over it is a pan
const HIT_PX = 14;
const SNAP_PX = 12;
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 40;

export function imageBackground() {
  const cache = new Map();
  const urlOf = (page) => (page.status === 'ready' && page.raster_px_per_pt > 0 && page.crop_box ? page.raster_url : null);
  return {
    size: (page) => (urlOf(page) ? rasterSize(page, page.raster_px_per_pt) : null),
    toWorld: (pt, page) => ptToPx(pt, page),
    fromWorld: (w, page) => pxToPt(w, page),
    draw(ctx, page, redraw) {
      const url = urlOf(page);
      if (!url) return;
      let img = cache.get(url);
      if (!img) {
        img = new Image();
        img.onload = () => redraw();
        img.src = url;
        cache.set(url, img);
      }
      const size = rasterSize(page, page.raster_px_per_pt);
      if (img.complete && img.naturalWidth) ctx.drawImage(img, 0, 0, size.w, size.h);
    },
  };
}

const sqDist = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
function distToSegment(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.sqrt(sqDist(p, [a[0] + t * dx, a[1] + t * dy]));
}
// Pure hit-testing over markups already on one sheet. `project` turns a vertex (plan space) into screen pixels; `screen` is the pointer in
// pixels. They return the topmost hit, or null. onlyId restricts the search to one markup (the selected one).
export function vertexHit(markups, project, screen, px = HIT_PX, onlyId = null) {
  for (let k = markups.length - 1; k >= 0; k--) {
    const m = markups[k];
    if (onlyId != null && m.id !== onlyId) continue;
    const pts = m.vertices_pt.map(project);
    let best = -1;
    let bestD = px ** 2;
    pts.forEach((p, i) => { const d = sqDist(p, screen); if (d <= bestD) { bestD = d; best = i; } });
    if (best >= 0) return { id: m.id, index: best };
  }
  return null;
}
// index = the segment (it runs from vertex index to index + 1, the last one back to the first on a closed shape); pt = the nearest point on it, in plan space via `unproject`.
export function segmentHit(markups, project, screen, px = HIT_PX, onlyId = null, unproject = null) {
  for (let k = markups.length - 1; k >= 0; k--) {
    const m = markups[k];
    if (m.type === 'count' || (onlyId != null && m.id !== onlyId)) continue;
    const pts = m.vertices_pt.map(project);
    const segs = isPlanRing(m) && pts.length >= 3 ? pts.length : pts.length - 1;
    let best = -1;
    let bestD = px;
    for (let i = 0; i < segs; i++) { const d = distToSegment(screen, pts[i], pts[(i + 1) % pts.length]); if (d <= bestD) { bestD = d; best = i; } }
    if (best >= 0) {
      const a = pts[best];
      const b = pts[(best + 1) % pts.length];
      const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
      const t = l2 ? Math.max(0, Math.min(1, ((screen[0] - a[0]) * (b[0] - a[0]) + (screen[1] - a[1]) * (b[1] - a[1])) / l2)) : 0;
      const on = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      return { id: m.id, index: best, pt: unproject ? unproject(on) : on };
    }
  }
  return null;
}

export function mountPlanCanvas(root, opts) {
  const { getState, dispatch } = opts;
  const bg = opts.background || imageBackground();
  const canvas = document.createElement('canvas');
  canvas.className = 'plan-canvas';
  canvas.style.touchAction = 'none';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Plan sheet');
  root.append(canvas);
  const ctx = canvas.getContext('2d');
  const view = { scale: 1, tx: 0, ty: 0, fitKey: null };
  let framedBounds = null;
  let autoFrame = false;
  const pointers = new Map();
  const legendBounds = new Map();
  let cssW = 0;
  let cssH = 0;
  let dpr = 1;
  let hover = null;
  let pinch = null;
  let queued = false;

  const page = () => { const s = getState(); return s.pages.find((p) => p.id === s.pageId) || null; };
  const toScreen = (w) => [w[0] * view.scale + view.tx, w[1] * view.scale + view.ty];
  const toWorldFromScreen = (p) => [(p[0] - view.tx) / view.scale, (p[1] - view.ty) / view.scale];
  const ptScreen = (pt, pg) => toScreen(bg.toWorld(pt, pg));
  const screenPt = (p, pg) => bg.fromWorld(toWorldFromScreen(p), pg);
  const local = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

  function fit() {
    const pg = page();
    const size = pg && bg.size(pg);
    if (!size || !cssW || !cssH) return;
    if (framedBounds) {
      const { minX, minY, maxX, maxY, padding } = framedBounds;
      view.scale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.max(1, cssW - 2 * padding) / Math.max(1, maxX - minX), Math.max(1, cssH - 2 * padding) / Math.max(1, maxY - minY)));
      view.tx = cssW / 2 - (minX + maxX) / 2 * view.scale;
      view.ty = cssH / 2 - (minY + maxY) / 2 * view.scale;
    } else {
      view.scale = Math.min(cssW / size.w, cssH / size.h) * 0.98;
      view.tx = (cssW - size.w * view.scale) / 2;
      view.ty = (cssH - size.h * view.scale) / 2;
    }
    view.fitKey = `${pg.id}:${size.w}x${size.h}`;
  }
  function zoomAt(screen, factor) {
    autoFrame = false;
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, view.scale * factor));
    const k = next / view.scale;
    view.tx = screen[0] - (screen[0] - view.tx) * k;
    view.ty = screen[1] - (screen[1] - view.ty) * k;
    view.scale = next;
  }

  function resize() {
    const centre = toWorldFromScreen([cssW / 2, cssH / 2]);
    const preserve = framedBounds && !autoFrame && view.fitKey;
    const r = root.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    cssW = Math.max(1, Math.round(r.width));
    cssH = Math.max(1, Math.round(r.height));
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    if (preserve) { view.tx = cssW / 2 - centre[0] * view.scale; view.ty = cssH / 2 - centre[1] * view.scale; }
    else view.fitKey = null;
    redraw();
  }

  // ---------- drawing ----------
  function halo(text, x, y, color) {
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255,255,255,.92)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }
  function edgeLabel(a, b, text, color) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 56 || !text) return;
    ctx.save();
    ctx.translate((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    ctx.rotate((readableRotation((Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI) * Math.PI) / 180);
    halo(text, 0, -5, color);
    ctx.restore();
  }

  const countOutlines = {
    square: [[-1,-1],[1,-1],[1,1],[-1,1]],
    diamond: [[0,-1.25],[1.25,0],[0,1.25],[-1.25,0]],
    triangle: [[0,-1.3],[1.2,1],[-1.2,1]],
  };
  function countMarker(x, y, radius, style, color, ordinal) {
    ctx.beginPath();
    if (style === 'check') {
      ctx.moveTo(x - radius, y); ctx.lineTo(x - radius / 3, y + radius * .7); ctx.lineTo(x + radius, y - radius);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 6; ctx.stroke();
      ctx.strokeStyle = color; ctx.lineWidth = 3; ctx.stroke();
      if (ordinal) halo(String(ordinal), x, y + radius + 7, color);
      return;
    }
    const outline = countOutlines[style];
    if (outline) {
      outline.forEach(([dx,dy], i) => i ? ctx.lineTo(x + dx * radius, y + dy * radius) : ctx.moveTo(x + dx * radius, y + dy * radius));
      ctx.closePath();
    } else ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = color; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.fillStyle = '#fff';
    if (ordinal) ctx.fillText(String(ordinal), x, y + .5);
  }

  // The sector's third point sets its direction. Its distance from the center does not change the radius.
  function dimensionShape(kind, pts) {
    const g = dimensionGeometry(kind, pts);
    if (!g) return null;
    const { center: [x,y], start, sweep } = g;
    if (kind === 'angle') {
      const other = Math.hypot(pts[2][0] - x, pts[2][1] - y);
      return { ...g, arcRadius: Math.min(25, g.radius / 2, other / 2), lines: [[pts[0], pts[1]], [pts[1], pts[2]]] };
    }
    if (kind === 'sector') {
      const end = start + sweep;
      return { ...g, arcRadius: g.radius, lines: [[g.center, pts[1]], [g.center, [x + g.radius * Math.cos(end), y + g.radius * Math.sin(end)]]] };
    }
    return { ...g, arcRadius: g.radius, sweep: 2 * Math.PI, lines: [[pts[0],pts[1]]] };
  }

  function drawDimension(m, pts, active, ftPerPt, s) {
    const kind = m.attrs.path_kind;
    const preview = active && hover && pts.length < dimensionSize(kind) ? [...pts, hover] : pts;
    const shape = dimensionShape(kind, preview);
    ctx.beginPath();
    if (shape) {
      const { center, arcRadius, start, sweep, lines } = shape;
      ctx.arc(...center, arcRadius, start, start + sweep, sweep < 0);
      for (const [a,b] of lines) { ctx.moveTo(...a); ctx.lineTo(...b); }
    } else {
      ctx.moveTo(...preview[0]);
      for (const p of preview.slice(1)) ctx.lineTo(...p);
    }
    ctx.stroke();
    for (const p of pts) {
      ctx.beginPath(); ctx.arc(...p, active ? 4 : 3, 0, 2 * Math.PI); ctx.fill();
    }
    if (pts.length === dimensionSize(kind)) {
      ctx.font = '700 13px system-ui, sans-serif';
      ctx.textAlign = 'left';
      const anchor = kind === 'angle' ? pts[1] : pts[0];
      halo(measurementCaption(m, ftPerPt, s.units), anchor[0] + 7, anchor[1] - 7, m.color);
    }
  }

  function drawMarkup(m, pg, s, ftPerPt) {
    const pts = m.vertices_pt.map((p) => ptScreen(p, pg));
    if (!pts.length) return;
    const selected = s.selectedId === m.id;
    const active = s.drawing === m.id;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = m.color;
    ctx.fillStyle = m.color;
    ctx.lineWidth = selected || active ? 3.5 : 2.5;
    if (dimensionSize(m.attrs?.path_kind)) {
      drawDimension(m, pts, active, ftPerPt, s);
      return;
    }
    if (m.type !== 'count') {
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      const closed = isPlanRing(m) && (m.closed || (!active && pts.length >= 3));
      if (closed) {
        ctx.closePath();
        if (m.type === 'area') {
          for (const ring of m.attrs?.cutouts || []) {
            const corners = ring.map(pt => ptScreen(pt, pg));
            ctx.moveTo(...corners[0]);
            for (const point of corners.slice(1)) ctx.lineTo(...point);
            ctx.closePath();
          }
          ctx.save(); ctx.globalAlpha = 0.18; ctx.fill('evenodd'); ctx.restore();
        }
      }
      if (active && hover && s.tool !== 'select') ctx.lineTo(hover[0], hover[1]);
      ctx.stroke();
      // Edge lengths and tags.
      const lineScale = ftPerPt * (m.type === 'length' ? planSlopeFactor(m.attrs.slope) : 1);
      const segs = closed ? pts.length : pts.length - 1;
      for (let i = 0; i < segs; i++) {
        const a = m.vertices_pt[i];
        const b = m.vertices_pt[(i + 1) % pts.length];
        const ft = ftPerPt ? Math.hypot(b[0] - a[0], b[1] - a[1]) * lineScale : null;
        const tag = m.seg_tags[i];
        ctx.font = '600 12px system-ui, sans-serif';
        ctx.textAlign = 'center';
        edgeLabel(pts[i], pts[(i + 1) % pts.length], [ft == null || m.attrs?.caption_segments === false ? '' : markupLengthText(ft, m, s.units), tag ? `[${tag}]` : ''].filter(Boolean).join(' '), m.color);
      }
      if (m.type === 'area' && ftPerPt && m.attrs?.caption_segments !== false) {
        for (const ring of m.attrs?.cutouts || []) {
          for (let i = 0; i < ring.length; i++) {
            const a = ring[i], b = ring[(i + 1) % ring.length];
            const feet = Math.hypot(b[0] - a[0], b[1] - a[1]) * ftPerPt;
            edgeLabel(ptScreen(a, pg), ptScreen(b, pg), markupLengthText(feet, m, s.units), m.color);
          }
        }
      }
      // Rubber-band length to the pointer while drawing.
      if (active && hover && s.tool !== 'select' && ftPerPt) {
        const last = m.vertices_pt[m.vertices_pt.length - 1];
        const h = screenPt(hover, pg);
        ctx.font = '600 12px system-ui, sans-serif';
        ctx.textAlign = 'center';
        edgeLabel(pts[pts.length - 1], hover, markupLengthText(Math.hypot(h[0] - last[0], h[1] - last[1]) * lineScale, m, s.units), m.color);
      }
      // The total, once there is something to total.
      if (m.type === 'area' && pts.length >= 3) {
        const center = areaCentroid(pts, (m.attrs?.cutouts || []).map(r => r.map(pt => ptScreen(pt, pg))));
        if (center) {
          const [cx, cy] = center;
          ctx.beginPath(); ctx.moveTo(cx - 4, cy); ctx.lineTo(cx + 4, cy);
          ctx.moveTo(cx, cy - 4); ctx.lineTo(cx, cy + 4); ctx.stroke();
          ctx.font = '700 14px system-ui, sans-serif';
          ctx.textAlign = 'center';
          const caption = measurementCaption(m, ftPerPt, s.units);
          if (caption) halo(caption, cx, cy - 8, m.color);
        }
      } else if (m.type === 'length' && pts.length >= 2) {
        const e = pts[pts.length - 1];
        ctx.font = '700 13px system-ui, sans-serif';
        ctx.textAlign = 'left';
        const caption = measurementCaption(m, ftPerPt, s.units);
        if (caption) halo(caption, e[0] + 8, e[1] - 8, m.color);
      }
      // Vertices.
      const r = selected || active ? 4.5 : 3;
      pts.forEach((p, i) => {
        ctx.fillStyle = '#fff';
        ctx.strokeStyle = m.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(p[0], p[1], i === 0 && active && isPlanRing(m) ? r + 2.5 : r, 0, Math.PI * 2);
        ctx.fill(); ctx.stroke();
      });
    } else {
      ctx.font = '700 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      pts.forEach(([x,y], i) => countMarker(x, y, selected || active ? 10 : 9, m.attrs?.count_style || 'circle', m.color, m.attrs?.caption_ordinals === false ? null : i + 1));
      const caption = measurementCaption(m, ftPerPt, s.units);
      if (caption) halo(caption, pts[0][0], pts[0][1] - 18, m.color);
      ctx.textBaseline = 'alphabetic';
    }
  }

  function drawLegend(m, anchor, subjects, selected) {
    const [x,y] = anchor, line = 20, gap = 12;
    const fields = [['length_ft','ft'], ['area_sqft','sq ft'], ['wall_area_sqft','wall sq ft'], ['volume_cuft','cu ft'], ['count','count']]
      .filter(([key]) => subjects.some(s => s[key]));
    const rows = [['Subject', ...fields.map(([,label]) => label)],
      ...subjects.map(s => [s.subject || 'Unspecified', ...fields.map(([key]) => s[key] ? String(Number(s[key].toFixed(3))) : '—')])];
    ctx.save();
    ctx.font = '600 12px system-ui, sans-serif';
    const widths = rows[0].map((_,col) => gap + Math.max(...rows.map(row => ctx.measureText(row[col]).width)));
    const title = m.label || 'Sheet legend';
    const w = Math.max(ctx.measureText(title).width + gap, widths.reduce((a,b) => a+b, 0));
    const h = (rows.length + 1) * line;
    ctx.fillStyle = '#fff'; ctx.fillRect(x,y,w,h);
    ctx.strokeStyle = m.color; ctx.lineWidth = selected ? 3 : 1; ctx.strokeRect(x,y,w,h);
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.fillStyle = m.color;
    ctx.fillText(title, x+gap/2, y+line/2);
    rows.forEach((row,i) => {
      let left = x + gap/2;
      ctx.fillStyle = '#1f2937'; ctx.font = i ? '12px system-ui, sans-serif' : '600 12px system-ui, sans-serif';
      row.forEach((cell,j) => { ctx.fillText(cell, left, y + (i+1.5)*line); left += widths[j]; });
    });
    ctx.restore();
    legendBounds.set(m.id, { x,y,w,h });
  }

  function draw() {
    legendBounds.clear();
    queued = false;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const s = getState();
    const pg = page();
    const size = pg && bg.size(pg);
    if (!size) {
      ctx.fillStyle = '#667085';
      ctx.font = '600 15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      const failed = pg && pg.status === 'failed';
      ctx.fillText(!pg ? 'No sheets in this plan.' : failed ? `This sheet failed to render${pg.error ? `: ${pg.error}` : ''}.` : 'This sheet is still being prepared...', cssW / 2, cssH / 2);
      return;
    }
    if (view.fitKey !== `${pg.id}:${size.w}x${size.h}`) {
      // opts.keepViewOnGrow: the sketch sheet grows as rooms are drawn; stay put instead of zooming out under the pointer.
      if (opts.keepViewOnGrow && view.fitKey && view.fitKey.startsWith(`${pg.id}:`)) view.fitKey = `${pg.id}:${size.w}x${size.h}`;
      else fit();
    }
    ctx.save();
    ctx.translate(view.tx, view.ty);
    ctx.scale(view.scale, view.scale);
    bg.draw(ctx, pg, redraw);
    ctx.restore();
    const f = ftPerPtOf(pg);
    const helpers = { toScreen: (p) => ptScreen(p, pg), scale: view.scale, state: s };
    let legendSubjects;
    for (const m of s.markups) {
      if (m.page_id !== pg.id) continue;
      if (m.attrs?.legend && opts.getSheetTotals && m.vertices_pt.length) {
        legendSubjects ??= opts.getSheetTotals().by_subject;
        drawLegend(m, ptScreen(m.vertices_pt[0], pg), legendSubjects, s.selectedId === m.id);
        continue;
      }
      if (opts.drawMarkup && opts.drawMarkup(ctx, m, helpers)) continue; // a page that paints this markup itself returns true
      drawMarkup(m, pg, s, f);
    }
    if (opts.overlay) opts.overlay(ctx, helpers);
    const extra = opts.getExtras ? opts.getExtras() : null;
    if (extra && extra.points) {
      ctx.strokeStyle = '#1a73e8'; ctx.fillStyle = '#1a73e8'; ctx.lineWidth = 2;
      const sp = extra.points.map((p) => ptScreen(p, pg));
      if (sp.length === 2) { ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.moveTo(sp[0][0], sp[0][1]); ctx.lineTo(sp[1][0], sp[1][1]); ctx.stroke(); ctx.setLineDash([]); }
      for (const p of sp) { ctx.beginPath(); ctx.arc(p[0], p[1], 6, 0, Math.PI * 2); ctx.fill(); }
    }
  }
  function redraw() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(draw);
  }

  // ---------- hit-testing and snapping ----------
  function hitTest(screen) {
    const s = getState();
    const pg = page();
    if (!pg || !bg.size(pg)) return null;
    const list = s.markups.filter((m) => m.page_id === pg.id);
    for (let k = list.length - 1; k >= 0; k--) {
      const m = list[k];
      const pts = m.vertices_pt.map((p) => ptScreen(p, pg));
      const box = legendBounds.get(m.id);
      if (box && screen[0] >= box.x && screen[0] <= box.x+box.w && screen[1] >= box.y && screen[1] <= box.y+box.h) return m.id;
      if (m.type === 'count') { if (pts.some((p) => sqDist(p, screen) <= HIT_PX ** 2)) return m.id; continue; }
      if (pts.some((p) => sqDist(p, screen) <= HIT_PX ** 2)) return m.id;
      const shape = dimensionShape(m.attrs?.path_kind, pts);
      if (shape) {
        if (shape.lines.some(([a,b]) => distToSegment(screen, a, b) <= HIT_PX)) return m.id;
        const dx = screen[0] - shape.center[0], dy = screen[1] - shape.center[1];
        const turn = (Math.atan2(dy, dx) - shape.start) * Math.sign(shape.sweep);
        const offset = (turn + 4 * Math.PI) % (2 * Math.PI);
        if (Math.abs(Math.hypot(dx, dy) - shape.arcRadius) <= HIT_PX && offset <= Math.abs(shape.sweep)) return m.id;
        continue;
      }
      const segs = isPlanRing(m) && pts.length >= 3 ? pts.length : pts.length - 1;
      for (let i = 0; i < segs; i++) if (distToSegment(screen, pts[i], pts[(i + 1) % pts.length]) <= HIT_PX) return m.id;
      if (m.type === 'area' && pts.length >= 3 && pointInPlanRing(screen, pts) && !(m.attrs?.cutouts || []).some(r => pointInPlanRing(screenPt(screen, pg), r))) return m.id;
    }
    return null;
  }
  function hitVertex(screen, onlyId = null) {
    const pg = page();
    if (!pg || !bg.size(pg)) return null;
    return vertexHit(getState().markups.filter((m) => m.page_id === pg.id), (p) => ptScreen(p, pg), screen, HIT_PX, onlyId);
  }
  function hitSegment(screen, onlyId = null) {
    const pg = page();
    if (!pg || !bg.size(pg)) return null;
    return segmentHit(getState().markups.filter((m) => m.page_id === pg.id), (p) => ptScreen(p, pg), screen, HIT_PX, onlyId, (w) => screenPt(w, pg));
  }
  function snapped(screen) {
    const s = getState();
    const pg = page();
    let pt = screenPt(screen, pg);
    if (!s.snap.points) return { pt, snapped: false };
    let best = null;
    let on = null;
    let bestD = SNAP_PX ** 2;
    for (const m of s.markups) {
      if (m.page_id !== pg.id) continue;
      m.vertices_pt.forEach((v, i) => {
        const d = sqDist(ptScreen(v, pg), screen);
        if (d <= bestD) { bestD = d; best = v; on = { id: m.id, index: i, last: i === m.vertices_pt.length - 1 }; }
      });
    }
    if (best) pt = [best[0], best[1]];
    return { pt, snapped: !!best, on };
  }

  // ---------- gestures ----------
  function onDown(e) {
    canvas.setPointerCapture?.(e.pointerId);
    const p = local(e);
    pointers.set(e.pointerId, { x: p[0], y: p[1], sx: p[0], sy: p[1], moved: false, button: e.button, drag: null });
    // Drag mode (opts.onDrag): a press on a vertex of the selected markup drags that vertex instead of panning.
    if (opts.onDrag && pointers.size === 1 && (e.button || 0) === 0) {
      const sel = getState().selectedId;
      const hit = sel != null ? hitVertex(p, sel) : null;
      if (hit) pointers.get(e.pointerId).drag = { id: hit.id, index: hit.index, pt: null };
    }
    // Press-and-drag mode (opts.onPressDrag): the page may claim a press that is not on a vertex; it returns { move({ pt, screen }), end() } or null to pan.
    if (opts.onPressDrag && pointers.size === 1 && (e.button || 0) === 0 && !pointers.get(e.pointerId).drag) {
      const pg = page();
      if (pg && bg.size(pg)) pointers.get(e.pointerId).gesture = opts.onPressDrag({ screen: p, pt: screenPt(p, pg), shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey }) || null;
    }
    if (pointers.size === 2) {
      for (const q of pointers.values()) { q.drag = null; q.gesture = null; } // a second finger is a pinch, not a drag
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale: view.scale, tx: view.tx, ty: view.ty, c: [(a.x + b.x) / 2, (a.y + b.y) / 2] };
      for (const q of pointers.values()) q.moved = true;
    }
  }
  function onMove(e) {
    const p = local(e);
    const q = pointers.get(e.pointerId);
    if (!q) { hover = e.pointerType === 'mouse' ? p : null; if (hover) redraw(); return; }
    if (pointers.size === 2 && pinch) {
      if (p[0] !== q.x || p[1] !== q.y) autoFrame = false;
      q.x = p[0]; q.y = p[1];
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const c = [(a.x + b.x) / 2, (a.y + b.y) / 2];
      const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinch.scale * (d / pinch.d)));
      const k = next / pinch.scale;
      view.scale = next;
      view.tx = c[0] - (pinch.c[0] - pinch.tx) * k;
      view.ty = c[1] - (pinch.c[1] - pinch.ty) * k;
      redraw();
      return;
    }
    if (!q.moved && Math.hypot(p[0] - q.sx, p[1] - q.sy) > SLOP_PX) q.moved = true;
    if (q.drag) {
      if (q.moved) {
        const pg = page();
        q.drag.pt = screenPt(p, pg);
        opts.onDrag({ id: q.drag.id, index: q.drag.index, pt: q.drag.pt, done: false });
        redraw();
      }
    } else if (q.gesture) {
      if (q.moved) { q.gesture.move({ pt: screenPt(p, page()), screen: p }); redraw(); }
    } else if (q.moved) { autoFrame = false; view.tx += p[0] - q.x; view.ty += p[1] - q.y; redraw(); }
    q.x = p[0]; q.y = p[1];
    hover = e.pointerType === 'mouse' ? p : null;
  }
  function onUp(e) {
    const q = pointers.get(e.pointerId);
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (q && q.drag && q.drag.pt) { opts.onDrag({ id: q.drag.id, index: q.drag.index, pt: q.drag.pt, done: true }); redraw(); return; }
    if (q && q.gesture && q.moved) { q.gesture.end(); redraw(); return; }
    if (!q || q.moved || e.type === 'pointercancel' || (q.button && q.button !== 0)) return;
    const pg = page();
    if (!pg || !bg.size(pg)) return;
    const screen = [q.x, q.y];
    const hit = snapped(screen);
    const st = getState();
    if (hit.on && hit.on.id === st.drawing) {
      const m = st.markups.find((x) => x.id === st.drawing);
      // Tapping the shape's own first corner closes it; tapping its own last corner again (a double tap) adds nothing.
      if (m && isPlanRing(m) && hit.on.index === 0 && m.vertices_pt.length >= 3) { dispatch({ type: 'close-shape' }); redraw(); return; }
      // An area with fewer than 3 corners cannot close; tapping its first corner again would only make [A, B, A].
      if (m && isPlanRing(m) && hit.on.index === 0) return;
      if (hit.on.last) return;
    }
    if (opts.onTap) opts.onTap({ pt: hit.pt, screen, snapped: hit.snapped, ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey });
    redraw();
  }
  function onWheel(e) {
    e.preventDefault();
    // deltaMode 1 = lines, 2 = pages (Firefox, some mice); scale them to pixels before the zoom curve.
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * (canvas.clientHeight || 800) : e.deltaY;
    zoomAt(local(e), Math.exp(-dy * 0.0015));
    redraw();
  }
  function onLeave() { hover = null; redraw(); }

  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  if (ro) ro.observe(root); else window.addEventListener('resize', resize);
  resize();

  return {
    redraw,
    keepView: () => { if (framedBounds) autoFrame = false; },
    fit: () => { framedBounds = null; autoFrame = false; view.fitKey = null; redraw(); },
    // Optional content framing in page coordinates. Stored geometry is never translated.
    fitBounds: (points, padding = 28) => {
      const pg = page();
      if (!pg || !Array.isArray(points) || !points.length || points.some(p => !Array.isArray(p) || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) return false;
      const world = points.map(p => bg.toWorld(p, pg));
      if (world.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) return false;
      framedBounds = { minX: Math.min(...world.map(p => p[0])), maxX: Math.max(...world.map(p => p[0])), minY: Math.min(...world.map(p => p[1])), maxY: Math.max(...world.map(p => p[1])), padding: Number.isFinite(padding) ? Math.max(0, padding) : 28 };
      autoFrame = true; view.fitKey = null; redraw(); return true;
    },
    zoomBy: (factor) => { zoomAt([cssW / 2, cssH / 2], factor); redraw(); },
    zoomTo: (scale) => { zoomAt([cssW / 2, cssH / 2], scale / view.scale); redraw(); },
    hitTest,
    hitTestVertex: hitVertex,
    pointToScreen: (pt) => { const pg = page(); return pg ? ptScreen(pt, pg) : null; },
    hitTestSegment: hitSegment,
    screenToPt: (screen) => { const pg = page(); return pg ? screenPt(screen, pg) : null; },
    destroy() {
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('wheel', onWheel);
      if (ro) ro.disconnect(); else window.removeEventListener('resize', resize);
      canvas.remove();
    },
  };
}
