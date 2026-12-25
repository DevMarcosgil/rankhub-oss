// public/field-plan-state.js - the plan takeoff editor's pure state and reducer. No DOM, no network, no clock: the browser editor
// (field-plan.js + field-plan-canvas.js) and the Node tests import this same file, and a floor-plan estimate editor can reuse it
// with a blank-grid background.
//
// Points are PDF points (see field-plan-coords.js). A markup in state:
//   { id (client uuid), server_id (number|null), page_id, type: length|area|count, subject, label, color '#rrggbb',
//     vertices_pt: [[x,y],...], vertex_ids: [id per vertex], seg_tags: [tag|null per segment], attrs: {}, closed }
// A segment is the stretch between two neighbouring vertices; a closed shape (3+ vertices) has one more, from the last back to the
// first. On the wire (serializePage) vertices_pt stays [[x,y]] and id is the server number or null; vertex_ids, seg_tags, attrs and
// closed travel inside `appearance`, which the server stores as an opaque object (2000 characters of JSON at most).
import { dimensionSize, dimensionGeometry, COUNT_STYLES, planSlopeFactor, slopePitch, depthFeet, depthQuantities, pathLengthFt, isPlanRing, cutoutError, spaceBoundaryError, areaSqft, planQuantityTotals, ratioText } from './field-plan-math.js';
import { lengthText } from './field-labels.js';

const TOOLS = ['select', 'length', 'polylength', 'perimeter', 'area', 'fill', 'count', 'diameter', 'radius', 'sector', 'angle', 'legend'];
const UNITS = ['ftin', 'ft'];
const DEFAULT_COLOR = '#e8590c';
const APPEARANCE_MAX = 1900; // the server cap is 2000 characters of JSON; stay under it
const SUBJECT_DEFAULT = { length: 'Length', polylength: 'Polylength', perimeter: 'Perimeter', area: 'Area', count: 'Count', diameter: 'Diameter', radius: 'Radius', sector: 'Sector radius', angle: 'Angle', legend: 'Legend' };

let counter = 0;
function defaultIdgen() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  counter += 1;
  return `m${Date.now().toString(36)}-${counter}-${Math.random().toString(36).slice(2, 10)}`;
}

const isPt = (p) => Array.isArray(p) && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]));
const HEX = /^#[0-9a-fA-F]{6}$/;

// ---------- lengths typed by the user ----------
// "12'6\"", "12'", "6\"", "12 ft 3 in", "12.5" (feet), "40 ft" -> feet; NaN when it is not a positive length.
export function parseLengthText(text) {
  const s = String(text ?? '').trim().toLowerCase();
  if (!s) return NaN;
  let m = /^(\d+(?:\.\d+)?)\s*(?:'|ft|feet|foot)\s*(?:(\d+(?:\.\d+)?)\s*(?:"|in|inch|inches)?)?$/.exec(s);
  if (m) return Number(m[1]) + (m[2] ? Number(m[2]) / 12 : 0);
  m = /^(\d+(?:\.\d+)?)\s*(?:"|in|inch|inches)$/.exec(s);
  if (m) return Number(m[1]) / 12;
  m = /^(\d+(?:\.\d+)?)$/.exec(s);
  return m ? Number(m[1]) : NaN;
}

// ---------- values ----------
export function ftPerPtOf(page) {
  const n = Number(page?.scale?.ft_per_pt);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Same rules as the server's derivedValues: length -> ft, area -> sq ft, count -> number of points. No scale: length and area are null.
export function markupMetrics(m, ftPerPt) {
  const has = Number.isFinite(ftPerPt) && ftPerPt > 0;
  return {
    ft: m.type === 'length' && has ? pathLengthFt(m.vertices_pt, ftPerPt, m.attrs) : null,
    sqft: m.type === 'area' && !m.attrs?.space_name && has ? areaSqft(m.vertices_pt, ftPerPt, m.attrs?.cutouts, m.attrs?.slope) : null,
    count: m.type === 'count' && !m.attrs?.legend ? m.vertices_pt.length : null,
  };
}

export function markupLengthText(feet, m, fallbackUnits) {
  if (!Number.isFinite(feet)) return '';
  const unit = m.attrs?.length_unit;
  const factors = { in: 12, m: 0.3048, cm: 30.48, mm: 304.8 };
  if (Object.hasOwn(factors, unit)) return `${Number((feet * factors[unit]).toFixed(2))} ${unit}`;
  return lengthText(feet, unit === 'ft' || unit === 'ftin' ? unit : fallbackUnits);
}

function primaryValue(m, v, ftPerPt, units) {
  if (m.attrs?.legend) return 'Sheet legend';
  if (m.attrs?.space_name) return m.attrs.space_name;
  if (m.attrs?.path_kind === 'angle') {
    const angle = dimensionGeometry('angle', m.vertices_pt);
    return angle ? `${Number(angle.degrees.toFixed(2))}°` : '';
  }
  if (m.type === 'count') return String(v.count);
  if (!(ftPerPt > 0)) return 'no scale';
  return m.type === 'length' ? markupLengthText(v.ft, m, units) : `${Math.round(v.sqft)} sq ft`;
}

export function valueText(m, ftPerPt, units = 'ftin') {
  const v = markupMetrics(m, ftPerPt);
  const base = primaryValue(m, v, ftPerPt, units);
  const q = depthQuantities(m.type, v.ft, v.sqft, m.attrs?.depth);
  if (q.volume_cuft != null) return `${base} · ${q.volume_cuft} cu ft`;
  if (q.wall_area_sqft != null) return `${base} · ${q.wall_area_sqft} sq ft wall`;
  return base;
}

// A caption belongs to the drawing. The markup list, exports and takeoff totals keep the measured quantities.
export function measurementCaption(m, ftPerPt, units) {
  if (m.attrs?.space_name) return m.attrs.space_name;
  const a = m.attrs || {}, v = markupMetrics(m, ftPerPt);
  const parts = [a.caption_label && m.label, a.caption_subject && m.subject];
  const primary = a.caption_value ?? (m.type !== 'count');
  if (primary && (ftPerPt > 0 || m.type === 'count' || a.path_kind === 'angle')) {
    const value = primaryValue(m, v, ftPerPt, units);
    parts.push(m.type === 'count' ? `${value} total` : value);
  }
  const q = depthQuantities(m.type, v.ft, v.sqft, a.depth);
  if ((a.caption_volume ?? primary) && q.volume_cuft != null) parts.push(`${q.volume_cuft} cu ft`);
  if ((a.caption_wall_area ?? primary) && q.wall_area_sqft != null) parts.push(`${q.wall_area_sqft} sq ft wall`);
  if (a.caption_depth && Number.isFinite(depthFeet(a.depth))) parts.push(`${a.depth.value} ${a.depth.unit} depth`);
  if (a.caption_slope && Number.isFinite(slopePitch(a.slope))) {
    const suffix = { pitch: '/12', grade: '%', degrees: '°' }[a.slope.unit];
    parts.push(`${Number(a.slope.value.toFixed(3))}${suffix} slope`);
  }
  if (m.type === 'area' && ftPerPt > 0 && m.vertices_pt.length) {
    if (a.caption_perimeter) {
      const feet = pathLengthFt(m.vertices_pt, ftPerPt, { path_kind: 'perimeter' });
      parts.push(`${markupLengthText(feet, m, units)} perimeter`);
    }
    for (const [axis, flag, suffix] of [[0, 'caption_width', 'wide'], [1, 'caption_height', 'high']]) {
      if (!a[flag]) continue;
      const coords = m.vertices_pt.map(p => p[axis]);
      const span = (Math.max(...coords) - Math.min(...coords)) * ftPerPt;
      parts.push(`${markupLengthText(span, m, units)} ${suffix}`);
    }
  }
  return parts.filter(Boolean).join(' · ');
}

export const lengthCaption = measurementCaption;

// Per-subject totals over the given markups, each measured with its own sheet's scale.
function totalsOf(state, markups) {
  const rows = markups.filter(m => !m.attrs?.legend).map((m) => {
    const v = markupMetrics(m, ftPerPtOf(state.pages.find((p) => p.id === m.page_id)));
    return { page_id: m.page_id, vertices_pt: m.vertices_pt, type: m.type, space_name: m.attrs?.space_name, subject: m.subject, value_ft: v.ft, value_sqft: v.sqft, count_n: v.count, ...depthQuantities(m.type, v.ft, v.sqft, m.attrs?.depth) };
  });
  return planQuantityTotals(rows);
}
// The whole plan: every markup on every sheet.
// The JSON reply of a plan action (POST /field/plan?format=json) is { state, ok, action, ...result, flash }: the action's
// result rides at the top level, there is no `result` wrapper. Live defect 2026-10-31 (v2026.10.31.25): the page read
// json.result and every action (status poll, scale, save, draft) got undefined. One helper, tested, so the shape is pinned.
export function actionResult(json) {
  if (!json || typeof json !== 'object') return {};
  return json;
}

export function displayTakeoffTotals(r, system, units) {
  const metric = system === 'metric';
  const format = (value, power) => Number((value * (metric ? 0.3048 ** power : 1)).toFixed(3));
  const areaUnit = metric ? 'm²' : 'sq ft', volumeUnit = metric ? 'm³' : 'cu ft';
  const length = metric ? `${format(r.length_ft, 1)} m` : lengthText(r.length_ft, units);
  const areas = [
    r.area_sqft ? `${format(r.area_sqft, 2)} ${areaUnit}` : '',
    r.wall_area_sqft != null ? `${format(r.wall_area_sqft, 2)} ${areaUnit} wall` : '',
    r.volume_cuft != null ? `${format(r.volume_cuft, 3)} ${volumeUnit}` : '',
  ];
  return [r.length_ft ? length : '', areas.filter(Boolean).join(' · '), r.count ? String(r.count) : ''];
}

export function planTotals(state) {
  return totalsOf(state, state.markups);
}
// Old name of planTotals, kept so an importer written against it keeps working.
export const pageTotals = planTotals;
// This sheet only (state.pageId).
export function sheetTotals(state) {
  return totalsOf(state, state.markups.filter((m) => m.page_id === state.pageId));
}
// The scales embedded in the current sheet's PDF (Bluebeam /VP viewports) for the scale panel: [{ id, name, ratio_text }].
export function pageViewports(state) {
  const page = state.pages.find((p) => p.id === state.pageId);
  const list = Array.isArray(page?.pdf_viewports) ? page.pdf_viewports : [];
  return list
    .filter((v) => v && v.id != null && Number(v.ft_per_pt) > 0)
    .map((v) => ({ id: String(v.id), name: v.name ? String(v.name) : 'Untitled', ratio_text: v.ratio_text ? String(v.ratio_text) : ratioText(Number(v.ft_per_pt)) }));
}

// ---------- shape helpers ----------
const segCount = (n, closed) => (closed && n >= 3 ? n : Math.max(0, n - 1));
function fitTags(tags, want) {
  const out = (tags || []).slice(0, want).map((t) => (t == null || t === '' ? null : String(t)));
  while (out.length < want) out.push(null);
  return out;
}
const replaceMarkup = (state, id, fn) => ({ ...state, markups: state.markups.map((m) => (m.id === id ? fn(m) : m)) });
const markupById = (state, id) => state.markups.find((m) => m.id === id) || null;
const touch = (state, pageId) => ({ ...state, dirty: true, dirtyPages: { ...state.dirtyPages, [pageId]: true } });

function fromWire(row, pageId, idgen) {
  const a = row.appearance && typeof row.appearance === 'object' && !Array.isArray(row.appearance) ? row.appearance : {};
  const verts = (row.vertices_pt || []).filter(isPt).map((p) => [Number(p[0]), Number(p[1])]);
  const attrs = a.attrs && typeof a.attrs === 'object' && !Array.isArray(a.attrs) ? { ...a.attrs } : {};
  // Older clients could store arbitrary appearance metadata. Only recognized rings are geometry.
  if (attrs.cutouts !== undefined && (row.type !== 'area' || cutoutError(verts, attrs.cutouts))) delete attrs.cutouts;
  if (dimensionSize(attrs.path_kind) && (row.type !== 'length' || !dimensionGeometry(attrs.path_kind, verts))) delete attrs.path_kind;
  if (attrs.count_style != null && (row.type !== 'count' || !COUNT_STYLES.includes(attrs.count_style))) delete attrs.count_style;
  if (attrs.slope != null && (row.type === 'count' || attrs.path_kind || !Number.isFinite(slopePitch(attrs.slope)))) delete attrs.slope;
  if (attrs.depth != null && (row.type === 'count' || attrs.path_kind === 'angle' || !Number.isFinite(depthFeet(attrs.depth)))) delete attrs.depth;
  const perimeter = row.type === 'length' && a.attrs?.path_kind === 'perimeter';
  const closed = perimeter || (typeof a.closed === 'boolean' ? a.closed : row.type === 'area');
  return {
    id: idgen(),
    server_id: row.id == null || row.id === '' ? null : Number(row.id),
    page_id: pageId,
    type: row.type,
    subject: row.subject == null ? '' : String(row.subject),
    label: row.label == null ? '' : String(row.label),
    color: HEX.test(String(row.color || '')) ? String(row.color).toLowerCase() : DEFAULT_COLOR,
    vertices_pt: verts,
    vertex_ids: Array.isArray(a.vertex_ids) && a.vertex_ids.length === verts.length ? a.vertex_ids.map(String) : verts.map(() => idgen()),
    seg_tags: fitTags(a.seg_tags, segCount(verts.length, closed)),
    attrs,
    closed,
  };
}

function complete(m) {
  if (dimensionSize(m.attrs?.path_kind)) return !!dimensionGeometry(m.attrs.path_kind, m.vertices_pt);
  return m.vertices_pt.length >= (isPlanRing(m) ? 3 : m.type === 'length' ? 2 : 1);
}

function toWire(m) {
  const closed = isPlanRing(m) || !!m.closed;
  /** @type {{ vertex_ids?: any, seg_tags?: any, attrs: any, closed: boolean }} */
  let appearance = { vertex_ids: m.vertex_ids, seg_tags: m.seg_tags, attrs: m.attrs, closed };
  // A long shape would burst the server's appearance cap. Vertex ids are regenerated on load, so they go first, then empty tags.
  if (JSON.stringify(appearance).length > APPEARANCE_MAX) appearance = { seg_tags: m.seg_tags, attrs: m.attrs, closed };
  if (JSON.stringify(appearance).length > APPEARANCE_MAX && m.seg_tags.every((t) => t == null)) appearance = { attrs: m.attrs, closed };
  return {
    id: m.server_id ?? null, type: m.type, subject: m.subject, label: m.label, color: m.color.toLowerCase(),
    vertices_pt: m.vertices_pt.map((p) => [p[0], p[1]]), appearance,
  };
}

// The plan-save payload for one sheet: that sheet's finished markups, the measure revision.
export function serializePage(state, pageId) {
  return { page_id: pageId, revision: state.revision, markups: state.markups.filter((m) => m.page_id === pageId && complete(m)).map(toWire) };
}

// The plan-draft payload: every sheet's finished markups plus the display units.
export function draftPayload(state) {
  const pages = {};
  for (const p of state.pages) pages[p.id] = serializePage(state, p.id).markups;
  return { pages, units: state.units };
}

// ---------- state ----------
export function createPlanState(data, opts = {}) {
  const idgen = opts.idgen || defaultIdgen;
  const pages = (data.pages || []).map((p) => ({ ...p }));
  const first = pages.find((p) => p.status === 'ready') || pages[0];
  const markups = [];
  for (const row of data.markups || []) {
    if (pages.some((p) => p.id === Number(row.page_id))) markups.push(fromWire(row, Number(row.page_id), idgen));
  }
  return {
    idgen, pages, markups, pageId: first ? first.id : null, tool: 'select', drawing: null, selectedId: null,
    subject: '', label: '', color: DEFAULT_COLOR, units: 'ftin', snap: { ortho: false, points: true },
    revision: Number(data.measure?.revision ?? 0), dirty: false, dirtyPages: {}, message: '', messageFor: null,
  };
}

function finishDraft(state) {
  if (!state.drawing) return state;
  const m = markupById(state, state.drawing);
  if (!m) return { ...state, drawing: null };
  if (!complete(m)) return { ...state, drawing: null, markups: state.markups.filter((x) => x.id !== m.id) };
  const closed = isPlanRing(m) || m.closed;
  return { ...replaceMarkup({ ...state, drawing: null }, m.id, (x) => ({ ...x, closed, seg_tags: fitTags(x.seg_tags, segCount(x.vertices_pt.length, closed)) })) };
}

function pushPoint(state, m, pt) {
  const verts = [...m.vertices_pt, pt];
  return replaceMarkup(state, m.id, (x) => ({ ...x, vertices_pt: verts, vertex_ids: [...x.vertex_ids, state.idgen()], seg_tags: fitTags(x.seg_tags, segCount(verts.length, x.closed)) }));
}

// Presets copy drawing properties. Coordinates, cutouts, quantities and markup identities belong to one drawing.
export function subjectTool(m) {
  if (!m || !['length', 'area', 'count'].includes(m.type) || m.attrs?.space_name || m.attrs?.legend ||
      typeof m.subject !== 'string' || !m.subject.trim() || !HEX.test(m.color)) return null;
  const attrs = {};
  for (const key of ['path_kind','length_unit','count_style','layer_name','rise_drop_ft','depth','slope']) {
    if (m.attrs?.[key] != null) attrs[key] = structuredClone(m.attrs[key]);
  }
  for (const [key,value] of Object.entries(m.attrs || {})) {
    if (key.startsWith('caption_') && typeof value === 'boolean') attrs[key] = value;
  }
  if (attrs.path_kind && !['polylength','perimeter'].includes(attrs.path_kind) && !dimensionSize(attrs.path_kind)) return null;
  return { type: m.type, subject: m.subject, color: m.color, label: m.label || '', attrs };
}

function startMarkup(state) {
  const pathTool = state.tool === 'polylength' || state.tool === 'perimeter' || dimensionSize(state.tool) > 0;
  const legend = state.tool === 'legend';
  const type = legend ? 'count' : pathTool ? 'length' : state.tool;
  const m = {
    id: state.idgen(), server_id: null, page_id: state.pageId, type,
    subject: state.subject || SUBJECT_DEFAULT[state.tool], label: state.label, color: state.color,
    vertices_pt: [], vertex_ids: [], seg_tags: [], attrs: state.preset ? structuredClone(state.preset.attrs) : legend ? { legend: true } : pathTool ? { path_kind: state.tool } : {}, closed: false,
  };
  return { m, state: { ...state, markups: [...state.markups, m], drawing: m.id } };
}

// Pull the point onto the horizontal or vertical line through the last vertex.
function orthoPoint(last, pt) {
  return Math.abs(pt[0] - last[0]) >= Math.abs(pt[1] - last[1]) ? [pt[0], last[1]] : [last[0], pt[1]];
}

function notice(state, action, message) {
  return { ...state, message, messageFor: action };
}

function step(state, a) {
  switch (a.type) {
    case 'use-subject-tool': {
      const preset = subjectTool(a.preset);
      if (!preset) return state;
      return { ...finishDraft(state), tool: preset.attrs.path_kind || preset.type, preset, selectedId: null,
        subject: preset.subject, color: preset.color, label: preset.label };
    }
    case 'select-tool': {
      if (!TOOLS.includes(a.tool)) return state;
      const s = finishDraft(state);
      return { ...s, preset: null, tool: a.tool, selectedId: a.tool === 'select' ? s.selectedId : null };
    }
    case 'add-point': {
      if (state.tool === 'select' || state.pageId == null || !isPt(a.pt)) return state;
      let s = state;
      let m = s.drawing ? markupById(s, s.drawing) : null;
      if (!m) ({ m, state: s } = startMarkup(s));
      let pt = [Number(a.pt[0]), Number(a.pt[1])];
      if (s.snap.ortho && m.type !== 'count' && m.vertices_pt.length) pt = orthoPoint(m.vertices_pt[m.vertices_pt.length - 1], pt);
      const prev = m.vertices_pt[m.vertices_pt.length - 1];
      if (prev && prev[0] === pt[0] && prev[1] === pt[1]) return state; // a double tap lands on the same spot twice
      const size = dimensionSize(m.attrs.path_kind);
      if (size && m.vertices_pt.length + 1 === size && !dimensionGeometry(m.attrs.path_kind, [...m.vertices_pt, pt])) {
        return notice(s, a, 'Choose a point away from the center or angle vertex.');
      }
      const updated = touch({ ...pushPoint(s, m, pt), selectedId: null }, m.page_id);
      return m.attrs.legend || (size && m.vertices_pt.length + 1 === size) ? finishDraft(updated) : updated;
    }
    case 'insert-point': {
      const m = markupById(state, a.id);
      if (!m || m.attrs.legend || dimensionSize(m.attrs.path_kind) || !isPt(a.pt)) return state;
      const n = m.vertices_pt.length;
      const i = Math.max(0, Math.min(n, Math.round(Number(a.index)) || 0));
      const tags = [...m.seg_tags];
      if (n > 0) {
        if (m.closed && n >= 3) {
          if (i === 0) tags.unshift(tags[n - 1]);
          else tags.splice(i - 1, 1, tags[i - 1], tags[i - 1]);
        } else if (i === 0) tags.unshift(null);
        else if (i >= n) tags.push(null);
        else tags.splice(i - 1, 1, tags[i - 1], tags[i - 1]);
      }
      const verts = [...m.vertices_pt]; verts.splice(i, 0, [Number(a.pt[0]), Number(a.pt[1])]);
      const ids = [...m.vertex_ids]; ids.splice(i, 0, state.idgen());
      // Openings ride on segment numbers: a vertex inserted at i splits segment i - 1 (the opening stays on its first half) and
      // pushes every later segment up by one.
      const attrs = Array.isArray(m.attrs.openings)
        ? { ...m.attrs, openings: m.attrs.openings.map((o) => (o && Number.isInteger(o.seg) && o.seg >= i ? { ...o, seg: o.seg + 1 } : o)) }
        : m.attrs;
      return touch(replaceMarkup(state, m.id, (x) => ({ ...x, vertices_pt: verts, vertex_ids: ids, attrs, seg_tags: fitTags(tags, segCount(verts.length, x.closed)) })), m.page_id);
    }
    case 'move-point': { // drag one vertex: the same vertex, the same segments and tags, a new place
      const m = markupById(state, a.id);
      const i = Math.round(Number(a.index));
      if (!m || !isPt(a.pt) || !(i >= 0 && i < m.vertices_pt.length)) return state;
      const pt = [Number(a.pt[0]), Number(a.pt[1])];
      if (dimensionSize(m.attrs.path_kind) && !dimensionGeometry(m.attrs.path_kind, m.vertices_pt.map((p,j) => j === i ? pt : p))) return state;
      const cur = m.vertices_pt[i];
      if (cur[0] === pt[0] && cur[1] === pt[1]) return state;
      return touch(replaceMarkup(state, m.id, (x) => ({ ...x, vertices_pt: x.vertices_pt.map((p, k) => (k === i ? pt : p)) })), m.page_id);
    }
    case 'close-shape': {
      const m = state.drawing ? markupById(state, state.drawing) : null;
      const s = finishDraft(state);
      return m ? { ...s, selectedId: null } : state;
    }
    case 'undo-point': {
      const m = state.drawing ? markupById(state, state.drawing) : null;
      if (!m) return state;
      if (m.vertices_pt.length <= 1) return touch({ ...state, drawing: null, markups: state.markups.filter((x) => x.id !== m.id) }, m.page_id);
      const verts = m.vertices_pt.slice(0, -1);
      return touch(replaceMarkup(state, m.id, (x) => ({ ...x, vertices_pt: verts, vertex_ids: x.vertex_ids.slice(0, -1), seg_tags: fitTags(x.seg_tags, segCount(verts.length, x.closed)) })), m.page_id);
    }
    case 'set-next-length': {
      const m = state.drawing ? markupById(state, state.drawing) : null;
      if (!m || !m.vertices_pt.length || m.type === 'count') return notice(state, a, 'Place a start point first, then type the length.');
      if (dimensionSize(m.attrs.path_kind)) return notice(state, a, 'Place the defining points on the sheet.');
      const f = ftPerPtOf(state.pages.find((p) => p.id === m.page_id));
      if (!f) return notice(state, a, 'Set the scale for this sheet first.');
      const ft = parseLengthText(a.text);
      if (!(ft > 0)) return notice(state, a, 'Type a length like 12\'6" or 40 ft.');
      const v = m.vertices_pt;
      const last = v[v.length - 1];
      let dir = [1, 0]; // east until there is a segment to follow
      if (v.length >= 2) {
        const dx = last[0] - v[v.length - 2][0];
        const dy = last[1] - v[v.length - 2][1];
        const d = Math.hypot(dx, dy);
        if (d > 0) dir = [dx / d, dy / d];
      }
      const run = ft / (m.type === 'length' ? planSlopeFactor(m.attrs.slope) : 1);
      const pt = [last[0] + (dir[0] * run) / f, last[1] + (dir[1] * run) / f];
      return touch(pushPoint(state, m, pt), m.page_id);
    }
    case 'toggle-snap': {
      const snap = { ...state.snap };
      if (typeof a.ortho === 'boolean') snap.ortho = a.ortho;
      if (typeof a.points === 'boolean') snap.points = a.points;
      return { ...state, snap };
    }
    case 'set-subject': case 'set-label': case 'set-color': {
      const key = a.type === 'set-subject' ? 'subject' : a.type === 'set-label' ? 'label' : 'color';
      const raw = a.type === 'set-subject' ? a.text : a.type === 'set-label' ? a.text : a.color;
      const value = String(raw ?? '').slice(0, key === 'subject' ? 120 : 200);
      if (key === 'color' && !HEX.test(value)) return state;
      const next = key === 'color' ? value.toLowerCase() : value;
      const target = state.drawing || state.selectedId;
      const m = target ? markupById(state, target) : null;
      const s = { ...state, [key]: next };
      return m ? touch(replaceMarkup(s, m.id, (x) => ({ ...x, [key]: next })), m.page_id) : s;
    }
    case 'fill-area': {
      // BB-A13 magic fill: the editor traced a closed region of the page raster (field-plan-fill.js) and hands the whole
      // ring at once. The result is an ordinary finished area markup, built exactly like the area tool's (startMarkup)
      // except the fill carries no preset attrs: attrs is {} plus traced cutouts, and only when they pass cutoutError.
      // An invalid ring (too few points, a zero-area or self-crossing trace) leaves the state untouched.
      if (state.pageId == null || !Array.isArray(a.vertices_pt)) return state;
      const verts = a.vertices_pt.filter(isPt).map((p) => [Number(p[0]), Number(p[1])]);
      if (verts.length !== a.vertices_pt.length || spaceBoundaryError([verts])) return state;
      const attrs = {};
      if (Array.isArray(a.cutouts_pt) && a.cutouts_pt.length) {
        const cutouts = a.cutouts_pt.map((ring) => (Array.isArray(ring) ? ring.filter(isPt).map((p) => [Number(p[0]), Number(p[1])]) : []));
        if (cutouts.every((ring, i) => ring.length === (a.cutouts_pt[i] || []).length) && !cutoutError(verts, cutouts)) attrs.cutouts = cutouts;
      }
      const m = {
        id: state.idgen(), server_id: null, page_id: state.pageId, type: 'area',
        subject: state.subject || SUBJECT_DEFAULT.area, label: state.label, color: state.color,
        vertices_pt: verts, vertex_ids: verts.map(() => state.idgen()), seg_tags: fitTags([], segCount(verts.length, true)),
        attrs, closed: true,
      };
      return touch({ ...state, markups: [...state.markups, m], selectedId: m.id }, m.page_id);
    }
    case 'subtract-area': {
      const m = markupById(state, state.selectedId), donor = markupById(state, a.id);
      if (state.drawing || m?.type !== 'area' || donor?.type !== 'area' || m === donor || m.attrs.space_name || donor.attrs.space_name || m.page_id !== donor.page_id || donor.attrs.cutouts?.length) return state;
      const cutouts = [...(m.attrs.cutouts || []), donor.vertices_pt];
      const error = cutoutError(m.vertices_pt, cutouts);
      if (error) return notice(state, a, error);
      const updated = { ...m, attrs: { ...m.attrs, cutouts } };
      if (JSON.stringify(toWire(updated).appearance).length > 2000) return notice(state, a, 'This cutout exceeds the saved markup size limit.');
      return touch({ ...state, markups: state.markups.filter(x => x !== donor).map(x => x === m ? updated : x) }, m.page_id);
    }
    case 'set-attrs': {
      const m = markupById(state, a.id);
      if (!m || !a.attrs || typeof a.attrs !== 'object' || Array.isArray(a.attrs)) return state;
      return touch(replaceMarkup(state, m.id, (x) => ({ ...x, attrs: { ...x.attrs, ...a.attrs } })), m.page_id);
    }
    case 'set-seg-tag': {
      const m = markupById(state, a.id);
      const i = Math.round(Number(a.index));
      if (!m || !(i >= 0 && i < m.seg_tags.length)) return state;
      const tag = a.tag == null || a.tag === '' ? null : String(a.tag).slice(0, 40);
      return touch(replaceMarkup(state, m.id, (x) => ({ ...x, seg_tags: x.seg_tags.map((t, k) => (k === i ? tag : t)) })), m.page_id);
    }
    case 'set-units':
      return UNITS.includes(a.units) ? { ...state, units: a.units } : state;
    case 'select-markup': {
      if (a.id == null) return { ...state, selectedId: null };
      const m = markupById(state, a.id);
      if (!m) return state;
      return { ...finishDraft(state), selectedId: m.id, subject: m.subject, label: m.label, color: m.color };
    }
    case 'delete-markup': {
      const m = markupById(state, a.id);
      if (!m) return state;
      return touch({ ...state, markups: state.markups.filter((x) => x.id !== m.id), selectedId: state.selectedId === m.id ? null : state.selectedId, drawing: state.drawing === m.id ? null : state.drawing }, m.page_id);
    }
    case 'set-page': {
      if (!state.pages.some((p) => p.id === a.page_id)) return state;
      const s = finishDraft(state);
      return { ...s, pageId: a.page_id, selectedId: null };
    }
    case 'set-scale': {
      if (!state.pages.some((p) => p.id === a.page_id)) return state;
      return { ...state, pages: state.pages.map((p) => (p.id === a.page_id ? { ...p, scale: a.scale } : p)), revision: Number.isFinite(Number(a.revision)) ? Number(a.revision) : state.revision };
    }
    case 'set-pages': // sheet rows from plan-status: status, raster urls, scale
      return { ...state, pages: state.pages.map((p) => { const n = (a.pages || []).find((q) => Number(q.id) === p.id); return n ? { ...p, ...n, id: p.id } : p; }) };
    case 'apply-saved': { // the server's copy of one sheet replaces ours; ids and revision come back with it
      if (!state.pages.some((p) => p.id === a.page_id)) return state;
      const kept = state.markups.filter((m) => m.page_id !== a.page_id);
      const fresh = (a.markups || []).map((row) => fromWire(row, a.page_id, state.idgen));
      const dirtyPages = { ...state.dirtyPages }; delete dirtyPages[a.page_id];
      return {
        ...state, markups: [...kept, ...fresh], revision: Number.isFinite(Number(a.revision)) ? Number(a.revision) : state.revision,
        dirtyPages, dirty: Object.keys(dirtyPages).length > 0,
        drawing: state.drawing && kept.some((m) => m.id === state.drawing) ? state.drawing : null,
        selectedId: state.selectedId && kept.some((m) => m.id === state.selectedId) ? state.selectedId : null,
      };
    }
    case 'restore-draft': {
      const p = a.payload;
      if (!p || typeof p.pages !== 'object' || p.pages === null) return state;
      let s = finishDraft(state);
      let markups = s.markups;
      const dirtyPages = { ...s.dirtyPages };
      for (const [key, rows] of Object.entries(p.pages)) {
        const pageId = Number(key);
        if (!s.pages.some((q) => q.id === pageId) || !Array.isArray(rows)) continue;
        markups = [...markups.filter((m) => m.page_id !== pageId), ...rows.map((row) => fromWire(row, pageId, s.idgen))];
        dirtyPages[pageId] = true;
      }
      s = { ...s, markups, dirtyPages, dirty: true, selectedId: null };
      return UNITS.includes(p.units) ? { ...s, units: p.units } : s;
    }
    case 'set-message':
      return { ...state, message: String(a.text ?? ''), messageFor: a };
    default:
      return state;
  }
}

// reduce(state, action) -> new state. Pure: the same inputs give the same state (ids come from state.idgen).
export function reduce(state, action) {
  const next = step(state, action);
  // A notice lasts until the next action that changes anything.
  return next !== state && next.message && next.messageFor !== action ? { ...next, message: '', messageFor: null } : next;
}
