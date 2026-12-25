// public/field-estimate-sketch.js - the estimate page's Sketch tab (floor plan and roof plan): toolbar, shape, wall and edge panels,
// Quantities rail, undo / redo, save. Plain ES module on views/partials/est-sketch.ejs. The drawing engine is field-plan-state.js (reducer) and field-plan-canvas.js
// (canvas); the pure helpers (grid, snap, history, wire document, live numbers) are in field-sketch-model.js and tested in Node.
import { reduce, parseLengthText, actionResult } from './field-plan-state.js';
import { mountPlanCanvas } from './field-plan-canvas.js';
import { lengthText } from './field-labels.js';
import { CEILING_TYPES, roofPlanQuantities, exteriorQuantities, STAIR_TYPES, STAIR_TYPE_LABELS, stairSuggestedQuantities } from './field-estimating-math.js';
import * as M from './field-sketch-model.js';
import * as RM from './field-sketch-math.js';
import * as S from './field-sketch-shapes.js';
import { drawRoom, drawStair, drawSuperimposed } from './field-sketch-draw.js';
import * as A from './field-sketch-annotations.js';
import { acceptScan, cleanScanDraft, architecturePreview, draftFailureCopy, nextDraftName, scanDraftExport, snapshotScope } from './field-scan-drafts.js';
import * as FX from './field-sketch-fixtures.js';

const OPEN_COLOR = { door: 'rgba(217,119,6,.95)', window: 'rgba(2,132,199,.95)', opening: 'rgba(100,116,139,.95)' };
const MISSING_COLOR = 'rgba(220,38,38,.95)';
const SEL_COLOR = 'rgba(26,115,232,.35)';

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  for (const k of kids) n.append(k);
  return n;
}
const cssVar = (name, fb) => {
  try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb; } catch { return fb; }
};

const ZOOM_100_PX_PER_FT = 20; // what the * key goes back to

function boot(data) {
  const $ = (id) => document.getElementById(id);
  const editable = !!data.can_edit && !data.locked;
  const isRoof = data.kind === 'roof';
  const isExterior = data.kind === 'exterior';
  const sketchKind = isExterior ? 'exterior' : isRoof ? 'roof' : 'floor';
  const holdsOpening = (m) => (isExterior ? M.isWall(m) : M.isRoom(m));
  const roofAreas = Array.isArray(data.areas) ? data.areas : [];
  const otherShapes = Array.isArray(data.other?.shapes) ? data.other.shapes : [];
  const wireShapes = () => state.markups.filter((m) => m.type === 'area' && m.id !== state.drawing).map(M.wireOf);
  let state = M.loadState(data.sketch && data.sketch.data ? data.sketch.data : { markups: [], units: 'ftin' });
  let box = M.growBox(M.START_BOX, state.markups);
  const history = M.createHistory();
  const ui = { opening: null, block: null, partition: null, wallStart: null, baseDoc: data.sketch && data.sketch.data ? data.sketch.data : null, conflictRev: null, edit: null, angleInc: 5, picks: [], band: null, chipSaved: document.getElementById('sk-chip')?.textContent || 'saved', shape: null, preview: null, showDims: true, showExt: false, showArrows: true, showSuper: false, showNames: true, showDir: true, showGrid: isRoof, clip: null, renaming: null, mode: 'select', seg: null, parentId: null, saving: false, revision: Number(data.revision), saved: !!data.sketch, gridSnap: true, dragPushed: false, armed: null, armedShape: null, shapeTimer: null, msg: '', kind: '', ribbon: 'home', ink: 'select', inkPick: [], inkDraft: null, geomDirty: false, annDirty: false, drafts: Array.isArray(data.sketch?.data?.scan_drafts) ? data.sketch.data.scan_drafts.filter((d) => d && d.id && d.name) : [], hold: null, draftBusy: false, deviceCopies: [], copyFx: null };
  const inkHist = M.createHistory();
  const photoImages = new Map();
  const INK_HIT_PX = 9; // the same reach as a wall handle on this page
  let planId = data.plan_id ? Number(data.plan_id) : null;
  let token = document.querySelector('meta[name="csrf-token"]')?.content || '';
  let canvas = null;

  const byId = (id) => state.markups.find((m) => m.id === id) || null;
  const sel = () => (state.selectedId ? byId(state.selectedId) : null);
  const say = (msg, kind = '') => { ui.msg = msg; ui.kind = kind; renderMsg(); };
  const sameList = (a, b) => JSON.stringify(a.map(M.wireOf)) === JSON.stringify(b.map(M.wireOf));

  // ---------- server ----------
  async function refreshCsrf() {
    try {
      const html = await (await fetch(location.href, { credentials: 'same-origin', headers: { Accept: 'text/html' } })).text();
      const m = html.match(/name="csrf-token" content="([^"]+)"/);
      if (m) { token = m[1]; return true; }
    } catch { /* offline: the caller reports the original error */ }
    return false;
  }
  async function post(action, body = {}, retried = false) {
    const res = await fetch(`/field/estimate?format=json&project=${encodeURIComponent(data.project)}`, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': token },
      body: JSON.stringify({ project: data.project, id: data.estimate, action, ...body }),
    });
    let json = {};
    try { json = await res.json(); } catch { /* not JSON */ }
    if (res.status === 403 && json.error === 'csrf_invalid' && !retried && (await refreshCsrf())) return post(action, body, true);
    if (!res.ok) {
      const e = new Error(json.flash || json.error || json.message || `HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    return actionResult(json);
  }

  // ---------- state ----------
  function commit(next) {
    if (next.markups && next.markups !== state.markups) { ui.geomDirty = true; canvas?.keepView(); }
    state = next;
    const grown = M.growBox(box, state.markups);
    if (grown !== box) box = grown;
    render();
    backupDraft();
  }
  // Local draft backup (restores the safety net Sketch Pro had and the merge dropped): every
  // edit keeps a copy on this device; if the page closes unsaved, the next visit offers it back.
  const draftKey = () => `rankhub.sketch.draft.${data.project}.${data.estimate}.${sketchKind}.${planId || 'new'}`;
  let draftTimer = null;
  function backupDraft() {
    if (!editable) return;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => { try { if (state.dirty) localStorage.setItem(draftKey(), JSON.stringify({ rev: ui.revision, ts: Date.now(), doc: M.buildDocument(state) })); } catch { /* storage blocked/full: server save still works */ } }, 400);
  }
  function clearDraft() { try { localStorage.removeItem(draftKey()); } catch { /* ignore */ } }
  function offerDraft() {
    if (!editable) return;
    let d = null;
    try { const raw = localStorage.getItem(draftKey()); if (raw) d = JSON.parse(raw); } catch { /* ignore */ }
    if (!d || !d.doc) return;
    if (d.rev !== ui.revision) { clearDraft(); return; } // the estimate moved on; the draft is stale
    if (JSON.stringify(d.doc) === JSON.stringify(M.buildDocument(state))) { clearDraft(); return; }
    const b = $('sk-banner'); if (!b) return;
    const when = d.ts ? new Date(d.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    const restore = el('button', { type: 'button', class: 'sk-btn' }, 'Restore the draft');
    const discard = el('button', { type: 'button', class: 'sk-btn' }, 'Discard it');
    restore.addEventListener('click', () => {
      const back = M.loadState(d.doc);
      back.markups = back.markups.map((m, i) => ({ ...m, id: (d.doc.markups[i] && d.doc.markups[i].id) || m.id }));
      state = { ...back, dirty: true };
      ui.baseDoc = d.doc; b.hidden = true; clearDraft(); render();
      say('Draft restored from this device. Save to keep it.');
    });
    discard.addEventListener('click', () => { clearDraft(); b.hidden = true; });
    b.replaceChildren(el('span', {}, `You have an unsaved sketch draft on this device${when ? ` from ${when}` : ''}. `), restore, el('span', {}, ' '), discard);
    b.hidden = false;
  }
  // Every change goes through here: the reducer, then defaults for a shape just drawn, then one history step per edit.
  const settleOpts = () => ({ parentId: ui.parentId, sketch: sketchKind, mode: ui.mode === 'hole' ? 'hole' : 'face' });
  // `action` is one reducer action or a list of them (one history step). retag: run the auto-tagger over the roof afterwards.
  function act(action, { keepHistory = false, retag = false } = {}) {
    if (ui.saving) return;
    const before = state;
    const list = Array.isArray(action) ? action : [action];
    let next = M.settle(list.reduce((st, a) => reduce(st, a), before), settleOpts());
    if (before.drawing && !next.drawing && next.markups.some((m) => m.id === before.drawing)) {
      next = { ...next, selectedId: before.drawing }; // a finished shape opens its panel
      if (isRoof && !ui.parentId) next = M.autoTagState(next);
      if (ui.parentId || ui.mode === 'hole') { ui.parentId = null; next = reduce(next, { type: 'select-tool', tool: 'select' }); ui.mode = 'select'; }
    }
    if (retag && isRoof) next = M.autoTagState(next);
    if (next.message && next.message !== before.message && before.drawing && !next.drawing) say(next.message, 'error');
    if (next === before) { render(); return; }
    if (next.markups !== before.markups && !before.drawing && !keepHistory) M.pushHistory(history, before.markups);
    if (list.some((a) => a.type === 'select-markup' || a.type === 'select-tool')) ui.seg = null;
    commit(next);
  }
  // A change the reducer has no action for (a preset, the auto-tagger): fn(state) -> next state; one history step; null = nothing changed.
  function applyState(fn) {
    if (ui.saving || !editable) return false;
    const before = state;
    const next = fn(before);
    if (!next || next === before) return false;
    M.pushHistory(history, before.markups);
    commit(next);
    return true;
  }
  function stepHistory(dir) {
    for (;;) {
      const list = dir < 0 ? M.undoHistory(history, state.markups) : M.redoHistory(history, state.markups);
      if (!list) return false;
      if (sameList(list, state.markups)) continue;
      const keep = state.selectedId && list.some((m) => m.id === state.selectedId) ? state.selectedId : null;
      ui.seg = null;
      commit(M.settle({ ...state, markups: list, drawing: null, selectedId: keep, dirty: true }, { sketch: sketchKind }));
      return true;
    }
  }
  function inkStep(dir) {
    const list = dir < 0 ? M.undoHistory(inkHist, state.annotations || []) : M.redoHistory(inkHist, state.annotations || []);
    if (!list) { say(dir < 0 ? 'Nothing to undo.' : 'Nothing to redo.'); return; }
    state = { ...state, annotations: list, dirty: true };
    ui.annDirty = true;
    ui.inkPick = ui.inkPick.filter((id) => list.some((a) => a.id === id));
    render();
  }
  function undo() {
    if (ui.ribbon === 'ink') { inkStep(-1); return; }
    if (state.drawing) act({ type: 'undo-point' }); else if (!stepHistory(-1)) say('Nothing to undo.');
  }
  function redo() {
    if (ui.ribbon === 'ink') { inkStep(1); return; }
    if (!stepHistory(1)) say('Nothing to redo.');
  }

  // ---------- tools ----------
  function setMode(mode) {
    if (mode !== 'select' && !editable) { say('This estimate is locked or read-only.', 'error'); return; }
    ui.parentId = null;
    ui.shape = null;
    ui.wallStart = null;
    if (mode === 'select' && ui.mode !== 'select') say('');
    if (mode === 'select') { ui.mode = 'select'; act({ type: 'select-tool', tool: 'select' }); return; }
    if (mode === 'face') { ui.mode = 'face'; act({ type: 'select-tool', tool: 'area' }); say('Tap the corners of the face, then Finish shape. Or add a gable, hip or shed from a size.'); return; }
    if (isRoof && mode === 'corner') { act({ type: 'select-tool', tool: 'select' }); ui.mode = 'corner'; say('Tap an edge of a roof face to add a corner.'); return; }
    if (isRoof && ['skylight', 'opening', 'triangle', 'dormer'].includes(mode)) {
      if (!state.markups.some(M.isFace)) { say('Draw a roof face first.', 'error'); return; }
      act({ type: 'select-tool', tool: 'select' });
      ui.mode = mode;
      const word = { skylight: 'skylight', opening: 'opening', triangle: 'triangle opening', dormer: 'gable dormer' }[mode];
      say(`Type the size, then tap inside a face to place the ${word}.`);
      return;
    }
    if (mode === 'hole') {
      if (!state.markups.some(M.isFace)) { say('Draw a roof face or add a roof shape first; a hole is cut from a face.', 'error'); return; }
      ui.mode = 'hole'; act({ type: 'select-tool', tool: 'area' });
      say('Tap the corners of the skylight or chimney inside a face, then Finish shape.');
      return;
    }
    if (mode === 'room') { ui.mode = 'room'; act({ type: 'select-tool', tool: 'area' }); if (isExterior) say('Tap the corners of the wall, then Finish shape.'); return; }
    if (mode === 'subroom') {
      const m = sel();
      if (!m || !M.isRoom(m)) { say('Select a room first, then press Subroom.'); return; }
      const parent = m.id;
      act({ type: 'select-tool', tool: 'area' });
      ui.parentId = parent; ui.mode = 'subroom';
      say(`Draw the subroom inside ${m.attrs.name || 'the room'}.`);
      return;
    }
    if (mode === 'wall') {
      if (!data.sketch_walls) return;
      ui.mode = 'wall';
      act({ type: 'select-tool', tool: 'select' });
      say('Tap one end of the new wall inside a room, then tap the other end.');
      return;
    }
    act({ type: 'select-tool', tool: 'select' });
    const m = sel();
    if (['door', 'window', 'opening', 'missing'].includes(mode) && m && holdsOpening(m) && ui.seg != null) { applyToWall(m.id, ui.seg, mode, null); return; }
    ui.mode = mode;
    say(mode === 'corner' ? 'Tap a wall to add a corner on it.' : mode === 'missing' ? 'Tap a wall to mark it as a missing wall.' : `Tap a wall to place the ${mode}.`);
  }
  function readDims() {
    const out = {};
    for (const [key, id] of [['w_ft', 'sk-w'], ['h_ft', 'sk-h'], ['at_ft', 'sk-at']]) {
      const text = $(id).value.trim();
      if (!text) continue;
      const v = parseLengthText(text);
      if (!(v >= 0) || (key !== 'at_ft' && !(v > 0))) { say(`Type ${key === 'w_ft' ? 'a width' : key === 'h_ft' ? 'a height' : 'an offset'} like 3' or 6' 8".`, 'error'); return null; }
      out[key] = v;
    }
    return out;
  }
  function applyToWall(id, seg, kind, centre) {
    const m = byId(id);
    if (!m || !holdsOpening(m)) return;
    if (kind === 'missing') {
      act({ type: 'set-seg-tag', id, index: seg, tag: m.seg_tags[seg] === M.MISSING_TAG ? null : M.MISSING_TAG });
    } else {
      const dims = readDims();
      if (!dims) return;
      const saved = savedDefaults()[kind] || {};
      const planH = kind === 'window' ? undefined : (state.props && state.props.door_h_ft) || undefined;
      const row = { casing_in: S.planValue(state.props, 'casing_in'), ...saved, ...M.makeOpening(m, seg, kind, { w_ft: saved.w_ft, h_ft: saved.h_ft ?? planH, ...dims, centre }) };
      act({ type: 'set-attrs', id, attrs: { openings: M.withOpening(m, row) } });
      ui.opening = row.id;
    }
    ui.seg = seg;
    state = { ...state, selectedId: id };
    ui.mode = 'select';
    render();
  }
  function insertCorner(id, seg, pt) {
    const p = M.clampPt(ui.gridSnap ? M.snapToGrid(pt) : pt);
    act({ type: 'insert-point', id, index: seg + 1, pt: p });
    ui.seg = null;
    ui.mode = 'select';
    render();
  }

  // ---------- rooms from the gallery ----------
  const snapPt = (pt) => M.clampPt(ui.gridSnap ? M.snapToGrid(pt) : pt);
  function setShape(kind) {
    if (!editable) { say('This estimate is locked or read-only.', 'error'); return; }
    if (state.drawing) act({ type: 'delete-markup', id: state.drawing });
    act({ type: 'select-tool', tool: 'select' });
    ui.parentId = null; ui.mode = 'place'; ui.shape = kind; ui.seg = null;
    render();
    say(isExterior ? `Wall: drag on the sheet to size it, or click once for ${S.DEFAULT_ROOM.w} ft by ${S.DEFAULT_ROOM.h} ft.` : `${S.ROOM_SHAPES[kind].label}: drag on the sheet to size it, or click once for ${S.DEFAULT_ROOM.w} ft by ${S.DEFAULT_ROOM.h} ft.`);
  }
  function placeShape(a, b) {
    const outline = S.shapeOutline(ui.shape, a, b);
    if (!outline) return;
    const id = M.newId();
    const row = isExterior ? S.wallRow(outline, { id, name: M.nextShapeName(state.markups, 'Wall') }) : S.roomRow(outline, { id, name: M.nextRoomName(state.markups) });
    if (!isExterior) row.appearance.attrs = { ...row.appearance.attrs, ...S.newRoomAttrs(state.props) };
    ui.mode = 'select'; ui.shape = null; ui.preview = null; ui.seg = null;
    applyState((st) => M.withShapes(reduce(st, { type: 'select-tool', tool: 'select' }), [row]));
    say('');
    openRename(id);
  }
  function addStair(type) {
    if (!editable) { say('This estimate is locked or read-only.', 'error'); return; }
    if (!STAIR_TYPES.includes(type)) return;
    const label = STAIR_TYPE_LABELS[type];
    const [x, y] = M.presetOrigin(state.markups);
    const outline = S.stairOutline([x, y], [x + S.DEFAULT_ROOM.w, y + S.DEFAULT_ROOM.h]);
    const id = M.newId();
    const row = S.stairRow(outline, { id, name: S.nextStairName(state.markups, label), stair_type: type });
    ui.mode = 'select'; ui.shape = null; ui.seg = null; ui.picks = [];
    applyState((st) => M.withShapes(reduce(st, { type: 'select-tool', tool: 'select' }), [row]));
    say(`${label} added. Type its properties and quantities. Nothing is calculated.`);
  }
  function optionalFeet(id, key, label) {
    const raw = $(id).value.trim();
    if (!raw) { commitAttr({ [key]: '' }); return; }
    const v = parseLengthText(raw);
    if (!(v >= 0)) { say(`${label} must be a length like 9' 6", or left blank.`, 'error'); render(); return; }
    commitAttr({ [key]: v });
  }
  function optionalQty(id, key, label) {
    const raw = $(id).value.trim();
    if (!raw) { commitAttr({ [key]: '' }); return; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) { say(`${label} must be a number, or left blank.`, 'error'); render(); return; }
    commitAttr({ [key]: Math.round(n * 100) / 100 });
  }
  // The name box sits over the room's middle. Enter or leaving the box keeps the name; Esc keeps the old one.
  function openRename(id) {
    const m = byId(id);
    const box = $('sk-rename');
    if (!m || !box || !canvas) return;
    const b = S.boxOf(m.vertices_pt);
    const at = canvas.pointToScreen([b.cx, b.cy]);
    box.style.left = `${Math.max(4, at[0] - 85)}px`;
    box.style.top = `${Math.max(4, at[1] - 18)}px`;
    box.value = m.attrs.name || '';
    box.hidden = false;
    ui.renaming = id;
    box.focus(); box.select();
  }
  function closeRename(keep) {
    const box = $('sk-rename');
    if (!box || box.hidden) return;
    const id = ui.renaming;
    const name = box.value.trim().slice(0, 120);
    box.hidden = true;
    ui.renaming = null;
    if (keep && id && name && byId(id) && byId(id).attrs.name !== name) act({ type: 'set-attrs', id, attrs: { name } });
  }
  // ---------- move, mirror, flip, rotate, copy ----------
  const selRoom = () => { const m = sel(); return m && M.isRoom(m) ? m : null; };
  // The rooms picked: several after Ctrl-click, Shift-drag or Ctrl+A; otherwise the one selected room.
  const picked = () => { const live = ui.picks.filter((id) => byId(id)); if (live.length) return live; const m = selRoom(); return m ? [m.id] : []; };
  function setPicks(ids) {
    ui.seg = null;
    act({ type: 'select-markup', id: ids.length ? ids[ids.length - 1] : null });
    ui.picks = ids;
    if (ids.length > 1) say(`${ids.length} rooms selected.`);
    render();
  }
  function transform(fn, done) {
    const ids = picked();
    if (!ids.length) { say('Select a room first.'); return; }
    if (applyState((st) => fn(st, ids))) say(done);
  }
  function copyRoom() {
    const ids = S.selectionIds(state.markups, picked());
    if (!ids.length) { say('Select a room first.'); return false; }
    ui.clip = ids.map((id) => M.wireOf(byId(id)));
    render();
    return true;
  }
  function deletePicked() {
    const op = curOpening();
    if (op) { const m = selRoom(); ui.opening = null; act({ type: 'set-attrs', id: m.id, attrs: { openings: M.withoutOpening(m, op.id) } }); return; }
    const part = curPartition();
    if (part) { const id = selRoom().id; ui.partition = null; setPartitions(id, (list) => list.filter((x) => x.id !== part.id)); return; }
    const blk = curBlock();
    if (blk) { removeBlock(); return; }
    const ids = ui.picks.filter((id) => byId(id)).length > 1 ? S.selectionIds(state.markups, picked()) : (state.selectedId ? [state.selectedId] : []);
    if (!ids.length) return;
    ui.picks = [];
    ui.seg = null;
    act(ids.map((id) => ({ type: 'delete-markup', id })));
  }
  function cutRoom() {
    if (!copyRoom()) return;
    const ids = S.selectionIds(state.markups, picked());
    ui.picks = [];
    act(ids.map((id) => ({ type: 'delete-markup', id })));
    ui.seg = null;
    say('Cut. Paste puts it back as a new room.');
  }
  // ---------- blocks ----------
  const curBlock = () => { const m = selRoom(); return m && ui.block ? (m.attrs.blocks || []).find((b) => b.id === ui.block) || null : null; };
  const setBlocks = (id, fn) => { act({ type: 'set-attrs', id, attrs: { blocks: fn(byId(id).attrs.blocks || []) } }); };
  function addBlock() {
    const m = selRoom();
    if (!m || !editable) { say('Select a room first, then press Block.'); return; }
    const b = S.makeBlock(S.labelPoint(m.vertices_pt).map((n) => Math.round(n * 2) / 2), { id: M.newId() });
    setBlocks(m.id, (list) => [...list, b]);
    ui.block = b.id;
    render();
  }
  // ---------- fixtures & scope assemblies (ported from Sketch Pro onto this one canvas) ----------
  // A fixture is a block on the selected room, so it saves through sketch-save and is counted
  // by the quantities panel like a room-scan fixture. Placement is never a fixed point:
  // click = first free wall slot (FX.autoPlaceFixture), drag-drop = the drop point.
  function placeFixture(key, dropPt) {
    const def = FX.fixtureDef(key);
    if (!def) return;
    let m = selRoom();
    // A drop lands in the room under the pointer when there is one, not just the selected room.
    if (dropPt) {
      const hit = [...state.markups].reverse().find((x) => M.isRoom(x) && FX.pointInPolygon(dropPt, x.vertices_pt));
      if (hit) m = hit;
    }
    if (!m || !editable) { say('Add or select a room first, then place the fixture in it.', 'error'); return; }
    const existing = m.attrs.blocks || [];
    const placement = dropPt ? FX.dropPlaceFixture(m.vertices_pt, existing, def, dropPt) : FX.autoPlaceFixture(m.vertices_pt, existing, def);
    if (!placement) { say(`No free wall space left in ${m.attrs.name || 'this room'} for a ${def.label}. Move or remove a fixture first.`, 'error'); return; }
    const b = FX.fixtureBlock(def, placement, M.newId());
    setBlocks(m.id, (list) => [...list, b]);
    act({ type: 'select-markup', id: m.id });
    ui.block = b.id;
    say(`${def.label} placed in ${m.attrs.name || 'the room'}${placement.wall ? ` along the ${placement.wall} wall` : ''}.`);
    render();
  }
  function rotateSelectedFixture() {
    const m = selRoom(); const b = curBlock();
    if (!m || !b) { say('Select a fixture on the plan first, then rotate it.'); return; }
    setBlocks(m.id, (list) => list.map((x) => (x.id === b.id ? FX.rotateBlock(x) : x)));
    render();
  }
  function applyAssemblyToRoom(key) {
    const m = selRoom();
    if (!m || !editable) { say('Add or select a room first, then apply the assembly to it.', 'error'); return; }
    const geom = FX.roomGeom(m.vertices_pt, { ceilingFt: Number(m.attrs.ceiling_ft) || 8, openings: M.openingsOf(m) });
    const out = FX.applyAssembly(key, m.attrs.name || 'Room', geom);
    const lines = [...(m.attrs.assembly_lines || []), ...out.lines.map((l) => ({ ...l, assembly: out.key }))];
    act({ type: 'set-attrs', id: m.id, attrs: { assembly_lines: lines } });
    say(`${out.label}: ${out.lines.length} lines added to ${m.attrs.name || 'the room'} (prices blank, set them on the Estimate tab).`);
    render();
  }
  function renderFixturesPanel() {
    const groups = $('sk-fixture-groups');
    if (!groups || groups.childElementCount) return; // built once; the catalog is static
    const q = ($('sk-fixture-search')?.value || '').trim().toLowerCase();
    for (const g of FX.FIXTURE_GROUPS) {
      const items = FX.FIXTURE_CATALOG.filter((f) => f.category === g.key && (!q || f.label.toLowerCase().includes(q) || f.key.includes(q)));
      if (!items.length) continue;
      const det = el('details', { class: 'sk-fixture-group', open: '' }, el('summary', {}, g.label));
      const grid = el('div', { class: 'sk-fixture-grid' });
      for (const f of items) {
        const btn = el('button', { type: 'button', class: 'sk-btn sk-fixture-btn', draggable: 'true', 'data-sk-fixture': f.key, title: `${f.label} — click to place along a free wall, or drag onto the plan` },
          el('span', { class: 'sk-fixture-badge' }, f.icon), ` ${f.label}`);
        btn.disabled = !editable;
        grid.append(btn);
      }
      det.append(grid);
      groups.append(det);
    }
    const list = $('sk-assembly-list');
    if (list && !list.childElementCount) {
      for (const a of Object.values(FX.SCOPE_ASSEMBLIES)) {
        const btn = el('button', { type: 'button', class: 'sk-btn sk-fixture-btn', 'data-sk-assembly': a.key }, a.label);
        btn.disabled = !editable;
        list.append(btn);
      }
    }
  }
  function renderAssemblyCount() {
    const n = $('sk-assembly-count');
    if (!n) return;
    const m = selRoom();
    const count = m && Array.isArray(m.attrs.assembly_lines) ? m.attrs.assembly_lines.length : 0;
    n.textContent = m ? `${count} assembly line${count === 1 ? '' : 's'} on ${m.attrs.name || 'this room'}.` : '';
  }
  function blockField(id, change) {
    const m = selRoom(); const b = curBlock();
    if (!m || !b) return;
    const v = parseLengthText($(id).value);
    if (!(v >= 0)) { say(`That must be a length like 3' or 2' 6".`, 'error'); render(); return; }
    setBlocks(m.id, (list) => list.map((x) => (x.id === b.id ? change(x, v) : x)));
  }
  // ---------- partition walls (the draw-a-wall tool) ----------
  const curPartition = () => { const m = selRoom(); return m && ui.partition ? M.partitionsOf(m).find((p) => p.id === ui.partition) || null : null; };
  const setPartitions = (id, fn) => { act({ type: 'set-attrs', id, attrs: { partitions: fn(M.partitionsOf(byId(id))) } }); };
  function tapWall(pt) {
    const p = snapPt(pt);
    if (!ui.wallStart) { ui.wallStart = p; say('Now tap the other end of the wall.'); render(); return; }
    const a = ui.wallStart;
    ui.wallStart = null;
    if (Math.hypot(p[0] - a[0], p[1] - a[1]) < 0.5) { say('That wall is too short. Tap two ends further apart.', 'error'); render(); return; }
    const mid = [(a[0] + p[0]) / 2, (a[1] + p[1]) / 2];
    const host = [...state.markups].reverse().find((m) => M.isRoom(m) && RM.pointInPolygon(mid, m.vertices_pt) && RM.pointInPolygon(a, m.vertices_pt) && RM.pointInPolygon(p, m.vertices_pt))
      || [...state.markups].reverse().find((m) => M.isRoom(m) && RM.pointInPolygon(mid, m.vertices_pt));
    if (!host) { say('Draw the wall inside a room. Both ends go inside the room outline.', 'error'); render(); return; }
    const h = RM.lengthOf(host.attrs.ceiling_ft, 0) > 0 ? RM.lengthOf(host.attrs.ceiling_ft, 8) : (RM.lengthOf(state.props && state.props.ceiling_ft, 0) > 0 ? RM.lengthOf(state.props.ceiling_ft, 8) : M.PARTITION_DEFAULT_HEIGHT_FT);
    const row = M.partitionRow(a, p, { height_ft: h });
    ui.mode = 'select';
    ui.partition = row.id;
    ui.block = null;
    ui.opening = null;
    act([{ type: 'set-attrs', id: host.id, attrs: { partitions: M.withPartition(host, row) } }, { type: 'select-markup', id: host.id }]);
    say(`Wall added in ${host.attrs.name || 'the room'}: ${M.lengthInputText(Math.hypot(p[0] - a[0], p[1] - a[1]))} long, ${M.lengthInputText(h)} high. Set its height in the Partition wall panel.`);
  }
  function partitionField() {
    const m = selRoom(); const p = curPartition();
    if (!m || !p) return;
    const v = parseLengthText($('sk-part-h').value);
    if (!(v > 0)) { say(`That must be a length like 8' or 7' 6".`, 'error'); render(); return; }
    setPartitions(m.id, (list) => list.map((x) => (x.id === p.id ? { ...x, height_ft: v } : x)));
  }
  function removeBlock() {
    const blk = curBlock(); if (!blk) return;
    const id = selRoom().id; ui.block = null;
    setBlocks(id, (list) => list.filter((x) => x.id !== blk.id));
    say(`${blk.name || 'Fixture'} removed.`);
  }
  function snapBlock() {
    const m = selRoom(); const b = curBlock(); if (!m || !b) return;
    const nb = FX.snapBlockToWall(m.vertices_pt, b, m.attrs.blocks || []);
    if (!nb) { say('No free spot flush to a wall for this fixture.'); return; }
    setBlocks(m.id, (list) => list.map((x) => (x.id === b.id ? nb : x)));
    say(`${b.name || 'Fixture'} snapped flush to the nearest wall.`);
  }
  function copyBlock() {
    const m = selRoom(); const b = curBlock(); if (!m || !b) return;
    const def = b.fixture_key ? FX.fixtureDef(b.fixture_key) : null;
    if (!def) { say('Copy works on fixtures placed from the Fixtures rail.'); return; }
    const placement = FX.autoPlaceFixture(m.vertices_pt, m.attrs.blocks || [], def);
    if (!placement) { say(`No free wall spot left for another ${def.label} in this room.`); return; }
    const nb = FX.fixtureBlock(def, placement, M.newId());
    setBlocks(m.id, (list) => [...list, nb]);
    ui.block = nb.id; render();
    say(`${def.label} copied into ${m.attrs.name || 'the room'}.`);
  }
  function deletePartition() {
    const m = selRoom(); const p = curPartition();
    if (!m || !p) return;
    ui.partition = null;
    setPartitions(m.id, (list) => list.filter((x) => x.id !== p.id));
    say('Wall removed.');
  }
  // Remove a room's wall (the segment picked on the plan): marks it missing, so it stops
  // counting in wall quantities and counts under Missing walls instead. Restore undoes it.
  // Open-plan move: turn a picked wall into a cased opening — the wall is marked
  // missing (out of Walls) and an opening counts in its place.
  function makeOpeningFromWall() {
    const m = sel();
    if (!m || !M.isRoom(m) || ui.seg == null || ui.seg >= m.vertices_pt.length) { say('Pick a wall first: tap the wall on the plan.'); return; }
    if (m.seg_tags[ui.seg] === M.MISSING_TAG) { say('That wall is already removed. Restore it first if you want an opening instead.'); return; }
    const len = M.wallLengths(m)[ui.seg];
    const row = M.makeOpening(m, ui.seg, 'opening', { w_ft: Math.round(len * 0.8 * 100) / 100, h_ft: m.attrs.ceiling_ft ?? 8, centre: true });
    act([{ type: 'set-attrs', id: m.id, attrs: { openings: M.withOpening(m, row) } }, { type: 'set-seg-tag', id: m.id, index: ui.seg, tag: M.MISSING_TAG }]);
    ui.opening = row.id;
    say('Wall opened up: it no longer counts as a wall, and a cased opening counts in its place. Undo or remove the opening to reverse.');
  }
  function removeWall() {
    const m = sel();
    if (!m || !M.isRoom(m) || ui.seg == null || ui.seg >= m.vertices_pt.length) { say('Pick a wall first: tap the wall on the plan.'); return; }
    const missing = m.seg_tags[ui.seg] === M.MISSING_TAG;
    act({ type: 'set-seg-tag', id: m.id, index: ui.seg, tag: missing ? null : M.MISSING_TAG });
    say(missing ? 'Wall restored. It counts in wall quantities again.' : 'Wall removed. It no longer counts in wall quantities; its area counts under Missing walls. Restore it any time from the Wall panel.');
  }
  // ---------- the selected door, window or opening ----------
  const opReach = () => { const a = canvas.pointToScreen([0, 0]); const b = canvas.pointToScreen([1, 0]); return 6 / ((a && b && Math.hypot(b[0] - a[0], b[1] - a[1])) || 8); }; // 6 screen pixels, in feet
  const curOpening = () => { const m = selRoom(); return m && ui.opening ? M.openingsOf(m).find((o) => o.id === ui.opening) || null : null; };
  const DEFAULTS_KEY = 'rankhub.sketch.openingDefaults';
  function savedDefaults() {
    try { return JSON.parse(localStorage.getItem(DEFAULTS_KEY) || '{}') || {}; } catch { return ui.opDefaults || {}; }
  }
  function changeOpening(fn) {
    const m = selRoom(); const o = curOpening();
    if (!m || !o) return;
    act({ type: 'set-attrs', id: m.id, attrs: { openings: M.openingsOf(m).map((x) => (x.id === o.id ? fn(x, m) : x)) } });
  }
  function opLength(id, key) {
    const v = parseLengthText($(id).value);
    if (!(v >= 0) || (key !== 'from_floor_ft' && !(v > 0))) { say(`That must be a length like 3' or 2' 6".`, 'error'); render(); return; }
    changeOpening((x, m) => S.patchOpening(m.vertices_pt, x, { [key]: v }));
  }
  function fillList(id, values) { $(id).replaceChildren(...values.map((v) => el('option', { value: v }))); }
  function renderOpeningPanel() {
    const o = curOpening();
    $('sk-op').hidden = !o;
    if (!o) return;
    const door = o.kind === 'door'; const win = o.kind === 'window'; const gap = o.kind === 'opening';
    $('sk-op-label').textContent = `${M.OPENING_WORD[o.kind]} properties`;
    setIfIdle($('sk-ow'), M.lengthInputText(o.w_ft));
    setIfIdle($('sk-oh'), M.lengthInputText(o.h_ft));
    setIfIdle($('sk-oc'), `${o.casing_in ?? S.DEFAULT_CASING_IN}"`);
    setIfIdle($('sk-off'), M.lengthInputText(o.from_floor_ft || 0));
    setIfIdle($('sk-otype'), o.type || '');
    setIfIdle($('sk-omat'), o.material || '');
    setIfIdle($('sk-oshape'), o.shape || '');
    $('sk-ofl').hidden = !win; $('sk-oml').hidden = !win; $('sk-osl').hidden = !gap; $('sk-otl').hidden = gap;
    $('sk-hinge').hidden = !door; $('sk-swing').hidden = !door;
    fillList('sk-otypes', door ? S.DOOR_TYPES : S.WINDOW_TYPES);
    fillList('sk-omats', S.WINDOW_MATERIALS);
    fillList('sk-oshapes', S.OPENING_SHAPES);
    for (const id of ['sk-ow', 'sk-oh', 'sk-oc', 'sk-off', 'sk-otype', 'sk-omat', 'sk-oshape', 'sk-hinge', 'sk-swing', 'sk-op-default']) $(id).disabled = !editable;
  }
  // ---------- floor plan properties ----------
  const PLAN_ROWS = [['ceiling_ft', 'Ceiling height', 'ft'], ['base_in', 'Base molding height', 'in'], ['casing_in', 'Door and window casing width', 'in'], ['door_h_ft', 'Door and opening height', 'ft'], ['int_wall_in', 'Interior wall thickness', 'in'], ['ext_wall_in', 'Exterior wall thickness', 'in']];
  const planText = (key, unit) => { const v = S.planValue(state.props, key); return unit === 'ft' ? M.lengthInputText(v) : `${v}"`; };
  function setProps(props) { commit({ ...state, props, dirty: true }); render(); }
  // Alt+Enter: the properties of what is picked; with nothing picked, the plan's.
  function openProperties() {
    if (!state.selectedId) { ui.planOpen = true; render(); }
    const panel = ['sk-op', 'sk-shape', 'sk-plan'].map((id) => $(id)).find((n) => n && !n.hidden);
    const first = panel?.querySelector('input, select, textarea');
    if (first) first.focus();
  }
  // ---------- background blueprint ----------
  const bpImages = new Map();
  function blueprintImage(bp) {
    const key = Number(bp.doc_id);
    if (!bpImages.has(key)) {
      const img = new Image();
      bpImages.set(key, null);
      img.onload = () => { bpImages.set(key, img); ui.bpFailed = false; canvas?.redraw(); };
      img.onerror = () => { ui.bpFailed = true; say('The blueprint image could not be loaded. Its document may have been removed.', 'error'); };
      img.src = `/field/documents/${key}/download?inline=1`;
    }
    return bpImages.get(key);
  }
  function setBlueprint(bp) {
    const props = { ...(state.props || {}) };
    if (bp) props.blueprint = bp; else delete props.blueprint;
    setProps(props);
  }
  async function uploadBlueprint(file) {
    if (!file) return;
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { say('Choose a PNG, JPG, WEBP or GIF image.', 'error'); return; }
    if (!data.job_id) { say('This estimate has no job to file the blueprint under.', 'error'); return; }
    say('Uploading the blueprint...');
    const form = new FormData();
    form.append('project', String(data.project));
    form.append('action', 'upload-document');
    form.append('job_id', String(data.job_id));
    form.append('file', file, file.name || 'blueprint.png');
    let res = null; let json = {};
    try {
      res = await fetch(`/field/documents?format=json&project=${encodeURIComponent(data.project)}`, { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': token, Accept: 'application/json' }, body: form });
      json = await res.json().catch(() => ({}));
    } catch { /* reported below */ }
    const id = Number(json?.result?.ids?.[0] ?? json?.result?.documents?.[0]?.id);
    if (!res || !res.ok || !id) { say(json?.message || json?.error || 'The blueprint did not upload. Nothing changed.', 'error'); return; }
    const url = URL.createObjectURL(file);
    const probe = new Image();
    probe.onload = () => {
      bpImages.set(id, probe);
      const rect = $('sk-root').getBoundingClientRect();
      setBlueprint(S.placeBlueprint(id, probe.naturalWidth, probe.naturalHeight, canvas.screenToPt([rect.width / 2, rect.height / 2]) || undefined));
      say('Blueprint added. Press Set scale, tap both ends of a line you know the length of, then Save.');
    };
    probe.onerror = () => say('That file would not open as an image.', 'error');
    probe.src = url;
  }
  function renderBlueprint() {
    const bp = state.props?.blueprint;
    const can = editable;
    if ($('sk-bp-browse')) $('sk-bp-browse').hidden = !can;
    for (const id of ['sk-bp-scale', 'sk-bp-clear-all']) if ($(id)) { $(id).hidden = !bp || !can; }
    if ($('sk-bp-transparent')) { $('sk-bp-transparent').hidden = !bp || !can || isRoof; $('sk-bp-transparent').setAttribute('aria-pressed', String(!!bp?.transparent)); }
    if ($('sk-bp-scale')) $('sk-bp-scale').setAttribute('aria-pressed', String(!!ui.bpTaps));
    if ($('sk-bp-len-row')) $('sk-bp-len-row').hidden = !(ui.bpTaps && ui.bpTaps.length === 2);
  }
  function renderPlanPanel() {
    $('sk-plan').hidden = !ui.planOpen;
    $('sk-plan-btn').setAttribute('aria-pressed', String(!!ui.planOpen));
    if (!ui.planOpen) return;
    setIfIdle($('sk-plan-name'), (state.props && state.props.name) || '');
    $('sk-plan-name').disabled = !editable;
    const body = $('sk-plan-body');
    if (body.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    body.replaceChildren();
    for (const [key, label, unit] of PLAN_ROWS) {
      const locked = S.isPlanLocked(state.props, key);
      const input = el('input', { 'data-plan-key': key, 'data-plan-unit': unit, autocomplete: 'off', 'aria-label': label });
      input.value = planText(key, unit);
      input.disabled = !editable || locked;
      const reset = el('button', { type: 'button', class: 'sk-btn', 'data-plan-reset': key }, 'Reset all');
      reset.disabled = !editable || locked || key === 'ext_wall_in';
      const lock = el('button', { type: 'button', class: 'sk-btn', 'data-plan-lock': key, 'aria-pressed': String(locked) }, locked ? 'Locked' : 'Lock');
      lock.disabled = !editable;
      body.append(el('tr', {}, el('td', {}, label), el('td', {}, input), el('td', {}, reset), el('td', {}, lock)));
    }
  }
  function renderBlockPanel() {
    const b = curBlock();
    $('sk-block').hidden = !b;
    if (!b) return;
    const size = S.blockSize(b);
    setIfIdle($('sk-bw'), M.lengthInputText(size.w));
    setIfIdle($('sk-bd'), M.lengthInputText(size.d));
    setIfIdle($('sk-bh'), M.lengthInputText(b.h_ft));
    setIfIdle($('sk-bf'), M.lengthInputText(b.from_floor_ft || 0));
    for (const id of ['sk-bw', 'sk-bd', 'sk-bh', 'sk-bf']) $(id).disabled = !editable;
    if ($('sk-block-del')) $('sk-block-del').disabled = !editable;
    if ($('sk-block-copy')) $('sk-block-copy').disabled = !editable;
    if ($('sk-block-snap')) $('sk-block-snap').disabled = !editable;
  }
  function renderPartitionPanel() {
    const card = $('sk-partition');
    if (!card) return;
    const p = curPartition();
    card.hidden = !p;
    if (!p) return;
    const len = Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1]);
    $('sk-part-len').textContent = state.units === 'ft' ? lengthText(len, 'ft') : M.lengthInputText(len);
    setIfIdle($('sk-part-h'), M.lengthInputText(p.height_ft ?? M.PARTITION_DEFAULT_HEIGHT_FT));
    $('sk-part-h').disabled = !editable;
    $('sk-part-del').disabled = !editable;
  }
  function groupPicked() {
    const ids = picked();
    if (ids.length < 2) { say('Pick two or more rooms first: Ctrl-click them, or hold Shift and drag a box around them.'); return; }
    if (applyState((st) => S.groupRooms(st, ids, M.newId()))) say('Grouped. They now select and move together.');
  }
  function ungroupPicked() {
    if (applyState((st) => S.ungroupRooms(st, picked()))) say('Ungrouped.');
    else say('That room is not in a group.');
  }
  function mergePicked() {
    const ids = picked();
    if (ids.length !== 2) { say('Pick exactly two rooms first: tap one, then Ctrl-click the other.'); return; }
    if (applyState((st) => S.mergeRooms(st, ids))) { ui.picks = []; say('Rooms merged into one. Fixtures, partitions, and doors/windows on the outside walls came along; anything on the shared wall is gone with it.'); }
    else say('Those two rooms cannot merge: both must be rectangles sharing a full wall, together forming one bigger rectangle.');
  }
  function joinPicked() {
    const ids = picked();
    if (ids.length < 2) { say('Pick the main room first, then Ctrl-click the rooms to join to it.'); return; }
    if (applyState((st) => S.joinSubrooms(st, ids))) { say(`Joined to ${byId(ids[0])?.attrs?.name || 'the first room'} as subrooms.`); ui.picks = []; render(); }
  }
  function pasteRoom() {
    if (!ui.clip || !editable) { say('Copy a room first.'); return; }
    const rows = S.pasteRows(ui.clip, { idgen: M.newId, taken: state.markups.map((m) => m.attrs?.name) });
    ui.mode = 'select'; ui.shape = null; ui.seg = null;
    applyState((st) => M.withShapes(reduce(st, { type: 'select-tool', tool: 'select' }), rows));
    ui.clip = rows.map((r) => ({ ...r, appearance: { ...r.appearance, attrs: { ...r.appearance.attrs } } }));
    ui.picks = rows.length > 1 ? rows.filter((r) => !r.appearance.attrs.subroom_of).map((r) => r.id) : [];
    render();
    say(`${rows[0].appearance.attrs.name} pasted. Drag it where it goes.`);
  }
  // ---------- marks (text, callout, line, arrow, rectangle, ellipse, pen, highlighter, photo) ----------
  const inkTol = () => {
    if (!canvas) return 0.5;
    const a = canvas.pointToScreen([0, 0]); const b = canvas.pointToScreen([1, 0]);
    return INK_HIT_PX / (((a && b && Math.hypot(b[0] - a[0], b[1] - a[1])) || 8));
  };
  function formatNow() {
    const fillOn = $('sk-ink-fill-on')?.getAttribute('aria-pressed') === 'true';
    return {
      color: $('sk-ink-color')?.value || A.DEFAULT_COLOR,
      fill: fillOn ? ($('sk-ink-fill')?.value || null) : null,
      stroke_px: Number($('sk-ink-width')?.value || A.DEFAULT_STROKE_PX),
      font_px: Number($('sk-ink-font')?.value || A.DEFAULT_FONT_PX),
      bold: $('sk-ink-bold')?.getAttribute('aria-pressed') === 'true',
      italic: $('sk-ink-italic')?.getAttribute('aria-pressed') === 'true',
    };
  }
  function setAnnotations(next) {
    M.pushHistory(inkHist, state.annotations || []);
    state = { ...state, annotations: next, dirty: true };
    ui.annDirty = true;
  }
  function addAnn(row) {
    const cleaned = A.cleanAnnotationList([row]);
    if (cleaned.error) { say(cleaned.error, 'error'); return; }
    setAnnotations([...(state.annotations || []), cleaned.annotations[0]]);
    ui.inkPick = [cleaned.annotations[0].id];
    say('Mark added. Save marks keeps it.');
  }
  function ensurePhoto(id) {
    const key = Number(id);
    if (photoImages.has(key)) return photoImages.get(key);
    const img = new Image();
    photoImages.set(key, null);
    img.onload = () => { photoImages.set(key, img); canvas?.redraw(); };
    img.onerror = () => { photoImages.set(key, null); };
    img.src = `/field/documents/${key}/download?inline=1`;
    return null;
  }
  function inkGesture(pt) {
    if (!editable || ui.saving) return { move() {}, end() {} };
    if (ui.ink === 'select') {
      const id = A.hitAnnotation(state.annotations || [], pt, inkTol());
      if (!id) return null;
      const start = pt;
      const base = state.annotations || [];
      let pushed = false;
      return {
        move: (e) => {
          if (!pushed) { M.pushHistory(inkHist, base); pushed = true; ui.annDirty = true; }
          const dx = e.pt[0] - start[0]; const dy = e.pt[1] - start[1];
          state = { ...state, dirty: true, annotations: base.map((a) => (a.id === id ? A.translateAnnotation(a, dx, dy) : a)) };
          ui.inkPick = [id];
          canvas?.redraw();
        },
        end: () => render(),
      };
    }
    if (ui.ink === 'eraser') {
      const pts = [pt];
      const base = state.annotations || [];
      let pushed = false;
      return {
        move: (e) => {
          pts.push(e.pt);
          const next = A.eraseInk(base, pts, inkTol());
          if (next.length !== base.length && !pushed) { M.pushHistory(inkHist, base); pushed = true; }
          if (pushed) { state = { ...state, dirty: true, annotations: next }; ui.annDirty = true; }
          canvas?.redraw();
        },
        end: () => render(),
      };
    }
    if (ui.ink === 'pen' || ui.ink === 'highlighter' || ui.ink === 'lasso') {
      const pts = [pt];
      const min = M.GRID_FT / 4;
      return {
        move: (e) => {
          const last = pts[pts.length - 1];
          if (Math.hypot(e.pt[0] - last[0], e.pt[1] - last[1]) >= min) pts.push(e.pt);
          ui.inkDraft = A.strokeAnnotation(ui.ink === 'lasso' ? 'pen' : ui.ink, pts, formatNow());
          canvas?.redraw();
        },
        end: () => {
          const draft = ui.inkDraft;
          ui.inkDraft = null;
          if (ui.ink === 'lasso') {
            ui.inkPick = A.lassoHits(state.annotations || [], pts);
            say(ui.inkPick.length ? `${ui.inkPick.length} mark${ui.inkPick.length === 1 ? '' : 's'} inside the lasso.` : 'Nothing inside the lasso.');
          } else if (draft && pts.length >= 2) addAnn(A.strokeAnnotation(ui.ink, pts, formatNow(), M.newId()));
          render();
        },
      };
    }
    const start = pt;
    return {
      move: (e) => { ui.inkDraft = A.boxAnnotation(ui.ink, start, e.pt, formatNow()); canvas?.redraw(); },
      end: () => {
        const draft = ui.inkDraft;
        ui.inkDraft = null;
        if (draft) addAnn({ ...draft, id: M.newId() });
        render();
      },
    };
  }
  function inkTap(pt) {
    if (ui.ink !== 'select') { say('Drag on the sheet.'); return; }
    const id = A.hitAnnotation(state.annotations || [], pt, inkTol());
    ui.inkPick = id ? [id] : [];
    ui.armed = null;
    render();
  }
  function applyFormatToPick() {
    if (!ui.inkPick.length || !editable) return;
    const fmt = formatNow();
    setAnnotations((state.annotations || []).map((a) => (ui.inkPick.includes(a.id) ? { ...a, ...fmt, fill: fmt.fill || undefined } : a)));
    render();
  }
  function deleteInk() {
    if (!editable || !ui.inkPick.length) return;
    if (ui.armed !== 'ink') {
      ui.armed = 'ink';
      setTimeout(() => { if (ui.armed === 'ink') { ui.armed = null; renderInk(); } }, 6000);
      renderInk();
      return;
    }
    ui.armed = null;
    const drop = new Set(ui.inkPick);
    setAnnotations((state.annotations || []).filter((a) => !drop.has(a.id)));
    ui.inkPick = [];
    say('Mark removed from the sheet. Save marks keeps that.');
    render();
  }
  function clearInk() {
    if (!editable || !(state.annotations || []).length) return;
    if (ui.armed !== 'ink-clear') {
      ui.armed = 'ink-clear';
      setTimeout(() => { if (ui.armed === 'ink-clear') { ui.armed = null; renderInk(); } }, 6000);
      renderInk();
      return;
    }
    ui.armed = null;
    setAnnotations([]);
    ui.inkPick = [];
    say('Marks cleared from the sheet. Save marks keeps that.');
    render();
  }
  async function saveMarks() {
    if (!editable || ui.saving) return;
    ui.saving = true;
    render();
    say('Saving marks...');
    try {
      const body = { revision: ui.revision, kind: sketchKind, annotations: JSON.stringify(state.annotations || []) };
      if (planId) body.plan_id = planId;
      const r = await postWithRecovery('annotations-save', body, 'The estimate changed elsewhere, but the saved drawing is the one you loaded. Saving your marks now.');
      const res = r.result || {};
      clearDraft();
      ui.revision = Number(res.revision) || ui.revision;
      if (res.sketch && res.sketch.data) ui.baseDoc = res.sketch.data;
      if (res.sketch?.id) planId = Number(res.sketch.id);
      const next = res.sketch && res.sketch.data && Array.isArray(res.sketch.data.annotations) ? res.sketch.data.annotations : (state.annotations || []);
      ui.annDirty = false;
      ui.saved = true;
      ui.chipSaved = res.sketch?.revision ? `saved, revision ${res.sketch.revision}` : 'saved';
      state = { ...state, annotations: next, dirty: !!ui.geomDirty };
      ui.saving = false;
      render();
      say('Marks saved. Room and roof numbers are unchanged.');
    } catch (e) {
      ui.saving = false;
      render();
      if (e.status === 409) { say('This estimate changed in another tab or by someone else. Your marks are not saved. Reload the estimate.', 'error'); showReload(); }
      else say(`Save failed: ${e.message}`, 'error');
    }
  }
  async function addPhoto(file) {
    if (!file || !editable) return;
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { say('Choose a PNG, JPG, WEBP or GIF image.', 'error'); return; }
    if (!data.job_id) { say('This estimate has no job to file the photo under.', 'error'); return; }
    say('Uploading the photo...');
    const form = new FormData();
    form.append('project', String(data.project));
    form.append('action', 'upload-document');
    form.append('job_id', String(data.job_id));
    form.append('file', file, file.name || 'plan-photo.png');
    let res = null; let json = {};
    try {
      res = await fetch(`/field/documents?format=json&project=${encodeURIComponent(data.project)}`, { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': token, Accept: 'application/json' }, body: form });
      json = await res.json().catch(() => ({}));
    } catch { /* reported below */ }
    const id = Number(json?.result?.ids?.[0] ?? json?.result?.documents?.[0]?.id);
    if (!res || !res.ok || !id) { say(json?.message || json?.error || 'The photo did not upload. Nothing changed.', 'error'); return; }
    const url = URL.createObjectURL(file);
    const probe = new Image();
    probe.onload = () => {
      photoImages.set(id, probe);
      const rect = $('sk-root').getBoundingClientRect();
      const placed = S.placeBlueprint(id, probe.naturalWidth, probe.naturalHeight, canvas.screenToPt([rect.width / 2, rect.height / 2]) || undefined);
      addAnn({ id: M.newId(), kind: 'photo', x: placed.x_ft, y: placed.y_ft, w: placed.w_ft, h: placed.h_ft, doc_id: id, ...formatNow() });
      render();
    };
    probe.onerror = () => say('That file would not open as an image.', 'error');
    probe.src = url;
  }
  function renderInk() {
    const on = ui.ribbon === 'ink';
    for (const b of document.querySelectorAll('[data-sk-ink]')) {
      b.setAttribute('aria-pressed', String(on && b.dataset.skInk === ui.ink));
      b.disabled = !editable;
    }
    const del = $('sk-ink-delete');
    if (del) {
      del.disabled = !editable || !ui.inkPick.length;
      del.textContent = ui.armed === 'ink' ? 'Click again to delete the mark' : 'Delete mark';
    }
    const clear = $('sk-ink-clear');
    if (clear) {
      clear.disabled = !editable || !(state.annotations || []).length;
      clear.textContent = ui.armed === 'ink-clear' ? 'Click again to clear the marks' : 'Clear marks';
    }
    if ($('sk-ink-save')) $('sk-ink-save').disabled = !editable || ui.saving || !ui.annDirty;
    if ($('sk-ink-fill')) $('sk-ink-fill').disabled = $('sk-ink-fill-on')?.getAttribute('aria-pressed') !== 'true';
    const picked = (state.annotations || []).filter((a) => ui.inkPick.includes(a.id));
    const textMark = picked.find((a) => a.kind === 'text' || a.kind === 'callout');
    const card = $('sk-ink-card');
    if (card) card.hidden = !textMark;
    if (textMark && $('sk-ink-text') && document.activeElement !== $('sk-ink-text')) $('sk-ink-text').value = textMark.text || '';
    if ($('sk-ink-title') && textMark) $('sk-ink-title').textContent = textMark.kind === 'callout' ? 'Callout' : 'Text';
    for (const a of state.annotations || []) if (a.kind === 'photo') ensurePhoto(a.doc_id);
  }
  function showRibbon(tab) {
    ui.ribbon = tab === 'view' || tab === 'ink' ? tab : 'home';
    $('sk-toolbar').hidden = ui.ribbon !== 'home';
    $('sk-view').hidden = ui.ribbon !== 'view';
    if ($('sk-ink')) $('sk-ink').hidden = ui.ribbon !== 'ink';
    $('sk-tabbtn-home').setAttribute('aria-selected', String(ui.ribbon === 'home'));
    $('sk-tabbtn-view').setAttribute('aria-selected', String(ui.ribbon === 'view'));
    if ($('sk-tabbtn-ink')) $('sk-tabbtn-ink').setAttribute('aria-selected', String(ui.ribbon === 'ink'));
    render();
  }
  // A press on the sheet. In gallery mode a drag sizes the new room; in Select a drag on a square wall handle slides that wall and a drag on a room moves it.
  function onPressDrag({ pt, screen, shift, ctrl }) {
    if (ui.ribbon === 'ink' && ui.ink) return inkGesture(pt);
    if (state.tool === 'area' || ui.saving) return null;
    if (ui.mode === 'select' && ctrl) return null; // Ctrl is for picking rooms by tapping them
    if (ui.mode === 'select' && shift) {
      const start = pt;
      return {
        move: (e) => { ui.band = [start, e.pt]; if (canvas) canvas.redraw(); },
        end: () => { const b = ui.band; ui.band = null; if (b) setPicks(S.roomsInBox(state.markups, b[0], b[1])); },
      };
    }
    if (ui.mode === 'place' && ui.shape) {
      const start = snapPt(pt);
      return {
        move: (e) => { ui.preview = S.shapeOutline(ui.shape, start, snapPt(e.pt)); if (canvas) canvas.redraw(); },
        end: () => { const o = ui.preview; ui.preview = null; if (o) { const b = S.boxOf(o.vertices); placeShape([b.x0, b.y0], [b.x1, b.y1]); } },
      };
    }
    if (ui.mode !== 'select') return null;
    const onOpening = !ctrl && !shift ? S.openingAt(state.markups, pt, opReach()) : null;
    if (onOpening) {
      const roomId = onOpening.room.id; const base = onOpening.opening; const before = state.markups;
      const grab = S.alongWallFt(onOpening.room.vertices_pt, base.seg, pt) - (base.at_ft || 0);
      ui.picks = []; ui.block = null; ui.opening = base.id; ui.seg = base.seg;
      state = { ...state, selectedId: roomId };
      render();
      let pushed = false;
      return {
        move: (e) => {
          const m = byId(roomId);
          if (!m) return;
          if (!pushed) { M.pushHistory(history, before); pushed = true; }
          const next = S.slideOpening(m.vertices_pt, base, e.pt, { grab, step: ui.gridSnap ? 1 / 12 : 0 });
          commit({ ...state, dirty: true, markups: state.markups.map((x) => (x.id === roomId ? { ...x, attrs: { ...x.attrs, openings: M.openingsOf(x).map((r) => (r.id === base.id ? next : r)) } } : x)) });
        },
        end: () => render(),
      };
    }
    const onBlock = S.blockAt(state.markups, pt);
    if (onBlock) {
      const start = pt; const base = onBlock.block; const roomId = onBlock.room.id; const before = state.markups;
      let pushed = false;
      return {
        move: (e) => {
          if (!pushed) { M.pushHistory(history, before); pushed = true; ui.picks = []; ui.seg = null; ui.block = base.id; }
          let dx = e.pt[0] - start[0]; let dy = e.pt[1] - start[1];
          if (ui.gridSnap) { const g = M.snapToGrid([dx, dy]); dx = g[0]; dy = g[1]; }
          const next = S.moveBlock(base, dx, dy);
          commit({ ...state, dirty: true, selectedId: roomId, markups: state.markups.map((m) => (m.id === roomId ? { ...m, attrs: { ...m.attrs, blocks: m.attrs.blocks.map((b) => (b.id === base.id ? next : b)) } } : m)) });
        },
        end: () => render(),
      };
    }
    const cur = ui.picks.length > 1 ? null : selRoom();
    if (cur) {
      const mids = S.wallMidpoints(cur.vertices_pt).map((p) => canvas.pointToScreen(p));
      const k = mids.findIndex((p) => Math.hypot(p[0] - screen[0], p[1] - screen[1]) <= 9);
      if (k >= 0 && ui.edit === 'buildout') {
        const base = state.markups;
        let pushed = false;
        return {
          move: (e) => {
            const out = S.buildOut(cur, k, snapPt(e.pt));
            if (!pushed && out) { M.pushHistory(history, base); pushed = true; }
            if (!out) return;
            commit({ ...state, dirty: true, markups: state.markups.map((m) => (m.id === cur.id ? { ...m, ...out } : m)) });
          },
          end: () => render(),
        };
      }
      if (k >= 0) {
        const base = state.markups;
        let pushed = false;
        return {
          move: (e) => {
            const next = S.moveWall(cur.vertices_pt, k, snapPt(e.pt));
            if (!next) return;
            if (!pushed) { M.pushHistory(history, base); pushed = true; }
            ui.seg = k;
            commit({ ...state, dirty: true, markups: state.markups.map((m) => (m.id === cur.id ? { ...m, vertices_pt: next } : m)) });
          },
          end: () => render(),
        };
      }
    }
    const id = canvas.hitTest(screen);
    const hit = id ? byId(id) : null;
    if (!hit || !(holdsOpening(hit) || (!isExterior && M.isStair(hit)))) return null;
    const baseState = state;
    const carried = ui.picks.includes(id) ? ui.picks.filter((x) => byId(x)) : [id];
    if (!ui.picks.includes(id)) ui.picks = [];
    const ids = new Set(S.selectionIds(state.markups, carried));
    const moving = state.markups.filter((m) => ids.has(m.id)).flatMap((m) => m.vertices_pt);
    const others = state.markups.filter((m) => !ids.has(m.id) && m.type === 'area').flatMap((m) => m.vertices_pt);
    const start = pt;
    let pushed = false;
    return {
      move: (e) => {
        let dx = e.pt[0] - start[0]; let dy = e.pt[1] - start[1];
        if (ui.gridSnap) { const g = M.snapToGrid([dx, dy]); dx = g[0]; dy = g[1]; }
        const [sx, sy] = S.snapMove(moving, others, dx, dy, { wallFt: S.wallThicknessFt(hit.attrs) });
        if (!pushed) { M.pushHistory(history, baseState.markups); pushed = true; }
        ui.seg = null;
        commit({ ...S.moveGroup(baseState, carried, sx, sy), selectedId: id });
      },
      end: () => render(),
    };
  }

  function readSize(wId, dId) {
    const w = parseLengthText($(wId).value.trim());
    const d = parseLengthText($(dId).value.trim());
    if (!(w > 0) || !(d > 0)) return null;
    return { width_ft: w, depth_ft: d };
  }
  function faceAt(pt) {
    const shapes = wireShapes();
    for (let i = shapes.length - 1; i >= 0; i--) {
      const a = shapes[i].appearance && shapes[i].appearance.attrs;
      if (a && a.kind === 'roof_face' && RM.pointInPolygon(pt, shapes[i].vertices_pt)) return shapes[i];
    }
    return null;
  }
  async function sendRoof(action, fields, note) {
    if (!editable || ui.saving) return;
    const before = state.markups.slice();
    ui.saving = true; render();
    try {
      const r = await post(action, { revision: ui.revision, ...(planId ? { plan_id: planId } : {}), data: JSON.stringify(M.buildDocument(state)), ...fields });
      const res = r.result || {};
      ui.revision = Number(res.revision) || ui.revision;
      if (res.sketch?.id) planId = Number(res.sketch.id);
      const data = res.sketch && res.sketch.data;
      if (data) {
        M.pushHistory(history, before);
        const loaded = M.loadState(data);
        const keep = state.selectedId && loaded.markups.some((m) => m.id === state.selectedId) ? state.selectedId : (loaded.markups[loaded.markups.length - 1]?.id || null);
        state = { ...loaded, dirty: false, selectedId: keep };
        box = M.growBox(M.START_BOX, state.markups);
      }
      ui.saved = true;
      ui.chipSaved = res.sketch && res.sketch.revision ? `saved, revision ${res.sketch.revision}` : 'saved';
      ui.saving = false;
      ui.mode = 'select';
      ui.seg = null;
      if (isRoof) for (const a of res.areas || []) {
        const g = a.geometry || {};
        const next = { id: Number(a.id), name: a.name, measure_id: a.measure_id ? Number(a.measure_id) : null, from: g.quantities_from || (a.measure_id ? 'measure' : 'sketch'), has_sketch: !!g.sketch_totals, squares: a.quantities && a.quantities.Squares != null ? Number(a.quantities.Squares) : null };
        const at = roofAreas.findIndex((x) => x.id === next.id);
        if (at >= 0) roofAreas[at] = next; else roofAreas.push(next);
      }
      render();
      say(note);
    } catch (e) {
      ui.saving = false; render();
      if (e.status === 409 && /replace/i.test(e.message)) say(e.message, 'error');
      else if (e.status === 409) { say('This estimate changed. Reload it, then try again.', 'error'); showReload(); }
      else say(e.message, 'error');
    }
  }
  function placeCut(pt) {
    const host = faceAt(pt);
    if (!host) { say('Tap inside a roof face.', 'error'); return; }
    const c = M.clampPt(ui.gridSnap ? M.snapToGrid(pt) : pt);
    if (ui.mode === 'dormer') {
      const size = readSize('sk-dor-w', 'sk-dor-d');
      const pitchText = $('sk-dor-pitch').value.trim();
      const pitch = pitchText === '' ? NaN : Number(pitchText); // a blank pitch is not 0
      if (!size || !Number.isInteger(pitch) || pitch < 0 || pitch > 18) { say('Type a width, a depth and a whole pitch from 0 to 18.', 'error'); return; }
      sendRoof('roof-dormer', { face_id: host.id, x: c[0], y: c[1], ...size, pitch }, 'Gable dormer added.');
      return;
    }
    const size = readSize('sk-cut-w', 'sk-cut-d');
    if (!size) { say('Type a width and a depth first, like 4\' by 2\'.', 'error'); return; }
    const kind = ui.mode === 'triangle' ? 'triangle' : ui.mode;
    const word = kind === 'triangle' ? 'Triangle opening' : kind === 'opening' ? 'Opening' : 'Skylight';
    sendRoof('roof-hole', { face_id: host.id, hole_kind: kind, x: c[0], y: c[1], ...size }, `${word} cut from the face.`);
  }
  function roofTransform(how, degrees) {
    const m = sel();
    if (!m || !(M.isFace(m) || M.isHole(m))) { say('Select a roof face first.', 'error'); return; }
    const face_id = M.isHole(m) && m.attrs.parent ? m.attrs.parent : m.id;
    sendRoof('roof-transform', { face_id, how, ...(degrees == null ? {} : { degrees }) }, how === 'mirror' ? 'Mirrored.' : how === 'flip' ? 'Flipped.' : 'Rotated.');
  }

  function onTap({ pt, screen, snapped, ctrl }) {
    if (ui.ribbon === 'ink' && ui.ink) { inkTap(pt); return; }
    if (ui.copyFx) {
      const srcId = ui.copyFx; ui.copyFx = null;
      const hitId = canvas.hitTest(screen);
      const target = hitId ? byId(hitId) : null;
      if (!target || !M.isRoom(target) || target.id === srcId) { say('Copy cancelled: tap a different room to copy fixtures into.'); render(); return; }
      const src = byId(srcId);
      if (!src) { render(); return; }
      const res = FX.copyFixturesTo(src.attrs.blocks || [], target.vertices_pt, target.attrs.blocks || [], () => M.newId());
      if (res.placed.length) setBlocks(target.id, (list) => [...list, ...res.placed]);
      say(`${res.placed.length} fixture${res.placed.length === 1 ? '' : 's'} copied into ${target.attrs.name || 'the room'}${res.skipped ? `; ${res.skipped} did not fit or are not rail fixtures` : ''}.`);
      return;
    }
    if (ui.bpTaps && ui.bpTaps.length < 2) {
      ui.bpTaps = [...ui.bpTaps, pt];
      say(ui.bpTaps.length === 1 ? 'Tap the other end of the line.' : 'Now type the real length of that line and press Apply scale.');
      render();
      return;
    }
    if (ctrl && ui.mode === 'select' && !isRoof) {
      const id = canvas.hitTest(screen);
      const hit = id ? byId(id) : null;
      if (!hit || !holdsOpening(hit)) return;
      const now = picked();
      setPicks(now.includes(id) ? now.filter((x) => x !== id) : [...now, id]);
      return;
    }
    if (isRoof && ['skylight', 'opening', 'triangle', 'dormer'].includes(ui.mode)) { placeCut(pt); return; }
    if (ui.mode === 'wall' && !isRoof && !isExterior) { tapWall(pt); return; }
    if (ui.mode === 'place' && ui.shape) {
      const c = snapPt(pt);
      const w = S.DEFAULT_ROOM.w; const h = S.DEFAULT_ROOM.h;
      const a = M.clampPt([c[0] - w / 2, c[1] - h / 2]);
      placeShape(a, [a[0] + w, a[1] + h]);
      return;
    }
    if (state.tool === 'area') {
      act({ type: 'add-point', pt: M.clampPt(snapped || !ui.gridSnap ? pt : M.snapToGrid(pt)) });
      return;
    }
    if (ui.mode !== 'select') {
      const hit = canvas.hitTestSegment(screen, null);
      const m = hit ? byId(hit.id) : null;
      if (isRoof && ui.mode === 'corner') {
        if (!hit || !m || !M.isFace(m)) { say('Tap an edge of a roof face.'); return; }
        const p = M.clampPt(ui.gridSnap ? M.snapToGrid(hit.pt) : hit.pt);
        sendRoof('roof-corner', { face_id: m.id, seg: hit.index, x: p[0], y: p[1] }, 'Corner added.');
        return;
      }
      if (!hit || !m || !holdsOpening(m)) { say(isExterior ? 'Tap right on a wall.' : 'Tap right on a wall of a room.'); return; }
      state = { ...state, selectedId: m.id };
      if (ui.mode === 'corner') insertCorner(m.id, hit.index, hit.pt);
      else applyToWall(m.id, hit.index, ui.mode, M.alongWall(m, hit.index, hit.pt).dist);
      return;
    }
    if (!isRoof) {
      const onOpening = S.openingAt(state.markups, pt, opReach());
      if (onOpening) { ui.picks = []; ui.block = null; ui.partition = null; ui.opening = onOpening.opening.id; ui.seg = onOpening.opening.seg; act({ type: 'select-markup', id: onOpening.room.id }); return; }
      const onPart = S.partitionAt(state.markups, pt, opReach());
      if (onPart) { ui.picks = []; ui.block = null; ui.opening = null; ui.partition = onPart.partition.id; act({ type: 'select-markup', id: onPart.room.id }); return; }
    }
    ui.opening = null;
    ui.partition = null;
    const cur = sel();
    if (cur) {
      const hit = canvas.hitTestSegment(screen, cur.id);
      if (hit) { ui.seg = hit.index; render(); return; }
    }
    ui.picks = [];
    const onBlock = isRoof ? null : S.blockAt(state.markups, pt);
    ui.block = onBlock ? onBlock.block.id : null;
    const hitMarkupId = onBlock ? onBlock.room.id : canvas.hitTest(screen);
    act({ type: 'select-markup', id: hitMarkupId });
    if (document.getElementById('sketch')?.hasAttribute('data-apply-mode')) {
      const pickedMarkup = hitMarkupId ? byId(hitMarkupId) : null;
      const blockIndex = onBlock && pickedMarkup ? (pickedMarkup.attrs?.blocks || []).findIndex((b) => b.id === onBlock.block.id) : null;
      document.dispatchEvent(new CustomEvent('rh-sketch-select', {
        detail: {
          shapeId: pickedMarkup?.id || null,
          areaId: pickedMarkup?.attrs?.area_id ?? null,
          blockIndex: blockIndex != null && blockIndex >= 0 ? blockIndex : null,
          name: pickedMarkup?.attrs?.name || '',
        },
      }));
    }
  }
  function onDrag({ id, index, pt, done }) {
    if (ui.ribbon === 'ink') return;
    if (!editable || ui.saving) return;
    if (ui.edit === 'segment' || ui.edit === 'buildout') return; // these two modes move walls, not corners
    if (!ui.dragPushed) { M.pushHistory(history, state.markups); ui.dragPushed = true; }
    const m = byId(id);
    const p = ui.edit === 'vertex' && m ? M.clampPt(S.snapCornerAngle(m.vertices_pt, index, pt, ui.angleInc)) : M.clampPt(ui.gridSnap ? M.snapToGrid(pt) : pt);
      commit(M.settle(reduce(state, { type: 'move-point', id, index, pt: p }), { sketch: sketchKind }));
    if (done) ui.dragPushed = false;
  }

  // ---------- panels ----------
  function commitAttr(attrs) {
    const m = sel();
    if (m && editable) act({ type: 'set-attrs', id: m.id, attrs });
  }
  function lengthField(id, key, label) {
    const v = parseLengthText($(id).value);
    if (!(v >= 0) || !$(id).value.trim()) { say(`${label} must be a length like 8' or 9' 6".`, 'error'); render(); return; }
    commitAttr({ [key]: v });
  }
  function setWallLength(inputId = 'sk-wall-len') {
    const m = sel();
    if (!m || ui.seg == null || !editable) return;
    const ft = parseLengthText($(inputId).value);
    const p = M.lengthenWall(m, ui.seg, ft);
    if (!p) { say('Type a wall length like 12\' 6".', 'error'); return; }
    act({ type: 'move-point', id: m.id, index: (ui.seg + 1) % m.vertices_pt.length, pt: p });
    say(`${isRoof ? 'Edge' : 'Wall'} length set. The corner at its end moved, so the next ${isRoof ? 'edge' : 'wall'} changed too.`);
  }
  // ---------- roof: presets, edge tags, the source switch ----------
  function addPreset(kind) {
    if (!editable) { say('This estimate is locked or read-only.', 'error'); return; }
    const w = parseLengthText($('sk-pre-w').value);
    const l = parseLengthText($('sk-pre-l').value);
    if (!(w > 0 && l > 0 && w <= 200 && l <= 200)) { say('Type the span and the length like 30 ft and 40 ft (up to 200 ft each).', 'error'); return; }
    const pitch = Number($('sk-pre-pitch').value);
    if (!Number.isInteger(pitch) || pitch < 0 || pitch > 18) { say('Pitch is a whole number from 0 to 18 (rise per 12).', 'error'); return; }
    if (state.drawing) act({ type: 'select-tool', tool: 'select' });
    ui.mode = 'select'; ui.seg = null;
    const word = kind[0].toUpperCase() + kind.slice(1);
    const [x0, y0] = M.presetOrigin(state.markups);
    const rows = RM.roofPreset(kind, { width_ft: w, length_ft: l, pitch, x0, y0, name: M.nextShapeName(state.markups, word), idgen: M.newId });
    if (!rows.length) { say('Could not build that shape from those sizes.', 'error'); return; }
    applyState((st) => M.withShapes(reduce(st, { type: 'select-tool', tool: 'select' }), rows));
    say(`${word} added: ${rows.length} face${rows.length === 1 ? '' : 's'}, edges tagged. Drag a corner or change the pitch of a face to adjust.`);
  }
  function autoTag() {
    if (!applyState((st) => M.autoTagState(st))) say('No edge changed. Edges you set by hand stay; mark one eave or ridge on a free-drawn face and press again.');
    else say('Edges tagged from the way the faces slope. Edges set by hand were kept.');
  }
  function setEdgeTag(tag) {
    const m = sel();
    if (!m || ui.seg == null || !editable || !(M.isFace(m) || M.isHole(m))) return;
    act(M.manualTag(m, ui.seg, tag), { retag: true });
  }
  function releaseEdge() {
    const m = sel();
    if (!m || ui.seg == null || !editable) return;
    act(M.releaseTag(m, ui.seg), { retag: true });
  }
  const areaOf = (m) => (m && m.attrs.area_id != null ? roofAreas.find((a) => a.id === Number(m.attrs.area_id)) || null : null);
  async function setSource(to) {
    const m = sel();
    const area = areaOf(m);
    if (!area || !editable || ui.saving || area.from === to) return;
    if (to === 'sketch' && state.dirty) { say('Save the sketch first so its numbers are current, then switch.', 'error'); return; }
    if (to === 'sketch' && !area.has_sketch) { say('This face has no saved sketch numbers yet. Save the roof sketch first.', 'error'); return; }
    ui.saving = true; render();
    try {
      const r = await post('area-quantities-from', { revision: ui.revision, area_id: area.id, quantities_from: to });
      const res = r.result || {};
      ui.revision = Number(res.revision) || ui.revision;
      area.from = to;
      if (res.area && res.area.quantities && res.area.quantities.Squares != null) area.squares = Number(res.area.quantities.Squares);
      ui.saving = false; render();
      say(to === 'sketch' ? 'This roof area now takes its numbers from the sketch.' : `This roof area now takes its numbers from measure #${area.measure_id}.`);
    } catch (e) {
      ui.saving = false; render();
      if (e.status === 409 && /changed/i.test(e.message)) { say('This estimate changed in another tab or by someone else. Reload it, then switch again.', 'error'); showReload(); }
      else say(`Could not switch: ${e.message}`, 'error');
    }
  }
  function placeNext() {
    const m = state.drawing ? byId(state.drawing) : null;
    if (!m) { say('Tap a first corner, then type the next wall.'); return; }
    const ft = parseLengthText($('sk-next-len').value);
    const p = M.nextCorner(m, ft, $('sk-next-turn').value);
    if (!p) { say('Type a wall length like 12\' 6".', 'error'); return; }
    act({ type: 'add-point', pt: M.clampPt(p) });
    $('sk-next-len').value = '';
  }

  // ---------- render ----------
  function setIfIdle(input, value) { if (document.activeElement !== input && input.value !== String(value)) input.value = String(value); }
  function renderMsg() {
    const n = $('sk-msg');
    n.textContent = ui.msg || state.message || (state.dirty ? 'Unsaved changes.' : '');
    n.dataset.kind = ui.msg ? ui.kind : '';
  }
  function renderToolbar() {
    const active = state.tool === 'area' ? (ui.parentId ? 'subroom' : isRoof ? (ui.mode === 'hole' ? 'hole' : 'face') : 'room') : ui.mode;
    for (const b of document.querySelectorAll('[data-sk-mode]')) {
      b.setAttribute('aria-pressed', String(b.dataset.skMode === active));
      if (b.dataset.skMode !== 'select') b.disabled = !editable;
    }
    $('sk-undo').disabled = !editable || (ui.ribbon === 'ink' ? !M.canUndo(inkHist) : !(state.drawing || M.canUndo(history)));
    $('sk-redo').disabled = !editable || (ui.ribbon === 'ink' ? !M.canRedo(inkHist) : !M.canRedo(history));
    $('sk-delete').disabled = !editable || !state.selectedId;
    { const dm = sel(); $('sk-delete').textContent = dm && M.isWall(dm) ? 'Delete wall' : ui.opening ? 'Remove opening' : ui.partition ? 'Delete wall' : ui.block ? 'Remove fixture' : 'Delete'; }
    for (const b of document.querySelectorAll('[data-sk-shape]')) { b.setAttribute('aria-pressed', String(ui.shape === b.dataset.skShape)); b.disabled = !editable; }
    for (const b of document.querySelectorAll('[data-sk-edit]')) { b.setAttribute('aria-pressed', String(ui.edit === b.dataset.skEdit)); b.disabled = !editable; }
    const roomOn = editable && !!(sel() && M.isRoom(sel()));
    const stairOn = editable && !!(sel() && M.isStair(sel()));
    for (const id of ['sk-cut', 'sk-copy', 'sk-rename-btn', 'sk-mirror', 'sk-flip', 'sk-rotate', 'sk-rotate-left']) if ($(id)) $(id).disabled = !roomOn;
    const roofOn = editable && !!(sel() && (M.isFace(sel()) || M.isHole(sel())));
    for (const id of ['sk-roof-mirror', 'sk-roof-flip', 'sk-roof-rotate', 'sk-roof-rotate-left']) if ($(id)) $(id).disabled = !roofOn;
    if ($('sk-from-meas')) $('sk-from-meas').textContent = ui.armed === 'measure' ? 'Replace the roof plan' : 'Roof plan from this measure';
    for (const b of document.querySelectorAll('[data-sk-stair]')) { b.disabled = !editable; b.setAttribute('aria-pressed', String(stairOn && sel().attrs.stair_type === b.dataset.skStair)); }
    if ($('sk-group')) { const many = picked().length > 1; $('sk-group').disabled = !editable || !many; $('sk-join').disabled = !editable || !many; if ($('sk-merge')) $('sk-merge').disabled = !editable || picked().length !== 2; $('sk-ungroup').disabled = !editable || !picked().some((id) => byId(id)?.attrs?.group_id); }
    if ($('sk-paste')) $('sk-paste').disabled = !editable || !ui.clip;
    if ($('sk-add-block')) $('sk-add-block').disabled = !roomOn;
    if ($('sk-chip')) $('sk-chip').textContent = state.dirty ? (ui.saved ? 'unsaved changes' : 'not saved yet') : (ui.saved ? ui.chipSaved : 'not saved yet');
    for (const [id, on] of [['sk-show-dims', ui.showDims], ['sk-show-ext', ui.showExt], ['sk-show-arrows', ui.showArrows], ['sk-super', ui.showSuper], ['sk-show-names', ui.showNames], ['sk-show-area', ui.showArea], ['sk-show-dir', ui.showDir], ['sk-show-grid', ui.showGrid]]) if ($(id)) $(id).setAttribute('aria-pressed', String(on));
    if ($('sk-compass')) $('sk-compass').hidden = !ui.showDir;
    $('sk-finish').disabled = !editable || !state.drawing;
    $('sk-units').textContent = state.units === 'ftin' ? 'ft-in' : 'ft';
    $('sk-ortho').setAttribute('aria-pressed', String(state.snap.ortho));
    $('sk-grid').setAttribute('aria-pressed', String(ui.gridSnap));
    $('sk-save').disabled = !editable || ui.saving || !state.dirty;
    $('sk-save').textContent = ui.saving ? 'Saving...' : state.dirty ? 'Save' : 'Saved';
    if ($('sk-from-plans')) {
      $('sk-from-plans').disabled = !editable || ui.saving;
      $('sk-from-plans').textContent = ui.armed === 'ext-replace' ? 'Click again to replace the walls' : 'From floor and roof';
    }
    const del = $('sk-del-sketch');
    del.disabled = !editable || ui.saving || !ui.saved;
    del.textContent = ui.armed === 'delete' ? 'Click again to delete this plan' : 'Delete plan';
    if ($('sk-plan-add')) $('sk-plan-add').disabled = !editable || ui.saving;
    if ($('sk-plan-rename')) $('sk-plan-rename').disabled = !editable || ui.saving || !planId;
    if ($('sk-shape-save')) $('sk-shape-save').disabled = !editable || ui.saving;
    if ($('sk-shape-use')) $('sk-shape-use').disabled = !editable;
    if ($('sk-shape-more-del')) { const picked = $('sk-shape-more')?.value || ''; $('sk-shape-more-del').disabled = !editable || ui.saving; $('sk-shape-more-del').textContent = picked && ui.armedShape === picked ? 'Click again to remove' : 'Delete'; }
    for (const b of document.querySelectorAll('[data-sk-place]')) b.disabled = !editable;
    for (const b of document.querySelectorAll('[data-sk-shape-del]')) { b.disabled = !editable || ui.saving; b.textContent = String(ui.armedShape) === String(b.dataset.skShapeDel) ? 'Click again to remove' : 'Delete'; }
    $('sk-next').hidden = !state.drawing;
  }
  function renderShapePanel() {
    const m = sel();
    const room = m && M.isRoom(m);
    $('sk-shape').hidden = !room;
    if (!room) return;
    setIfIdle($('sk-name'), m.attrs.name || '');
    setIfIdle($('sk-ceil'), M.lengthInputText(m.attrs.ceiling_ft ?? 8));
    setIfIdle($('sk-ctype'), m.attrs.ceiling_type || 'flat');
    setIfIdle($('sk-carea'), m.attrs.ceiling_area_sf ?? '');
    setIfIdle($('sk-wallin'), m.attrs.wall_in ?? 0);
    setIfIdle($('sk-base'), `${m.attrs.base_in ?? S.planValue(state.props, 'base_in')}"`);
    $('sk-base').disabled = !editable;
    $('sk-carea-row').hidden = (m.attrs.ceiling_type || 'flat') === 'flat';
    for (const id of ['sk-name', 'sk-ceil', 'sk-ctype', 'sk-carea', 'sk-wallin']) $(id).disabled = !editable;
    const parent = m.attrs.subroom_of ? byId(m.attrs.subroom_of) : null;
    $('sk-parent').textContent = parent ? `Subroom of ${parent.attrs.name || 'a room'}` : '';
    { const q = M.shapeQuantities(m, state.props); const st = $('sk-room-stats'); if (st && q) st.textContent = `Floor ${Math.round(q.Floor)} SF · Perimeter ${Math.round(q.PerimeterFloor)} LF · Walls ${Math.round(q.Walls)} SF`; }
  }
  function renderWallPanel() {
    const m = sel();
    const ok = m && M.isRoom(m) && ui.seg != null && ui.seg < m.vertices_pt.length;
    $('sk-wall').hidden = !ok;
    if (!ok) return;
    const len = M.wallLengths(m)[ui.seg];
    $('sk-wall-title').textContent = `Wall ${ui.seg + 1} of ${m.vertices_pt.length}: ${lengthText(len, state.units)}`;
    setIfIdle($('sk-wall-len'), M.lengthInputText(len));
    setIfIdle($('sk-wbase'), `${S.wallBaseIn(m.attrs, ui.seg, state.props)}"`);
    $('sk-wbase').disabled = !editable;
    $('sk-wall-len').disabled = !editable;
    $('sk-missing-state').textContent = m.seg_tags[ui.seg] === M.MISSING_TAG ? 'This wall is marked missing.' : '';
    const rw = $('sk-wall-remove'); if (rw) { rw.textContent = m.seg_tags[ui.seg] === M.MISSING_TAG ? 'Restore this wall' : 'Remove this wall'; rw.disabled = !editable; }
    const ob = $('sk-wall-opening'); if (ob) { ob.hidden = false; ob.disabled = !editable || m.seg_tags[ui.seg] === M.MISSING_TAG; }
    const list = $('sk-openings');
    list.replaceChildren();
    const rows = M.openingsOnWall(m, ui.seg);
    if (!rows.length) list.append(el('li', { class: 'muted' }, 'No door, window or opening on this wall.'));
    for (const o of rows) {
      const li = el('li', {}, `${M.OPENING_WORD[o.kind]} ${M.lengthInputText(o.w_ft)} x ${M.lengthInputText(o.h_ft)}${o.at_ft ? `, ${M.lengthInputText(o.at_ft)} from the corner` : ''}${o.count > 1 ? `, x${o.count}` : ''} `);
      const b = el('button', { type: 'button', class: 'sk-btn', 'data-remove-opening': o.id }, 'Remove');
      b.disabled = !editable;
      li.append(b);
      list.append(li);
    }
  }
  // ---------- roof panels and rail ----------
  const faceOf = (m) => (m && M.isFace(m) ? m : null);
  function renderRoofProps() {
    const box = $('sk-roof-props');
    if (!box) return;
    box.hidden = !ui.roofProps;
    if ($('sk-roof-props-btn')) $('sk-roof-props-btn').setAttribute('aria-pressed', String(!!ui.roofProps));
    const p = state.props || {};
    setIfIdle($('sk-roof-name'), p.name || '');
    setIfIdle($('sk-roof-pitch'), p.pitch ?? '');
    setIfIdle($('sk-soffit'), p.soffit_width_ft ?? '');
    setIfIdle($('sk-fascia'), p.fascia_height_ft ?? '');
    for (const id of ['sk-roof-name', 'sk-roof-pitch', 'sk-soffit', 'sk-fascia', 'sk-roof-props-save']) $(id).disabled = !editable;
  }
  function renderFacePanel() {
    const m = faceOf(sel());
    $('sk-face').hidden = !m;
    if (!m) return;
    setIfIdle($('sk-fname'), m.attrs.name || '');
    setIfIdle($('sk-pitch'), m.attrs.pitch ?? RM.DEFAULT_PITCH);
    for (const id of ['sk-fname', 'sk-pitch', 'sk-autotag']) $(id).disabled = !editable;
    const area = areaOf(m);
    const box = $('sk-source');
    box.hidden = !(area && area.measure_id);
    if (box.hidden) return;
    const meas = (data.measures || []).find((x) => x.id === area.measure_id);
    const msq = meas && meas.area_sqft != null ? Math.round(meas.area_sqft) / 100 : null;
    const rep = RM.faceReport(wireShapes(), m.id);
    $('sk-source-text').textContent = `Measure #${area.measure_id}${meas && meas.area_sqft != null ? `: ${Number(meas.area_sqft).toLocaleString('en-US')} SF (${msq} SQ)` : ''}. This face drawn: ${rep ? rep.squares : 0} SQ. The estimate uses ${area.from === 'sketch' ? 'the sketch' : `measure #${area.measure_id}`} for this area.`;
    const bm = $('sk-src-measure'); const bs = $('sk-src-sketch');
    bm.textContent = `Measure #${area.measure_id} numbers`;
    bm.setAttribute('aria-pressed', String(area.from === 'measure'));
    bs.setAttribute('aria-pressed', String(area.from === 'sketch'));
    bm.disabled = bs.disabled = !editable || ui.saving;
  }
  function renderHolePanel() {
    const m = sel();
    const hole = m && M.isHole(m);
    $('sk-hole').hidden = !hole;
    if (!hole) return;
    setIfIdle($('sk-hname'), m.attrs.name || '');
    $('sk-hname').disabled = !editable;
    const kind = m.attrs.hole_kind;
    $('sk-hole').querySelector('h3').textContent = kind === 'skylight' ? 'Skylight' : kind === 'opening' ? 'Opening' : kind === 'triangle' ? 'Triangle opening' : kind === 'dormer' ? 'Dormer opening' : 'Hole';
    const parent = byId(m.attrs.parent);
    $('sk-hole-parent').textContent = parent ? `Cut from ${parent.attrs.name || 'a face'}; its area comes off that face.` : 'Not on a face yet.';
  }
  function renderEdgePanel() {
    const m = sel();
    const ok = m && (M.isFace(m) || M.isHole(m)) && ui.seg != null && ui.seg < m.vertices_pt.length;
    $('sk-edge').hidden = !ok;
    if (!ok) return;
    const len = M.wallLengths(m)[ui.seg];
    $('sk-edge-title').textContent = `Edge ${ui.seg + 1} of ${m.vertices_pt.length}: ${lengthText(len, state.units)}`;
    setIfIdle($('sk-edge-len'), M.lengthInputText(len));
    setIfIdle($('sk-edge-tag'), m.seg_tags[ui.seg] || '');
    const locked = Array.isArray(m.attrs.tag_locked) && m.attrs.tag_locked.includes(ui.seg);
    $('sk-edge-state').textContent = locked ? 'Tag set by hand; auto-tag leaves it alone.' : m.seg_tags[ui.seg] ? 'Tag set by auto-tag.' : 'Not tagged. An untagged edge counts for no length.';
    for (const id of ['sk-edge-len', 'sk-edge-tag']) $(id).disabled = !editable;
    $('sk-edge-auto').disabled = !editable || !locked;
  }
  const num = (v) => Number(v).toLocaleString('en-US');
  const row = (key, label, text, extra = {}) => el('tr', { 'data-qty': key, ...extra }, el('td', {}, label), el('td', {}, text));
  function renderRoofRail() {
    const shapes = wireShapes();
    const m = sel();
    const faceId = m ? (M.isFace(m) ? m.id : M.isHole(m) ? m.attrs.parent : null) : null;
    const rep = faceId ? RM.faceReport(shapes, faceId) : null;
    $('sk-qty-title').textContent = rep ? `Quantities: ${rep.name || 'Face'}` : 'Quantities';
    const body = $('sk-qty-body'); body.replaceChildren();
    const edges = $('sk-edges-body'); edges.replaceChildren();
    if (!rep) {
      body.append(el('tr', {}, el('td', { colspan: '2', class: 'muted' }, 'Select a roof face to see its numbers.')));
      edges.append(el('tr', {}, el('td', { colspan: '2', class: 'muted' }, 'No face selected.')));
    } else {
      body.append(row('plan_sf', 'Plan area', `${num(rep.plan_sf)} SF`), row('sloped_sf', 'Roof area (sloped)', `${num(rep.sloped_sf)} SF`), row('squares', 'Squares', `${num(rep.squares)} SQ`), row('pitch', 'Pitch', `${rep.pitch}/12 (factor ${rep.slope_factor})`));
      if (rep.holes) body.append(row('holes', 'Holes cut', String(rep.holes)));
      const mine = shapes.filter((s) => s.appearance?.attrs?.kind === 'hole' && s.appearance.attrs.parent === faceId);
      const counted = { skylight: 0, opening: 0, triangle: 0, dormer: 0 };
      for (const s of mine) if (counted[s.appearance.attrs.hole_kind] != null) counted[s.appearance.attrs.hole_kind] += 1;
      for (const [key, label] of [['skylight', 'Skylights'], ['opening', 'Openings'], ['triangle', 'Triangle openings'], ['dormer', 'Dormer openings']]) if (counted[key]) body.append(row(key, label, String(counted[key])));
      for (const e of rep.edges) {
        const sloped = e.tag && e.ft !== e.plan_ft;
        edges.append(row(`edge-${e.seg}`, `Edge ${e.seg + 1}: ${e.tag || 'no tag'}`, `${lengthText(e.ft, state.units)}${sloped ? ` (plan ${lengthText(e.plan_ft, state.units)})` : ''}`, e.seg === ui.seg ? { 'aria-current': 'true' } : {}));
      }
    }
    const t = RM.roofTotals(shapes).totals;
    const all = $('sk-roof-body'); all.replaceChildren();
    if (!t.facets) all.append(el('tr', {}, el('td', { colspan: '2', class: 'muted' }, 'Draw a face or add a gable, hip or shed.')));
    else {
      all.append(row('total_sf', 'Roof area', `${num(t.area_sqft)} SF`), row('total_sq', 'Squares', `${num(t.squares)} SQ`));
      for (const [key, label] of [['eave_ft', 'Eaves'], ['rake_ft', 'Rakes'], ['ridge_ft', 'Ridge'], ['hip_ft', 'Hips'], ['valley_ft', 'Valleys'], ['step_ft', 'Step flashing'], ['wall_ft', 'Wall flashing']]) if (t[key]) all.append(row(key, label, lengthText(t[key], state.units)));
      all.append(row('facets', 'Faces', `${t.facets}${t.predominant_pitch ? `, mostly ${t.predominant_pitch}` : ''}`));
      const q = roofPlanQuantities(shapes, state.props || {});
      const soffit = state.props && state.props.soffit_width_ft != null ? `${num(q.Soffits)} SF` : 'set a soffit width';
      const fascia = state.props && state.props.fascia_height_ft != null ? `${num(q.Fascia)} ft` : 'set a fascia height';
      const use = (key, label, text, qty) => {
        const b = el('button', { type: 'button', class: 'sk-btn', 'data-use-qty': String(qty) }, 'Use this');
        b.disabled = !(Number(qty) > 0);
        all.append(el('tr', { 'data-qty': key }, el('td', {}, label), el('td', {}, `${text} `, b)));
      };
      use('Soffits', 'Soffit', soffit, q.Soffits);
      use('Fascia', 'Fascia', fascia, q.Fascia);
    }
    const waste = $('sk-waste-body'); waste.replaceChildren();
    if (!t.facets) waste.append(el('tr', {}, el('td', { colspan: '2', class: 'muted' }, 'Appears once a face is drawn.')));
    for (const w of t.facets ? t.waste : []) {
      const b = el('button', { type: 'button', class: 'sk-btn', 'data-waste-sq': String(w.squares) }, `Use ${w.squares} SQ`);
      waste.append(el('tr', { 'data-waste': String(w.pct), ...(w.recommended ? { 'data-recommended': 'true' } : {}) }, el('td', {}, `${w.pct} %${w.recommended ? ' (recommended)' : ''}: ${num(w.area_sqft)} SF, ${num(w.squares)} SQ`), el('td', {}, b)));
    }
  }
  function renderExterior() {
    const m = sel();
    const wall = m && M.isWall(m);
    const shape = $('sk-shape');
    if (shape) {
      shape.hidden = !wall;
      if (wall) { setIfIdle($('sk-name'), m.attrs.name || ''); $('sk-name').disabled = !editable; }
    }
    const card = $('sk-wall');
    const ok = wall && ui.seg != null && ui.seg < m.vertices_pt.length;
    if (card) {
      card.hidden = !ok;
      if (ok) {
        if ($('sk-wall-remove')) $('sk-wall-remove').hidden = true;
        if ($('sk-wall-opening')) $('sk-wall-opening').hidden = true;
        const len = M.wallLengths(m)[ui.seg];
        $('sk-wall-title').textContent = `Wall ${ui.seg + 1} of ${m.vertices_pt.length}: ${lengthText(len, state.units)}`;
        setIfIdle($('sk-wall-len'), M.lengthInputText(len));
        $('sk-wall-len').disabled = !editable;
        const list = $('sk-openings');
        list.replaceChildren();
        const rows = M.openingsOnWall(m, ui.seg);
        if (!rows.length) list.append(el('li', { class: 'muted' }, 'No door, window or opening on this wall.'));
        for (const o of rows) {
          const li = el('li', {}, `${M.OPENING_WORD[o.kind]} ${M.lengthInputText(o.w_ft)} x ${M.lengthInputText(o.h_ft)}${Number.isFinite(o.at_ft) ? `, ${M.lengthInputText(o.at_ft)} from the corner` : ''}${o.count > 1 ? `, x${o.count}` : ''} `);
          const b = el('button', { type: 'button', class: 'sk-btn', 'data-remove-opening': o.id }, 'Remove');
          b.disabled = !editable;
          li.append(b);
          list.append(li);
        }
      }
    }
    renderExteriorRail();
  }
  function renderExteriorRail() {
    const walls = state.markups.filter((w) => M.isWall(w) && w.id !== state.drawing);
    const m = sel();
    const wall = m && M.isWall(m) ? m : null;
    const first = walls[0];
    $('sk-qty-title').textContent = wall ? `Quantities: ${wall.attrs.name || 'Wall'}` : 'Quantities';
    const body = $('sk-qty-body');
    body.replaceChildren();
    if (!wall) body.append(el('tr', {}, el('td', { colspan: '2', class: 'muted' }, 'Select a wall to see its numbers.')));
    else {
      const q = exteriorQuantities(RM.exteriorGeometry(M.wireOf(wall), state.props, { footprint: !!(first && wall.id === first.id) }));
      for (const [key, label, unit] of [['Exterior', 'Exterior walls', 'SF'], ['ExteriorSubs', 'Exterior walls (net)', 'SF'], ['Footprint', 'Footprint', 'SF'], ['BuildingPerimeter', 'Building perimeter', 'ft']]) {
        const v = Number(q[key] || 0);
        const text = unit === 'ft' ? lengthText(v, state.units) : `${v.toLocaleString('en-US')} ${unit}`;
        body.append(el('tr', { 'data-qty': key }, el('td', {}, label), el('td', {}, text)));
      }
    }
    let sf = 0;
    for (const w of walls) sf += exteriorQuantities(RM.exteriorGeometry(M.wireOf(w), state.props, { footprint: false })).Exterior;
    $('sk-total').textContent = `${sf.toLocaleString('en-US')} SF`;
    $('sk-total-rooms').textContent = `${walls.length} wall${walls.length === 1 ? '' : 's'}`;
    const suggest = Number(state.props && state.props.footprint_suggest_sf);
    if ($('sk-foot-note')) $('sk-foot-note').textContent = suggest > 0 ? `Inside floor area ${suggest.toLocaleString('en-US')} SF.` : '';
    if ($('sk-use-foot')) $('sk-use-foot').hidden = !(suggest > 0);
  }
  const QTY_ROWS = [['Walls', 'Walls', 'sf'], ['WallsSubs', 'Walls minus openings', 'sf'], ['WallsSubsCasBsbd', 'Walls minus openings, casing and base', 'sf'], ['Floor', 'Floor', 'sf'], ['FloorSubs', 'Floor minus blocks', 'sf'], ['Ceiling', 'Ceiling', 'sf'], ['CeilingSubs', 'Ceiling minus blocks', 'sf'], ['PerimeterFloor', 'Perimeter (floor)', 'ft'], ['PerimeterCeiling', 'Perimeter (ceiling)', 'ft'], ['Doors', 'Doors', 'sf'], ['Windows', 'Windows', 'sf'], ['Openings', 'Openings', 'sf'], ['MissingWalls', 'Missing walls', 'sf'], ['Partitions', 'Partition walls', 'sf'], ['Volume', 'Volume', 'cf'], ['InsideCorners', 'Inside corners', 'n'], ['OutsideCorners', 'Outside corners', 'n'], ['Fixtures', 'Fixtures', 'n']];
  function blankQty(v) { return v === undefined || v === null || v === ''; }
  function renderStairPanel() {
    const box = $('sk-stair');
    if (!box) return;
    const m = sel();
    const on = !!(m && M.isStair(m));
    box.hidden = !on;
    if (!on) return;
    $('sk-stair-title').textContent = m.attrs.name || STAIR_TYPE_LABELS[m.attrs.stair_type] || 'Stairway';
    setIfIdle($('sk-stair-type'), m.attrs.stair_type || 'stairway');
    setIfIdle($('sk-stair-risers'), blankQty(m.attrs.risers) ? '' : String(m.attrs.risers));
    setIfIdle($('sk-stair-rise'), blankQty(m.attrs.rise_ft) ? '' : M.lengthInputText(m.attrs.rise_ft));
    setIfIdle($('sk-stair-run'), blankQty(m.attrs.run_ft) ? '' : M.lengthInputText(m.attrs.run_ft));
    setIfIdle($('sk-stair-overhang'), blankQty(m.attrs.overhang_ft) ? '' : M.lengthInputText(m.attrs.overhang_ft));
    setIfIdle($('sk-stair-ceil'), m.attrs.ceiling_type || '');
    setIfIdle($('sk-stair-base'), blankQty(m.attrs.base_in) ? '' : `${m.attrs.base_in}"`);
    setIfIdle($('sk-stair-surface'), blankQty(m.attrs.floor_surface_sf) ? '' : String(m.attrs.floor_surface_sf));
    setIfIdle($('sk-stair-perim'), blankQty(m.attrs.floor_perimeter_ft) ? '' : String(m.attrs.floor_perimeter_ft));
    for (const id of ['sk-stair-type', 'sk-stair-risers', 'sk-stair-rise', 'sk-stair-run', 'sk-stair-overhang', 'sk-stair-ceil', 'sk-stair-base', 'sk-stair-surface', 'sk-stair-perim']) $(id).disabled = !editable;
    const sug = stairSuggestedQuantities({ ...m.attrs, polygon: m.vertices_pt });
    if ($('sk-stair-suggest')) {
      $('sk-stair-suggest').hidden = !sug;
      $('sk-stair-suggest').textContent = sug ? `Suggested from dimensions (${sug.width_ft} ft wide): ${sug.suggested_floor_surface_sf} SF area · ${sug.suggested_floor_perimeter_ft} LF edge.` : '';
    }
    if ($('sk-stair-use-suggest')) {
      $('sk-stair-use-suggest').hidden = !(sug && editable);
      $('sk-stair-use-suggest').disabled = !editable;
    }
  }
  function renderRail() {
    const m = sel();
    if (m && M.isStair(m)) {
      $('sk-qty-title').textContent = `Quantities: ${m.attrs.name || 'Stairway'}`;
      const body = $('sk-qty-body');
      body.replaceChildren();
      const rows = [['FloorSurfaceStairs', 'Stair floor area', m.attrs.floor_surface_sf, 'SF'], ['FloorPerimeterStairs', 'Stair edge length', m.attrs.floor_perimeter_ft, 'LF']];
      for (const [key, label, raw, unit] of rows) body.append(el('tr', { 'data-qty': key }, el('td', {}, label), el('td', {}, blankQty(raw) ? '' : `${raw} ${unit}`)));
      const t = M.floorTotal(state);
      $('sk-total').textContent = `${t.floor_sf.toLocaleString('en-US')} SF`;
      $('sk-total-rooms').textContent = `${t.rooms} room${t.rooms === 1 ? '' : 's'}`;
      return;
    }
    const q = m && M.isRoom(m) ? M.shapeQuantities(m, state.props) : null;
    $('sk-qty-title').textContent = q ? `Quantities: ${m.attrs.name || 'Room'}` : 'Quantities';
    const body = $('sk-qty-body');
    body.replaceChildren();
    if (!q) body.append(el('tr', {}, el('td', { colspan: '2', class: 'muted' }, 'Select a room to see its numbers.')));
    else {
      for (const [key, label, unit] of QTY_ROWS) {
        const v = q[key];
        const text = unit === 'ft' ? lengthText(v, state.units) : unit === 'n' ? String(v) : `${v.toLocaleString('en-US')} ${unit === 'cf' ? 'CF' : 'SF'}`;
        body.append(el('tr', { 'data-qty': key }, el('td', {}, label), el('td', {}, text)));
      }
    }
    const t = M.floorTotal(state);
    $('sk-total').textContent = `${t.floor_sf.toLocaleString('en-US')} SF`;
    $('sk-total-rooms').textContent = `${t.rooms} room${t.rooms === 1 ? '' : 's'}`;
  }
  function render() {
    renderToolbar();
    renderBlueprint();
    if (isRoof) { renderFacePanel(); renderHolePanel(); renderEdgePanel(); renderRoofProps(); renderRoofRail(); }
    else if (isExterior) renderExterior();
    else { renderPlanPanel(); renderShapePanel(); renderStairPanel(); renderOpeningPanel(); renderBlockPanel(); renderPartitionPanel(); renderWallPanel(); renderRail(); renderDrafts(); renderAssemblyCount(); }
    renderInk();
    renderMsg();
    if (canvas) canvas.redraw();
  }

  // ---------- canvas overlay: names, openings, selected wall ----------
  function decorate(ctx, px) {
    const bp = state.props?.blueprint;
    if (bp && blueprintImage(bp)) {
      ctx.save();
      ctx.globalAlpha = 0.6;
      ctx.drawImage(blueprintImage(bp), bp.x_ft, bp.y_ft, bp.w_ft, bp.h_ft);
      ctx.restore();
    }
    if (ui.showSuper && otherShapes.length) {
      const t0 = ctx.getTransform();
      const dpr0 = globalThis.devicePixelRatio || 1;
      ctx.save();
      ctx.setTransform(dpr0, 0, 0, dpr0, 0, 0);
      drawSuperimposed(ctx, otherShapes, (p) => [(t0.a * p[0] + t0.e) / dpr0, (t0.d * p[1] + t0.f) / dpr0]);
      ctx.restore();
    }
    if (!isRoof) return; // floor plan rooms are painted by drawRoom on top of the sheet
    const t = ctx.getTransform();
    const dpr = globalThis.devicePixelRatio || 1;
    const at = (p) => [t.a * p[0] + t.e, t.d * p[1] + t.f];
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.lineCap = 'butt';
    const ink = cssVar('--ink', 'rgb(16,24,40)');
    for (const m of state.markups) {
      if (m.type !== 'area' || m.vertices_pt.length < 3 || m.id === state.drawing) continue;
      const n = m.vertices_pt.length;
      const wall = (seg) => [at(m.vertices_pt[seg]), at(m.vertices_pt[(seg + 1) % n])];
      if (m.id === state.selectedId && ui.seg != null && ui.seg < n) {
        const [a, b] = wall(ui.seg);
        ctx.strokeStyle = SEL_COLOR; ctx.lineWidth = 9 * dpr; ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      }
      m.seg_tags.forEach((tag, i) => {
        if (tag !== M.MISSING_TAG || i >= n) return;
        const [a, b] = wall(i);
        ctx.strokeStyle = MISSING_COLOR; ctx.lineWidth = 5 * dpr; ctx.setLineDash([8 * dpr, 6 * dpr]);
        ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); ctx.setLineDash([]);
      });
      for (const o of M.openingsOf(m)) {
        if (!(o.seg >= 0 && o.seg < n)) continue;
        const a0 = m.vertices_pt[o.seg]; const b0 = m.vertices_pt[(o.seg + 1) % n];
        const len = Math.hypot(b0[0] - a0[0], b0[1] - a0[1]);
        if (!len) continue;
        const u = [(b0[0] - a0[0]) / len, (b0[1] - a0[1]) / len];
        const from = Number.isFinite(o.at_ft) ? o.at_ft : (len - o.w_ft) / 2;
        const p = at([a0[0] + u[0] * from, a0[1] + u[1] * from]);
        const q = at([a0[0] + u[0] * Math.min(len, from + o.w_ft), a0[1] + u[1] * Math.min(len, from + o.w_ft)]);
        ctx.strokeStyle = OPEN_COLOR[o.kind] || OPEN_COLOR.opening; ctx.lineWidth = 6 * dpr;
        ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke();
      }
      if (M.isRoom(m) || M.isFace(m) || M.isHole(m)) {
        const cx = m.vertices_pt.reduce((s, p) => s + p[0], 0) / n;
        const cy = m.vertices_pt.reduce((s, p) => s + p[1], 0) / n;
        const c = at([cx, cy]);
        ctx.font = `700 ${13 * dpr}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.lineWidth = 3 * dpr; ctx.strokeStyle = 'rgba(255,255,255,.92)';
        const label = M.isFace(m) ? `${m.attrs.name || 'Face'} ${m.attrs.pitch ?? RM.DEFAULT_PITCH}/12` : m.attrs.name || (M.isHole(m) ? 'Hole' : 'Room');
        ctx.strokeText(label, c[0], c[1] - 18 * dpr);
        ctx.fillStyle = ink;
        ctx.fillText(label, c[0], c[1] - 18 * dpr);
      }
    }
    ctx.restore();
    void px;
  }
  const bg = M.gridBackground(() => box, {
    colors: { paper: cssVar('--surface', 'rgb(255,255,255)'), line: cssVar('--line-2', 'rgb(148,163,184)') },
    decorate,
    showGrid: () => ui.showGrid,
  });
  const sheetColor = () => cssVar('--surface', 'rgb(255,255,255)');
  function paintRoom(ctx, m, h, selected, handles = true) {
    const parent = m.attrs?.subroom_of ? byId(m.attrs.subroom_of) : null;
    drawRoom(ctx, m, { toScreen: h.toScreen, scale: h.scale, selected, seg: selected ? ui.seg : null, transparent: !!state.props?.blueprint?.transparent, showDims: ui.showDims, showExterior: ui.showExt, showArrows: ui.showArrows, showNames: ui.showNames, showArea: ui.showArea, handles, edit: ui.edit, block: ui.block, partition: ui.partition, opening: ui.opening, paper: sheetColor(), text: (ft) => (state.units === 'ft' ? lengthText(ft, 'ft') : M.lengthInputText(ft).replace(' ', '')), parentName: parent ? parent.attrs.name : null });
  }
  function drawMarkupHook(ctx, m, h) {
    if (isExterior) {
      if (m.type !== 'area' || m.id === state.drawing || !M.isWall(m)) return false;
      paintRoom(ctx, m, h, m.id === state.selectedId || ui.picks.includes(m.id), ui.picks.length < 2);
      return true;
    }
    if (!isRoof && m.type === 'area' && m.id !== state.drawing && M.isStair(m)) {
      const label = STAIR_TYPE_LABELS[m.attrs.stair_type] || m.attrs.name || 'Stairway';
      drawStair(ctx, m, { toScreen: h.toScreen, selected: m.id === state.selectedId || ui.picks.includes(m.id), label: ui.showNames ? label : '', showNames: ui.showNames });
      return true;
    }
    if (isRoof || m.type !== 'area' || m.id === state.drawing || !M.isRoom(m)) return false;
    paintRoom(ctx, m, h, m.id === state.selectedId || ui.picks.includes(m.id), ui.picks.length < 2);
    return true;
  }
  function overlayHook(ctx, h) {
    if (ui.wallStart) {
      const p = h.toScreen(ui.wallStart);
      ctx.save();
      ctx.strokeStyle = '#8a5a00';
      ctx.fillStyle = '#8a5a00';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(p[0], p[1], 5, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(p[0], p[1], 9, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
    if (ui.bpTaps?.length) {
      const pts = ui.bpTaps.map(h.toScreen);
      ctx.save();
      ctx.strokeStyle = '#dc2626';
      ctx.fillStyle = '#dc2626';
      ctx.lineWidth = 2;
      for (const p of pts) { ctx.beginPath(); ctx.arc(p[0], p[1], 4, 0, Math.PI * 2); ctx.fill(); }
      if (pts[1]) { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); ctx.lineTo(pts[1][0], pts[1][1]); ctx.stroke(); }
      ctx.restore();
    }
    if (ui.band) {
      const a = h.toScreen(ui.band[0]); const b = h.toScreen(ui.band[1]);
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#1f2fc4';
      ctx.fillStyle = 'rgba(31,47,196,0.08)';
      ctx.fillRect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
      ctx.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
      ctx.restore();
    }
    if (ui.preview) paintRoom(ctx, { vertices_pt: ui.preview.vertices, seg_tags: ui.preview.seg_tags, attrs: {} }, h, true);
    A.drawAnnotations(ctx, state.annotations || [], {
      toScreen: h.toScreen,
      selected: ui.inkPick,
      draft: ui.inkDraft,
      imageOf: (id) => photoImages.get(Number(id)) || null,
    });
  }

  // ---------- save, delete ----------
  async function fromPlans() {
    if (!editable || ui.saving) return;
    ui.saving = true;
    render();
    try {
      const height = $('sk-roof-h') ? $('sk-roof-h').value.trim() : '';
      const body = { revision: ui.revision, data: JSON.stringify(M.buildDocument(state)) };
      if (height) body.roof_wall_height_ft = height;
      if (data.floor_plan_id) body.floor_plan_id = data.floor_plan_id;
      if (data.roof_plan_id) body.roof_plan_id = data.roof_plan_id;
      if (data.plan_id) body.plan_id = data.plan_id;
      if (ui.armed === 'ext-replace') body.replace = true;
      const r = await post('exterior-from-plans', body);
      const res = r.result || {};
      const doc = res.sketch && res.sketch.data;
      if (doc) {
        state = M.loadState(doc);
        box = M.growBox(M.START_BOX, state.markups);
        history.undo.length = 0;
        history.redo.length = 0;
      }
      ui.revision = Number(res.revision) || ui.revision;
      ui.saved = true;
      ui.armed = null;
      ui.chipSaved = res.sketch && res.sketch.revision ? `saved, revision ${res.sketch.revision}` : 'saved';
      ui.saving = false;
      render();
      say(res.note || 'Exterior plan drawn.');
    } catch (e) {
      ui.saving = false;
      if (e.status === 409 && /replace/i.test(e.message)) {
        ui.armed = 'ext-replace';
        render();
        say('This exterior plan already has walls. Press the button again to replace them. A wall that is still there, in the same order and with the same name, keeps its area.', 'error');
        setTimeout(() => { if (ui.armed === 'ext-replace') { ui.armed = null; renderToolbar(); } }, 6000);
        return;
      }
      render();
      if (e.status === 409) { say('This estimate changed in another tab or by someone else. Reload the estimate.', 'error'); showReload(); }
      else say(e.message, 'error');
    }
  }
  // The saved drawing and estimate revision as the server has them now (the same JSON this page's posts answer).
  async function freshSketchExtra() {
    const res = await fetch(`/field/estimate?format=json&project=${encodeURIComponent(data.project)}&id=${encodeURIComponent(data.estimate)}&tab=sketch&kind=${encodeURIComponent(sketchKind)}${planId ? `&plan=${encodeURIComponent(planId)}` : ''}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.message || json.error || `HTTP ${res.status}`);
    return json.extra || {};
  }
  // A save refused for a stale revision (409) is not always a dead end. When the saved drawing is still the one
  // this page loaded, only lines or totals changed elsewhere: take the fresh revision and save again, nothing is
  // overwritten. When the drawing itself changed, the error carries conflictRevision and the caller offers the
  // choice instead of a plain reload (the drawing on this page is never dropped silently).
  async function postWithRecovery(action, body, note) {
    try {
      return await post(action, body);
    } catch (e) {
      if (e.status !== 409) throw e;
      let extra = null;
      try { extra = await freshSketchExtra(); } catch { /* offline: the original 409 stands */ }
      if (!extra || !extra.estimate) throw e;
      if (M.sketchSaveConflict(ui.baseDoc, extra.sketch ? extra.sketch.data : null) === 'same') {
        ui.revision = Number(extra.estimate.revision) || ui.revision;
        if (note) say(note);
        return post(action, { ...body, revision: ui.revision });
      }
      e.conflictRevision = Number(extra.estimate.revision) || null;
      throw e;
    }
  }
  function showConflict(rev) {
    ui.conflictRev = rev;
    const b = $('sk-banner');
    const keep = el('button', { type: 'button', class: 'sk-btn' }, 'Keep my drawing and save over');
    keep.addEventListener('click', () => { b.hidden = true; if (ui.conflictRev) ui.revision = ui.conflictRev; ui.conflictRev = null; save(); });
    const a = el('a', { class: 'sk-btn', href: location.href }, 'Reload the estimate');
    b.replaceChildren(el('span', {}, 'The saved drawing changed since this page loaded. Reload to see the saved one, or keep yours and save over it. '), keep, a);
    b.hidden = false;
  }
  async function save() {
    if (ui.saving || !editable || !state.dirty) return;
    state = reduce(state, { type: 'close-shape' });
    state = M.settle(state, { sketch: sketchKind });
    ui.saving = true;
    render();
    say('Saving...');
    try {
      const created = !planId;
      const body = { revision: ui.revision, kind: sketchKind, data: JSON.stringify(M.buildDocument(state)) };
      if (planId) body.plan_id = planId;
      const r = await postWithRecovery('sketch-save', body, 'The estimate changed elsewhere (lines or totals), but the saved drawing is the one you loaded. Saving your drawing now.');
      const res = r.result || {};
      ui.revision = Number(res.revision) || ui.revision;
      if (res.sketch && res.sketch.data) ui.baseDoc = res.sketch.data;
      if (res.sketch?.id) planId = Number(res.sketch.id);
      if (created && planId) {
        const url = new URL(location.href);
        url.searchParams.set('tab', 'sketch');
        url.searchParams.set('kind', sketchKind);
        url.searchParams.set('plan', String(planId));
        location.href = url.toString();
        return;
      }
      const written = new Map(((res.sketch && res.sketch.data && res.sketch.data.markups) || []).map((row) => [String(row.id), row.appearance && row.appearance.attrs ? row.appearance.attrs.area_id : null]));
      const savedAnn = res.sketch && res.sketch.data && Array.isArray(res.sketch.data.annotations) ? res.sketch.data.annotations : (state.annotations || []);
      ui.geomDirty = false;
      ui.annDirty = false;
      state = { ...state, dirty: false, annotations: savedAnn, markups: state.markups.map((m) => (written.get(m.id) != null ? { ...m, attrs: { ...m.attrs, area_id: written.get(m.id) } } : m)) };
      ui.saved = true;
      ui.chipSaved = res.sketch?.revision ? `saved, revision ${res.sketch.revision}` : 'saved';
      if (Array.isArray(res.sketch?.data?.scan_drafts)) ui.drafts = res.sketch.data.scan_drafts;
      ui.saving = false;
      if (isRoof) for (const a of res.areas || []) {
        const g = a.geometry || {};
        const next = { id: Number(a.id), name: a.name, measure_id: a.measure_id ? Number(a.measure_id) : null, from: g.quantities_from || (a.measure_id ? 'measure' : 'sketch'), has_sketch: !!g.sketch_totals, squares: a.quantities && a.quantities.Squares != null ? Number(a.quantities.Squares) : null };
        const at = roofAreas.findIndex((x) => x.id === next.id);
        if (at >= 0) roofAreas[at] = next; else roofAreas.push(next);
      }
      render();
      say(`Saved. ${(res.areas || []).length} area${(res.areas || []).length === 1 ? '' : 's'} updated on the estimate.`);
    } catch (e) {
      ui.saving = false;
      render();
      if (e.status === 409 && e.conflictRevision) { say('Someone else saved a different drawing for this estimate. Your drawing is still on this page, unsaved.', 'error'); showConflict(e.conflictRevision); }
      else if (e.status === 409) { say('This estimate changed in another tab or by someone else. Your drawing is not saved. Reload the estimate, then redraw or copy the changes.', 'error'); showReload(); }
      else say(`Save failed: ${e.message}`, 'error');
    }
  }
  function showReload() {
    const b = $('sk-banner');
    const a = el('a', { class: 'sk-btn', href: location.href }, 'Reload the estimate');
    b.replaceChildren(el('span', {}, 'The estimate moved on. '), a);
    b.hidden = false;
  }
  async function deleteSketch() {
    if (!editable || !ui.saved || ui.saving) return;
    if (ui.armed !== 'delete') {
      ui.armed = 'delete';
      setTimeout(() => { if (ui.armed === 'delete') { ui.armed = null; renderToolbar(); } }, 6000);
      renderToolbar();
      return;
    }
    ui.armed = null;
    ui.saving = true; render();
    try {
      const body = { revision: ui.revision, kind: sketchKind };
      if (planId) body.plan_id = planId;
      await post('plan-delete', body);
      const url = new URL(location.href);
      url.searchParams.delete('plan');
      location.href = url.toString();
      return;
    } catch (e) {
      ui.saving = false; render();
      if (e.status === 409) { say('This estimate changed. Reload it before deleting the sketch.', 'error'); showReload(); } else say(`Delete failed: ${e.message}`, 'error');
    }
  }

  function planUrl(id) {
    const url = new URL(location.href);
    url.searchParams.set('tab', 'sketch');
    url.searchParams.set('kind', sketchKind);
    if (id) url.searchParams.set('plan', String(id)); else url.searchParams.delete('plan');
    return url.toString();
  }
  async function placeSavedShape(id) {
    if (!editable) { say('This estimate is locked or read-only.', 'error'); return; }
    const listed = (data.saved_shapes || []).find((s) => String(s.id) === String(id));
    if (!listed) { say('That shape is not on this plan.', 'error'); return; }
    // The list has no drawing: one shape's data is read now, by its id.
    let shape;
    try {
      const res = await fetch(`/field/estimate?format=json&project=${encodeURIComponent(data.project)}&id=${encodeURIComponent(data.estimate)}&shape=${encodeURIComponent(listed.id)}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.message || json.error || `HTTP ${res.status}`);
      shape = json.extra && json.extra.shape;
    } catch (e) { say(`Could not load ${listed.name}: ${e.message}`, 'error'); return; }
    const markups = shape && shape.data && Array.isArray(shape.data.markups) ? shape.data.markups : [];
    if (!markups.length) { say('That shape is not on this plan.', 'error'); return; }
    const rows = S.placeSaved(markups, state.markups, { idgen: M.newId, origin: M.presetOrigin(state.markups) });
    if (!rows.length) return;
    ui.mode = 'select'; ui.shape = null; ui.seg = null;
    applyState((st) => M.withShapes(reduce(st, { type: 'select-tool', tool: 'select' }), rows));
    say(`${shape.name} placed. Save the plan to keep it.`);
  }
  // The armed state is keyed by the shape id, so a click on another shape (tray or drop-down) arms that one instead.
  async function deleteSavedShape(id) {
    if (!editable || ui.saving) return;
    if (!id) { say('Choose a shape in the list.', 'error'); return; }
    const key = String(id);
    if (ui.armedShape !== key) {
      ui.armedShape = key;
      clearTimeout(ui.shapeTimer);
      ui.shapeTimer = setTimeout(() => { if (ui.armedShape === key) { ui.armedShape = null; renderToolbar(); } }, 6000);
      renderToolbar();
      return;
    }
    ui.armedShape = null;
    ui.saving = true; render();
    try {
      await post('shape-delete', { shape_id: id });
      location.reload();
    } catch (e) {
      ui.saving = false; render();
      say(`Delete failed: ${e.message}`, 'error');
    }
  }
  async function saveNamedShape() {
    if (!editable || ui.saving) return;
    const name = ($('sk-shape-name')?.value || '').trim();
    if (!name) { say('Type a name for the shape.', 'error'); return; }
    const doc = M.buildDocument(state);
    if (!doc.markups.length) { say('Draw a shape on this plan before saving it.', 'error'); return; }
    ui.saving = true; render();
    try {
      await post('shape-save', { kind: sketchKind, name, data: JSON.stringify({ markups: doc.markups, units: doc.units, grid_ft: doc.grid_ft }) });
      location.reload();
    } catch (e) {
      ui.saving = false; render();
      say(`Save failed: ${e.message}`, 'error');
    }
  }
  async function addPlan() {
    if (!editable || ui.saving) return;
    if (state.dirty) { say('Save this plan before adding another.', 'error'); return; }
    ui.saving = true; render();
    try {
      const r = await post('plan-add', { revision: ui.revision, kind: sketchKind, name: ($('sk-plan-new')?.value || '').trim() });
      location.href = planUrl(r.result?.plan?.id);
    } catch (e) {
      ui.saving = false; render();
      if (e.status === 409) { say('This estimate changed. Reload it before adding a plan.', 'error'); showReload(); }
      else say(`Add failed: ${e.message}`, 'error');
    }
  }
  async function renamePlan() {
    if (!editable || ui.saving || !planId) { if (!planId) say('Save or add a plan first.', 'error'); return; }
    const name = ($('sk-plan-rename-input')?.value || '').trim();
    if (!name) { say('Type a plan name.', 'error'); return; }
    ui.saving = true; render();
    try {
      await post('plan-rename', { plan_id: planId, name });
      location.reload();
    } catch (e) {
      ui.saving = false; render();
      say(`Rename failed: ${e.message}`, 'error');
    }
  }

  // ---------- wiring ----------
  // The tab's whole job is the drawing: bring the ribbon and the sheet up past the estimate's header on load.
  if (window.scrollY < 5 && $('sketch').scrollIntoView) $('sketch').scrollIntoView({ block: 'start' });
  canvas = mountPlanCanvas($('sk-root'), { getState: () => state, dispatch: (a) => act(a), background: bg, onTap, drawMarkup: drawMarkupHook, overlay: overlayHook, keepViewOnGrow: !isRoof, ...(editable ? { onDrag, ...(isRoof ? {} : { onPressDrag }) } : {}) });
  // Fixtures & assemblies wiring (unified panel in the inspector rail).
  renderFixturesPanel();
  if ($('sk-fixtures')) {
    $('sk-fixtures').addEventListener('click', (e) => {
      const fb = e.target.closest('[data-sk-fixture]');
      if (fb) { placeFixture(fb.dataset.skFixture); return; }
      const ab = e.target.closest('[data-sk-assembly]');
      if (ab) applyAssemblyToRoom(ab.dataset.skAssembly);
    });
    $('sk-fixtures').addEventListener('dragstart', (e) => {
      const fb = e.target.closest('[data-sk-fixture]');
      if (fb && e.dataTransfer) { e.dataTransfer.setData('text/plain', fb.dataset.skFixture); e.dataTransfer.effectAllowed = 'copy'; }
    });
    if ($('sk-fixture-search')) $('sk-fixture-search').addEventListener('input', () => { $('sk-fixture-groups').replaceChildren(); renderFixturesPanel(); });
    if ($('sk-fixture-rotate')) $('sk-fixture-rotate').addEventListener('click', rotateSelectedFixture);
    const rootEl = $('sk-root');
    rootEl.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
    rootEl.addEventListener('drop', (e) => {
      e.preventDefault();
      const key = e.dataTransfer && e.dataTransfer.getData('text/plain');
      if (!key || !FX.fixtureDef(key)) return;
      const rect = (rootEl.querySelector('canvas') || rootEl).getBoundingClientRect();
      const pt = canvas && canvas.screenToPt ? canvas.screenToPt([e.clientX - rect.left, e.clientY - rect.top]) : null;
      if (pt) placeFixture(key, pt);
      else placeFixture(key);
    });
  }
  for (const b of document.querySelectorAll('[data-sk-tab]')) b.addEventListener('click', () => showRibbon(b.dataset.skTab));
  for (const b of document.querySelectorAll('[data-sk-ink]')) b.addEventListener('click', () => { ui.ink = b.dataset.skInk; ui.inkDraft = null; render(); });
  if ($('sk-ink-fill-on')) $('sk-ink-fill-on').addEventListener('click', () => { const on = $('sk-ink-fill-on').getAttribute('aria-pressed') !== 'true'; $('sk-ink-fill-on').setAttribute('aria-pressed', String(on)); applyFormatToPick(); });
  for (const id of ['sk-ink-color', 'sk-ink-fill', 'sk-ink-width', 'sk-ink-font']) if ($(id)) $(id).addEventListener('change', applyFormatToPick);
  for (const id of ['sk-ink-bold', 'sk-ink-italic']) if ($(id)) $(id).addEventListener('click', () => { $(id).setAttribute('aria-pressed', String($(id).getAttribute('aria-pressed') !== 'true')); applyFormatToPick(); });
  if ($('sk-ink-text')) $('sk-ink-text').addEventListener('input', () => {
    const text = $('sk-ink-text').value.slice(0, 500);
    const ids = new Set(ui.inkPick);
    setAnnotations((state.annotations || []).map((a) => (ids.has(a.id) && (a.kind === 'text' || a.kind === 'callout') ? { ...a, text } : a)));
    renderInk();
    canvas?.redraw();
  });
  if ($('sk-ink-save')) $('sk-ink-save').addEventListener('click', saveMarks);
  if ($('sk-ink-delete')) $('sk-ink-delete').addEventListener('click', deleteInk);
  if ($('sk-ink-clear')) $('sk-ink-clear').addEventListener('click', clearInk);
  if ($('sk-ink-photo')) $('sk-ink-photo').addEventListener('change', (e) => { const f = e.target.files?.[0]; e.target.value = ''; addPhoto(f); });
  for (const b of document.querySelectorAll('[data-sk-shape]')) b.addEventListener('click', () => setShape(b.dataset.skShape));
  if ($('sk-bp-file')) $('sk-bp-file').addEventListener('change', (e) => { const f = e.target.files?.[0]; e.target.value = ''; uploadBlueprint(f); });
  if ($('sk-bp-scale')) $('sk-bp-scale').addEventListener('click', () => {
    ui.bpTaps = ui.bpTaps ? null : [];
    if (ui.bpTaps) setMode('select');
    say(ui.bpTaps ? 'Tap one end of a line on the blueprint whose real length you know.' : '');
    render();
  });
  if ($('sk-bp-apply')) $('sk-bp-apply').addEventListener('click', () => {
    const real = parseLengthText($('sk-bp-len').value);
    const bp = state.props?.blueprint;
    const next = bp && ui.bpTaps?.length === 2 ? S.scaleBlueprint(bp, ui.bpTaps[0], ui.bpTaps[1], real) : null;
    if (!next) { say('Type the real length, like 12 or 12-6.', 'error'); return; }
    ui.bpTaps = null;
    $('sk-bp-len').value = '';
    setBlueprint(next);
    say('Scale set. Save to keep it.');
  });
  if ($('sk-bp-transparent')) $('sk-bp-transparent').addEventListener('click', () => { const bp = state.props?.blueprint; if (bp) setBlueprint({ ...bp, transparent: !bp.transparent }); });
  if ($('sk-bp-clear-all')) $('sk-bp-clear-all').addEventListener('click', () => { ui.bpTaps = null; setBlueprint(null); say('Blueprint removed from the plan. The file stays in the job documents. Save to keep this.'); });
  for (const b of document.querySelectorAll('[data-sk-edit]')) b.addEventListener('click', () => { ui.edit = ui.edit === b.dataset.skEdit ? null : b.dataset.skEdit; render(); });
  if ($('sk-angle-inc')) $('sk-angle-inc').addEventListener('change', (e) => { const n = Math.round(Number(e.target.value)); ui.angleInc = n >= 1 && n <= 90 ? n : 5; e.target.value = ui.angleInc; });
  for (const [id, key] of [['sk-show-dims', 'showDims'], ['sk-show-ext', 'showExt'], ['sk-show-arrows', 'showArrows'], ['sk-super', 'showSuper'], ['sk-show-names', 'showNames'], ['sk-show-area', 'showArea'], ['sk-show-dir', 'showDir'], ['sk-show-grid', 'showGrid']]) if ($(id)) $(id).addEventListener('click', () => { ui[key] = !ui[key]; render(); });
  for (const b of document.querySelectorAll('[data-sk-mode]')) b.addEventListener('click', () => setMode(b.dataset.skMode));
  $('sk-undo').addEventListener('click', undo);
  $('sk-redo').addEventListener('click', redo);
  $('sk-delete').addEventListener('click', deletePicked);
  if ($('sk-wall-remove')) $('sk-wall-remove').addEventListener('click', removeWall);
  if ($('sk-wall-opening')) $('sk-wall-opening').addEventListener('click', makeOpeningFromWall);
  if ($('sk-wall-del')) $('sk-wall-del').addEventListener('click', deletePicked);
  $('sk-finish').addEventListener('click', () => act({ type: 'close-shape' }));
  $('sk-units').addEventListener('click', () => act({ type: 'set-units', units: state.units === 'ftin' ? 'ft' : 'ftin' }, { keepHistory: true }));
  $('sk-ortho').addEventListener('click', () => act({ type: 'toggle-snap', ortho: !state.snap.ortho }));
  $('sk-grid').addEventListener('click', () => { ui.gridSnap = !ui.gridSnap; render(); });
  $('sk-save').addEventListener('click', save);
  $('sk-del-sketch').addEventListener('click', deleteSketch);
  document.querySelector('.sk-plans')?.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a || !state.dirty) return;
    e.preventDefault();
    say('Save this plan before opening another.', 'error');
  });
  if ($('sk-plan-add')) $('sk-plan-add').addEventListener('click', addPlan);
  if ($('sk-plan-rename')) $('sk-plan-rename').addEventListener('click', renamePlan);
  if ($('sk-shape-save')) $('sk-shape-save').addEventListener('click', saveNamedShape);
  // Room scan: a closed RoomPlan room is placed like any drawn room. An open or incomplete
  // capture is saved as its own draft and is not a markup, so quantities stay as they are.
  const scanScope = snapshotScope({ accountId: data.account_id, workspaceId: data.workspace_id, estimateId: data.estimate });
  let draftStamp = '';
  function previewNode(scan) {
    const { segments } = architecturePreview(scan);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'sk-draft-preview');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', segments.length ? `${segments.length} architectural lines` : 'No walls to preview');
    if (!segments.length) return svg;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const s of segments) for (const p of [s.a, s.b]) { minX = Math.min(minX, p[0]); minY = Math.min(minY, p[1]); maxX = Math.max(maxX, p[0]); maxY = Math.max(maxY, p[1]); }
    const w = Math.max(maxX - minX, 0.01); const h = Math.max(maxY - minY, 0.01);
    svg.setAttribute('viewBox', `${minX - w * 0.08} ${minY - h * 0.08} ${w * 1.16} ${h * 1.16}`);
    const sw = String(Math.max(w, h) / 40);
    for (const s of segments) {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(s.a[0])); line.setAttribute('y1', String(s.a[1]));
      line.setAttribute('x2', String(s.b[0])); line.setAttribute('y2', String(s.b[1]));
      line.setAttribute('stroke', s.kind === 'wall' ? '#334155' : '#0f766e');
      line.setAttribute('stroke-width', sw);
      svg.append(line);
    }
    return svg;
  }
  function downloadCapture(filename, payload) {
    const blob = new Blob([typeof payload === 'string' ? payload : JSON.stringify(payload)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function renderDrafts() {
    const root = $('sk-drafts');
    if (!root || isRoof || isExterior) return;
    const show = !!(ui.drafts.length || ui.hold || ui.deviceCopies.length);
    root.hidden = !show;
    const hold = $('sk-draft-hold');
    if (hold) hold.hidden = !ui.hold;
    const holdMsg = $('sk-draft-hold-msg');
    if (holdMsg) holdMsg.textContent = ui.hold ? 'This capture is still on this page. It was not saved. Download it or retry.' : '';
    const nameBox = $('sk-draft-name');
    if (nameBox && ui.hold && document.activeElement !== nameBox) nameBox.value = ui.hold.name || '';
    const retry = $('sk-draft-retry');
    if (retry) retry.disabled = !editable || ui.draftBusy || !ui.hold;
    const stamp = JSON.stringify({
      rows: ui.drafts.map((d) => [d.id, d.name]),
      devices: ui.deviceCopies.map((d) => d.id),
      armed: ui.armedDraft || '',
      hold: ui.hold ? ui.hold.id || 'hold' : '',
    });
    if (stamp === draftStamp) return;
    draftStamp = stamp;
    const list = $('sk-draft-list');
    if (list) {
      list.replaceChildren();
      for (const d of ui.drafts) {
        const closed = acceptScan(d.scan, { id: d.id, name: d.name }).outcome === 'room';
        const title = document.createTextNode(d.name);
        const name = el('input', { 'data-draft-name': d.id, maxlength: '120', autocomplete: 'off', 'aria-label': `Name for ${d.name}` });
        name.value = d.name;
        const place = el('button', { type: 'button', class: 'sk-btn', 'data-draft-place': d.id }, 'Place on plan');
        place.disabled = !editable || !closed;
        if (!closed) place.title = 'These walls do not close into one room.';
        const rename = el('button', { type: 'button', class: 'sk-btn', 'data-draft-rename': d.id }, 'Rename');
        const exp = el('button', { type: 'button', class: 'sk-btn', 'data-draft-export': d.id }, 'Download');
        const del = el('button', { type: 'button', class: 'sk-btn', 'data-draft-delete': d.id }, ui.armedDraft === d.id ? 'Delete now' : 'Delete');
        rename.disabled = !editable; del.disabled = !editable;
        const row = el('li', {}, previewNode(d.scan), title, name, place, rename, exp, del);
        list.append(row);
      }
    }
    const device = $('sk-device-copies');
    const deviceList = $('sk-device-list');
    if (device && deviceList) {
      device.hidden = !ui.deviceCopies.length;
      deviceList.replaceChildren();
      for (const copy of ui.deviceCopies) {
        const use = el('button', { type: 'button', class: 'sk-btn', 'data-device-use': copy.id }, 'Save to this estimate');
        const del = el('button', { type: 'button', class: 'sk-btn', 'data-device-delete': copy.id }, 'Delete from iPhone');
        use.disabled = !editable;
        const when = Date.parse(copy.savedAt);
        const name = copy.name || 'Device copy';
        const label = Number.isFinite(when) ? name + ' · ' + new Date(when).toLocaleString() : name;
        deviceList.append(el('li', {}, el('span', {}, label), use, del));
      }
    }
  }
  function placeRows(rows, text) {
    const placed = S.placeSaved(rows, state.markups, { idgen: M.newId, origin: M.presetOrigin(state.markups) });
    ui.mode = 'select'; ui.shape = null; ui.seg = null;
    if (!applyState((st) => M.withShapes(reduce(st, { type: 'select-tool', tool: 'select' }), placed))) {
      say('The room was not placed. Wait for Save to finish, then scan or import again.', 'error');
      return false;
    }
    ui.hold = null;
    fitScannedPlan();
    say(text);
    return true;
  }
  function placeClosed(out) {
    const n = out.row.appearance.attrs.openings.length;
    const fixtures = (out.row.appearance.attrs.blocks || []).length;
    const extra = fixtures ? `, ${fixtures} fixture${fixtures === 1 ? '' : 's'}` : '';
    return placeRows([out.row], [`${out.row.appearance.attrs.name} placed: ${out.walls} walls, ${n} door${n === 1 ? '' : 's'} and window${n === 1 ? '' : 's'}${extra}, ceiling ${lengthText(out.ceiling_ft)}. Verify the dimensions on site, then Save.`, ...out.warnings].join(' '));
  }
  function placeFloor(floor) {
    const rows = floor.rooms.map((r) => r.row);
    const fixtures = rows.reduce((n, r) => n + ((r.appearance?.attrs?.blocks || []).length), 0);
    const extra = fixtures ? `, ${fixtures} fixture${fixtures === 1 ? '' : 's'}` : '';
    return placeRows(rows, [`${rows.length} room${rows.length === 1 ? '' : 's'} placed${extra}. Verify the dimensions on site, then Save.`, ...(floor.warnings || [])].join(' '));
  }
  function rememberPlan(res) {
    ui.revision = Number(res.revision) || ui.revision;
    if (!res.plan_id) return;
    const created = !planId;
    planId = Number(res.plan_id);
    ui.saved = true;
    if (!created) return;
    const url = new URL(location.href);
    if (!url.searchParams.get('plan')) {
      url.searchParams.set('tab', 'sketch');
      url.searchParams.set('kind', 'floor');
      url.searchParams.set('plan', String(planId));
      window.history.replaceState(null, '', url);
    }
  }
  async function persistDraft(draft, raw, reason) {
    if (ui.draftBusy) { say('A scan draft is already saving. Wait for it to finish.', 'error'); return; }
    ui.draftBusy = true;
    ui.hold = { raw, id: draft.id, name: draft.name, saved: false, reason };
    renderDrafts();
    try {
      const body = { revision: ui.revision, kind: 'floor', draft: JSON.stringify(draft) };
      if (planId) body.plan_id = planId;
      const json = await post('scan-draft-save', body);
      const res = json.result || {};
      const drafts = Array.isArray(res.drafts) ? res.drafts : null;
      if (!drafts || !drafts.some((d) => d && d.id === draft.id)) {
        say(draftFailureCopy(0, 'The server did not return this draft.').text, 'error');
        renderDrafts();
        return;
      }
      ui.drafts = drafts;
      rememberPlan(res);
      ui.hold = null;
      say(`Saved draft "${draft.name}". The walls do not close into a room, so nothing was added to the plan. Quantities, the square-footage report and prices are unchanged.`);
      render();
      return true;
    } catch (e) {
      const copy = draftFailureCopy(e.status, e.message);
      ui.hold = { raw, id: draft.id, name: draft.name, saved: false, reason: copy.text };
      say(copy.text, 'error');
      if (copy.kind === 'conflict' || copy.kind === 'locked') showReload();
      renderDrafts();
    } finally {
      ui.draftBusy = false;
      renderDrafts();
    }
  }
  async function takeScan(scan) {
    if (!editable) { say('This estimate is locked or read-only.', 'error'); return; }
    if (ui.saving) {
      ui.hold = { raw: scan, id: null, name: nextDraftName(ui.drafts), saved: false };
      say('The plan is saving. Wait for Save to finish, then scan or import again.', 'error');
      renderDrafts();
      return;
    }
    const name = nextDraftName(ui.drafts);
    const id = `d${M.newId()}`.slice(0, 80);
    const decision = acceptScan(scan, { id, name });
    if (decision.outcome === 'room') { placeClosed(decision.room); return; }
    if (decision.outcome === 'floor') { placeFloor(decision.floor); return; }
    if (decision.outcome !== 'draft') {
      ui.hold = { raw: scan, id: null, name, saved: false };
      say(decision.error || 'That capture could not be kept.', 'error');
      renderDrafts();
      return;
    }
    await persistDraft(decision.draft, scan, decision.reason);
  }
  async function retryHold() {
    if (!ui.hold || ui.draftBusy || !editable) return;
    const name = ($('sk-draft-name')?.value || ui.hold.name || nextDraftName(ui.drafts)).trim();
    const id = ui.hold.id || `d${M.newId()}`.slice(0, 80);
    const decision = acceptScan(ui.hold.raw, { id, name });
    if (decision.outcome === 'room') { placeClosed(decision.room); return; }
    if (decision.outcome === 'floor') { placeFloor(decision.floor); return; }
    if (decision.outcome !== 'draft') { say(decision.error || 'That capture could not be kept.', 'error'); return; }
    await persistDraft(decision.draft, ui.hold.raw, decision.reason);
  }
  function exportPayload(raw, id, name) {
    try { return scanDraftExport({ id: id || `d${M.newId()}`.slice(0, 80), name: name || 'Incomplete scan', scan: raw }); }
    catch { return raw; }
  }
  async function deleteDraft(id) {
    if (!editable || ui.draftBusy) return;
    if (ui.armedDraft !== id) {
      ui.armedDraft = id;
      renderDrafts();
      setTimeout(() => { if (ui.armedDraft === id) { ui.armedDraft = null; renderDrafts(); } }, 6000);
      return;
    }
    ui.armedDraft = null;
    try {
      const body = { revision: ui.revision, kind: 'floor', draft_id: id };
      if (planId) body.plan_id = planId;
      const json = await post('scan-draft-delete', body);
      const res = json.result || {};
      if (!Array.isArray(res.drafts)) { say('The draft was not removed.', 'error'); return; }
      ui.drafts = res.drafts;
      rememberPlan(res);
      say('Scan draft removed. Room quantities are unchanged.');
      render();
    } catch (e) {
      const copy = draftFailureCopy(e.status, e.message);
      say(copy.kind === 'conflict' || copy.kind === 'locked' ? copy.text : `The draft was not removed. ${e.message}`, 'error');
      if (copy.kind === 'conflict' || copy.kind === 'locked') showReload();
    }
  }
  async function renameDraft(id) {
    const d = ui.drafts.find((x) => x.id === id);
    const name = document.querySelector(`[data-draft-name="${CSS.escape(id)}"]`)?.value?.trim();
    if (!d || !name || !editable) return;
    let draft;
    try { draft = scanDraftExport({ ...d, name }); } catch (e) { say(e.message, 'error'); return; }
    await persistDraft(draft, d.scan, 'rename');
  }
  function placeDraft(id) {
    const d = ui.drafts.find((x) => x.id === id);
    if (!d || !editable) return;
    const decision = acceptScan(d.scan, { id: d.id, name: d.name });
    if (decision.outcome !== 'room') { say('This draft still does not close into one room. It stays off the plan.', 'error'); return; }
    decision.room.row.appearance.attrs.name = d.name;
    if (!placeClosed(decision.room)) return;
    say(`${d.name} placed from the draft. The draft stays until you delete it. Save the plan to keep the room.`);
  }
  let scanPending = false;
  function beginScan() {
    if (!editable) { say('This estimate is locked or read-only.', 'error'); return false; }
    if (ui.saving) { say('The plan is saving. Wait for Save to finish, then scan or import again.', 'error'); return false; }
    if (scanPending || ui.draftBusy) { say('A scan or import is already in progress. Finish or cancel it first.'); return false; }
    scanPending = true;
    if ($('sk-scan-room')) $('sk-scan-room').disabled = true;
    if ($('sk-scan-file')) $('sk-scan-file').disabled = true;
    return true;
  }
  function endScan() {
    scanPending = false;
    if ($('sk-scan-room')) $('sk-scan-room').disabled = !editable;
    if ($('sk-scan-file')) $('sk-scan-file').disabled = !editable;
  }
  function scanNote(text) {
    if (!$('sk-scan')) return;
    let note = $('sk-scan-note');
    if (!note) { note = el('p', { id: 'sk-scan-note', role: 'status' }); $('sk-scan').append(note); }
    note.textContent = text;
  }
  const nativeScanHost = window.Capacitor?.isNativePlatform?.();
  const scanPlugin = nativeScanHost ? window.Capacitor?.Plugins?.RoomScan : null;
  async function refreshDevices() {
    if (!scanPlugin?.listSnapshots || scanScope.error) { ui.deviceCopies = []; renderDrafts(); return; }
    try {
      const r = await scanPlugin.listSnapshots(scanScope);
      ui.deviceCopies = Array.isArray(r?.snapshots) ? r.snapshots.filter((d) => d && d.id) : [];
    } catch (e) { ui.deviceCopies = []; scanNote(`Device copies could not be read: ${e?.message || e}`); }
    renderDrafts();
  }
  async function deleteDevice(id) {
    if (!scanPlugin?.deleteSnapshot || scanScope.error) { say('This copy could not be removed from the iPhone.', 'error'); return; }
    try {
      await scanPlugin.deleteSnapshot({ ...scanScope, snapshotId: id });
      say('Device copy removed from this iPhone.');
      await refreshDevices();
    } catch (e) { say(`The device copy was not removed. ${e?.message || e}`, 'error'); }
  }
  async function useDevice(id) {
    if (!beginScan()) return;
    try {
      if (!scanPlugin?.readSnapshot || scanScope.error) { say('This iPhone copy could not be read.', 'error'); return; }
      const r = await scanPlugin.readSnapshot({ ...scanScope, snapshotId: id });
      if (!r?.scan) { say('This iPhone copy could not be read.', 'error'); return; }
      await takeScan(r.scan);
    } catch (e) { say(`This iPhone copy could not be read. ${e?.message || e}`, 'error'); }
    finally { endScan(); }
  }
  if ($('sk-drafts')) $('sk-drafts').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.id === 'sk-draft-retry') retryHold();
    else if (b.id === 'sk-draft-export' && ui.hold) downloadCapture('scan-draft.json', exportPayload(ui.hold.raw, ui.hold.id, $('sk-draft-name')?.value || ui.hold.name));
    else if (b.dataset.draftPlace) placeDraft(b.dataset.draftPlace);
    else if (b.dataset.draftRename) renameDraft(b.dataset.draftRename);
    else if (b.dataset.draftExport) {
      const d = ui.drafts.find((x) => x.id === b.dataset.draftExport);
      if (d) downloadCapture(`${d.name.replace(/[^\w.-]+/g, '_') || 'scan-draft'}.json`, exportPayload(d.scan, d.id, d.name));
    } else if (b.dataset.draftDelete) deleteDraft(b.dataset.draftDelete);
    else if (b.dataset.deviceUse) useDevice(b.dataset.deviceUse);
    else if (b.dataset.deviceDelete) deleteDevice(b.dataset.deviceDelete);
  });
  if (scanPlugin && $('sk-scan-room')) {
    Promise.resolve().then(() => scanPlugin.isSupported?.()).then((r) => {
      if (r?.supported) { $('sk-scan-room').hidden = false; $('sk-scan-room').disabled = !editable || scanPending; }
      else scanNote('Scanning needs a LiDAR-equipped iPhone or iPad. You can use Import scan with a saved room file.');
    }).catch(() => scanNote('Could not check room scanning support. Try reopening this page, or use Import scan.'));
    $('sk-scan-room').addEventListener('click', async () => {
      if (!beginScan()) return;
      try {
        const r = await scanPlugin.scan(scanScope.error ? {} : scanScope);
        if (r?.cancelled) {
          say(r.savedRooms > 0 ? 'Scan closed. Completed rooms are available under Device copies.' : 'Scan cancelled. Your drawing was not changed.');
          return;
        }
        if (r?.snapshotError) scanNote(`The scan was not stored on this iPhone: ${r.snapshotError} The live scan view can still show furniture; this app does not turn that off.`);
        await takeScan(r?.room);
      } catch (e) { say(`The scan did not finish: ${e?.message || e}`, 'error'); }
      finally { endScan(); await refreshDevices(); }
    });
    refreshDevices();
  } else if (nativeScanHost) scanNote('Room scanning is unavailable in this app build. You can use Import scan with a saved room file.');
  if (editable && !nativeScanHost && $('px-review')) {
    import('./field-pixel-review.js').then(({ installPixelScan }) => installPixelScan({
      scope: scanScope, project: data.project, openScan: beginScan, closeScan: endScan, place: placeFloor, el,
      saveDraft(id, name, scan) {
        const result = cleanScanDraft({ id, name, scan });
        if (result.error) throw Error(result.error);
        return persistDraft(result.draft, scan, 'Unfinished camera scan');
      },
    })).catch(() => { if (/Android/i.test(navigator.userAgent)) scanNote('Camera scan could not load. Reopen the estimate to retry.'); });
  }
  if ($('sk-scan-file')) $('sk-scan-file').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f || !beginScan()) return;
    try {
      if (f.size > 8e6) { say('That file is too big for a floor scan.', 'error'); return; }
      let text = '';
      try { text = await f.text(); } catch { say('That room scan could not be read.', 'error'); return; }
      let scan;
      try { scan = JSON.parse(text); } catch {
        ui.hold = { raw: text, id: null, name: 'Unreadable scan', saved: false };
        say('That file is not a room scan (it is not JSON). It was not saved. Download it if you still need the file.', 'error');
        renderDrafts();
        return;
      }
      await takeScan(scan);
    } catch { say('That room scan could not be imported. Check the file or scan the room again.', 'error'); }
    finally { endScan(); }
  });
  if ($('sk-shape-use')) $('sk-shape-use').addEventListener('click', () => { const id = $('sk-shape-more')?.value; if (!id) { say('Choose a shape in the list.', 'error'); return; } placeSavedShape(id); });
  if ($('sk-shape-more-del')) $('sk-shape-more-del').addEventListener('click', () => deleteSavedShape($('sk-shape-more')?.value));
  // Picking another shape disarms the pending delete, so the next Delete arms the newly picked shape and deletes nothing.
  if ($('sk-shape-more')) $('sk-shape-more').addEventListener('change', () => { clearTimeout(ui.shapeTimer); ui.armedShape = null; renderToolbar(); });
  if ($('sk-saved')) $('sk-saved').addEventListener('click', (e) => {
    const place = e.target.closest('[data-sk-place]');
    if (place) { placeSavedShape(place.dataset.skPlace); return; }
    const del = e.target.closest('[data-sk-shape-del]');
    if (del) deleteSavedShape(del.dataset.skShapeDel);
  });
  $('sk-zoom-in').addEventListener('click', () => canvas.zoomBy(1.4));
  $('sk-zoom-out').addEventListener('click', () => canvas.zoomBy(1 / 1.4));
  $('sk-fit').addEventListener('click', () => { if (!fitScannedPlan()) canvas.fit(); });
  if (isRoof) {
    $('sk-fname').addEventListener('change', (e) => commitAttr({ name: e.target.value.trim().slice(0, 120) || 'Face' }));
    $('sk-hname').addEventListener('change', (e) => commitAttr({ name: e.target.value.trim().slice(0, 120) || 'Hole' }));
    $('sk-pitch').addEventListener('change', (e) => {
      const n = Number(e.target.value);
      if (!Number.isInteger(n) || n < 0 || n > 18) { say('Pitch is a whole number from 0 to 18 (rise per 12).', 'error'); render(); return; }
      commitAttr({ pitch: n });
    });
    $('sk-autotag').addEventListener('click', autoTag);
    $('sk-edge-tag').addEventListener('change', (e) => setEdgeTag(e.target.value));
    $('sk-edge-auto').addEventListener('click', releaseEdge);
    $('sk-edge-len').addEventListener('change', () => setWallLength('sk-edge-len'));
    $('sk-edge-len').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); setWallLength('sk-edge-len'); } });
    for (const b of document.querySelectorAll('[data-sk-preset]')) b.addEventListener('click', () => addPreset(b.dataset.skPreset));
    $('sk-src-measure').addEventListener('click', () => setSource('measure'));
    $('sk-src-sketch').addEventListener('click', () => setSource('sketch'));
    // The waste table is a reference: a Use button only fills the quantity box, which the user then types or pastes on a line.
    $('sk-waste-body').addEventListener('click', (e) => {
      const b = e.target.closest('[data-waste-sq]');
      if (!b) return;
      const box = $('sk-waste-qty');
      box.value = b.dataset.wasteSq;
      box.focus(); box.select();
      say(`${b.dataset.wasteSq} is in the quantity box. Type or paste it on the line yourself; nothing was changed.`);
    });
    $('sk-roof-body').addEventListener('click', (e) => {
      const b = e.target.closest('[data-use-qty]');
      if (!b || b.disabled) return;
      const box = $('sk-waste-qty');
      box.value = b.dataset.useQty;
      box.focus(); box.select();
      say(`${b.dataset.useQty} is in the quantity box. Type or paste it on the line yourself; nothing was changed.`);
    });
    $('sk-roof-props-btn').addEventListener('click', () => { ui.roofProps = !ui.roofProps; render(); });
    $('sk-roof-props-save').addEventListener('click', () => {
      const pitch = $('sk-roof-pitch').value.trim();
      const soffit = $('sk-soffit').value.trim();
      const fascia = $('sk-fascia').value.trim();
      sendRoof('roof-properties', {
        name: $('sk-roof-name').value.trim(),
        ...(pitch === '' ? {} : { pitch: Number(pitch) }),
        soffit_width_ft: soffit === '' ? '' : Number(soffit),
        fascia_height_ft: fascia === '' ? '' : Number(fascia),
      }, 'Roof properties saved.');
    });
    $('sk-roof-corner-mid').addEventListener('click', () => {
      const m = sel();
      if (!m || !M.isFace(m) || ui.seg == null) { say('Select an edge first.', 'error'); return; }
      sendRoof('roof-corner', { face_id: m.id, seg: ui.seg, at: 'middle' }, 'Corner added.');
    });
    $('sk-roof-mirror').addEventListener('click', () => roofTransform('mirror'));
    $('sk-roof-flip').addEventListener('click', () => roofTransform('flip'));
    $('sk-roof-rotate').addEventListener('click', () => roofTransform('rotate', 90));
    $('sk-roof-rotate-left').addEventListener('click', () => roofTransform('rotate', -90));
    $('sk-unequal').addEventListener('click', () => {
      const length = parseLengthText($('sk-ur-l').value.trim());
      const runA = parseLengthText($('sk-ur-a').value.trim());
      const runB = parseLengthText($('sk-ur-b').value.trim());
      const pitchText = $('sk-ur-pitch').value.trim();
      const pitch = pitchText === '' ? NaN : Number(pitchText); // a blank pitch is not 0
      if (!(length > 0) || !(runA > 0) || !(runB > 0) || !Number.isInteger(pitch) || pitch < 0 || pitch > 18) { say('Type the length, both rafter runs and a whole pitch from 0 to 18.', 'error'); return; }
      const origin = M.presetOrigin(state.markups);
      sendRoof('roof-unequal', { length_ft: length, run_a_ft: runA, run_b_ft: runB, pitch, x: origin[0], y: origin[1] }, 'Unequal rafters added.');
    });
    $('sk-from-meas').addEventListener('click', () => {
      const measure_id = Number($('sk-meas').value);
      if (!measure_id) { say('Choose a measure first.', 'error'); return; }
      const has = state.markups.some(M.isFace);
      if (has && ui.armed !== 'measure') {
        ui.armed = 'measure';
        setTimeout(() => { if (ui.armed === 'measure') { ui.armed = null; renderToolbar(); } }, 6000);
        renderToolbar();
        say('This replaces the faces on the roof plan. Press the button again.');
        return;
      }
      ui.armed = null;
      sendRoof('roof-from-measure', { measure_id, ...(has ? { replace: true } : {}) }, 'Roof plan drawn from the measure.');
    });
  } else if (!isExterior) {
    $('sk-name').addEventListener('change', (e) => commitAttr({ name: e.target.value.trim().slice(0, 120) || 'Room' }));
    $('sk-rename').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); closeRename(true); } else if (e.key === 'Escape') { e.preventDefault(); closeRename(false); } });
    $('sk-rename').addEventListener('blur', () => closeRename(true));
    $('sk-rename-btn').addEventListener('click', () => { const m = selRoom(); if (m) openRename(m.id); });
    $('sk-mirror').addEventListener('click', () => transform(S.mirrorGroup, 'Mirrored.'));
    $('sk-flip').addEventListener('click', () => transform(S.flipGroup, 'Flipped.'));
    $('sk-rotate').addEventListener('click', () => transform((st, id) => S.rotateGroup(st, id, 90), 'Rotated right.'));
    $('sk-rotate-left').addEventListener('click', () => transform((st, id) => S.rotateGroup(st, id, -90), 'Rotated left.'));
    $('sk-copy').addEventListener('click', () => { if (copyRoom()) say('Copied.'); });
    $('sk-cut').addEventListener('click', cutRoom);
    $('sk-paste').addEventListener('click', pasteRoom);
    $('sk-group').addEventListener('click', groupPicked);
    $('sk-add-block').addEventListener('click', addBlock);
    const inches = (text) => { const v = parseLengthText(text); return v >= 0 ? Math.round(v * 12 * 100) / 100 : null; };
    $('sk-plan-btn').addEventListener('click', () => { ui.planOpen = !ui.planOpen; render(); });
    $('sk-plan-name').addEventListener('change', (e) => setProps({ ...state.props, name: e.target.value.trim().slice(0, 120) }));
    $('sk-plan-body').addEventListener('change', (e) => {
      const i = e.target.closest('[data-plan-key]');
      if (!i) return;
      const key = i.dataset.planKey;
      const v = i.dataset.planUnit === 'in' ? inches(i.value) : parseLengthText(i.value);
      if (v == null || !(v >= 0)) { say('That must be a length like 8\' or 3.5".', 'error'); i.blur(); render(); return; }
      i.blur();
      setProps({ ...state.props, [key]: v });
    });
    $('sk-plan-body').addEventListener('click', (e) => {
      const r = e.target.closest('[data-plan-reset]');
      if (r) { const key = r.dataset.planReset; applyState((st) => ({ ...st, markups: S.resetAllRooms(st.markups, st.props, key) })); say('Put on everything already drawn.'); return; }
      const l = e.target.closest('[data-plan-lock]');
      if (l) setProps(S.togglePlanLock(state.props, l.dataset.planLock));
    });
    $('sk-base').addEventListener('change', () => { const v = inches($('sk-base').value); if (v == null) { say('Type a height like 3.5".', 'error'); render(); return; } commitAttr({ base_in: v }); });
    $('sk-wbase').addEventListener('change', () => {
      const m = sel(); const v = inches($('sk-wbase').value);
      if (!m || ui.seg == null) return;
      if (v == null) { say('Type a height like 3.5".', 'error'); render(); return; }
      commitAttr({ wall_base: { ...(m.attrs.wall_base || {}), [ui.seg]: v } });
    });
    $('sk-ow').addEventListener('change', () => opLength('sk-ow', 'w_ft'));
    $('sk-oh').addEventListener('change', () => opLength('sk-oh', 'h_ft'));
    $('sk-off').addEventListener('change', () => opLength('sk-off', 'from_floor_ft'));
    $('sk-oc').addEventListener('change', () => {
      const v = parseLengthText($('sk-oc').value);
      if (!(v >= 0)) { say('Type a casing like 3.5".', 'error'); render(); return; }
      changeOpening((x) => ({ ...x, casing_in: Math.round(v * 12 * 100) / 100 }));
    });
    for (const [id, key] of [['sk-otype', 'type'], ['sk-omat', 'material'], ['sk-oshape', 'shape']]) $(id).addEventListener('change', (e) => changeOpening((x) => ({ ...x, [key]: e.target.value.trim().slice(0, 60) })));
    $('sk-hinge').addEventListener('click', () => changeOpening((x) => S.switchHinge(x)));
    $('sk-swing').addEventListener('click', () => changeOpening((x) => S.switchSwing(x)));
    $('sk-op-default').addEventListener('click', () => {
      const o = curOpening();
      if (!o) return;
      const all = { ...savedDefaults(), [o.kind]: S.openingDefaultsOf(o) };
      ui.opDefaults = all;
      try { localStorage.setItem(DEFAULTS_KEY, JSON.stringify(all)); } catch { /* the choice lasts for this page only */ }
      say(`New ${M.OPENING_WORD[o.kind].toLowerCase()}s start with these values.`);
    });
    if ($('sk-part-h')) $('sk-part-h').addEventListener('change', partitionField);
    if ($('sk-part-del')) $('sk-part-del').addEventListener('click', deletePartition);
    if ($('sk-block-del')) $('sk-block-del').addEventListener('click', removeBlock);
    for (const chip of document.querySelectorAll('[data-ceil-chip]')) chip.addEventListener('click', () => { const box = $('sk-ceil'); if (!box) return; box.value = `${chip.dataset.ceilChip}'`; box.dispatchEvent(new Event('change')); });
    if ($('sk-png')) $('sk-png').addEventListener('click', () => { const cv = document.querySelector('#sk-root canvas'); if (!cv) { say('No plan to download yet.'); return; } const a = el('a', { href: cv.toDataURL('image/png'), download: 'floor-plan.png' }); document.body.append(a); a.click(); a.remove(); say('Plan PNG downloaded.'); });
    if ($('sk-print')) $('sk-print').addEventListener('click', () => {
      const cv = document.querySelector('#sk-root canvas');
      if (!cv) { say('No plan to print yet.'); return; }
      const w = window.open('', '_blank');
      if (!w) { say('Pop-ups are blocked: allow them for this site to print the plan.'); return; }
      const widthIn = Math.max(1, ((box.maxX - box.minX) || 10) * 0.25);
      const esc = (s) => String(s).replace(/[<>&]/g, '');
      w.document.write('<!doctype html><title>' + esc(document.title) + ' - plan</title><style>@page{margin:0.5in}body{font-family:sans-serif}h1{font-size:14pt;margin:0 0 4pt}p{font-size:10pt;color:#444;margin:2pt 0}img{width:' + widthIn + 'in}</style><h1>' + esc(document.title) + '</h1><p>Print at 100% (no fit-to-page): scale 1/4 inch = 1 foot. Printed ' + new Date().toLocaleDateString() + '.</p><img src="' + cv.toDataURL('image/png') + '">');
      w.document.close(); w.focus();
      setTimeout(() => { try { w.print(); } catch { /* user closed it */ } }, 300);
    });
    if ($('sk-block-copy')) $('sk-block-copy').addEventListener('click', copyBlock);
    if ($('sk-block-snap')) $('sk-block-snap').addEventListener('click', snapBlock);
    if ($('sk-copy-fx')) $('sk-copy-fx').addEventListener('click', () => { const m = selRoom(); if (!m) { say('Select the room to copy fixtures from first.'); return; } if (!(m.attrs.blocks || []).length) { say('That room has no fixtures to copy.'); return; } ui.copyFx = m.id; say(`Copying fixtures from ${m.attrs.name || 'this room'}: tap the room to copy them into.`); });
    $('sk-bw').addEventListener('change', () => blockField('sk-bw', (b, v) => S.resizeBlock(b, { w: v })));
    $('sk-bd').addEventListener('change', () => blockField('sk-bd', (b, v) => S.resizeBlock(b, { d: v })));
    $('sk-bh').addEventListener('change', () => blockField('sk-bh', (b, v) => ({ ...b, h_ft: v })));
    $('sk-bf').addEventListener('change', () => blockField('sk-bf', (b, v) => ({ ...b, from_floor_ft: v })));
    $('sk-ungroup').addEventListener('click', ungroupPicked);
    $('sk-join').addEventListener('click', joinPicked);
    if ($('sk-merge')) $('sk-merge').addEventListener('click', mergePicked);
    $('sk-ceil').addEventListener('change', () => lengthField('sk-ceil', 'ceiling_ft', 'Ceiling height'));
    $('sk-ctype').addEventListener('change', (e) => commitAttr({ ceiling_type: CEILING_TYPES.includes(e.target.value) ? e.target.value : 'flat' }));
    for (const b of document.querySelectorAll('[data-sk-stair]')) b.addEventListener('click', () => addStair(b.dataset.skStair));
    if ($('sk-stair-type')) {
      $('sk-stair-type').addEventListener('change', (e) => {
        const t = e.target.value;
        const m = sel();
        if (!STAIR_TYPES.includes(t) || !m || !M.isStair(m)) return;
        const labels = Object.values(STAIR_TYPE_LABELS);
        const name = !m.attrs.name || labels.includes(m.attrs.name) ? STAIR_TYPE_LABELS[t] : m.attrs.name;
        commitAttr({ stair_type: t, name });
      });
      $('sk-stair-risers').addEventListener('change', () => {
        const raw = $('sk-stair-risers').value.trim();
        if (!raw) { commitAttr({ risers: '' }); return; }
        if (!/^\d+$/.test(raw) || Number(raw) > 500) { say('Risers must be a whole number, or left blank.', 'error'); render(); return; }
        commitAttr({ risers: Number(raw) });
      });
      $('sk-stair-rise').addEventListener('change', () => optionalFeet('sk-stair-rise', 'rise_ft', 'Rise'));
      $('sk-stair-run').addEventListener('change', () => optionalFeet('sk-stair-run', 'run_ft', 'Run'));
      $('sk-stair-overhang').addEventListener('change', () => optionalFeet('sk-stair-overhang', 'overhang_ft', 'Overhang'));
      $('sk-stair-ceil').addEventListener('change', (e) => commitAttr({ ceiling_type: CEILING_TYPES.includes(e.target.value) ? e.target.value : '' }));
      $('sk-stair-base').addEventListener('change', () => {
        const raw = $('sk-stair-base').value.trim();
        if (!raw) { commitAttr({ base_in: '' }); return; }
        const v = parseLengthText(raw);
        if (!(v >= 0)) { say('Base molding must be a height like 3.5", or left blank.', 'error'); render(); return; }
        const inches = Math.round(v * 12 * 100) / 100;
        if (inches > 60) { say('Base molding must be 60 inches or less.', 'error'); render(); return; }
        commitAttr({ base_in: inches });
      });
      $('sk-stair-surface').addEventListener('change', () => optionalQty('sk-stair-surface', 'floor_surface_sf', 'Stair floor area'));
      $('sk-stair-perim').addEventListener('change', () => optionalQty('sk-stair-perim', 'floor_perimeter_ft', 'Stair edge length'));
      if ($('sk-stair-use-suggest')) {
        $('sk-stair-use-suggest').addEventListener('click', () => {
          const m = sel();
          if (!m || !M.isStair(m) || !editable) return;
          const sug = stairSuggestedQuantities({ ...m.attrs, polygon: m.vertices_pt });
          if (!sug) return;
          $('sk-stair-surface').value = String(sug.suggested_floor_surface_sf);
          $('sk-stair-perim').value = String(sug.suggested_floor_perimeter_ft);
          commitAttr({ floor_surface_sf: sug.suggested_floor_surface_sf, floor_perimeter_ft: sug.suggested_floor_perimeter_ft });
        });
      }
    }
    $('sk-carea').addEventListener('change', (e) => commitAttr({ ceiling_area_sf: Math.max(0, Number(e.target.value) || 0) }));
    $('sk-wallin').addEventListener('change', (e) => commitAttr({ wall_in: Math.max(0, Math.min(60, Number(e.target.value) || 0)) }));
    $('sk-wall-len').addEventListener('change', () => setWallLength());
    $('sk-wall-len').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); setWallLength(); } });
    $('sk-corner-mid').addEventListener('click', () => {
      const m = sel();
      if (!m || ui.seg == null || !editable) return;
      const a = M.wallStart(m, ui.seg); const b = M.wallEnd(m, ui.seg);
      insertCorner(m.id, ui.seg, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
    });
    $('sk-openings').addEventListener('click', (e) => {
      const b = e.target.closest('[data-remove-opening]');
      const m = sel();
      if (b && m && editable) act({ type: 'set-attrs', id: m.id, attrs: { openings: M.withoutOpening(m, b.dataset.removeOpening) } });
    });
  } else {
    $('sk-name').addEventListener('change', (e) => commitAttr({ name: e.target.value.trim().slice(0, 120) || 'Wall' }));
    $('sk-wall-len').addEventListener('change', () => setWallLength());
    $('sk-wall-len').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); setWallLength(); } });
    $('sk-corner-mid').addEventListener('click', () => {
      const m = sel();
      if (!m || ui.seg == null || !editable) return;
      const a = M.wallStart(m, ui.seg); const b = M.wallEnd(m, ui.seg);
      insertCorner(m.id, ui.seg, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
    });
    $('sk-openings').addEventListener('click', (e) => {
      const b = e.target.closest('[data-remove-opening]');
      const m = sel();
      if (b && m && editable) act({ type: 'set-attrs', id: m.id, attrs: { openings: M.withoutOpening(m, b.dataset.removeOpening) } });
    });
    $('sk-from-plans').addEventListener('click', fromPlans);
    $('sk-use-foot').addEventListener('click', () => {
      const n = Number(state.props && state.props.footprint_suggest_sf);
      if (!(n > 0)) return;
      setProps({ ...state.props, footprint_sf: n });
      say('Footprint is on the plan. Press Save. Nothing was written on a line.');
    });
  }
  $('sk-next-go').addEventListener('click', placeNext);
  $('sk-next-len').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); placeNext(); } });
  // Tab keeps moving focus through the page's buttons; it rotates only when the sheet (or nothing) has focus.
  const onSheet = (e) => e.target === document.body || !!(e.target.closest && e.target.closest('#sk-root'));
  document.addEventListener('keydown', (e) => {
    if (e.target.closest && e.target.closest('input, textarea, select')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    else if (e.key === '/' && !mod) { e.preventDefault(); canvas.fit(); }
    else if (e.key === '*' && !mod) { e.preventDefault(); canvas.zoomTo(ZOOM_100_PX_PER_FT); }
    else if (e.key === 'Enter' && e.altKey) { e.preventDefault(); if (isRoof) { ui.roofProps = true; render(); $('sk-roof-name')?.focus(); } else openProperties(); }
    else if (isRoof && e.key === '[' && sel() && (M.isFace(sel()) || M.isHole(sel()))) roofTransform('mirror');
    else if (isRoof && e.key === ']' && sel() && (M.isFace(sel()) || M.isHole(sel()))) roofTransform('flip');
    else if (!editable) return;
    else if (e.key === 'Escape') { if (state.drawing) act({ type: 'delete-markup', id: state.drawing }); setMode('select'); }
    else if (e.key === 'Enter') { if (!(e.target.closest && e.target.closest('button'))) act({ type: 'close-shape' }); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && ui.ribbon === 'ink') { if (ui.inkPick.length) { e.preventDefault(); deleteInk(); } }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId) { e.preventDefault(); deletePicked(); }
    else if (!isRoof && ui.block && e.key.startsWith('Arrow')) {
      const m = selRoom(); const b = curBlock(); if (!m || !b) return;
      const step = e.shiftKey ? 0.5 : 1 / 12;
      const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (!d) return;
      e.preventDefault();
      const nb = FX.nudgeBlock(b, d[0], d[1], m.vertices_pt, m.attrs.blocks || []);
      if (nb) setBlocks(m.id, (list) => list.map((x) => (x.id === b.id ? nb : x)));
    }
    else if (!isRoof && e.key.toLowerCase() === 'b' && !mod) addBlock();
    else if (!isRoof && mod && e.key.toLowerCase() === 'a' && onSheet(e)) { e.preventDefault(); setPicks(state.markups.filter((m) => M.isRoom(m) && !m.attrs.subroom_of).map((m) => m.id)); }
    else if (!isRoof && mod && e.key.toLowerCase() === 'g') { e.preventDefault(); if (picked().some((id) => byId(id)?.attrs?.group_id) && picked().length < 2) ungroupPicked(); else groupPicked(); }
    else if (!isRoof && mod && e.key.toLowerCase() === 'j') { e.preventDefault(); joinPicked(); }
    else if (!isRoof && e.key.toLowerCase() === 'm' && !mod) setMode('missing');
    else if (!isRoof && e.key.toLowerCase() === 'w' && !mod) setMode('window');
    else if (!isRoof && e.key.toLowerCase() === 'o' && !mod) setMode('opening');
    else if (!isRoof && e.key === 'F2') { const m = selRoom(); if (m) { e.preventDefault(); openRename(m.id); } }
    else if (!isRoof && e.key.toLowerCase() === 'd' && !mod) setMode('door');
    else if (!isRoof && e.key === 'Tab' && selRoom() && onSheet(e)) { e.preventDefault(); transform((st, id) => S.rotateGroup(st, id, e.shiftKey ? -90 : 90), 'Rotated.'); }
    else if (!isRoof && e.key === '[' && selRoom()) transform(S.mirrorGroup, 'Mirrored.');
    else if (!isRoof && e.key === ']' && selRoom()) transform(S.flipGroup, 'Flipped.');
    else if (!isRoof && mod && e.key.toLowerCase() === 'c' && selRoom() && onSheet(e) && !String(globalThis.getSelection?.() || '')) { if (copyRoom()) say('Copied.'); }
    else if (!isRoof && mod && e.key.toLowerCase() === 'x' && selRoom()) { e.preventDefault(); cutRoom(); }
    else if (!isRoof && mod && e.key.toLowerCase() === 'v' && ui.clip) { e.preventDefault(); pasteRoom(); }
  });
  window.addEventListener('beforeunload', (e) => { if (state.dirty || ui.hold) { e.preventDefault(); e.returnValue = ''; } });

  render();
  offerDraft();
  function fitScannedPlan() {
    if (isRoof || isExterior || !state.markups.some(m => m.attrs?.source === 'scan')) return false;
    return canvas.fitBounds(state.markups.flatMap(m => m.vertices_pt || []), 28);
  }
  const zoom = M.openingZoom(box, state.markups);
  setTimeout(() => { if (!fitScannedPlan()) canvas.zoomBy(zoom); }, 60); // the canvas fits the whole box on its first frame; then open on the drawing
  if (!editable) say(data.locked ? 'This estimate is locked. The sketch is read-only until it is unlocked.' : 'You can look at this sketch but not change it.');
}

if (typeof document !== 'undefined' && document.getElementById('sk-data')) {
  boot(JSON.parse(document.getElementById('sk-data').textContent));
}
