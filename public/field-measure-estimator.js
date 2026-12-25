// public/field-measure-estimator.js — the Instant Estimator's copy of the roof measure page editor
// (public/field-measure.js), byte-identical but for its transport, marked [estimator transport]:
// post() speaks to the estimator's public map route with the submission's request_key (no session,
// no CSRF), poll() reads the estimator's poll URL, and a toolbar Save hands the homeowner back to
// their estimate result (the app editor stays on the page). Everything else — MapLibre over the
// KyFromAbove tiles, Terra Draw facets, the shared geometry/panels/tools modules — is the app's own.
// public/field-measure.js — the roof measure page (views/tools/field-measure.ejs, tool field/measure). Plain ES2020 module.
// MapLibre GL shows KyFromAbove 3-inch imagery through our own tile proxy (/field/imagery/z/x/y.jpg; no third-party map tiles);
// Terra Draw draws and edits the facet polygons; ./field-geometry.js — the same module the server saves with — computes the
// live totals. One `state` object holds the page; the server recomputes every number on Save (contracts §4).
import { Map as MapLibre, Marker } from 'maplibre-gl';
import { initLabels } from './field-measure-labels.js';
import { TerraDraw, TerraDrawPolygonMode, TerraDrawSelectMode, ValidateNotSelfIntersecting } from 'terra-draw';
import { TerraDrawMapLibreGLAdapter } from 'terra-draw-maplibre-gl-adapter';
import { initLines } from './field-measure-lines.js';
import { cleanLines, edgeFeatures } from './field-lines.js';
import { commitSnapshot, undoSnapshot, redoSnapshot } from './field-history.js';
import { snapRingToFacets } from './field-topology.js';
import { reviewRoof, restCursor, wire as wireTools } from './field-measure-tools.js';
import { initPanels } from './field-measure-panels.js';
import { SNAP_FT, openRing, planAreaSqft, trueArea, azimuthDeg, facetAzimuthDeg, ensureUuid, deriveEdges, totalsOf, snapVertex, mirrorRing, offsetRing, rotateRing, round2, snapToGrid, clearPitch, applyPitchToAll, pitchSummary, structureNames, layerFacets } from './field-geometry.js';

const $ = (id) => document.getElementById(id);
const dataEl = $('measure-data');
const x = dataEl ? JSON.parse(dataEl.textContent) : null;

const state = {
  facets: [],          // [{ id, ring: [[lng, lat], …], pitch, pitch_source, pitch_locked, lidar, azimuth_deg }]
  edgeTypes: {},       // edge id → type, only where it differs from the default (shared side = ridge, outer side = eave)
  revision: 0,
  dirty: false,
  busy: false,
  syncing: false,      // true while this script changes Terra Draw itself, so Terra Draw's own events are ignored
  tool: x?.start_tool === 'polygon' ? 'polygon' : 'lines',
  selectedFacet: null,
  selectedEdge: null,
  defaultPitch: 6,     // a new facet starts at the last pitch Marcos picked
  last: '',            // the committed state as JSON (what Undo goes back to)
  history: [],
  future: [],
  imageryDown: false,
  pollTimer: null,
  map: null,
  draw: null,
  grid: false,         // r12 BQ-27: snap new and moved corners to a grid of gridFt feet, turned with the map
  gridFt: 1,
  bearing: 0,          // map rotation in degrees (Rotate left / right)
  units: 'ftin',       // on-map length labels: Roofr's ft-in, or decimal feet (toolbar ft/in toggle)
  layer: '*',          // G7 Roofr layers: the structure shown on the map ('*' = all); hidden facets stay in state.facets
  lines: [],           // Draw lines mode: open segments [{ id, a, b, type? }]; they ride in the draft and never count toward area
  pending: null,       // the start of a segment that is half drawn
  selectedLine: null,
  lineUi: null,
  draftTimer: null,    // debounced autosave of the working copy (a draft row; Save deletes it)
  draft: null,         // the server's draft for this login, until it is restored or discarded
};

const TOOL_HINT = {
  polygon: 'Tap each corner of one roof face, then tap the first corner to close it. Corners within 0.5 ft of another facet snap to it.',
  select: 'Drag a facet or its corners. Click a facet in the list to select it.',
  edges: 'Click an edge on the map, then pick its type (or press 1–9).',
  lines: 'Click where a line starts, then where it ends. Join ends to close a shape. Click a line to edit it.',
};
const DRAW_MODE = { polygon: 'polygon', select: 'select', edges: 'static', lines: 'static' };

// ---------- helpers ----------
const token = (name) => getComputedStyle(document.body).getPropertyValue(name).trim() || 'gray';
const fmt = (n, d = 2) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const polygon = (ring) => ({ type: 'Polygon', coordinates: [[...ring, ring[0]]] });
const deg9 = (p) => [Math.round(p[0] * 1e9) / 1e9, Math.round(p[1] * 1e9) / 1e9]; // Terra Draw refuses more than 9 decimals
const featureOf = (f) => ({ id: f.id, type: 'Feature', geometry: polygon(f.ring.map(deg9)), properties: { mode: 'polygon' } });
const byId = (id) => state.facets.find((f) => f.id === id);
const serialize = () => JSON.stringify({ facets: state.facets, edgeTypes: state.edgeTypes, lines: state.lines });
const EDGE_COLOR = Object.fromEntries((x?.edge_types || []).map((t) => [t, token(`--roofr-${t}`)]));
const edgeWidth = (e) => (e.type === 'ridge' ? 4 : e.type === 'eave' ? 3 : 2.5) + (e.id === state.selectedEdge ? 3 : 0);

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
}
function msg(text, bad = false) {
  const m = $('measure-msg');
  if (!m) return;
  m.textContent = text || '';
  m.classList.toggle('bad', !!bad);
}
function syncing(fn) { state.syncing = true; try { return fn(); } finally { state.syncing = false; } }
function setData(id, data) { const s = state.map && state.map.getSource(id); if (s) s.setData(data); }

// ---------- geometry for the panel (the server repeats all of this on Save) ----------
function withAreas(f) {
  const plan = planAreaSqft(f.ring);
  const az = f.pitch_source === 'lidar' && Number.isFinite(f.azimuth_deg) ? round2(f.azimuth_deg) : azimuthDeg(f.ring); // exactly as src/field/measure.js facetsOf
  return { ...f, area_plan_sqft: round2(plan), area_sqft: round2(trueArea(plan, f.pitch)), azimuth_deg: az };
}
function computed() {
  const drawn = state.facets.map(withAreas);
  const edges = deriveEdges(drawn, state.edgeTypes);
  // The panel shows the azimuth the edges were corrected against (a tagged eave's normal for a drawn facet), as the server stores it.
  const facets = drawn.map((f) => (f.pitch_source === 'lidar' ? f : { ...f, azimuth_deg: facetAzimuthDeg(f, edges, state.edgeTypes) }));
  return { facets, edges, totals: totalsOf(facets, edges) };
}
// G7: what the map shows — the facets on the picked layer (structure) and the edges touching one of them. Totals stay whole-roof.
function visible(c = computed()) {
  const facets = layerFacets(c.facets, state.layer);
  if (facets.length === c.facets.length) return { facets, edges: c.edges };
  const ids = new Set(facets.map((f) => f.id));
  return { facets, edges: c.edges.filter((e) => (e.facet_ids || []).some((id) => ids.has(id))) };
}
// Move every corner that lies within 0.5 ft of another facet's corner onto that corner (shared sides then merge exactly).
function snapRing(ring, ownId) {
  const others = state.facets.filter((f) => f.id !== ownId).map((f) => f.ring);
  return snapRingToFacets(ring, others);
}

// ---------- history: the page's own snapshot stack (last 100 commits) ----------
function commit() {
  commitSnapshot(state, serialize());
  state.dirty = true;
  render();
  scheduleDraft();
}
function restore(json) {
  const s = JSON.parse(json);
  state.facets = s.facets; state.edgeTypes = s.edgeTypes; state.lines = s.lines || []; state.dirty = true;
  redrawFeatures(); render();
}
function undo() { const json = undoSnapshot(state); if (json) restore(json); }
function redo() { const json = redoSnapshot(state); if (json) restore(json); }

// Take a server row (first load, Save, LiDAR finished) as the new clean state.
function adopt(row) {
  state.revision = Number(row.revision); state.serverRow = row; // r12 BQ-27: Discard draft goes back to this
  state.facets = (row.facets || []).map((f) => ({ id: ensureUuid(f.id), ring: openRing(f.ring), pitch: Number(f.pitch), pitch_source: f.pitch_source || 'drawn', pitch_locked: !!f.pitch_locked, lidar: f.lidar || null, azimuth_deg: f.azimuth_deg ?? null, pitch_drawn: f.pitch_drawn ?? null, structure: f.structure || '', two_story: !!f.two_story, two_layer: !!f.two_layer, dormer: !!f.dormer }));
  state.edgeTypes = Object.fromEntries((row.edges || []).filter((e) => e.type !== ((e.facet_ids || []).length > 1 ? 'ridge' : 'eave')).map((e) => [e.id, e.type]));
  state.history = []; state.future = []; state.last = serialize(); state.dirty = false;
  document.querySelectorAll('input[name="revision"]').forEach((i) => { i.value = String(state.revision); });
  redrawFeatures(); render();
}

// ---------- Terra Draw ----------
function redrawFeatures() {
  if (!state.draw) return;
  syncing(() => {
    state.draw.clear();
    if (!state.facets.length) return;
    const res = state.draw.addFeatures(layerFacets(state.facets, state.layer).map(featureOf)) || []; // G7: the picked layer only
    state.lineUi?.raise(); // Terra Draw adds its outline layers when features arrive; ours stay on top
    const bad = res.filter((v) => v && v.valid === false);
    if (bad.length) msg(`${bad.length} facet(s) could not be opened for editing: ${bad.map((v) => v.reason).join('; ')}`, true);
  });
}
const validity = (r) => (r && typeof r === 'object' ? r : { valid: !!r });
function startDraw() {
  const draw = new TerraDraw({
    adapter: new TerraDrawMapLibreGLAdapter({ map: state.map }),
    modes: [
      new TerraDrawPolygonMode({ snapping: { toCoordinate: true }, validation: (feature) => validity(ValidateNotSelfIntersecting(feature)) }),
      new TerraDrawSelectMode({ flags: { polygon: { feature: { draggable: true, coordinates: { midpoints: true, draggable: true, deletable: true, snappable: true } } } } }),
    ],
  });
  state.draw = draw;
  draw.on('ready', () => { redrawFeatures(); try { draw.setMode(DRAW_MODE[state.tool] || 'select'); } catch { /* stays in its start mode */ } render(); });
  draw.on('finish', (id, ctx) => {
    if (state.syncing) return;
    const f = draw.getSnapshotFeature(id);
    if (!f || f.geometry.type !== 'Polygon') return;
    let ring = snapRing(openRing(f.geometry.coordinates[0]), String(id));
    if (state.grid) ring = snapToGrid(ring, [x.center.lng, x.center.lat], state.gridFt, state.bearing);
    syncing(() => draw.updateFeatureGeometry(id, polygon(ring)));
    if (ctx && ctx.mode === 'polygon' && ctx.action === 'draw') {
      // G7: a facet drawn while one layer is shown lands on that layer (Roofr: drawing on layer A puts the shape on A).
      state.facets.push({ id: String(id), ring, pitch: state.defaultPitch, pitch_source: 'drawn', pitch_locked: false, lidar: null, azimuth_deg: null, structure: state.layer === '*' ? '' : state.layer });
      state.selectedFacet = String(id);
    } else {
      const facet = byId(String(id));
      if (!facet) return;
      facet.ring = ring;
    }
    commit();
  });
  draw.on('change', (ids, type) => {
    if (state.syncing) return;
    if (type === 'delete') {
      const gone = new Set(ids.map(String));
      if (state.facets.some((f) => gone.has(f.id))) { state.facets = state.facets.filter((f) => !gone.has(f.id)); commit(); }
      return;
    }
    let moved = false;
    for (const id of ids) {
      const facet = byId(String(id));
      const f = facet && draw.getSnapshotFeature(id);
      if (f && f.geometry.type === 'Polygon') { facet.ring = openRing(f.geometry.coordinates[0]); moved = true; }
    }
    if (moved) render(); // live totals while a corner is dragged; the commit happens on 'finish'
  });
  draw.on('select', (id) => { state.selectedFacet = String(id); render(); });
  draw.start();
}
function setTool(t) {
  state.tool = t;
  if (state.draw) { try { state.draw.setMode(DRAW_MODE[t]); } catch { state.draw.setMode('select'); } }
  state.lineUi?.onTool(t);
  const pick = $('measure-edge');
  if (pick) pick.hidden = t !== 'edges' && t !== 'lines';
  msg(TOOL_HINT[t]);
  render();
}

// ---------- facet commands ----------
function facetCmd(act, id) {
  const i = state.facets.findIndex((f) => f.id === id);
  if (i < 0) return;
  const f = state.facets[i];
  if (act === 'delete') state.facets.splice(i, 1);
  else if (act === 'delete-pitch') { state.facets = clearPitch(state.facets, [id]); msg('Pitch deleted: the facet is 0/12 (flat) until you set one.'); } // help center HC-08a
  else if (act === 'turn-left' || act === 'turn-right') {
    // Roofr lane 1: turn this one roof plane about its own centre by the step in the toolbar (default 5 degrees). The corners move,
    // so a LiDAR fit no longer matches: the facet keeps its pitch as a drawn one. Edge tags follow the new edge ids, so re-tag if needed.
    const step = Math.min(90, Math.max(0.5, Number($('rotate-step')?.value) || 5));
    f.ring = rotateRing(f.ring, act === 'turn-left' ? -step : step);
    if (f.pitch_source !== 'drawn') Object.assign(f, { pitch_source: 'drawn', lidar: null, azimuth_deg: null, pitch_drawn: null });
    msg(`Facet turned ${step} degrees ${act === 'turn-left' ? 'left' : 'right'}.`);
  }
  else if (act === 'duplicate' || act === 'mirror') {
    const ring = act === 'mirror' ? mirrorRing(f.ring) : offsetRing(f.ring, 6, -6);
    const copy = { ...f, id: crypto.randomUUID(), ring, pitch_source: 'drawn', pitch_locked: false, lidar: null, azimuth_deg: null, pitch_drawn: null };
    state.facets.push(copy);
    state.selectedFacet = copy.id;
  }
  redrawFeatures();
  commit();
}
function pickEdge(id) {
  const e = computed().edges.find((k) => k.id === id);
  if (!e) return;
  state.selectedEdge = id; state.selectedLine = null;
  if (state.paintType && e.type !== state.paintType) return state.lineUi?.setType(state.paintType); // palette: click to paint (commits and renders)
  render(); // the line module fills the type, length and shared/outer text of the side panel
}
// Roofr's "Edges tools": pick a type once, then every edge clicked takes it; the selected edge takes it right away. Same type again = off.
function setPaint(t) {
  state.paintType = t || null;
  document.querySelectorAll('#measure-edge-palette [data-paint]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.paint === state.paintType)));
  if (state.paintType && (state.selectedEdge || state.selectedLine)) state.lineUi?.setType(state.paintType);
  msg(state.paintType ? `${x.edge_labels?.[state.paintType] || state.paintType}: click edges to tag them. Click the swatch again to stop.` : 'Edge painting off. Click an edge, then pick its type.');
}

// ---------- render ----------
// G7: Roofr's layer list. One option per structure (blank = Main) plus All layers; hidden while the roof has one structure only.
function renderLayer(list) {
  const sel = $('measure-layer');
  if (!sel) return;
  const names = structureNames(list);
  (sel.closest('label') || sel).hidden = names.length < 2;
  if (state.layer !== '*' && !names.includes(state.layer)) state.layer = '*';
  sel.replaceChildren(...['*', ...names].map((n) => el('option', { value: n, ...(n === state.layer ? { selected: '' } : {}) }, n === '*' ? 'All layers' : (n || 'Main'))));
}
// G6: Roofr's pitch list. Each row applies its pitch to every unlocked facet (the toolbar button applies the last picked one).
function renderPitches(list) {
  const ul = $('measure-pitches');
  if (!ul) return;
  const rows = pitchSummary(list);
  ul.hidden = !rows.length;
  ul.replaceChildren(...rows.map((r) => el('li', { class: 'roofr-pitch-row' },
    el('strong', {}, `${r.pitch}/12`), ` ${r.count} facet${r.count === 1 ? '' : 's'} · ${fmt(r.area_sqft, 0)} sq ft`,
    x.read_only ? '' : el('button', { type: 'button', class: 'btn-ghost', 'data-pitch-all': String(r.pitch), title: `Apply ${r.pitch}/12 to every unlocked facet` }, 'Apply to all'))));
}
const panels = initPanels({ state, x, el, fmt, $ }); // the facet list and the totals/waste tables (own module: 600-line budget)
function render() {
  const c = computed();
  const v = visible(c); // G7: the picked layer
  renderLayer(c.facets);
  panels.renderFacets(v.facets, c.facets);
  renderPitches(c.facets);
  panels.renderTotals(c.totals);
  setData('measure-facets', { type: 'FeatureCollection', features: v.facets.map((f) => ({ type: 'Feature', properties: { id: f.id, selected: f.id === state.selectedFacet }, geometry: polygon(f.ring) })) });
  setData('measure-edges', { type: 'FeatureCollection', features: edgeFeatures(v.edges, EDGE_COLOR, token('--roofr-untagged'), state.selectedEdge, edgeWidth) });
  if (state.lineUi) state.lineUi.render(); // the line module labels the edges, lines and the half-drawn segment together
  else state.labelUi?.update({ edges: v.edges, facets: v.facets, units: state.units }); // read-only view: facet edges and facets only
  document.querySelectorAll('[data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === state.tool)));
  document.querySelector('[data-cmd="grid"]')?.setAttribute('aria-pressed', String(state.grid));
  const save = document.querySelector('[data-cmd="save"]');
  if (save && !save.dataset.reviewUrl) save.textContent = state.dirty ? 'Save *' : 'Save';
}

// ---------- server ----------
// [estimator transport] The public page holds no session and no CSRF token: every action posts to
// the estimator's map route with the submission's request_key, which is the page's only credential.
async function post(body) {
  const res = await fetch(x.map_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ request_key: x.request_key, ...body }),
  });
  let json = {};
  try { json = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) { const e = new Error(json.error || json.message || `HTTP ${res.status}`); e.status = res.status; throw e; }
  return json.result;
}
async function saveRow() {
  if (state.busy) return null;
  state.busy = true;
  msg('Saving…');
  try {
    clearTimeout(state.draftTimer);
    const known = new Set(computed().edges.map((e) => e.id));
    const aerial = await snapshot();
    const row = await post({
      action: 'save', revision: state.revision, aerial,
      facets: state.facets.map((f) => ({ id: f.id, ring: f.ring, pitch: f.pitch, pitch_source: f.pitch_source, pitch_locked: f.pitch_locked, lidar: f.lidar, azimuth_deg: f.azimuth_deg, pitch_drawn: f.pitch_drawn, structure: f.structure || '', two_story: !!f.two_story, two_layer: !!f.two_layer, dormer: !!f.dormer })),
      edges: Object.entries(state.edgeTypes).filter(([id]) => known.has(id)).map(([id, type]) => ({ id, type })),
    });
    adopt(row);
    draftLine('Saved; the autosaved draft was cleared.'); showDraftButtons(false);
    msg(`Saved · revision ${row.revision} · ${row.totals.squares} squares`);
    return row;
  } catch (e) {
    msg(e.status === 409 ? `${e.message} Nothing was overwritten.` : `Not saved: ${e.message}`, true);
    return null;
  } finally { state.busy = false; }
}
// [estimator transport] A toolbar Save keeps the app behaviour (the row is adopted, the draft is
// cleared) and then hands the homeowner back to their estimate, where the new measure reprices it.
async function save() {
  const row = await saveRow();
  if (row && x.result_url) {
    const form = document.createElement('form');
    form.method = 'post'; form.action = x.result_url; form.style.display = 'none';
    const key = document.createElement('input'); key.name = 'request_key'; key.value = x.request_key;
    const show = document.createElement('input'); show.name = 'show_measure'; show.value = '1';
    form.append(key, show);
    document.body.append(form);
    form.submit();
  }
  return row;
}
async function requestPitch() {
  if (!state.facets.length) return msg('Draw at least one facet first.', true);
  if (state.dirty && !(await saveRow())) return;
  try {
    const r = await post({ action: 'request-pitch' });
    msg(`LiDAR pitch queued (job ${r.job_id}). Facets update when it finishes, usually within a minute.`);
    poll(Date.now());
  } catch (e) { msg(e.message, true); }
}
function poll(t0) {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(async () => {
    try {
      const url = `${x.poll_url}?request_key=${encodeURIComponent(x.request_key)}`; // [estimator transport]
      const vm = await (await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })).json();
      const p = (vm.extra && vm.extra.pitch) || {};
      if (p.state === 'done' || p.state === 'failed') {
        if (state.dirty) return msg(`LiDAR finished (${p.note || p.state}), but the drawing changed since. Save, then reload to see the fitted pitches.`, true);
        if (x.measure && x.measure.source === 'auto' && p.state === 'done') return location.reload(); // the auto measure drew the facets: show them fresh
        adopt(vm.extra.measure);
        return msg(p.state === 'failed' ? `LiDAR job failed (${p.error || 'no reason given'}). The drawn pitches stay.` : (p.note || 'LiDAR finished.'), p.state === 'failed');
      }
      if (Date.now() - t0 > 120000) return msg('LiDAR is still waiting after two minutes. The drawn pitches stay; check back later.', true);
      msg(`${x.measure && x.measure.source === 'auto' ? 'Auto measure' : 'LiDAR pitch'} ${p.state || 'queued'}…`);
      poll(t0);
    } catch (e) { msg(`Could not check the LiDAR job: ${e.message}`, true); }
  }, 3000);
}

// ---------- r12 BQ-27: autosave draft, grid, rotate, pitch for all ----------
const payload = () => {
  const known = new Set(computed().edges.map((e) => e.id));
  return {
    facets: state.facets.map((f) => ({ id: f.id, ring: f.ring, pitch: f.pitch, pitch_source: f.pitch_source, pitch_locked: f.pitch_locked, lidar: f.lidar, azimuth_deg: f.azimuth_deg, pitch_drawn: f.pitch_drawn, structure: f.structure || '', two_story: !!f.two_story, two_layer: !!f.two_layer, dormer: !!f.dormer })),
    edges: Object.entries(state.edgeTypes).filter(([id]) => known.has(id)).map(([id, type]) => ({ id, type })),
  };
};
function draftLine(text) { const d = $('measure-draft'); if (d) d.textContent = text || ''; }
function showDraftButtons(on, stale = false) {
  const r = document.querySelector('[data-cmd="restore-draft"]'), d = document.querySelector('[data-cmd="discard-draft"]');
  if (r) r.hidden = !(on && stale);
  if (d) d.hidden = !on;
}
function scheduleDraft() {
  if (x.read_only || !state.dirty) return;
  clearTimeout(state.draftTimer);
  state.draftTimer = setTimeout(saveDraft, 1200);
}
async function saveDraft() {
  if (state.busy || !state.dirty) return;
  try {
    const r = await post({ action: 'draft', base_revision: state.revision, ...payload(), settings: { grid: state.grid, grid_ft: state.gridFt, rotation: state.bearing, lines: state.lines } });
    draftLine(`Draft autosaved ${new Date().toLocaleTimeString()} (${r.facets} facets). Save to keep it.`); showDraftButtons(true);
  } catch (e) { draftLine(`Autosave failed: ${e.message}`); }
}
function applyDraft(d) {
  state.facets = (d.facets || []).map((f) => ({ ...f, id: String(f.id), ring: openRing(f.ring) }));
  state.edgeTypes = Object.fromEntries((d.edges || []).map((e) => [e.id, e.type]));
  const st = d.settings || {};
  state.lines = cleanLines(st.lines);
  state.grid = !!st.grid; state.gridFt = Number(st.grid_ft) || 1; state.bearing = Number(st.rotation) || 0;
  state.history.push(state.last); state.last = serialize(); state.dirty = true;
  if (state.map) state.map.rotateTo(state.bearing, { duration: 0 });
  redrawFeatures(); render(); showDraftButtons(true);
  draftLine(`Restored your autosaved draft (${(d.facets || []).length} facets). Save to keep it, or Discard draft.`);
}
async function discardDraft() {
  try { await post({ action: 'discard-draft' }); } catch (e) { return msg(e.message, true); }
  state.draft = null; state.lines = []; showDraftButtons(false); draftLine('Draft discarded.');
  if (state.dirty) adopt(state.serverRow || x.measure);
}
function settingsChanged() { if (state.dirty) scheduleDraft(); render(); }
function rotate(delta) {
  state.bearing = (((state.bearing + delta) % 360) + 360) % 360;
  if (state.map) state.map.rotateTo(state.bearing, { duration: 200 });
  settingsChanged();
}
function toggleGrid() { state.grid = !state.grid; msg(state.grid ? `Grid snap on: corners land on a ${state.gridFt} ft grid turned with the map.` : 'Grid snap off.'); settingsChanged(); }
function pitchAll() {
  if (!state.facets.length) return msg('Draw at least one facet first.', true);
  state.facets = applyPitchToAll(state.facets, state.defaultPitch);
  msg(`Pitch ${state.defaultPitch}/12 applied to every unlocked facet.`);
  commit();
}
// The imagery under the drawing, read right after a repaint (no preserveDrawingBuffer needed). null when the map has no
// imagery, the canvas cannot be read, or the JPEG is over 1 MB; the server checks the bytes again.
function snapshot() {
  return new Promise((resolve) => {
    const m = state.map;
    if (!m || state.imageryDown) return resolve(null);
    const t = setTimeout(() => resolve(null), 1500);
    m.once('render', () => { clearTimeout(t); try { const u = m.getCanvas().toDataURL('image/jpeg', 0.7); resolve(u.length < 1300000 ? u : null); } catch { resolve(null); } });
    m.triggerRepaint();
  });
}

// ---------- map ----------
// Roofr's reset view: north up and the whole roof in view.
function resetView() { state.bearing = 0; state.map?.rotateTo(0, { duration: 0 }); fitToFacets(); }
function fitToFacets() {
  const pts = state.facets.flatMap((f) => f.ring);
  if (!pts.length) return;
  const lng = pts.map((p) => p[0]), lat = pts.map((p) => p[1]);
  state.map.fitBounds([[Math.min(...lng), Math.min(...lat)], [Math.max(...lng), Math.max(...lat)]], { padding: 60, maxZoom: x.imagery.max_z, duration: 0 });
}
function imageryDown() {
  if (state.imageryDown) return;
  state.imageryDown = true;
  msg('Imagery unavailable — use manual entry (Type totals above). Drawing still works on a blank map.', true);
}
function initMap() {
  const map = new MapLibre({
    container: 'measure-map',
    style: {
      version: 8,
      sources: { kyfromabove: { type: 'raster', tiles: [location.origin + x.imagery.tiles], tileSize: 256, minzoom: x.imagery.min_z, maxzoom: x.imagery.max_z, attribution: x.imagery.attribution || 'Imagery: KyFromAbove' } },
      layers: [{ id: 'kyfromabove', type: 'raster', source: 'kyfromabove' }],
    },
    center: [x.center.lng, x.center.lat], zoom: x.center.zoom, minZoom: x.imagery.min_z, maxZoom: x.imagery.max_z + 1, bearing: state.bearing,
  });
  state.map = map;
  map.on('error', (e) => { if (e && (e.sourceId === 'kyfromabove' || (e.error && e.error.status === 502))) imageryDown(); });
  // R5b: start as soon as the style is ready, not when every imagery tile has answered. MapLibre fires 'load' only after one more
  // frame, and none comes once the last tile has failed (the imagery proxy down, a phone off Wi-Fi), which left Terra Draw
  // un-started and every draw tap dead; a slow proxy held it back the same way. Layers only need the style, so begin() runs once,
  // from whichever of style.load / load comes first.
  let begun = false;
  const begin = () => {
    if (begun) return;
    begun = true;
    const empty = { type: 'FeatureCollection', features: [] };
    map.addSource('measure-facets', { type: 'geojson', data: empty });
    map.addLayer({ id: 'measure-facets', type: 'fill', source: 'measure-facets', paint: { 'fill-color': token('--roofr-facet'), 'fill-opacity': ['case', ['boolean', ['get', 'selected'], false], 0.35, 0.12] } });
    map.addSource('measure-edges', { type: 'geojson', data: empty });
    map.addLayer({ id: 'measure-edges', type: 'line', source: 'measure-edges', paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'width'] } });
    map.addLayer({ id: 'measure-edges-hit', type: 'line', source: 'measure-edges', paint: { 'line-color': token('--roofr-facet'), 'line-width': 14, 'line-opacity': 0 } });
    state.labelUi = initLabels({ map, Marker }); // Roofr look: a length on every edge, pitch over area on every facet
    if (!x.read_only) state.lineUi = initLines({ state, x, map, msg, commit, render, computed, visible, redrawFeatures, pickEdge, colors: EDGE_COLOR, untagged: token('--roofr-untagged'), angled: token('--roofr-angled') });
    state.tools = wireTools({ state, map, msg, commit, render, rotate, byId, resetView, facetCmd }); // lane G: 1 and 10 degree rotate, crosshair, numbers, align to line, delete all lines; HC-08a/c: delete all pitches, delete facet
    map.on('click', 'measure-edges-hit', (ev) => { if (state.tool === 'edges' && ev.features && ev.features.length) pickEdge(ev.features[0].properties.id); });
    map.on('mouseenter', 'measure-edges-hit', () => { if (state.tool === 'edges') map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'measure-edges-hit', () => { map.getCanvas().style.cursor = restCursor(state.tool, !!document.querySelector('.r-crosshair')); });
    if (!x.read_only) startDraw();
    state.lineUi?.onTool(state.tool);
    msg(x.center.notice || TOOL_HINT[state.tool]);
    fitToFacets();
    render();
  };
  map.once('style.load', begin);
  map.once('load', begin);
}

// ---------- wiring ----------
function wire() {
  document.querySelector('.roofr-measure-tools')?.addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.tool) setTool(b.dataset.tool);
    else if (b.dataset.cmd === 'undo') undo();
    else if (b.dataset.cmd === 'redo') redo();
    else if (b.dataset.cmd === 'save' && b.dataset.reviewUrl) await reviewRoof({ state, save, msg, reviewUrl: b.dataset.reviewUrl });
    else if (b.dataset.cmd === 'save') save();
    else if (b.dataset.cmd === 'pitch') requestPitch();
    else if (b.dataset.cmd === 'grid') toggleGrid();
    else if (b.dataset.cmd === 'rotate-left') rotate(-15);
    else if (b.dataset.cmd === 'rotate-right') rotate(15);
    else if (b.dataset.cmd === 'pitch-all') pitchAll();
    else if (b.dataset.cmd === 'close-shape') state.lineUi?.closeShape();
    else if (b.dataset.cmd === 'delete-line') state.lineUi?.deleteSelectedLine();
    else if (b.dataset.cmd === 'facet-left' || b.dataset.cmd === 'facet-right') {
      if (!state.selectedFacet) msg('Pick a facet first: click it on the map or in the list.', true);
      else facetCmd(b.dataset.cmd === 'facet-left' ? 'turn-left' : 'turn-right', state.selectedFacet);
    }
    else if (b.dataset.cmd === 'restore-draft' && state.draft) applyDraft(state.draft);
    else if (b.dataset.cmd === 'discard-draft') discardDraft();
    else if (b.dataset.cmd) state.tools?.handle(b.dataset.cmd, b);
  });
  // G6: a pitch-list row applies its pitch to every unlocked facet (same rule as the toolbar button, a chosen pitch).
  $('measure-pitches')?.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-pitch-all]');
    if (b) { state.defaultPitch = Number(b.dataset.pitchAll); pitchAll(); }
  });
  // G7: the Layer picker shows one structure on the map (Roofr: layer A or B) or all of them; nothing is removed, only hidden.
  $('measure-layer')?.addEventListener('change', (ev) => { state.layer = ev.target.value; state.selectedFacet = null; state.selectedEdge = null; redrawFeatures(); render(); });
  const list = $('measure-facets');
  list?.addEventListener('change', (ev) => {
    const t = ev.target;
    if (t.dataset.pitch) { const f = byId(t.dataset.pitch); f.pitch = Number(t.value); f.pitch_source = 'drawn'; f.lidar = null; f.pitch_drawn = null; state.defaultPitch = f.pitch; commit(); }
    else if (t.dataset.lock) { byId(t.dataset.lock).pitch_locked = t.checked; commit(); }
    else if (t.dataset.twoStory) { byId(t.dataset.twoStory).two_story = t.checked; commit(); } // Roofr lane 4: report area lines
    else if (t.dataset.twoLayer) { byId(t.dataset.twoLayer).two_layer = t.checked; commit(); }
    else if (t.dataset.dormer) { byId(t.dataset.dormer).dormer = t.checked; commit(); } // Roofr Facets tab: Dormer flag
    else if (t.dataset.structure) { byId(t.dataset.structure).structure = t.value.trim().slice(0, 40); commit(); } // r13
  });
  list?.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-act]');
    if (b) return facetCmd(b.dataset.act, b.dataset.id);
    const li = ev.target.closest('li[data-id]');
    if (!li || ev.target.closest('select, input, label')) return;
    state.selectedFacet = li.dataset.id;
    if (state.draw && state.tool === 'select') { try { state.draw.selectFeature(li.dataset.id); } catch { /* not selectable right now */ } }
    render();
  });
  $('measure-edge-type')?.addEventListener('change', (ev) => {
    state.lineUi?.setType(ev.target.value);
  });
  $('measure-edge-ft')?.addEventListener('change', (ev) => state.lineUi?.setLength(ev.target.value));
  $('measure-edge-ft')?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); state.lineUi?.setLength(ev.target.value); } });
  $('measure-line-delete')?.addEventListener('click', () => state.lineUi?.deleteSelectedLine());
  $('measure-edge-palette')?.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-paint]');
    if (!b) return;
    if (state.tool !== 'edges' && state.tool !== 'lines') setTool('edges');
    setPaint(state.paintType === b.dataset.paint ? null : b.dataset.paint);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.target.closest && ev.target.closest('input, select, textarea')) return;
    const k = String(ev.key).toLowerCase();
    if ((ev.ctrlKey || ev.metaKey) && k === 'z') { ev.preventDefault(); if (ev.shiftKey) redo(); else undo(); }
    else if ((ev.ctrlKey || ev.metaKey) && k === 'y') { ev.preventDefault(); redo(); }
    else if (k === 'escape') state.lineUi?.cancel();
    else if ((state.tool === 'lines' || state.tool === 'edges') && (state.selectedLine || state.selectedEdge) && (k === 'delete' || k === 'backspace')) { ev.preventDefault(); state.lineUi?.deleteSelectedLine(); }
    else if ((state.tool === 'edges' || state.tool === 'lines') && /^[1-9]$/.test(ev.key)) {
      const t = x.edge_types[Number(ev.key) - 1];
      if (!t) return;
      if (state.selectedEdge || state.selectedLine) state.lineUi?.setType(t); // the selected edge takes the type
      else setPaint(t); // nothing selected: arm the palette, as a click on its swatch would
    }
  });
  $('measure-finalize')?.addEventListener('submit', async (ev) => {
    if (!state.dirty) return;
    ev.preventDefault();
    const row = await save();
    if (!row) return;
    ev.target.elements.revision.value = String(row.revision);
    ev.target.submit();
  });
  $('measure-locate')?.addEventListener('submit', (ev) => {
    if (state.dirty && !window.confirm('Unsaved drawing changes will be lost. Set the job location anyway?')) { ev.preventDefault(); return; }
    const c = state.map.getCenter();
    ev.target.elements.lat.value = c.lat.toFixed(6);
    ev.target.elements.lng.value = c.lng.toFixed(6);
  });
  $('measure-find')?.addEventListener('submit', async (ev) => {
    ev.preventDefault(); // the drawing stays open: only the map moves
    try {
      const r = await post({ action: 'find-address', address: ev.target.elements.address.value, on_map: '1' });
      state.map.jumpTo({ center: [r.lng, r.lat], zoom: r.exact ? 20 : 19 });
      const auto = $('measure-auto');
      if (r.exact && auto && x.imagery.lidar) { auto.disabled = false; auto.removeAttribute('title'); }
      msg(r.exact ? `Found ${r.address}. The job location is set here.` : `Found the area of ${r.address}, not the exact house. Pan to the roof and press Set job location.`);
    } catch (e) { msg(e.message, true); }
  });
  window.addEventListener('beforeunload', (ev) => { if (state.dirty) { ev.preventDefault(); ev.returnValue = ''; } });
}

if (x && $('measure-map')) {
  adopt(x.measure);
  // r12 BQ-27: reload restores the autosaved draft drawn on this revision; an older one is offered, never applied.
  state.draft = x.draft || null;
  if (state.draft && !x.read_only) {
    if (!state.draft.stale) applyDraft(state.draft);
    else { showDraftButtons(true, true); draftLine(`An autosaved draft from revision ${state.draft.base_revision} exists (the measure is now revision ${state.revision}). Restore draft or Discard draft.`); }
  }
  wire();
  initMap();
  if (x.center.notice) msg(x.center.notice);
  if (x.pitch && ['queued', 'running'].includes(x.pitch.state)) poll(Date.now());
}
