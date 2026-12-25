// public/field-measure-image-estimator.js — the Instant Estimator's copy of the RankHub image tracer
// (public/field-measure-image.js). The editor itself — tools, interactions, rendering, live totals — is
// that file unchanged, so the homeowner gets the identical toolset (owner order, Dec 15: full parity,
// no feature missing). Only the transport differs, marked ESTIMATOR TRANSPORT below: there is no
// signed-in measure to save to, so Save posts the same payload (scale points, pixel facets, edge types)
// to the estimator's own /trace route, which converts and saves it on the lead, then shows the result.
// The draft stash is keyed by the page's measure.id, which the estimator page sets to the request key.
//
// public/field-measure-image.js — r13 Roofr #22 (2026-10-06): trace a roof on your own uploaded plan or aerial. Plain ES2020
// module on views/tools/field-measure.ejs when the measure has an image. Set scale: click two points a known distance apart
// and type that distance (ft or m). Trace facet: click each corner of one roof plane, then Close facet. Tag edges: click
// near an edge and pick its type. Corners are scaled to feet and placed on the same local plane the server uses
// (src/field/measure.js pxToLngLat), so ./field-geometry.js gives live totals and the same edge ids; Save posts the pixel
// corners and the server recomputes every number. The report says "self-measured, scaled image".
//
// 2026-10-30 (measure tracer fixes, docs/measure/tracer-ux-2026-10-30.md):
//  - Trace facet no longer toggles off: Close facet keeps you tracing the next plane; Esc leaves the mode.
//  - Corners snap to an existing corner (yours or another facet's) so shared ridges and valleys merge into one edge;
//    clicking the first corner again closes the facet; Enter closes, Backspace undoes a corner.
//  - Live HUD while tracing: numbered corner dots, a rubber-band line to the pointer with its length in ft, and the status
//    line counts corners. Tag edges highlights the picked edge and confirms the new type; number keys 1-9 pick a type.
//  - Rotate left / right turns the picture (phone photos of a sketch come in sideways); corners live in the rotated frame.
//  - Default pitch applies to every facet in one go.
//  - Unsaved work is kept in this browser (localStorage) and offered back after a reload; leaving the page with unsaved
//    tracing asks first. One Save: the report-options form lives below the tracer and never discards tracing.
import { offsetLngLat, deriveEdges, totalsOf, planAreaSqft, trueArea, azimuthDeg, round2, layerFacets, structureNames } from './field-geometry.js';

const $ = (id) => document.getElementById(id);
const dataEl = $('img-data');
const x = dataEl ? JSON.parse(dataEl.textContent) : null;
const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
const M_TO_FT = 1 / 0.3048;
const ROTATIONS = [0, 90, 180, 270];
const state = {
  mode: 'none', scale: x?.scale ? { p1: x.scale.p1, p2: x.scale.p2 } : { p1: null, p2: null },
  facets: (x?.facets_px || []).map((f) => ({ id: String(f.id), ring_px: f.ring_px.map((p) => [Number(p[0]), Number(p[1])]), pitch: Number(f.pitch) || 0, structure: f.structure || '' })),
  current: [], edgeTypes: Object.fromEntries((x?.measure.edges || []).map((e) => [e.id, e.type])), selectedEdge: null, revision: x?.measure.revision, busy: false, img: null,
  rotation: ROTATIONS.includes(Number(x?.rotation)) ? Number(x.rotation) : 0, hover: null, dirty: false, saved: false,
  viewDeg: 0, zoom: 1, snapOn: true, grid: false, crosshair: false, numbers: true,
  layer: '*', // HC-09a: the structure shown ('*' = all), as the map editor's Layer select
};
const msg = (t) => { const m = $('img-msg'); if (m) m.textContent = t; };
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  for (const k of kids) n.append(k);
  return n;
}
const fmtFt = (ft) => `${Math.round(ft * 10) / 10} ft`;
function ftPerPx() {
  const { p1, p2 } = state.scale;
  const len = Number(String($('img-ref-len')?.value || '').replace(/,/g, ''));
  if (!p1 || !p2 || !(len > 0)) return null;
  const px = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  if (px < 10) return null;
  return ($('img-ref-unit')?.value === 'm' ? len * M_TO_FT : len) / px;
}
const toLL = (k, p) => { const ll = offsetLngLat([x.origin.lng, x.origin.lat], p[0] * k, -p[1] * k); return [Math.round(ll[0] * 1e9) / 1e9, Math.round(ll[1] * 1e9) / 1e9]; };
function computed() {
  const k = ftPerPx();
  if (!k) return { facets: [], edges: [], totals: null };
  const facets = state.facets.filter((f) => f.ring_px.length >= 3).map((f) => {
    const ring = f.ring_px.map((p) => toLL(k, p)); const plan = planAreaSqft(ring);
    return { id: f.id, ring, pitch: f.pitch, pitch_source: 'drawn', azimuth_deg: azimuthDeg(ring), area_plan_sqft: round2(plan), area_sqft: round2(trueArea(plan, f.pitch)) };
  });
  const edges = deriveEdges(facets, state.edgeTypes);
  return { facets, edges, totals: totalsOf(facets, edges), k };
}
// ---------- drawing ----------
const canvas = $('img-canvas');
const ctx2 = canvas?.getContext('2d');
// Canvas pixels are the rotated frame: the image is drawn turned by state.rotation, and every stored corner is in canvas px.
function sizeCanvas() {
  if (!state.img) return;
  const turned = state.rotation === 90 || state.rotation === 270;
  canvas.width = turned ? state.img.naturalHeight : state.img.naturalWidth;
  canvas.height = turned ? state.img.naturalWidth : state.img.naturalHeight;
}
function drawImage() {
  ctx2.save();
  ctx2.translate(canvas.width / 2, canvas.height / 2);
  ctx2.rotate(state.rotation * Math.PI / 180);
  ctx2.drawImage(state.img, -state.img.naturalWidth / 2, -state.img.naturalHeight / 2);
  ctx2.restore();
}
// RX-w7-31: a view rotation and zoom around the centre. Stored corners stay in canvas pixels; the pointer is un-rotated.
function applyView(ctx) {
  const cx = canvas.width / 2; const cy = canvas.height / 2;
  ctx.translate(cx, cy);
  ctx.rotate(state.viewDeg * Math.PI / 180);
  ctx.scale(state.zoom, state.zoom);
  ctx.translate(-cx, -cy);
}
// Turn every stored point with the picture, so what was traced stays on the lines it was traced on.
function rotatePoints(by) {
  const w = canvas.width, h = canvas.height; // before the turn
  const turn = (p) => (by === 90 ? [h - p[1], p[0]] : by === 270 ? [p[1], w - p[0]] : [w - p[0], h - p[1]]);
  for (const f of state.facets) f.ring_px = f.ring_px.map(turn);
  state.current = state.current.map(turn);
  if (state.scale.p1) state.scale.p1 = turn(state.scale.p1);
  if (state.scale.p2) state.scale.p2 = turn(state.scale.p2);
  state.hover = null;
}
function rotate(by) {
  if (!state.img) return;
  rotatePoints(by);
  state.rotation = (state.rotation + by) % 360;
  sizeCanvas(); touch(); draw();
}
function pointer(ev) {
  const r = canvas.getBoundingClientRect();
  const sx = (ev.clientX - r.left) * (canvas.width / r.width);
  const sy = (ev.clientY - r.top) * (canvas.height / r.height);
  const cx = canvas.width / 2; const cy = canvas.height / 2;
  const rad = -state.viewDeg * Math.PI / 180;
  const dx = sx - cx; const dy = sy - cy;
  const ux = dx * Math.cos(rad) - dy * Math.sin(rad);
  const uy = dx * Math.sin(rad) + dy * Math.cos(rad);
  return [Math.round((ux / state.zoom + cx) * 10) / 10, Math.round((uy / state.zoom + cy) * 10) / 10];
}
const snapPx = () => Math.max(10, canvas.width / 120);
// The nearest existing corner (any facet, the current trace, the scale points excluded) within snapPx, or the point itself.
function snap(p) {
  if (!state.snapOn) return { p, snapped: false };
  let best = null;
  const consider = (q) => { const d = Math.hypot(q[0] - p[0], q[1] - p[1]); if (d <= snapPx() && (!best || d < best.d)) best = { d, q }; };
  for (const f of state.facets) for (const q of f.ring_px) consider(q);
  for (const q of state.current) consider(q);
  return best ? { p: [best.q[0], best.q[1]], snapped: true } : { p, snapped: false };
}
function drawGrid() {
  if (!state.grid) return;
  const step = Math.max(24, Math.round(Math.min(canvas.width, canvas.height) / 16));
  ctx2.save();
  ctx2.strokeStyle = 'rgba(120,120,120,0.45)';
  ctx2.lineWidth = 1;
  ctx2.beginPath();
  for (let x = step; x < canvas.width; x += step) { ctx2.moveTo(x, 0); ctx2.lineTo(x, canvas.height); }
  for (let y = step; y < canvas.height; y += step) { ctx2.moveTo(0, y); ctx2.lineTo(canvas.width, y); }
  ctx2.stroke();
  ctx2.restore();
}
function draw() {
  if (!ctx2 || !state.img) return;
  ctx2.clearRect(0, 0, canvas.width, canvas.height);
  ctx2.save();
  applyView(ctx2);
  drawImage();
  drawGrid();
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue('--accent').trim() || 'blue';
  const bad = css.getPropertyValue('--bad').trim() || 'red';
  const lw = Math.max(2, canvas.width / 500);
  const fs = Math.max(12, Math.round(canvas.width / 90));
  ctx2.lineWidth = lw;
  const c = computed();
  const shown = new Set(layerFacets(state.facets, state.layer).map((f) => f.id)); // HC-09a: the picked layer; the rest stays faint
  const pxOf = new Map(state.facets.map((f) => [f.id, f.ring_px]));
  for (const f of state.facets) {
    ctx2.beginPath(); f.ring_px.forEach((p, i) => (i ? ctx2.lineTo(p[0], p[1]) : ctx2.moveTo(p[0], p[1]))); ctx2.closePath();
    ctx2.globalAlpha = !shown.has(f.id) ? 0.06 : f.id === state.hoverFacet ? 0.38 : 0.18; ctx2.fillStyle = accent; ctx2.fill(); ctx2.globalAlpha = 1;
    if (shown.has(f.id)) { ctx2.strokeStyle = accent; ctx2.stroke(); }
  }
  if (c.k) {
    // Edge colours by type (the legend's --roofr-<type> tokens), the picked edge thick and in the warning colour.
    for (const e of c.edges) {
      if (!(e.facet_ids || []).some((id) => shown.has(String(id)))) continue; // an edge of a hidden layer
      const seg = edgePx(e, pxOf, c.k); if (!seg) continue;
      const col = css.getPropertyValue(`--roofr-${e.type}`).trim();
      if (col) { ctx2.strokeStyle = col; ctx2.lineWidth = lw * 1.4; ctx2.beginPath(); ctx2.moveTo(...seg[0]); ctx2.lineTo(...seg[1]); ctx2.stroke(); ctx2.lineWidth = lw; }
    }
    for (const e of c.edges) {
      if (e.id !== state.selectedEdge) continue;
      const seg = edgePx(e, pxOf, c.k); if (!seg) continue;
      ctx2.strokeStyle = bad; ctx2.lineWidth = lw * 2.5; ctx2.beginPath(); ctx2.moveTo(...seg[0]); ctx2.lineTo(...seg[1]); ctx2.stroke(); ctx2.lineWidth = lw;
      label(`${fmtFt(e.length_ft)} · ${x.edge_labels[e.type] || e.type}`, (seg[0][0] + seg[1][0]) / 2, (seg[0][1] + seg[1][1]) / 2, fs, bad);
    }
  }
  // The trace in progress: its line, a rubber band to the pointer with the live length, numbered corners.
  if (state.current.length) {
    ctx2.strokeStyle = bad; ctx2.beginPath(); state.current.forEach((p, i) => (i ? ctx2.lineTo(p[0], p[1]) : ctx2.moveTo(p[0], p[1]))); ctx2.stroke();
    const last = state.current.at(-1);
    if (state.hover && state.mode === 'draw') {
      ctx2.setLineDash([lw * 3, lw * 2]); ctx2.beginPath(); ctx2.moveTo(...last); ctx2.lineTo(...state.hover.p); ctx2.stroke(); ctx2.setLineDash([]);
      if (c.k) label(fmtFt(Math.hypot(state.hover.p[0] - last[0], state.hover.p[1] - last[1]) * c.k), (last[0] + state.hover.p[0]) / 2, (last[1] + state.hover.p[1]) / 2, fs, bad);
      if (state.hover.snapped) { ctx2.strokeStyle = bad; ctx2.lineWidth = lw; ctx2.beginPath(); ctx2.arc(state.hover.p[0], state.hover.p[1], lw * 4, 0, Math.PI * 2); ctx2.stroke(); }
    }
    state.current.forEach((p, i) => {
      ctx2.fillStyle = bad; ctx2.beginPath(); ctx2.arc(p[0], p[1], lw * 2.5, 0, Math.PI * 2); ctx2.fill();
      label(String(i + 1), p[0] + lw * 4, p[1] - lw * 4, fs, bad, false);
    });
    if (c.k) for (let i = 1; i < state.current.length; i++) { const a = state.current[i - 1], b = state.current[i]; label(fmtFt(Math.hypot(b[0] - a[0], b[1] - a[1]) * c.k), (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, fs, bad); }
  } else if (state.hover && state.mode === 'draw' && state.hover.snapped) {
    ctx2.strokeStyle = bad; ctx2.lineWidth = lw; ctx2.beginPath(); ctx2.arc(state.hover.p[0], state.hover.p[1], lw * 4, 0, Math.PI * 2); ctx2.stroke();
  }
  for (const p of [state.scale.p1, state.scale.p2].filter(Boolean)) { ctx2.fillStyle = bad; ctx2.beginPath(); ctx2.arc(p[0], p[1], lw * 2.5, 0, Math.PI * 2); ctx2.fill(); }
  if (state.scale.p1 && state.scale.p2) { ctx2.strokeStyle = bad; ctx2.setLineDash([lw * 3, lw * 2]); ctx2.beginPath(); ctx2.moveTo(...state.scale.p1); ctx2.lineTo(...state.scale.p2); ctx2.stroke(); ctx2.setLineDash([]); }
  else if (state.scale.p1 && state.hover && state.mode === 'scale') { ctx2.strokeStyle = bad; ctx2.setLineDash([lw * 3, lw * 2]); ctx2.beginPath(); ctx2.moveTo(...state.scale.p1); ctx2.lineTo(...state.hover.p); ctx2.stroke(); ctx2.setLineDash([]); }
  ctx2.restore();
  renderSide(c);
  if (canvas) canvas.style.cursor = state.crosshair ? 'crosshair' : '';
  const side = document.querySelector('.r13-image-measure .roofr-measure-side');
  if (side) side.hidden = !state.numbers;
  document.querySelectorAll('[data-img]').forEach((b) => {
    if (['scale', 'draw', 'edges'].includes(b.dataset.img)) b.setAttribute('aria-pressed', String(b.dataset.img === state.mode));
    if (b.dataset.img === 'snap') b.setAttribute('aria-pressed', String(state.snapOn));
    if (b.dataset.img === 'grid') b.setAttribute('aria-pressed', String(state.grid));
    if (b.dataset.img === 'crosshair') b.setAttribute('aria-pressed', String(state.crosshair));
    if (b.dataset.img === 'numbers') b.setAttribute('aria-pressed', String(state.numbers));
  });
  const st = $('img-scale-note'); if (st) st.textContent = c.k ? `Scale: ${Math.round(1 / c.k * 10) / 10} px per ft` : 'Scale not set';
  const sv = document.querySelector('[data-img="save"]'); if (sv) sv.textContent = state.dirty ? 'Save measure *' : 'Save measure';
}
function label(text, px, py, size, color, boxed = true) {
  if (!state.numbers) return;
  ctx2.font = `${size}px system-ui, sans-serif`; ctx2.textBaseline = 'middle';
  const w = ctx2.measureText(text).width + size * 0.6;
  if (boxed) { ctx2.fillStyle = 'rgba(255,255,255,0.85)'; ctx2.fillRect(px - w / 2, py - size * 0.7, w, size * 1.4); }
  ctx2.fillStyle = color; ctx2.textAlign = boxed ? 'center' : 'left'; ctx2.fillText(text, boxed ? px : px, py);
}
// The pixel segment of an edge: the corners of its first facet whose scaled positions match the edge's ends.
function edgePx(e, pxOf, k) {
  const ring = pxOf.get(e.facet_ids[0]); if (!ring) return null;
  const near = (ll, p) => { const q = toLL(k, p); return Math.abs(q[0] - ll[0]) < 1e-7 && Math.abs(q[1] - ll[1]) < 1e-7; };
  const a = ring.find((p) => near(e.a, p)); const b = ring.find((p) => near(e.b, p));
  return a && b ? [a, b] : null;
}
function renderLayer() {
  const sel = $('img-layer');
  if (!sel) return;
  const names = structureNames(state.facets);
  (sel.closest('label') || sel).hidden = names.length < 2;
  if (state.layer !== '*' && !names.includes(state.layer)) state.layer = '*';
  sel.replaceChildren(...['*', ...names].map((n) => el('option', { value: n, ...(n === state.layer ? { selected: '' } : {}) }, n === '*' ? 'All layers' : (n || 'Main'))));
}
function renderSide(c) {
  renderLayer();
  const ol = $('img-facets');
  if (ol) {
    const onLayer = new Set(layerFacets(state.facets, state.layer).map((f) => f.id));
    ol.replaceChildren(...(state.facets.length ? state.facets.map((f, i) => [f, i]).filter(([f]) => onLayer.has(f.id)).map(([f, i]) => {
      const sel = el('select', { 'data-pitch': f.id, 'aria-label': `Facet ${i + 1} pitch`, ...(x.read_only ? { disabled: '' } : {}) });
      for (let p = x.limits.pitch_min; p <= x.limits.pitch_max; p++) sel.append(el('option', { value: String(p), ...(p === f.pitch ? { selected: '' } : {}) }, `${p}/12`));
      const g = c.facets.find((q) => q.id === f.id);
      const li = el('li', { 'data-facet': f.id }, el('strong', {}, `Facet ${i + 1} `), sel, g == null ? ' (set the scale)' : ` ${Math.round(g.area_sqft)} sq ft `, g ? el('small', { class: 'muted' }, `(${Math.round(g.area_plan_sqft)} plan) `) : '',
        el('label', {}, 'Structure ', el('input', { 'data-structure': f.id, value: f.structure, placeholder: 'Main', maxlength: '40', size: '8', list: 'r13-structure-names', ...(x.read_only ? { disabled: '' } : {}) })));
      if (!x.read_only) li.append(' ', el('button', { type: 'button', class: 'btn-ghost', 'data-del': f.id }, 'Delete'));
      return li;
    }) : [el('li', { class: 'muted' }, 'No facets yet. Set the scale, then Trace facet and click each corner of one roof plane.')]));
  }
  const tb = $('img-totals');
  if (tb) tb.replaceChildren(...(c.totals ? x.measure_keys.map((k) => el('tr', {}, el('td', {}, x.labels[k]), el('td', { class: 'num' }, String(c.totals[k] ?? 0)))) : [el('tr', {}, el('td', { class: 'muted' }, 'Set the scale: two points and the real distance between them.'))]));
  const chips = $('img-edge-chips');
  if (chips) chips.querySelectorAll('button').forEach((b) => { const e = c.edges?.find((q) => q.id === state.selectedEdge); b.setAttribute('aria-pressed', String(!!e && e.type === b.dataset.type)); });
}
// ---------- events ----------
function nearestEdge(pt) {
  const c = computed(); if (!c.k) return null;
  const pxOf = new Map(state.facets.map((f) => [f.id, f.ring_px]));
  let best = null;
  for (const e of c.edges) {
    const seg = edgePx(e, pxOf, c.k); if (!seg) continue;
    const [a, b] = seg; const dx = b[0] - a[0], dy = b[1] - a[1]; const L = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / L));
    const d = Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy));
    if (!best || d < best.d) best = { d, e };
  }
  return best && best.d < Math.max(12, canvas.width / 60) ? best.e : null;
}
function touch() { state.dirty = true; state.saved = false; scheduleStash(); }
function traceStatus() {
  const n = state.current.length;
  const c = computed();
  const last = n >= 2 && c.k ? ` · last edge ${fmtFt(Math.hypot(state.current[n - 1][0] - state.current[n - 2][0], state.current[n - 1][1] - state.current[n - 2][1]) * c.k)}` : '';
  msg(n ? `Facet ${state.facets.length + 1} · ${n} corner${n === 1 ? '' : 's'}${last}. ${n >= 3 ? 'Click the first corner, press Enter or Close facet to finish.' : 'Click the next corner.'} Backspace undoes, Esc cancels.`
    : `Facet ${state.facets.length + 1}: click each corner of one roof plane. Corners snap to existing ones.`);
}
canvas?.addEventListener('click', (ev) => {
  if (x.read_only) return;
  const raw = pointer(ev);
  if (state.mode === 'scale') {
    if (!state.scale.p1 || state.scale.p2) { state.scale = { p1: raw, p2: null }; msg('Now click the second point.'); }
    else { state.scale.p2 = raw; state.mode = 'none'; touch(); msg('Scale set. Type the real distance between the two points, then Trace facet.'); $('img-ref-len')?.focus(); }
  } else if (state.mode === 'draw') {
    if (!ftPerPx()) { msg('Set the scale first: two points and the real distance between them.'); return; }
    const s = snap(raw);
    const first = state.current[0];
    if (first && state.current.length >= 3 && s.p[0] === first[0] && s.p[1] === first[1]) { closeFacet(); return; }
    if (state.current.some((q) => q[0] === s.p[0] && q[1] === s.p[1])) { msg('That corner is already in this facet.'); return; }
    state.current.push(s.p); traceStatus();
  } else if (state.mode === 'edges') {
    const e = nearestEdge(raw); state.selectedEdge = e ? e.id : null;
    const box = $('img-edge'); if (box) box.hidden = !e;
    if (e) { const s = $('img-edge-type'); if (s) s.value = e.type; msg(`Edge ${fmtFt(e.length_ft)} (${x.edge_labels[e.type] || e.type}). Pick its type: click a chip, the list, or press 1-${Math.min(9, x.edge_types.length)}.`); }
    else msg('No edge there. Click closer to a line.');
  }
  draw();
});
canvas?.addEventListener('pointermove', (ev) => {
  if (x.read_only || (state.mode !== 'draw' && state.mode !== 'scale')) { if (state.hover) { state.hover = null; draw(); } return; }
  const raw = pointer(ev);
  state.hover = state.mode === 'draw' ? snap(raw) : { p: raw, snapped: false };
  draw();
});
canvas?.addEventListener('pointerleave', () => { state.hover = null; draw(); });
function setMode(m) {
  state.mode = m;
  if (m === 'scale') { state.scale = { p1: null, p2: null }; msg('Click the first point, then the second point of a known distance (a ridge or an eave you measured).'); }
  if (m === 'draw') traceStatus();
  if (m === 'edges') { state.current = []; msg('Click near an edge to pick it, then choose its type. Shared edges start as ridge, outer edges as eave.'); }
  if (m === 'none') { state.selectedEdge = null; const box = $('img-edge'); if (box) box.hidden = true; msg(''); }
  draw();
}
function closeFacet() {
  if (state.current.length < 3) { msg('A facet needs at least 3 corners.'); return; }
  const dflt = Number($('img-pitch-default')?.value);
  state.facets.push({ id: `f${Date.now().toString(36)}${state.facets.length}`, ring_px: state.current, pitch: Number.isFinite(dflt) && dflt >= 0 ? dflt : (state.facets.at(-1)?.pitch ?? 6), structure: state.layer === '*' ? '' : state.layer });
  state.current = []; touch();
  const c = computed(); const f = c.facets.at(-1);
  msg(`Facet ${state.facets.length} closed${f ? `: ${Math.round(f.area_sqft)} sq ft` : ''}. Trace the next plane, or Tag edges when the roof is done.`);
  draw();
}
function setEdgeType(type) {
  if (!state.selectedEdge || !x.edge_types.includes(type)) return;
  state.edgeTypes[state.selectedEdge] = type; touch();
  const s = $('img-edge-type'); if (s) s.value = type;
  const e = computed().edges.find((q) => q.id === state.selectedEdge);
  msg(`Edge ${e ? fmtFt(e.length_ft) : ''} → ${x.edge_labels[type] || type} ✓. Click the next edge.`);
  draw();
}
// ---------- unsaved work: keep it in this browser, offer it back, guard the page ----------
const stashKey = () => `rankhub.measure-image.${x.measure.id}`;
let stashTimer = null;
function scheduleStash() { clearTimeout(stashTimer); stashTimer = setTimeout(stash, 400); }
function payload() {
  return { revision: state.revision, p1: state.scale.p1, p2: state.scale.p2, ref_len: $('img-ref-len')?.value || '', ref_unit: $('img-ref-unit')?.value || 'ft', rotation: state.rotation,
    facets: state.facets.map((f) => ({ id: f.id, ring_px: f.ring_px, pitch: f.pitch, structure: f.structure })), edges: Object.entries(state.edgeTypes).map(([id, type]) => ({ id, type })) };
}
function stash() {
  try { if (state.dirty) localStorage.setItem(stashKey(), JSON.stringify({ at: Date.now(), ...payload() })); } catch { /* storage off */ }
  const d = $('img-draft'); if (d) d.textContent = state.dirty ? `Unsaved tracing kept in this browser ${new Date().toLocaleTimeString()} — press Save measure to keep it on the record.` : '';
}
function clearStash() { try { localStorage.removeItem(stashKey()); } catch { /* storage off */ } const d = $('img-draft'); if (d) d.textContent = ''; }
function offerStash() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(stashKey()) || 'null'); } catch { s = null; }
  if (!s || x.read_only) return;
  if (Number(s.revision) !== Number(state.revision)) { clearStash(); return; } // saved elsewhere since: the record wins
  const d = $('img-draft'); if (!d) return;
  d.replaceChildren(`Unsaved tracing from ${new Date(s.at).toLocaleString()} (${(s.facets || []).length} facets) is kept in this browser. `,
    el('button', { type: 'button', class: 'btn-ghost', 'data-img': 'restore' }, 'Restore it'), ' ', el('button', { type: 'button', class: 'btn-ghost', 'data-img': 'discard' }, 'Discard'));
  state.stashed = s;
}
function restoreStash() {
  const s = state.stashed; if (!s) return;
  if (ROTATIONS.includes(Number(s.rotation)) && Number(s.rotation) !== state.rotation) { state.rotation = Number(s.rotation); sizeCanvas(); }
  state.scale = { p1: s.p1 || null, p2: s.p2 || null };
  if ($('img-ref-len')) $('img-ref-len').value = s.ref_len || '';
  if ($('img-ref-unit')) $('img-ref-unit').value = s.ref_unit || 'ft';
  state.facets = (s.facets || []).map((f) => ({ id: String(f.id), ring_px: f.ring_px.map((p) => [Number(p[0]), Number(p[1])]), pitch: Number(f.pitch) || 0, structure: f.structure || '' }));
  state.edgeTypes = Object.fromEntries((s.edges || []).map((e) => [e.id, e.type]));
  state.stashed = null; state.dirty = true; stash(); msg('Unsaved tracing restored. Check it, then Save measure.'); draw();
}
window.addEventListener('beforeunload', (ev) => { if (state.dirty && !state.saved && !state.busy) { ev.preventDefault(); ev.returnValue = ''; } });
// The other forms on the page (report options, finalize) post and reload: warn before unsaved tracing is lost.
document.querySelectorAll('form').forEach((f) => f.addEventListener('submit', (ev) => {
  if (state.dirty && !state.saved && !confirm('You have unsaved tracing on this measure. Leave this page and lose it?')) ev.preventDefault();
}));
// ESTIMATOR TRANSPORT: same payload, estimator route; on success the estimate result page is shown.
async function save() {
  if (state.busy) return;
  const k = ftPerPx(); if (!k) { msg('Set the scale first: two points and the distance between them.'); return; }
  if (!state.facets.length) { msg('Trace and close a roof plane before saving.'); return; }
  if (state.current.length) { msg(`Finish the open facet first (${state.current.length} corners): close it or press Esc to drop it.`); return; }
  state.busy = true; msg('Saving…');
  try {
    const res = await fetch(x.save_url, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ request_key: x.request_key, ...payload() }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || json.message || `HTTP ${res.status}`);
    state.dirty = false; state.saved = true; clearStash();
    msg(`Saved: ${json.result?.totals?.squares ?? 0} squares (the server's numbers).`);
    if (x.result_url) {
      const f = document.createElement('form');
      f.method = 'post'; f.action = x.result_url;
      const i = document.createElement('input'); i.type = 'hidden'; i.name = 'request_key'; i.value = x.request_key; f.append(i);
      const j = document.createElement('input'); j.type = 'hidden'; j.name = 'show_measure'; j.value = '1'; f.append(j);
      document.body.append(f); f.submit();
    } else setTimeout(() => location.reload(), 600);
  } catch (e) { msg(`Not saved: ${e.message}`); state.busy = false; }
}
document.querySelector('.r13-image-measure')?.addEventListener('click', (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  const a = b.dataset.img;
  if (['scale', 'draw', 'edges'].includes(a)) setMode(a);
  else if (a === 'close') closeFacet();
  else if (a === 'undo') { if (state.current.length) { state.current.pop(); traceStatus(); } else msg('Nothing to undo in the open facet. Delete a facet from the list to remove it.'); }
  else if (a === 'rotate-left') rotate(270);
  else if (a === 'rotate-right') rotate(90);
  else if (a === 'rotate-left-1') { state.viewDeg = (state.viewDeg - 1 + 360) % 360; msg('Picture turned 1° left.'); }
  else if (a === 'rotate-right-1') { state.viewDeg = (state.viewDeg + 1) % 360; msg('Picture turned 1° right.'); }
  else if (a === 'rotate-left-10') { state.viewDeg = (state.viewDeg - 10 + 360) % 360; msg('Picture turned 10° left.'); }
  else if (a === 'rotate-right-10') { state.viewDeg = (state.viewDeg + 10) % 360; msg('Picture turned 10° right.'); }
  else if (a === 'snap') { state.snapOn = !state.snapOn; msg(state.snapOn ? 'Snapping is on.' : 'Snapping is off.'); }
  else if (a === 'grid') { state.grid = !state.grid; msg(state.grid ? 'Grid is on.' : 'Grid is off.'); }
  else if (a === 'crosshair') { state.crosshair = !state.crosshair; msg(state.crosshair ? 'Crosshair is on.' : 'Crosshair is off.'); }
  else if (a === 'numbers') { state.numbers = !state.numbers; msg(state.numbers ? 'Measurements are shown.' : 'Measurements are hidden.'); }
  else if (a === 'zoom-in') { state.zoom = Math.min(4, Math.round(state.zoom * 1.2 * 100) / 100); msg(`Zoom ${state.zoom}×.`); }
  else if (a === 'zoom-out') { state.zoom = Math.max(0.5, Math.round((state.zoom / 1.2) * 100) / 100); msg(`Zoom ${state.zoom}×.`); }
  else if (a === 'pitch-all') { const p = Number($('img-pitch-default')?.value); if (Number.isFinite(p)) { state.facets.forEach((f) => { f.pitch = p; }); touch(); msg(`Pitch ${p}/12 applied to ${state.facets.length} facets.`); } }
  else if (a === 'restore') restoreStash();
  else if (a === 'discard') { state.stashed = null; clearStash(); }
  else if (a === 'save') return save();
  else if (b.dataset.type) setEdgeType(b.dataset.type);
  else if (b.dataset.del) { state.facets = state.facets.filter((f) => f.id !== b.dataset.del); state.selectedEdge = null; touch(); }
  draw();
});
$('img-facets')?.addEventListener('change', (ev) => {
  const t = ev.target; const f = state.facets.find((g) => g.id === (t.dataset.pitch || t.dataset.structure)); if (!f) return;
  if (t.dataset.pitch) f.pitch = Number(t.value); else f.structure = t.value.trim().slice(0, 40);
  touch(); draw();
});
// Hovering a facet row lights that plane up on the picture (and the row when the pointer is on the plane would need hit-testing; rows first).
$('img-facets')?.addEventListener('pointerover', (ev) => { const li = ev.target.closest('li[data-facet]'); if (li && state.hoverFacet !== li.dataset.facet) { state.hoverFacet = li.dataset.facet; draw(); } });
$('img-facets')?.addEventListener('pointerleave', () => { if (state.hoverFacet) { state.hoverFacet = null; draw(); } });
$('img-edge-type')?.addEventListener('change', (ev) => setEdgeType(ev.target.value));
$('img-layer')?.addEventListener('change', (ev) => { state.layer = ev.target.value; state.selectedEdge = null; draw(); renderSide(computed()); }); // HC-09a
['img-ref-len', 'img-ref-unit'].forEach((id) => $(id)?.addEventListener('input', () => { touch(); draw(); }));
document.addEventListener('keydown', (ev) => {
  if (x.read_only || (ev.target && typeof ev.target.matches === 'function' && ev.target.matches('input, select, textarea'))) return;
  if (ev.key === 'Escape') { if (state.current.length) { state.current = []; msg('Open facet dropped.'); draw(); } else setMode('none'); }
  else if (state.mode === 'draw' && ev.key === 'Enter') { ev.preventDefault(); closeFacet(); }
  else if (state.mode === 'draw' && ev.key === 'Backspace') { ev.preventDefault(); state.current.pop(); traceStatus(); draw(); }
  else if (state.mode === 'edges' && /^[1-9]$/.test(ev.key)) { const t = x.edge_types[Number(ev.key) - 1]; if (t) setEdgeType(t); }
});
if (x && canvas) {
  const img = new Image();
  img.onload = () => { state.img = img; sizeCanvas(); offerStash(); draw(); };
  img.onerror = () => msg('The image could not be loaded.');
  img.src = x.image.url;
}
// Read-only handle for the browser tests (corners in canvas px, mode, rotation); nothing on the page uses it.
window.rankhubImageTracer = state;
