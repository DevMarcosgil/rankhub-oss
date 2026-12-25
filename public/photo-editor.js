// public/photo-editor.js — lane 4 (photo detail, 2026-10-04). Loaded as an ES module by views/tools/field-photo.ejs.
//   Annotate: a canvas over the photo's thumb at natural size. Tools draw/polyline/arrow/circle/rect/text/stamp/logo,
//             6 token colors (--chart-1..6), 3 thicknesses, undo/redo. Save → PATCH /api/v1/field/photos/:id with
//             { revision, annotations (vector JSON, 0..1 coords), annotated_thumb (JPEG data URL ≤ 150 KB) }.
//             The original is never touched. 409 → the photo changed elsewhere: offer a reload.
//   Edits:    rotate 90°, crop (drag), brightness/contrast/saturation → "Save as new photo" uploads a NEW photo
//             (new client_uuid, caption "Edited copy of #id", same job and stage) through the upload route.
//   Comments: @ autocomplete over workspace users; picked ids go in the hidden `mentions` field.
import * as core from './photo-editor-core.js';

const root = document.getElementById('photo-editor');
const cfg = root ? JSON.parse(document.getElementById('photo-editor-data').textContent) : null;
const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
const MAX_THUMB = 150 * 1024;
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function loadImage(src) {
  return new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error(`Could not load ${src}`)); img.src = src; });
}
// JPEG data URL at or under maxBytes: lower the quality, then the size, until it fits.
function jpegUnder(canvas, maxBytes) {
  let c = canvas;
  for (let scale = 1; scale > 0.1; scale *= 0.8) {
    if (scale < 1) {
      const s = document.createElement('canvas'); s.width = Math.max(1, Math.round(canvas.width * scale)); s.height = Math.max(1, Math.round(canvas.height * scale));
      s.getContext('2d').drawImage(canvas, 0, 0, s.width, s.height); c = s;
    }
    for (const qy of [0.85, 0.7, 0.55, 0.4]) {
      const url = c.toDataURL('image/jpeg', qy);
      if (core.dataUrlBytes(url) <= maxBytes) return url;
    }
  }
  throw new Error('Could not make the image small enough');
}
const status = (msg) => { const el = $('#pe-status'); if (el) el.textContent = msg || ''; };

// ---------- annotate ----------
export function annotator(photo = cfg, host = document, saved, conflict) {
  const $ = selector => host.querySelector(selector);
  const status = message => { const label = $('#pe-status'); if (label) label.textContent = message; };
  const panel = $('#pe-annotate');
  const canvas = $('#pe-canvas');
  const ctx = canvas.getContext('2d');
  const colors = [1, 2, 3, 4, 5, 6].map((i) => cssVar(`--chart-${i}`)).filter(Boolean);
  const history = new core.History(Array.isArray(photo.annotations) ? photo.annotations : []);
  const state = { tool: 'draw', color: colors[0] || cssVar('--accent'), size: core.SIZES.medium, live: null, img: null };
  const font = cssVar('--font') || 'sans-serif';
  const badgeInk = cssVar('--on-dark') || cssVar('--surface');

  const sw = $('#pe-swatches');
  colors.forEach((c, i) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'pe-swatch'; b.style.setProperty('--pe-swatch', c);
    b.setAttribute('aria-label', `Color ${i + 1}`); b.setAttribute('aria-pressed', String(c === state.color));
    b.addEventListener('click', () => { state.color = c; $$('.pe-swatch', sw).forEach((x) => x.setAttribute('aria-pressed', String(x === b))); });
    sw.appendChild(b);
  });
  $$('[data-tool]', panel).forEach((b) => b.addEventListener('click', () => {
    finishPolyline(); state.tool = b.dataset.tool;
    $$('[data-tool]', panel).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  }));
  $$('[data-size]', panel).forEach((b) => b.addEventListener('click', () => {
    state.size = core.SIZES[b.dataset.size];
    $$('[data-size]', panel).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  }));

  function redraw() {
    if (!state.img) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(state.img, 0, 0, canvas.width, canvas.height);
    core.renderOps(ctx, state.live ? [...history.ops, state.live] : history.ops, canvas.width, canvas.height, { font, badgeInk });
    $('#pe-undo').disabled = !history.canUndo; $('#pe-redo').disabled = !history.canRedo;
  }
  // Pointer position → image-relative point (the canvas is CSS-scaled to fit the page).
  function rel(ev) {
    const r = canvas.getBoundingClientRect();
    return core.normalize([ev.clientX - r.left, ev.clientY - r.top], r.width, r.height);
  }
  const op = (points, extra = {}) => ({ type: state.tool, color: state.color, size: state.size, points, ...extra });
  function commit(o) { if (core.isMeaningful(o)) history.push(o); state.live = null; redraw(); }
  function finishPolyline() { if (state.live && state.live.type === 'polyline') { state.live.points.pop(); commit(state.live); } }

  let dragging = false;
  canvas.addEventListener('pointerdown', (ev) => {
    const p = rel(ev);
    if (state.tool === 'polyline') {
      if (!state.live) state.live = op([p, p]); else state.live.points.splice(state.live.points.length - 1, 0, p);
      redraw(); return;
    }
    if (['text', 'stamp', 'logo'].includes(state.tool)) {
      const text = state.tool === 'stamp' ? core.stampText() : state.tool === 'logo' ? photo.workspace_name : window.prompt('Text');
      if (text) commit(op([p], { text: String(text).slice(0, 200) }));
      return;
    }
    dragging = true; canvas.setPointerCapture(ev.pointerId);
    state.live = op(state.tool === 'draw' ? [p] : [p, p]);
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (state.tool === 'polyline' && state.live) { state.live.points[state.live.points.length - 1] = rel(ev); redraw(); return; }
    if (!dragging || !state.live) return;
    const p = rel(ev);
    if (state.tool === 'draw') state.live.points.push(p); else state.live.points[1] = p;
    redraw();
  });
  canvas.addEventListener('pointerup', () => { if (!dragging) return; dragging = false; commit(state.live); });
  canvas.addEventListener('dblclick', finishPolyline);
  host.addEventListener('keydown', (ev) => {
    if (panel.hidden) return;
    if (ev.key === 'Enter') finishPolyline();
    if (ev.key === 'Escape') { state.live = null; redraw(); }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') { ev.preventDefault(); (ev.shiftKey ? history.redo() : history.undo()); redraw(); }
  });
  $('#pe-undo').addEventListener('click', () => { history.undo(); redraw(); });
  $('#pe-redo').addEventListener('click', () => { history.redo(); redraw(); });
  $('#pe-clear').addEventListener('click', () => { history.clear(); redraw(); });

  $('#pe-save').addEventListener('click', async () => {
    finishPolyline();
    status('Saving…');
    try {
      const annotated = history.ops.length ? jpegUnder(canvas, MAX_THUMB) : null;
      const res = await fetch(`/api/v1/field/photos/${photo.id}?project=${photo.project}`, {
        method: 'PATCH', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf() },
        body: JSON.stringify({ revision: photo.revision, annotations: history.toJSON(), annotated_thumb: annotated }),
      });
      if (res.status === 409) { if (conflict) { conflict(); return; } status(''); if (window.confirm('Someone changed this photo since you opened it. Reload to see their version? (Your drawing will be lost.)')) location.reload(); return; }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || `Save failed (${res.status})`);
      photo.revision = body.revision;
      status('Saved.');
      if (saved) saved();
      else location.href = `/field/photo?project=${photo.project}&id=${photo.id}&saved=annotations`;
    } catch (e) { status(e.message); }
  });

  return {
    async open() {
      panel.hidden = false;
      if (!state.img) {
        state.img = await loadImage(photo.plain_thumb_url);
        canvas.width = state.img.naturalWidth; canvas.height = state.img.naturalHeight;
      }
      redraw();
    },
    close() { panel.hidden = true; },
  };
}

// ---------- edits (save as a new photo) ----------
function editor() {
  const panel = $('#pe-edit');
  const canvas = $('#pe-edit-canvas');
  const ctx = canvas.getContext('2d');
  const st = { img: null, deg: 0, crop: null, drag: null, f: { brightness: 100, contrast: 100, saturation: 100 } };

  // The full edited image (rotation + filters, then crop) at source resolution.
  function render(scaleTo) {
    const { w, h } = core.rotatedSize(st.img.naturalWidth, st.img.naturalHeight, st.deg);
    const full = document.createElement('canvas'); full.width = w; full.height = h;
    const fx = full.getContext('2d');
    fx.filter = core.filterString(st.f);
    fx.translate(w / 2, h / 2); fx.rotate((st.deg * Math.PI) / 180);
    fx.drawImage(st.img, -st.img.naturalWidth / 2, -st.img.naturalHeight / 2);
    if (!st.crop || scaleTo === 'uncropped') return full;
    const c = core.cropPixels(st.crop, w, h);
    const out = document.createElement('canvas'); out.width = c.w; out.height = c.h;
    out.getContext('2d').drawImage(full, c.x, c.y, c.w, c.h, 0, 0, c.w, c.h);
    return out;
  }
  function preview() {
    const full = render('uncropped');
    canvas.width = full.width; canvas.height = full.height;
    ctx.drawImage(full, 0, 0);
    const r = st.drag ? core.rectFrom(st.drag[0], st.drag[1]) : st.crop;
    if (r) {
      ctx.save(); ctx.strokeStyle = cssVar('--accent'); ctx.lineWidth = Math.max(2, canvas.width / 300); ctx.setLineDash([10, 6]);
      ctx.strokeRect(r.x * canvas.width, r.y * canvas.height, r.w * canvas.width, r.h * canvas.height); ctx.restore();
    }
  }
  const rel = (ev) => { const r = canvas.getBoundingClientRect(); return core.normalize([ev.clientX - r.left, ev.clientY - r.top], r.width, r.height); };
  canvas.addEventListener('pointerdown', (ev) => { if (!$('#pe-crop').getAttribute('aria-pressed') || $('#pe-crop').getAttribute('aria-pressed') === 'false') return; const p = rel(ev); st.drag = [p, p]; canvas.setPointerCapture(ev.pointerId); });
  canvas.addEventListener('pointermove', (ev) => { if (!st.drag) return; st.drag[1] = rel(ev); preview(); });
  canvas.addEventListener('pointerup', () => {
    if (!st.drag) return;
    const r = core.rectFrom(st.drag[0], st.drag[1]); st.drag = null;
    st.crop = r.w > 0.02 && r.h > 0.02 ? r : null; preview();
  });
  $('#pe-rotate').addEventListener('click', () => { st.deg = (st.deg + 90) % 360; st.crop = null; preview(); });
  $('#pe-crop').addEventListener('click', (ev) => { const b = ev.currentTarget; b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true')); });
  $('#pe-crop-reset').addEventListener('click', () => { st.crop = null; preview(); });
  $$('[data-filter]', panel).forEach((input) => input.addEventListener('input', () => { st.f[input.dataset.filter] = Number(input.value); preview(); }));

  $('#pe-save-new').addEventListener('click', async () => {
    status('Saving a new photo…');
    try {
      const out = render();
      const original = await new Promise((resolve) => out.toBlob(resolve, 'image/jpeg', 0.92));
      const scale = Math.min(1, 400 / Math.max(out.width, out.height));
      const t = document.createElement('canvas'); t.width = Math.round(out.width * scale); t.height = Math.round(out.height * scale);
      t.getContext('2d').drawImage(out, 0, 0, t.width, t.height);
      const thumb = await (await fetch(jpegUnder(t, MAX_THUMB))).blob();
      const fd = new FormData();
      fd.append('client_uuid', crypto.randomUUID());
      if (cfg.job_id) fd.append('job_id', String(cfg.job_id));
      fd.append('stage', cfg.stage);
      fd.append('caption', `Edited copy of #${cfg.id}`);
      fd.append('caption_source', 'typed');
      fd.append('width', String(out.width)); fd.append('height', String(out.height));
      fd.append('original', original, `edited-${cfg.id}.jpg`);
      fd.append('thumb', thumb, 'thumb.jpg');
      const res = await fetch(`/api/v1/field/photos/upload?project=${cfg.project}`, { method: 'POST', credentials: 'same-origin', headers: { 'x-csrf-token': csrf() }, body: fd });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || `Upload failed (${res.status})`);
      location.href = `/field/photo?project=${cfg.project}&id=${body.id}&saved=edited`;
    } catch (e) { status(e.message); }
  });

  return {
    async open() {
      panel.hidden = false;
      if (!st.img) {
        // The original when it is an image on this server (same origin, so the canvas stays exportable); else the thumb.
        st.img = cfg.original_is_local_image ? await loadImage(cfg.original_url).catch(() => loadImage(cfg.plain_thumb_url)) : await loadImage(cfg.plain_thumb_url);
      }
      preview();
    },
    close() { panel.hidden = true; },
  };
}

// ---------- @mention autocomplete ----------
function mentions() {
  const ta = $('#pe-comment');
  const box = $('#pe-mention-list');
  const hidden = $('#pe-mentions');
  if (!ta || !box || !hidden) return;
  const picked = new Map();
  const tokenAtCaret = () => { const m = ta.value.slice(0, ta.selectionStart).match(/@([^\s@]{0,40})$/); return m ? { start: ta.selectionStart - m[0].length, term: m[1].toLowerCase() } : null; };
  function close() { box.hidden = true; box.innerHTML = ''; }
  function choose(u) {
    const t = tokenAtCaret(); if (!t) return;
    ta.value = `${ta.value.slice(0, t.start)}@${u.name} ${ta.value.slice(ta.selectionStart)}`;
    picked.set(u.id, u.name); close(); ta.focus();
  }
  ta.addEventListener('input', () => {
    const t = tokenAtCaret();
    if (!t) return close();
    const list = cfg.users.filter((u) => u.name.toLowerCase().includes(t.term)).slice(0, 8);
    if (!list.length) return close();
    box.innerHTML = '';
    list.forEach((u) => { const li = document.createElement('li'); const b = document.createElement('button'); b.type = 'button'; b.textContent = u.name; b.addEventListener('click', () => choose(u)); li.appendChild(b); box.appendChild(li); });
    box.hidden = false;
  });
  ta.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') close(); if (ev.key === 'Enter' && !box.hidden) { ev.preventDefault(); box.querySelector('button')?.click(); } });
  ta.form.addEventListener('submit', () => {
    const ids = [...picked].filter(([, name]) => ta.value.includes(`@${name}`)).map(([id]) => id);
    hidden.value = JSON.stringify(ids);
  });
}

if (cfg) {
  const a = annotator();
  const e = editor();
  $('#pe-open-annotate')?.addEventListener('click', () => { e.close(); a.open().catch((err) => status(err.message)); });
  $('#pe-open-edit')?.addEventListener('click', () => { a.close(); e.open().catch((err) => status(err.message)); });
  $$('[data-pe-close]').forEach((b) => b.addEventListener('click', () => { a.close(); e.close(); }));
  mentions();
}
