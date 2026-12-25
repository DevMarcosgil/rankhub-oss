// public/field-plan.js - the plan takeoff page: toolbar, sheet strip, totals, autosave and Save, wired to the pure reducer
// (field-plan-state.js) and the canvas layer (field-plan-canvas.js). Plain ES2020 module on views/tools/field-plan.ejs.
// The reducer and canvas are re-exported here so another editor can import everything from one place.
import { displayTakeoffTotals, subjectTool, createPlanState, reduce, serializePage, draftPayload, planTotals, sheetTotals, pageViewports, valueText, ftPerPtOf, parseLengthText, actionResult } from './field-plan-state.js';
import { mountViewportPreview } from './field-plan-viewport-preview.js';
import { mountPlanCanvas, imageBackground } from './field-plan-canvas.js';
import { spaceBoundaryError, dimensionSize, slopePitch, slopeInUnit } from './field-plan-math.js';
import { ptToPx, pxToPt, rasterSize } from './field-plan-coords.js';
import { floodRegion } from './field-plan-fill.js';

export * from './field-plan-state.js';
export { mountPlanCanvas, imageBackground } from './field-plan-canvas.js';

const AUTOSAVE_MS = 10000;
const POLL_MS = 3000;
const RECENT_KEY = 'rankhub.plan.subjects';

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  for (const k of kids) n.append(k);
  return n;
}

function boot(data) {
  const $ = (id) => document.getElementById(id);
  let state = createPlanState(data);
  const layerKey = 'rankhub.plan.hiddenLayers.' + data.project + '.' + data.measure.id;
  let hiddenLayers = new Set();
  try { hiddenLayers = new Set(JSON.parse(sessionStorage.getItem(layerKey) || '[]')); } catch { /* no session storage */ }
  const visible = m => !hiddenLayers.has(m.attrs?.layer_name);
  function rememberLayers() {
    try { sessionStorage.setItem(layerKey, JSON.stringify([...hiddenLayers])); } catch { /* keep this view usable */ }
  }
  let token = document.querySelector('meta[name="csrf-token"]')?.content || data.csrf || '';
  const ui = { msg: '', kind: '', saving: false, scaleMode: false, scalePts: [], draftSent: null, conflict: false };
  let canvas = null;
  let viewportPreview = null;

  // ---------- server ----------
  // A tab left open past the CSRF cookie's day gets 403 csrf_invalid; one fresh token from our own page, then the same request again.
  async function refreshCsrf() {
    try {
      const html = await (await fetch(location.href, { credentials: 'same-origin', headers: { Accept: 'text/html' } })).text();
      const m = html.match(/name="csrf-token" content="([^"]+)"/);
      if (m) { token = m[1]; const meta = document.querySelector('meta[name="csrf-token"]'); if (meta) meta.content = m[1]; return true; }
    } catch { /* offline: the caller reports the original error */ }
    return false;
  }
  async function post(action, body = {}, retried = false) {
    const res = await fetch(`/field/plan?format=json&project=${encodeURIComponent(data.project)}`, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': token },
      body: JSON.stringify({ job_id: data.job_id, measure_id: data.measure.id, action, ...body }),
    });
    let json = {};
    try { json = await res.json(); } catch { /* not JSON */ }
    if (res.status === 403 && json.error === 'csrf_invalid' && !retried && (await refreshCsrf())) return post(action, body, true);
    if (!res.ok) {
      const e = new Error(json.error || json.message || `HTTP ${res.status}`);
      e.status = res.status; e.detail = json.detail;
      throw e;
    }
    return actionResult(json); // the result rides at the top level of the reply (see actionResult)
  }

  // ---------- state ----------
  function dispatch(action) {
    if (ui.saving) return; // input is frozen while a Save is in flight, so nothing typed or drawn can be overwritten by the server copy
    if (action.type !== 'set-pages') viewportPreview?.close();
    state = reduce(state, action);
    if (action.type !== 'set-pages') ui.msg = ''; // a status line lasts until the next thing the user does
    render();
  }
  const say = (msg, kind = '') => { ui.msg = msg; ui.kind = kind; renderMsg(); };
  const curPage = () => state.pages.find((p) => p.id === state.pageId) || null;

  // ---------- render ----------
  function renderMsg() {
    const n = $('plan-msg');
    n.textContent = ui.msg || state.message || (state.dirty ? 'Unsaved changes.' : '');
    n.dataset.kind = ui.msg ? ui.kind : '';
  }
  function setIfIdle(input, value) { if (document.activeElement !== input && input.value !== value) input.value = value; }
  function recentSubjects() {
    let recents = [];
    try { recents = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { /* storage blocked */ }
    return [...new Set([...state.markups.map((m) => m.subject), ...recents].filter(Boolean))];
  }
  function renderStrip() {
    const strip = $('plan-strip');
    const key = state.pages.map((p) => `${p.id}:${p.status}:${p.id === state.pageId}:${ftPerPtOf(p) > 0}`).join('|');
    if (strip.dataset.key === key) return;
    strip.dataset.key = key;
    strip.replaceChildren();
    for (const p of state.pages) {
      const b = el('button', { type: 'button', class: 'plan-thumb', 'data-page': String(p.id), 'aria-pressed': String(p.id === state.pageId) });
      if (p.status === 'ready' && p.thumb_url) b.append(el('img', { src: p.thumb_url, alt: '', width: '64', height: '48' }));
      b.append(el('span', {}, `Sheet ${p.page_no}`));
      if (p.status !== 'ready') b.append(el('small', {}, p.status === 'failed' ? 'failed' : 'preparing'));
      else if (!ftPerPtOf(p)) b.append(el('small', {}, 'no scale'));
      strip.append(el('li', {}, b));
    }
  }
  // Two blocks, both by subject: "This sheet" (the open sheet) then "Whole plan" (every sheet, each with its own scale).
  function renderTotals() {
    const body = $('plan-totals-body');
    body.replaceChildren();
    const row = (label, l, a, c, bold) => {
      const tr = el('tr', bold ? { style: 'font-weight:700' } : {});
      tr.append(el('td', {}, label), el('td', {}, l), el('td', {}, a), el('td', {}, c));
      body.append(tr);
    };
    const section = (title, t) => {
      body.append(el('tr', { class: 'plan-totals-head' }, el('th', { colspan: '4', scope: 'colgroup' }, title)));
      const quantities = r => displayTakeoffTotals(r, $('plan-totals-unit').value, state.units);
      for (const r of t.by_subject) row(r.subject, ...quantities(r));
      if (t.by_subject.length) row('All', ...quantities(t), true);
      else row('Nothing measured yet', '', '', '');
    };
    const scope = $('plan-totals-scope').value;
    if (scope !== 'document') {
      const sheet = sheetTotals(state);
      section('This sheet', sheet);
      for (const space of sheet.by_space || []) section(space.name ? 'Space · ' + space.name : 'Outside spaces', space);
    }
    if (scope !== 'sheet') section('Whole plan', planTotals(state));
  }
  function renderList() {
    const ul = $('plan-list');
    ul.replaceChildren();
    const pg = curPage();
    for (const m of state.markups.filter((x) => x.page_id === state.pageId && visible(x))) {
      const b = el('button', { type: 'button', 'data-markup': m.id, 'aria-pressed': String(state.selectedId === m.id) });
      const name = el('span', {});
      const sw = el('span', { class: 'plan-swatch' }); sw.style.background = m.color;
      name.append(sw, `${m.subject}${m.label ? ` - ${m.label}` : ''}`);
      b.append(name, el('span', {}, pg ? valueText(m, ftPerPtOf(pg), state.units) : ''));
      ul.append(el('li', {}, b));
    }
  }
  function renderCaptionOptions(m) {
    $('plan-caption-fields').hidden = !m;
    if (!m) return;
    const a = m.attrs, area = m.type === 'area', count = m.type === 'count';
    const primary = a.caption_value ?? !count;
    const primaryLabel = a.path_kind === 'angle' ? 'Angle' : area ? 'Area' : count ? 'Group count' : 'Length';
    const fields = [
      ['value', primaryLabel, primary], ['label', 'Label'], ['subject', 'Subject'],
      ...(count ? [['ordinals', 'Marker numbers', true]] : []),
      ...(!count && !dimensionSize(a.path_kind) ? [['segments', 'Segment lengths', true]] : []),
      ...(a.depth ? [[area ? 'volume' : 'wall_area', area ? 'Volume' : 'Wall area', primary], ['depth', 'Depth']] : []),
      ...(a.slope ? [['slope', 'Slope']] : []),
      ...(area ? [['perimeter', 'Outer perimeter'], ['width', 'Width'], ['height', 'Height']] : []),
    ];
    const panel = $('plan-caption-options');
    const key = fields.map(([name,label]) => name + label).join('|');
    if (panel.dataset.key !== key) {
      panel.dataset.key = key;
      panel.replaceChildren(...fields.map(([name,label]) => el('label', {},
        el('input', { type: 'checkbox', id: 'plan-caption-' + name, 'data-flag': 'caption_' + name }), ' ' + label)));
    }
    for (const [name,,fallback = false] of fields) $('plan-caption-' + name).checked = a['caption_' + name] ?? fallback;
  }
  const activeMarkup = () => state.markups.find(m => m.id === (state.drawing || state.selectedId));
  function renderLayers(active) {
    const names = [...new Set(state.markups.map(m => m.attrs?.layer_name).filter(Boolean))].sort();
    const panel = $('plan-layers'), list = $('plan-layer-list');
    panel.hidden = !names.length;
    const key = JSON.stringify(names);
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      list.replaceChildren(...names.map(name => el('label', {}, el('input', { type: 'checkbox', 'data-layer': name }), ' ' + name)));
      $('plan-layer-names').replaceChildren(...names.map(name => el('option', { value: name })));
    }
    for (const input of list.querySelectorAll('input')) {
      input.checked = !hiddenLayers.has(input.dataset.layer);
      input.disabled = !!state.drawing && active?.attrs.layer_name === input.dataset.layer;
    }
    const editor = $('plan-layer-edit');
    editor.hidden = !active;
    if (editor.dataset.markup !== (active?.id || '')) {
      editor.dataset.markup = active?.id || '';
      $('plan-layer-name').value = active?.attrs.layer_name || '';
    }
  }
  const chestPrefix = 'rankhub.plan.chest.' + data.chest_scope + ':';
  function refreshChest(preferred) {
    const select = $('plan-preset-list'), previous = preferred || select.value;
    const names = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(chestPrefix)) names.push(key.slice(chestPrefix.length));
      }
    } catch { /* saving reports storage failures at the point of use */ }
    select.replaceChildren(...names.sort().map(name => el('option', { value: name }, name)));
    if (names.includes(previous)) select.value = previous;
    $('plan-preset-use').disabled = $('plan-preset-remove').disabled = !names.length;
  }
  refreshChest();
  window.addEventListener('storage', e => { if (!e.key || e.key.startsWith(chestPrefix)) refreshChest(); });
  function renderControls() {
    const active = activeMarkup();
    $('plan-preset-save').disabled = !active || !!active.attrs.legend || !!active.attrs.space_name || !active.subject.trim();
    renderLayers(active);
    $('plan-count-fields').hidden = active?.type !== 'count' || !!active?.attrs.legend;
    if (active?.type === 'count') $('plan-count-style').value = active.attrs.count_style || 'circle';
    const isSpace = !!active?.attrs.space_name;
    const spaceFields = $('plan-space-fields');
    spaceFields.hidden = active?.type !== 'area' || !!state.drawing || !!(active.attrs.depth || active.attrs.slope || active.attrs.cutouts?.length);
    if (!spaceFields.hidden) {
      if (spaceFields.dataset.markup !== active.id) {
        $('plan-space-name').value = active.attrs.space_name || '';
        spaceFields.dataset.markup = active.id;
      }
      $('plan-space-clear').hidden = !isSpace;
      $('plan-space-apply').textContent = isSpace ? 'Rename space' : 'Use as space';
    } else delete spaceFields.dataset.markup;
    const withDepth = (active?.type === 'length' && active.attrs.path_kind !== 'angle') || (active?.type === 'area' && !isSpace);
    const slopeFields = $('plan-slope-fields');
    slopeFields.hidden = !withDepth || !!active?.attrs.path_kind;
    if (!slopeFields.hidden) {
      const slope = active.attrs.slope;
      if (slopeFields.dataset.markup !== active.id || slope) {
        $('plan-slope-unit').value = slope?.unit || 'pitch';
        slopeFields.dataset.markup = active.id;
      }
      setIfIdle($('plan-slope'), slope ? String(Number(slope.value.toPrecision(12))) : '');
    }
    $('plan-depth-fields').hidden = !withDepth;
    if (withDepth) {
      $('plan-depth-title').textContent = active.type === 'area' ? 'Volume' : 'Wall area';
      setIfIdle($('plan-depth'), String(active.attrs.depth?.value ?? ''));
      if ($('plan-depth-fields').dataset.markup !== active.id || active.attrs.depth) {
        $('plan-depth-unit').value = active.attrs.depth?.unit || 'ft';
        $('plan-depth-fields').dataset.markup = active.id;
      }
    }
    const area = active?.type === 'area' && !isSpace && !state.drawing ? active : null;
    $('plan-cutouts').hidden = !area;
    if (area) {
      const select = $('plan-cutout-source'), previous = select.value;
      const options = state.markups.filter(m => m !== area && !m.attrs.space_name && m.type === 'area' && m.page_id === area.page_id && !m.attrs.cutouts?.length);
      select.replaceChildren(...options.map((m,i) => el('option', { value: m.id }, (i+1) + '. ' + (m.label || m.subject) + ' · ' + valueText(m, ftPerPtOf(curPage()), state.units))));
      if (options.some(m => m.id === previous)) select.value = previous;
      $('plan-subtract').disabled = !options.length;
      $('plan-cutout-remove').disabled = !area.attrs.cutouts?.length;
    }
    renderCaptionOptions(isSpace || active?.attrs.legend ? null : active);
    $('plan-length-properties').hidden = active?.type !== 'length' || active?.attrs.path_kind === 'angle';
    $('plan-rise-field').hidden = active?.attrs?.path_kind !== 'polylength';
    if (!$('plan-rise-field').hidden) setIfIdle($('plan-rise'), String(active.attrs.rise_drop_ft || 0));
    if (active?.type === 'length') {
      $('plan-length-unit').value = active.attrs.length_unit || '';
    }
    for (const b of document.querySelectorAll('button.plan-btn[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === state.tool));
    $('plan-units').textContent = state.units === 'ftin' ? 'ft-in' : 'ft';
    $('plan-ortho').setAttribute('aria-pressed', String(state.snap.ortho));
    $('plan-snap').setAttribute('aria-pressed', String(state.snap.points));
    setIfIdle($('plan-subject'), state.subject);
    setIfIdle($('plan-label'), state.label);
    $('plan-color').value = state.color;
    const dl = $('plan-subjects');
    const subjects = recentSubjects();
    if (dl.dataset.key !== subjects.join('|')) { dl.dataset.key = subjects.join('|'); dl.replaceChildren(...subjects.map((s) => el('option', { value: s }))); }
    const drawing = !!state.drawing;
    $('plan-undo').disabled = !drawing;
    $('plan-finish').disabled = !drawing;
    $('plan-next-go').disabled = !drawing || !!dimensionSize(active?.attrs?.path_kind);
    $('plan-delete').disabled = !state.selectedId;
    for (const format of ['csv', 'xml']) $('plan-export-' + format).disabled = ui.saving || state.dirty;
    $('plan-save').disabled = ui.saving || !state.dirty;
    $('plan-save').textContent = ui.saving ? 'Saving...' : state.dirty ? 'Save' : 'Saved';
    $('plan-scale-btn').setAttribute('aria-pressed', String(ui.scaleMode));
  }
  function render() {
    viewportPreview?.sync();
    renderStrip();
    renderControls();
    renderTotals();
    renderList();
    renderMsg();
    if (canvas) canvas.redraw();
  }

  // ---------- taps ----------
  function onTap({ pt, screen }) {
    if (viewportPreview?.tap(canvas.screenToPt(screen))) return;
    if (ui.scaleMode) {
      if (ui.scalePts.length >= 2) ui.scalePts = [];
      ui.scalePts.push(pt);
      $('plan-scale-apply').disabled = ui.scalePts.length < 2;
      $('plan-scale-msg').textContent = ui.scalePts.length < 2 ? 'Tap the second point.' : 'Type the real distance between the two points, then press Use the two points.';
      if (ui.scalePts.length === 2) $('plan-scale-len').focus();
      canvas.redraw();
      return;
    }
    if (state.tool === 'select') {
      dispatch({ type: 'select-markup', id: canvas.hitTest(screen) });
      return;
    }
    if (state.tool === 'fill') { void runFill(pt); return; }
    dispatch({ type: 'add-point', pt });
    if (!['angle', 'count', 'legend'].includes(state.tool) && !ftPerPtOf(curPage()) && !ui.warnedScale) { ui.warnedScale = true; say('This sheet has no scale yet, so lengths and areas read "no scale". Press Set scale.'); }
  }

  // ---------- magic fill (BB-A13) ----------
  // The page raster's pixels, read once per sheet from the same JPEG the canvas paints (same origin, so the offscreen
  // canvas is untainted and getImageData is allowed). Cached by page id; a sheet's raster never changes under the editor.
  // The fill loads its own copy under a distinguishing query (?fill=1): browsers may keep a downscaled decode of an
  // image that was painted small (the canvas paints the sheet fit-to-window) and hand that same decode to a later draw
  // of the same URL, which upscales it and blurs thin lines until the fill leaks across them (Dec 1 live acceptance).
  // A separate URL keeps a separate, full-resolution decode; field-plan-fill.js's gap closing covers the rest.
  const rasterPixels = new Map();
  let fillBusy = false;
  async function pagePixels(page) {
    if (rasterPixels.has(page.id)) return rasterPixels.get(page.id);
    const size = rasterSize(page, page.raster_px_per_pt);
    const img = new Image();
    img.src = page.raster_url + (page.raster_url.includes('?') ? '&' : '?') + 'fill=1';
    await img.decode();
    const off = document.createElement('canvas');
    off.width = size.w; off.height = size.h;
    const ctx = off.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, size.w, size.h);
    const px = { data: ctx.getImageData(0, 0, size.w, size.h).data, width: size.w, height: size.h };
    rasterPixels.set(page.id, px);
    return px;
  }
  async function runFill(pt) {
    if (fillBusy) return; // one fill at a time: a second tap while the bitmap is read is ignored
    const page = curPage();
    if (!page) return;
    if (page.status !== 'ready' || !page.raster_url || !(page.raster_px_per_pt > 0)) { say('This sheet is still preparing. Wait until it is ready, then tap inside the outline.'); return; }
    fillBusy = true;
    try {
      const px = await pagePixels(page);
      const r = floodRegion(px.data, px.width, px.height, ptToPx(pt, page));
      if (!r.ok) {
        say(r.reason === 'seed-on-linework' ? 'That spot is on a line — tap inside the outline.'
          : r.reason === 'region-too-small' ? 'That area is too small to fill.'
          : 'That area is not closed off by lines, so there is nothing to fill.', 'error');
        return;
      }
      const before = state.markups.length;
      dispatch({ type: 'fill-area', vertices_pt: r.ringPx.map((p) => pxToPt(p, page)), cutouts_pt: r.cutoutsPx.map((ring) => ring.map((p) => pxToPt(p, page))) });
      if (state.markups.length === before) { say('That outline could not be turned into an area.', 'error'); return; }
      if (!ftPerPtOf(page) && !ui.warnedScale) { ui.warnedScale = true; say('This sheet has no scale yet, so lengths and areas read "no scale". Press Set scale.'); }
    } catch { say('Could not read this sheet image, so nothing was filled.', 'error'); }
    finally { fillBusy = false; }
  }

  // ---------- scale ----------
  function openScale(on) {
    if (on) viewportPreview?.close();
    ui.scaleMode = on;
    ui.scalePts = [];
    $('plan-scale').hidden = !on;
    $('plan-scale-apply').disabled = true;
    $('plan-scale-len').value = '';
    $('plan-scale-range').value = on ? String(curPage()?.page_no ?? '') : '';
    $('plan-scale-msg').textContent = on ? 'Tap two points on the sheet a known distance apart, or type the scale.' : '';
    renderViewports(on);
    if (on) dispatch({ type: 'select-tool', tool: 'select' }); else render();
  }
  // The scales the PDF itself carries (Bluebeam viewports) for this sheet, each with its own "Use this scale" button.
  function renderViewports(on) {
    const box = $('plan-scale-vps');
    box.replaceChildren();
    const vps = on ? pageViewports(state) : [];
    box.hidden = !vps.length;
    if (!vps.length) return;
    box.append(el('span', { class: 'muted' }, 'Scale in this PDF:'));
    for (const v of vps) {
      const btn = el('button', { type: 'button', class: 'plan-btn', 'data-vp': v.id }, 'Use this scale');
      btn.addEventListener('click', () => applyScale({ method: 'pdf', viewport_id: v.id }));
      box.append(el('span', { class: 'plan-vp' }, `${v.name}: ${v.ratio_text} `, btn));
    }
  }
  async function applyScale(body) {
    const pg = curPage();
    if (!pg || ui.saving || ui.conflict) return;
    ui.saving = true;
    try {
      say('Saving the scale...');
      // The revision we hold goes with it: a stale one is a 409, never a silent jump to a newer revision we have not loaded.
      const r = await post('plan-scale', { page_id: pg.id, revision: state.revision, page_range: $('plan-scale-range').value.trim(), ...body });
      for (const page of r.pages || [r.page]) {
        state = reduce(state, { type: 'set-scale', page_id: page.id, scale: page.scale, revision: r.revision });
      }
      openScale(false);
      const count = r.pages?.length || 1;
      say(`Scale set to ${r.page.scale.ratio_text} on ${count} ${count === 1 ? 'sheet' : 'sheets'}.`);
    } catch (e) {
      if (e.status === 409 && e.detail && e.detail.server) { ui.conflict = true; conflictBanner(e); say('Someone else saved this plan first. The scale was not saved.', 'error'); } else say(e.message, 'error');
    } finally {
      ui.saving = false;
      renderControls();
    }
  }

  // ---------- save, draft, status ----------
  async function save() {
    if (ui.saving || !state.dirty) return;
    state = reduce(state, { type: 'close-shape' });
    ui.saving = true; ui.conflict = false;
    render();
    say('Saving...');
    try {
      for (const p of state.pages) {
        if (!state.dirtyPages[p.id]) continue;
        const body = serializePage(state, p.id);
        const r = await post('plan-save', { page_id: body.page_id, revision: body.revision, markups: body.markups });
        state = reduce(state, { type: 'apply-saved', page_id: p.id, revision: r.revision, markups: r.markups });
      }
      ui.draftSent = null;
      ui.saving = false;
      render();
      say('Saved.');
    } catch (e) {
      ui.saving = false;
      render();
      if (e.status === 409) { ui.conflict = true; conflictBanner(e); say('Someone else saved this plan first. Your edits here are not saved.', 'error'); } else say(`Save failed: ${e.message}`, 'error');
    }
  }
  function banner(text, ...buttons) {
    const b = $('plan-banner');
    b.replaceChildren(el('span', {}, text), ...buttons);
    b.hidden = false;
  }
  const clearBanner = () => { $('plan-banner').hidden = true; };
  function conflictBanner() {
    const btn = el('button', { type: 'button', class: 'plan-btn' }, 'Reload server copy');
    btn.addEventListener('click', () => {
      if (window.confirm('Reload the server copy? Edits made here since your last Save are lost.')) { state = { ...state, dirty: false, dirtyPages: {} }; location.reload(); }
    });
    banner('The server has a newer version of this plan.', btn);
  }
  async function autosave() {
    if (!state.dirty || ui.saving || ui.conflict) return;
    const payload = draftPayload(state);
    const key = `${state.revision}:${JSON.stringify(payload)}`; // a new revision (scale change) needs a fresh draft base
    if (key === ui.draftSent) return;
    try {
      await post('plan-draft', { base_revision: state.revision, payload });
      ui.draftSent = key;
    } catch (e) {
      if (e.status === 413) say('Too much to auto-save as a draft. Press Save.', 'error');
      else if (e.status !== 409) say(`Autosave failed: ${e.message}`, 'error');
    }
  }
  async function offerDraft() {
    try {
      const r = await post('plan-draft-read');
      // A missing draft is a normal answer; an error is not, and says so.
      // Spec 5.3: an older (stale) draft is offered too, never applied on its own. Restoring keeps the server revision we loaded,
      // so the next Save is a normal save of those sheets, not another 409.
      if (r && r.draft && r.draft.payload && !state.dirty) {
        const btn = el('button', { type: 'button', class: 'plan-btn' }, 'Restore draft');
        btn.addEventListener('click', () => { dispatch({ type: 'restore-draft', payload: r.draft.payload }); clearBanner(); });
        const no = el('button', { type: 'button', class: 'plan-btn' }, 'Discard');
        no.addEventListener('click', clearBanner);
        banner(r.draft.stale ? 'This draft is older than the server copy; restoring it replaces those sheets when you save.' : 'There is an unsaved draft from an earlier session.', btn, no);
      }
    } catch (e) { say(`Could not check for a saved draft: ${e.message}`, 'error'); }
  }
  let polling = null;
  let pollFails = 0;
  async function poll() {
    try {
      const r = await post('plan-status');
      pollFails = 0;
      dispatch({ type: 'set-pages', pages: r.pages });
    } catch (e) {
      pollFails += 1;
      if (e.status === 403 || e.status === 404 || pollFails >= 3) {
        const btn = el('button', { type: 'button', class: 'plan-btn' }, 'Retry');
        btn.addEventListener('click', () => { pollFails = 0; clearBanner(); poll(); });
        banner(`Could not check whether the sheets are ready: ${e.message}`, btn);
        say(`Sheet status failed: ${e.message}`, 'error');
        return; // stop polling until Retry
      }
    }
    schedulePoll();
  }
  function schedulePoll() {
    clearTimeout(polling);
    polling = state.pages.some((p) => p.status !== 'ready' && p.status !== 'failed') ? setTimeout(poll, POLL_MS) : null;
    const failed = state.pages.filter((p) => p.status === 'failed');
    if (failed.length && !$('plan-banner').querySelector('[data-reraster]') && $('plan-banner').hidden) {
      const btn = el('button', { type: 'button', class: 'plan-btn', 'data-reraster': '1' }, 'Try the failed sheets again');
      btn.addEventListener('click', async () => {
        try { await post('plan-reraster'); clearBanner(); state = { ...state, pages: state.pages.map((p) => (p.status === 'failed' ? { ...p, status: 'queued', error: null } : p)) }; render(); schedulePoll(); } catch (e) { say(e.message, 'error'); }
      });
      banner(`${failed.length} sheet${failed.length > 1 ? 's' : ''} failed to render.`, btn);
    }
  }

  // ---------- wiring ----------
  canvas = mountPlanCanvas($('plan-root'), {
    getSheetTotals: () => sheetTotals(state),
    getState: () => hiddenLayers.size ? { ...state, markups: state.markups.filter(visible) } : state, dispatch, background: imageBackground(), onTap,
    overlay: (ctx, helpers) => viewportPreview?.draw(ctx, helpers),
    getExtras: () => (ui.scalePts.length ? { points: ui.scalePts } : null),
  });
  if (new URLSearchParams(location.search).get('viewportPreview') === '1') {
    const toggle = $('plan-viewport-preview-toggle');
    toggle.hidden = false;
    viewportPreview = mountViewportPreview({
      root: $('plan-viewport-preview'), toggle, sheet: curPage,
      markups: () => state.markups.filter(m => m.page_id === state.pageId),
      revision: () => state.revision, blocked: () => ui.saving || ui.conflict || state.dirty || !!state.drawing,
      redraw: () => canvas.redraw(), onOpen: () => { if (ui.scaleMode) openScale(false); },
    });
  }
  for (const format of ['csv', 'xml']) {
    $('plan-export-' + format).addEventListener('click', async () => {
      try {
        const query = new URLSearchParams({ project: data.project, job_id: data.job_id, measure_id: data.measure.id,
          action: 'plan-export', format: 'json', file_type: format });
        const response = await fetch('/field/plan?' + query, { cache: 'no-store', headers: { Accept: 'application/json' } });
        const result = await response.json();
        if (!response.ok || typeof result.content !== 'string') throw new Error(result.message || 'Could not read saved markups.');
        const blob = new Blob([result.content], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = el('a', { href: url, download: `plan-${data.measure.id}-markups.${format}` });
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      } catch (error) { say('Export failed. ' + error.message, 'error'); }
    });
  }
  $('plan-totals-scope').addEventListener('change', renderTotals);
  $('plan-totals-unit').addEventListener('change', renderTotals);
  const toolHints = { legend: 'Tap the upper-left corner of the legend on the sheet.', fill: 'Tap inside an area outlined by lines to fill it.', diameter: 'Tap opposite ends of the diameter.', radius: 'Tap the center, then the rim.',
    sector: 'Tap the center, the rim, then the direction of the other sector edge.', angle: 'Tap the first arm, the vertex, then the second arm.' };
  for (const b of document.querySelectorAll('button.plan-btn[data-tool]')) b.addEventListener('click', () => {
    if (ui.scaleMode) openScale(false);
    dispatch({ type: 'select-tool', tool: b.dataset.tool });
    say(toolHints[b.dataset.tool] || '');
  });
  $('plan-subtract').addEventListener('click', () => dispatch({ type: 'subtract-area', id: $('plan-cutout-source').value }));
  $('plan-cutout-remove').addEventListener('click', () => {
    const m = activeMarkup();
    if (m?.attrs.cutouts?.length) dispatch({ type: 'set-attrs', id: m.id, attrs: { cutouts: m.attrs.cutouts.slice(0, -1) } });
  });
  $('plan-count-style').addEventListener('change', e => {
    const m = activeMarkup();
    if (m?.type === 'count') dispatch({ type: 'set-attrs', id: m.id, attrs: { count_style: e.target.value } });
  });
  function updateSlope(changeUnit) {
    const m = activeMarkup(), field = $('plan-slope');
    if (!m || m.type === 'count' || m.attrs.path_kind) return;
    const unit = $('plan-slope-unit').value;
    const value = changeUnit && m.attrs.slope ? slopeInUnit(slopePitch(m.attrs.slope), unit) : field.valueAsNumber;
    const slope = field.value === '' && !field.validity.badInput ? undefined : { unit, value };
    field.setCustomValidity(slope && !Number.isFinite(slopePitch(slope)) ? 'Enter a non-negative slope below vertical.' : '');
    if (!field.reportValidity()) return;
    dispatch({ type: 'set-attrs', id: m.id, attrs: { slope } });
  }
  $('plan-slope').addEventListener('change', () => updateSlope(false));
  $('plan-slope-unit').addEventListener('change', () => updateSlope(true));
  $('plan-preset-save').addEventListener('click', () => {
    const preset = subjectTool(activeMarkup());
    if (!preset) return;
    const name = $('plan-preset-name').value.trim() || preset.subject;
    try {
      if (localStorage.getItem(chestPrefix + name) !== null) return say('Choose a different tool name.', 'error');
      localStorage.setItem(chestPrefix + name, JSON.stringify(preset));
      refreshChest(name);
      say('Tool saved on this device.');
    } catch { say('This browser could not save the tool.', 'error'); }
  });
  $('plan-preset-use').addEventListener('click', () => {
    try {
      const preset = subjectTool(JSON.parse(localStorage.getItem(chestPrefix + $('plan-preset-list').value)));
      if (!preset) throw new Error();
      if (ui.scaleMode) openScale(false);
      if (hiddenLayers.delete(preset.attrs.layer_name)) rememberLayers();
      dispatch({ type: 'use-subject-tool', preset });
      say('Place ' + preset.subject + ' on the sheet.');
    } catch { say('This tool could not be loaded.', 'error'); }
  });
  $('plan-preset-remove').addEventListener('click', () => {
    try {
      localStorage.removeItem(chestPrefix + $('plan-preset-list').value);
      refreshChest();
      say('Tool removed.');
    } catch { say('This browser could not remove the tool.', 'error'); }
  });
  $('plan-layer-apply').addEventListener('click', () => {
    const m = activeMarkup(), name = $('plan-layer-name').value.trim();
    if (!m) return;
    hiddenLayers.delete(name);
    rememberLayers();
    $('plan-layer-name').value = name;
    dispatch({ type: 'set-attrs', id: m.id, attrs: { layer_name: name || undefined } });
  });
  $('plan-layer-list').addEventListener('change', e => {
    const layer = e.target.dataset.layer;
    if (!layer) return;
    if (e.target.checked) hiddenLayers.delete(layer);
    else hiddenLayers.add(layer);
    rememberLayers();
    if (state.selectedId && !visible(activeMarkup())) dispatch({ type: 'select-markup', id: null });
    else render();
  });
  $('plan-space-apply').addEventListener('click', () => {
    const m = activeMarkup(), name = $('plan-space-name').value.trim();
    if (!name) return say('Enter a space name.', 'error');
    if (m?.type !== 'area') return;
    const others = state.markups.filter(x => x !== m && x.page_id === m.page_id && x.attrs.space_name);
    if (others.some(x => x.attrs.space_name === name)) return say('Give each space on this sheet a distinct name.', 'error');
    const error = spaceBoundaryError([m.vertices_pt, ...others.map(x => x.vertices_pt)]);
    if (error) return say(error, 'error');
    dispatch({ type: 'set-attrs', id: m.id, attrs: { space_name: name } });
  });
  $('plan-space-clear').addEventListener('click', () => {
    const m = activeMarkup();
    if (m?.attrs.space_name) {
      $('plan-space-name').value = '';
      dispatch({ type: 'set-attrs', id: m.id, attrs: { space_name: undefined } });
    }
  });
  function updateDepth() {
    const m = activeMarkup(), field = $('plan-depth');
    if (!m || m.type === 'count') return;
    field.setCustomValidity(field.value !== '' && field.valueAsNumber <= 0 ? 'Enter a positive depth.' : '');
    if (!field.reportValidity()) return;
    const depth = field.value === '' ? undefined : { value: field.valueAsNumber, unit: $('plan-depth-unit').value };
    dispatch({ type: 'set-attrs', id: m.id, attrs: { depth } });
  }
  $('plan-depth').addEventListener('change', updateDepth);
  $('plan-depth-unit').addEventListener('change', updateDepth);
  $('plan-rise').addEventListener('change', e => {
    const active = activeMarkup();
    if (active?.attrs?.path_kind !== 'polylength') return;
    if (!e.target.reportValidity()) return;
    const feet = e.target.value === '' ? 0 : e.target.valueAsNumber;
    dispatch({ type: 'set-attrs', id: active.id, attrs: { rise_drop_ft: feet } });
  });
  $('plan-length-unit').addEventListener('change', e => {
    const m = activeMarkup();
    if (m?.type === 'length') dispatch({ type: 'set-attrs', id: m.id, attrs: { length_unit: e.target.value } });
  });
  $('plan-caption-options').addEventListener('change', e => {
    const m = activeMarkup(), flag = e.target.dataset.flag;
    if (!m || !flag) return;
    const attrs = { [flag]: e.target.checked };
    if (flag === 'caption_value' && m.attrs.depth) {
      const derived = m.type === 'area' ? 'caption_volume' : 'caption_wall_area';
      attrs[derived] = m.attrs[derived] ?? m.attrs.caption_value ?? true;
    }
    dispatch({ type: 'set-attrs', id: m.id, attrs });
  });
  $('plan-strip').addEventListener('click', (e) => { const b = e.target.closest('[data-page]'); if (b) { if (ui.scaleMode) openScale(false); dispatch({ type: 'set-page', page_id: Number(b.dataset.page) }); } });
  $('plan-list').addEventListener('click', (e) => { const b = e.target.closest('[data-markup]'); if (!b) return; dispatch({ type: 'select-tool', tool: 'select' }); dispatch({ type: 'select-markup', id: b.dataset.markup }); });
  $('plan-subject').addEventListener('input', (e) => dispatch({ type: 'set-subject', text: e.target.value }));
  $('plan-subject').addEventListener('change', (e) => {
    const v = e.target.value.trim();
    if (!v) return;
    try { localStorage.setItem(RECENT_KEY, JSON.stringify([v, ...recentSubjects().filter((s) => s !== v)].slice(0, 12))); } catch { /* storage blocked */ }
    render();
  });
  $('plan-label').addEventListener('input', (e) => dispatch({ type: 'set-label', text: e.target.value }));
  $('plan-color').addEventListener('input', (e) => dispatch({ type: 'set-color', color: e.target.value }));
  $('plan-units').addEventListener('click', () => dispatch({ type: 'set-units', units: state.units === 'ftin' ? 'ft' : 'ftin' }));
  $('plan-ortho').addEventListener('click', () => dispatch({ type: 'toggle-snap', ortho: !state.snap.ortho }));
  $('plan-snap').addEventListener('click', () => dispatch({ type: 'toggle-snap', points: !state.snap.points }));
  $('plan-undo').addEventListener('click', () => dispatch({ type: 'undo-point' }));
  $('plan-finish').addEventListener('click', () => dispatch({ type: 'close-shape' }));
  $('plan-delete').addEventListener('click', () => state.selectedId && dispatch({ type: 'delete-markup', id: state.selectedId }));
  const placeNext = () => { const i = $('plan-next-len'); dispatch({ type: 'set-next-length', text: i.value }); if (!state.message) i.value = ''; };
  $('plan-next-go').addEventListener('click', placeNext);
  $('plan-next-len').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); placeNext(); } });
  $('plan-zoom-in').addEventListener('click', () => canvas.zoomBy(1.4));
  $('plan-zoom-out').addEventListener('click', () => canvas.zoomBy(1 / 1.4));
  $('plan-fit').addEventListener('click', () => canvas.fit());
  $('plan-save').addEventListener('click', save);
  $('plan-scale-btn').addEventListener('click', () => openScale(!ui.scaleMode));
  $('plan-scale-cancel').addEventListener('click', () => openScale(false));
  $('plan-scale-apply').addEventListener('click', () => {
    const ft = parseLengthText($('plan-scale-len').value);
    if (ui.scalePts.length < 2 || !(ft > 0)) { $('plan-scale-msg').textContent = 'Tap two points, then type the real distance such as 20\' or 6.5 ft.'; return; }
    applyScale({ method: 'points', p1_pt: ui.scalePts[0], p2_pt: ui.scalePts[1], ref_len: ft, ref_unit: 'ft' });
  });
  $('plan-scale-ratio-apply').addEventListener('click', () => {
    const t = $('plan-scale-ratio').value.trim();
    if (!t) { $('plan-scale-msg').textContent = 'Type a scale like 1/8 in = 1 ft or 1 in = 20 ft.'; return; }
    applyScale({ method: 'ratio', ratio_text: t });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && viewportPreview?.close(true)) return;
    if (e.target.closest && e.target.closest('input, textarea, select')) return;
    if (e.key === 'Enter') { if (!(e.target.closest && e.target.closest('button'))) dispatch({ type: 'close-shape' }); } // Enter on a focused button presses that button only
    else if (e.key === 'Escape') { if (ui.scaleMode) openScale(false); else dispatch({ type: 'select-tool', tool: 'select' }); }
    else if (e.key === 'Backspace' && state.drawing) { e.preventDefault(); dispatch({ type: 'undo-point' }); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId) { e.preventDefault(); dispatch({ type: 'delete-markup', id: state.selectedId }); }
  });
  window.addEventListener('beforeunload', (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ''; } });

  render();
  setInterval(autosave, AUTOSAVE_MS);
  schedulePoll();
  offerDraft();
}

if (typeof document !== 'undefined' && document.getElementById('plan-data')) {
  boot(JSON.parse(document.getElementById('plan-data').textContent));
}
