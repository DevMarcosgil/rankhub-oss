// public/field-sketch-model.js - the floor-plan sketch page's pure helpers: the blank-grid world, snapping, the undo / redo stack, the wire
// document the server stores, and the live numbers of a drawn room. No DOM, no network, no clock: the page (field-estimate-sketch.js) and the
// Node tests import this same file. The drawing engine itself is field-plan-state.js (reducer) and field-plan-canvas.js (canvas); this file
// only feeds them a page whose unit is one foot and reads their markups back out.
import { createPlanState } from './field-plan-state.js';
import { roomGeometry, shapeKind, segmentLengths, holeParent, autoTagRoof, DEFAULT_PITCH } from './field-sketch-math.js';
import { roomQuantities, DEFAULT_DOOR, DEFAULT_WINDOW, DEFAULT_OPENING } from './field-estimating-math.js';

// One synthetic sheet: a vertex is a point in feet, so the canvas labels edges in feet with no scale to set.
export const SKETCH_PAGE = { id: 1, status: 'ready', scale: { ft_per_pt: 1 } };
export const GRID_FT = 0.5; // the snap step and the minor grid line
export const MAJOR_FT = 1; // the major grid line
export const START_BOX = { w: 120, h: 120 }; // feet
export const GROW_MARGIN_FT = 10; // a corner closer than this to the edge grows the box
export const GROW_STEP_FT = 30;
export const ROOM_COLOR = '#1a73e8';
export const SUBROOM_COLOR = '#7c3aed';
export const FACE_COLOR = '#b45309';
export const HOLE_COLOR = '#0f766e';
export const STAIR_COLOR = '#6d28d9';
export const WALL_COLOR = '#1e3a5f';
export const OPENING_KINDS = ['door', 'window', 'opening'];
export const OPENING_WORD = { door: 'Door', window: 'Window', opening: 'Opening' };
const OPENING_DEFAULT = { door: DEFAULT_DOOR, window: DEFAULT_WINDOW, opening: DEFAULT_OPENING };
export const MISSING_TAG = 'missing_wall';

const fin = (v, fb = 0) => { const n = Number(v); return Number.isFinite(n) ? n : fb; };
const r6 = (n) => Math.round(n * 1e6) / 1e6;
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// ---------- the grid world ----------
// Which grid lines to draw at this zoom: `minor` and `major` are steps in feet (minor may be null). At close range it is the spec's 0.5 ft
// minor / 1 ft major; further out the steps widen so the picture never turns into a solid grey block.
export function gridSteps(pxPerFt) {
  const px = Number(pxPerFt);
  if (!(px > 0)) return { minor: null, major: 10 };
  if (px * GRID_FT >= 6) return { minor: GRID_FT, major: MAJOR_FT };
  for (const major of [1, 5, 10, 20, 50]) {
    if (major * px >= 10) return { minor: major * px / 5 >= 6 && major !== 1 ? major / 5 : null, major };
  }
  return { minor: null, major: 100 };
}

// Never shrinks. A corner nearer than the margin to the right or bottom edge grows the box by whole steps; the top and left edges are the
// origin (corners are kept at 0 or more, see clampPt).
export function growBox(box, markups, { margin = GROW_MARGIN_FT, step = GROW_STEP_FT } = {}) {
  let { w, h } = box;
  for (const m of markups || []) {
    for (const p of m.vertices_pt || []) {
      while (p[0] > w - margin) w += step;
      while (p[1] > h - margin) h += step;
    }
  }
  return w === box.w && h === box.h ? box : { w, h };
}
export const snapToGrid = (pt, grid = GRID_FT) => [r6(Math.round(pt[0] / grid) * grid), r6(Math.round(pt[1] / grid) * grid)];
export const clampPt = (pt) => [Math.max(0, pt[0]), Math.max(0, pt[1])];
// The zoom to apply once on load, from the whole-box fit: an empty sketch opens on a room-sized window around the centre; a drawn one
// zooms in until its farthest corner from the centre still fits.
export function openingZoom(box, markups) {
  const cx = box.w / 2; const cy = box.h / 2;
  let far = 0;
  for (const m of markups || []) for (const p of m.vertices_pt || []) far = Math.max(far, Math.abs(p[0] - cx), Math.abs(p[1] - cy));
  if (!far) return 2.5;
  return Math.max(1, Math.min(4, (0.46 * Math.min(box.w, box.h)) / far));
}

// ---------- feet and inches ----------
// 12.5 -> 12' 6"; 8 -> 8'; 0.5 -> 6"; for the length boxes (the labels on the canvas use lengthText). parseLengthText reads it back.
export function lengthInputText(ft) {
  const n = Number(ft);
  if (!Number.isFinite(n)) return '';
  const total = Math.round(Math.abs(n) * 12);
  const feet = Math.floor(total / 12); const inch = total % 12;
  if (!feet && !inch) return '0"';
  return `${feet ? `${feet}'` : ''}${feet && inch ? ' ' : ''}${inch ? `${inch}"` : ''}`;
}

// ---------- undo / redo ----------
// The history keeps whole markup lists (they are never mutated in place, so a list is a snapshot). push() before a change, undo() and
// redo() give back the list to show and move the current one to the other stack.
export function createHistory(limit = 100) { return { undo: [], redo: [], limit }; }
export function pushHistory(h, markups) {
  h.undo.push(markups);
  if (h.undo.length > h.limit) h.undo.shift();
  h.redo.length = 0;
}
export const canUndo = (h) => h.undo.length > 0;
export const canRedo = (h) => h.redo.length > 0;
export function undoHistory(h, current) {
  if (!h.undo.length) return null;
  const back = h.undo.pop();
  h.redo.push(current);
  return back;
}
export function redoHistory(h, current) {
  if (!h.redo.length) return null;
  const fwd = h.redo.pop();
  h.undo.push(current);
  return fwd;
}

// ---------- the wire document ----------
let counter = 0;
export function newId() {
  counter += 1;
  return `s${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const isDrawn = (state, m) => m.type === 'area' && m.vertices_pt.length >= 3 && m.id !== state.drawing;
const segTags = (m) => m.vertices_pt.map((_, i) => (m.seg_tags[i] == null || m.seg_tags[i] === '' ? null : String(m.seg_tags[i])));

// The markup as the server's wire row (the shape field-sketch-math.js and saveSketch read).
export function wireOf(m) {
  return {
    id: String(m.id), type: 'area', vertices_pt: m.vertices_pt.map((p) => [r6(p[0]), r6(p[1])]),
    appearance: { closed: true, seg_tags: segTags(m), attrs: JSON.parse(JSON.stringify(m.attrs || {})) },
  };
}
// What sketch-save takes as `data` (as a JSON string): the finished shapes, never the one still being drawn.
export function buildDocument(state, gridFt = GRID_FT) {
  const doc = { markups: state.markups.filter((m) => isDrawn(state, m)).map(wireOf), units: state.units === 'ft' ? 'ft' : 'ftin', grid_ft: gridFt };
  if (state.props && Object.keys(state.props).length) doc.props = state.props;
  if (Array.isArray(state.annotations)) doc.annotations = state.annotations;
  return doc;
}
// The saved document -> a plan state on the synthetic sheet. Shape ids stay the ones the server stores (area links and subroom links use them).
export function loadState(doc, { idgen = newId } = {}) {
  const rows = Array.isArray(doc?.markups) ? doc.markups : [];
  const s = createPlanState({ pages: [SKETCH_PAGE], markups: rows.map((r) => ({ ...r, page_id: SKETCH_PAGE.id })) }, { idgen });
  const markups = s.markups.map((m, i) => ({ ...m, id: String(rows[i].id), server_id: null, color: m.attrs.kind === 'stair' ? STAIR_COLOR : m.attrs.kind === 'wall' ? WALL_COLOR : m.attrs.subroom_of ? SUBROOM_COLOR : ROOM_COLOR }));
  return { ...s, markups, units: doc?.units === 'ft' ? 'ft' : 'ftin', color: ROOM_COLOR, dirty: false, props: doc?.props && typeof doc.props === 'object' ? doc.props : {}, annotations: Array.isArray(doc?.annotations) ? doc.annotations : [] };
}

// ---------- rooms: defaults, names, subrooms ----------
const roomName = (n) => `Room ${n}`;
export function nextRoomName(markups) {
  let max = 0;
  for (const m of markups) { const g = /^Room (\d+)$/.exec(String(m.attrs?.name || '')); if (g) max = Math.max(max, Number(g[1])); }
  return roomName(max + 1);
}
// A shape the reducer just made has no kind yet. On a floor sketch it becomes a room with the usual 8 ft flat ceiling (a subroom joins its
// parent). On a roof sketch (sketch: 'roof') it becomes a roof face at 6/12, or a hole cut from the face it sits on when mode is 'hole'
// (a hole that sits on no face is dropped, and settle says so in state.message). Drops subroom links whose room is gone and holes whose
// face is gone. Returns the same state when nothing changes.
export function settle(state, { parentId = null, sketch = 'floor', mode = 'face' } = {}) {
  const ids = new Set(state.markups.map((m) => m.id));
  let changed = false;
  let dropped = false;
  const named = (base) => nextShapeName(state.markups, base);
  const markups = state.markups.flatMap((m) => {
    if (m.type !== 'area') return [m];
    if (!m.attrs.kind) {
      if (sketch === 'exterior') {
        if (m.id === state.drawing) return [m];
        changed = true;
        return [{ ...m, color: WALL_COLOR, attrs: { ...m.attrs, kind: 'wall', name: m.attrs.name || named('Wall'), level: m.attrs.level || 'drawn' } }];
      }
      if (sketch === 'roof') {
        if (m.id === state.drawing) return [m];
        changed = true;
        if (mode === 'hole') {
          const parent = holeParent(state.markups.map(wireOf), wireOf(m));
          if (!parent) { dropped = true; return []; }
          return [{ ...m, color: HOLE_COLOR, attrs: { ...m.attrs, kind: 'hole', name: named('Hole'), parent } }];
        }
        const typed = Number(state.props?.pitch);
        const pitch = Number.isInteger(typed) && typed >= 0 && typed <= 18 ? typed : DEFAULT_PITCH;
        return [{ ...m, color: FACE_COLOR, attrs: { ...m.attrs, kind: 'roof_face', name: named('Face'), pitch } }];
      }
      changed = true;
      const parent = parentId && ids.has(parentId) ? state.markups.find((x) => x.id === parentId) : null;
      const base = { kind: 'room', name: parent ? `${parent.attrs.name || 'Room'} subroom` : nextRoomName(state.markups), ceiling_ft: 8, ceiling_type: 'flat' };
      return [{ ...m, color: parent ? SUBROOM_COLOR : ROOM_COLOR, attrs: { ...m.attrs, ...base, ...(parent ? { subroom_of: parent.id } : {}) } }];
    }
    if (m.attrs.subroom_of && !ids.has(m.attrs.subroom_of)) {
      changed = true;
      const { subroom_of: _gone, ...rest } = m.attrs;
      return [{ ...m, color: ROOM_COLOR, attrs: rest }];
    }
    if (m.attrs.kind === 'hole' && m.attrs.parent && !ids.has(m.attrs.parent)) { changed = true; return []; }
    return [m];
  });
  if (!changed) return state;
  const keep = new Set(markups.map((m) => m.id));
  return { ...state, markups, selectedId: state.selectedId && keep.has(state.selectedId) ? state.selectedId : null, ...(dropped ? { message: 'A hole has to sit on a roof face. Draw it inside a face.' } : {}) };
}
// "Face 3" / "Hole 2": the next free number for that base among the shapes already named so.
export function nextShapeName(markups, base) {
  let max = 0;
  for (const m of markups) { const g = new RegExp(`^${base} (\\d+)(?: |$)`).exec(String(m.attrs?.name || '')); if (g) max = Math.max(max, Number(g[1])); }
  return `${base} ${max + 1}`;
}

// ---------- roofs ----------
export const isFace = (m) => m.type === 'area' && m.attrs?.kind === 'roof_face';
export const isHole = (m) => m.type === 'area' && m.attrs?.kind === 'hole';
export const isWall = (m) => m.type === 'area' && m.attrs?.kind === 'wall';
// Wire rows (a preset's faces) -> markups on the sketch's sheet, added after the ones already drawn, new ids kept as given.
export function withShapes(state, rows) {
  const s = createPlanState({ pages: [SKETCH_PAGE], markups: rows.map((r) => ({ ...r, page_id: SKETCH_PAGE.id })) }, { idgen: state.idgen });
  const fresh = s.markups.map((m, i) => ({ ...m, id: String(rows[i].id), server_id: null, color: m.attrs.kind === 'stair' ? STAIR_COLOR : m.attrs.kind === 'hole' ? HOLE_COLOR : m.attrs.kind === 'wall' ? WALL_COLOR : m.attrs.kind === 'room' ? (m.attrs.subroom_of ? SUBROOM_COLOR : ROOM_COLOR) : FACE_COLOR }));
  return { ...state, markups: [...state.markups, ...fresh], selectedId: fresh.length ? fresh[0].id : state.selectedId, dirty: true };
}
// Where a new preset goes: right of everything already drawn (a 4 ft gap), else near the top-left corner.
export function presetOrigin(markups, gap = 4) {
  let right = null;
  let top = null;
  for (const m of markups) for (const p of m.vertices_pt || []) { right = right == null ? p[0] : Math.max(right, p[0]); top = top == null ? p[1] : Math.min(top, p[1]); }
  return right == null ? [10, 10] : [Math.round((right + gap) * 2) / 2, Math.round(top * 2) / 2];
}
// Run the auto-tagger over the whole roof and write the result into the markups (edges set by hand stay). Returns the same state when
// nothing changes.
export function autoTagState(state) {
  const changed = autoTagRoof(state.markups.filter((m) => m.type === 'area' && m.id !== state.drawing).map(wireOf));
  const ids = Object.keys(changed);
  if (!ids.length) return state;
  return { ...state, dirty: true, markups: state.markups.map((m) => (changed[m.id] ? { ...m, seg_tags: changed[m.id].slice(0, m.vertices_pt.length) } : m)) };
}
// A tag chosen by hand: the edge keeps it (attrs.tag_locked lists the edges the auto-tagger must leave alone). tag '' = no tag.
export function manualTag(m, seg, tag) {
  const locked = new Set(Array.isArray(m.attrs.tag_locked) ? m.attrs.tag_locked : []);
  locked.add(seg);
  return [{ type: 'set-seg-tag', id: m.id, index: seg, tag: tag || null }, { type: 'set-attrs', id: m.id, attrs: { tag_locked: [...locked].sort((a, b) => a - b) } }];
}
// Hand the edge back to the auto-tagger.
export function releaseTag(m, seg) {
  const locked = (Array.isArray(m.attrs.tag_locked) ? m.attrs.tag_locked : []).filter((i) => i !== seg);
  return [{ type: 'set-attrs', id: m.id, attrs: { tag_locked: locked } }];
}

// ---------- walls and openings ----------
export const segCountOf = (m) => m.vertices_pt.length;
export function wallLengths(m) { return segmentLengths(m.vertices_pt, true); }
export const wallStart = (m, seg) => m.vertices_pt[seg];
export const wallEnd = (m, seg) => m.vertices_pt[(seg + 1) % m.vertices_pt.length];

// The size an opening of this kind has when the boxes are empty: the same defaults the quantity math uses.
export function openingDefaults(kind) {
  const d = OPENING_DEFAULT[kind] || DEFAULT_OPENING;
  return { w_ft: d.width_ft, h_ft: d.height_ft };
}
// The row for attrs.openings. w / h / at are feet (a number); at_ft is the distance from the wall's first corner to the opening's near edge,
// kept inside the wall; `centre` (the distance along the wall where the opening should be centred) is used when no offset is given.
export function makeOpening(m, seg, kind, { w_ft, h_ft, at_ft, centre, count = 1, id = newId() } = {}) {
  const def = openingDefaults(kind);
  const w = w_ft > 0 ? w_ft : def.w_ft;
  const h = h_ft > 0 ? h_ft : def.h_ft;
  const len = wallLengths(m)[seg] || 0;
  let at = Number.isFinite(at_ft) ? at_ft : Number.isFinite(centre) ? centre - w / 2 : (len - w) / 2;
  at = Math.max(0, Math.min(Math.max(0, len - w), at));
  return { id, seg, kind, w_ft: r2(w), h_ft: r2(h), at_ft: r2(at), count: Math.max(1, Math.round(count)) };
}
export const openingsOf = (m) => (Array.isArray(m.attrs.openings) ? m.attrs.openings : []);
export const openingsOnWall = (m, seg) => openingsOf(m).filter((o) => o.seg === seg);
// An openings list with one row added or removed (a list for set-attrs).
export const withOpening = (m, row) => [...openingsOf(m), row];
export const withoutOpening = (m, id) => openingsOf(m).filter((o) => o.id !== id);

// ---------- partition walls (drawn inside a room) ----------
// A partition lives in its room's attrs.partitions: { id, a: [x, y], b: [x, y], height_ft }. It is not a markup of
// its own, so it saves, undoes and copies with the room. The default height is 8 ft, the usual room height.
export const PARTITION_DEFAULT_HEIGHT_FT = 8;
export const partitionsOf = (m) => (Array.isArray(m?.attrs?.partitions) ? m.attrs.partitions : []);
export function partitionRow(a, b, { id = newId(), height_ft = PARTITION_DEFAULT_HEIGHT_FT } = {}) {
  return { id, a: [r6(Number(a[0]) || 0), r6(Number(a[1]) || 0)], b: [r6(Number(b[0]) || 0), r6(Number(b[1]) || 0)], height_ft: Math.max(0, fin(height_ft, PARTITION_DEFAULT_HEIGHT_FT)) };
}
export const withPartition = (m, row) => [...partitionsOf(m), row];
export const withoutPartition = (m, id) => partitionsOf(m).filter((p) => p.id !== id);

// ---------- the stale-save decision ----------
// When a sketch save is refused (409) because the estimate moved on, the page fetches the saved drawing and asks
// this: is the saved drawing still the one this page loaded (only lines or totals changed elsewhere)? 'same'
// means the page may take the fresh revision and save its drawing over nothing; 'changed' means someone else's
// drawing is there now and the person must choose. A missing document reads as an empty drawing.
export function sketchSaveConflict(base, fresh) {
  const canon = (doc) => JSON.stringify((doc && Array.isArray(doc.markups) ? doc.markups : []).map((m) => JSON.stringify(m)).sort());
  return canon(base) === canon(fresh) ? 'same' : 'changed';
}

// The point at the far end of wall `seg` after the wall is made `ft` long: the end corner slides along the wall's own direction.
export function lengthenWall(m, seg, ft) {
  const a = wallStart(m, seg);
  const b = wallEnd(m, seg);
  const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (!(ft > 0)) return null;
  const dir = d > 0 ? [(b[0] - a[0]) / d, (b[1] - a[1]) / d] : [1, 0];
  return [r6(a[0] + dir[0] * ft), r6(a[1] + dir[1] * ft)];
}
// The next corner of a shape being drawn, `ft` along the last wall's direction (east for the first wall), after an optional quarter turn.
export function nextCorner(m, ft, turn = 'straight') {
  if (!(ft > 0) || !m.vertices_pt.length) return null;
  const v = m.vertices_pt;
  const last = v[v.length - 1];
  let dir = [1, 0];
  if (v.length >= 2) {
    const dx = last[0] - v[v.length - 2][0];
    const dy = last[1] - v[v.length - 2][1];
    const d = Math.hypot(dx, dy);
    if (d > 0) dir = [dx / d, dy / d];
  }
  if (turn === 'right') dir = [-dir[1], dir[0]]; // screen y runs down, so this is a clockwise quarter turn
  else if (turn === 'left') dir = [dir[1], -dir[0]];
  return [r6(last[0] + dir[0] * ft), r6(last[1] + dir[1] * ft)];
}
// The point on wall `seg` nearest to `pt` and its distance from the wall's first corner.
export function alongWall(m, seg, pt) {
  const a = wallStart(m, seg);
  const b = wallEnd(m, seg);
  const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
  const t = l2 ? Math.max(0, Math.min(1, ((pt[0] - a[0]) * (b[0] - a[0]) + (pt[1] - a[1]) * (b[1] - a[1])) / l2)) : 0;
  return { t, dist: Math.sqrt(l2) * t, pt: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])] };
}

// ---------- live numbers ----------
export const isRoom = (m) => m.type === 'area' && shapeKind(wireOf(m)) === 'room';
export const isStair = (m) => m.type === 'area' && m.attrs?.kind === 'stair';
// The quantities the saved area will have (the same code the server runs): Walls, WallsSubs, Floor, Ceiling, Volume, Doors, Windows,
// Openings, MissingWalls, PerimeterFloor, PerimeterCeiling, InsideCorners, OutsideCorners.
export function shapeQuantities(m, props = null) {
  if (!m || m.vertices_pt.length < 3) return null;
  const q = roomQuantities(roomGeometry(wireOf(m), props));
  if (q) q.Fixtures = m.attrs && Array.isArray(m.attrs.blocks) ? m.attrs.blocks.length : 0;
  return q;
}
export function floorTotal(state) {
  let sf = 0;
  let rooms = 0;
  for (const m of state.markups) {
    if (!isDrawn(state, m) || !isRoom(m)) continue;
    sf += shapeQuantities(m).Floor;
    rooms += 1;
  }
  return { floor_sf: r2(sf), rooms };
}

// ---------- the blank-grid background for mountPlanCanvas ----------
// getBox() -> { w, h } in feet (the world box); the page's synthetic sheet makes a point a foot, so toWorld / fromWorld are the identity.
// `decorate(ctx, pxPerFt)` paints over the grid (room names, openings) in the same world units. colors: { paper, line, ink } CSS colours.
export function gridBackground(getBox, { colors = {}, decorate = null, showGrid = null } = {}) {
  const paper = colors.paper || 'rgb(255,255,255)';
  const line = colors.line || 'rgb(148,163,184)';
  return {
    size: () => { const b = getBox(); return { w: b.w, h: b.h }; },
    toWorld: (pt) => [pt[0], pt[1]],
    fromWorld: (w) => [w[0], w[1]],
    draw(ctx) {
      const b = getBox();
      const t = typeof ctx.getTransform === 'function' ? ctx.getTransform() : { a: 1 };
      const dpr = (typeof globalThis.devicePixelRatio === 'number' && globalThis.devicePixelRatio) || 1;
      const px = (t.a || 1) / dpr; // CSS pixels per foot
      const { minor, major } = gridSteps(px);
      ctx.fillStyle = paper;
      ctx.fillRect(0, 0, b.w, b.h);
      const lines = (step, alpha) => {
        if (!step) return;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = 1 / px;
        ctx.strokeStyle = line;
        ctx.beginPath();
        for (let x = 0; x <= b.w + 1e-9; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, b.h); }
        for (let y = 0; y <= b.h + 1e-9; y += step) { ctx.moveTo(0, y); ctx.lineTo(b.w, y); }
        ctx.stroke();
      };
      if (!showGrid || showGrid()) {
        ctx.save();
        lines(minor, 0.22);
        lines(major, 0.5);
        ctx.restore();
      }
      if (decorate) decorate(ctx, px);
    },
  };
}
