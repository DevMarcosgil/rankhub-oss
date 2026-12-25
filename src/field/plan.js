// src/field/plan.js - plan takeoff store (migration 335, spec docs/superpowers/specs/2026-10-31-rankhub-plan-takeoff-design.md 5.3).
// A plan measure is a field_measures row with source 'plan'; its sheets are field_plan_pages (one per PDF page) and its marks are
// field_plan_markups (length, area, count). Vertices are PDF points; the page scale + vertices_pt are the truth, and value_ft /
// value_sqft / count_n and the measure totals are caches recomputed here on every save and every scale change. Every function
// takes a scope { workspaceId, projectId, userId } from the session, like measure.js. No foreign keys: rows are removed by
// deletePlanRows inside deleteMeasure's transaction. measure.js and this file import each other; both only call at run time.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, CrmError } from '../crm/store.js';
import { writeLog } from './store.js';
import { MEASURE_KEYS, MAX_DRAFT_BYTES, ownedJob, readRow, lockMeasure, jsonOf } from './measure.js';
import { dimensionSize, dimensionGeometry, COUNT_STYLES, calibratePoints, parseRatio, ratioText, slopePitch, depthFeet, depthQuantities, pathLengthFt, cutoutError, areaSqft, planQuantityTotals, spaceBoundaryError } from './plan-scale.js';
import { readPdfPages } from './plan-pdf.js';
import * as documents from './documents.js';
import * as files from './files.js';
import fs from 'node:fs';
import { toCsv } from '../util/csv.js';

export const MAX_PLAN_PAGES = 200;
export const MAX_PAGE_MARKUPS = 2000;
export const MAX_MARKUP_VERTICES = 5000;
export const MARKUP_TYPES = ['length', 'area', 'count'];
const MIN_POINTS = { length: 2, area: 3, count: 1 };
const reader = { all: q, get: one, run: q };
const round3 = n => Math.round(n * 1000) / 1000;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const zeroTotals = () => Object.fromEntries(MEASURE_KEYS.map(k => [k, 0]));

// A 409 that carries the server revision so the route layer can hand it to the browser ({ error, server: { revision } }).
function staleError(message, revision) {
  const e = new CrmError(409, message);
  e.server = { revision: Number(revision) };
  e.detail = { server: e.server };
  return e;
}
function planRow(row) {
  if (row.source !== 'plan') fail(400, 'This measure is not a plan takeoff');
  return row;
}
// Document visibility (owner-only documents): every plan read resolves the measure's document and applies documents.canRead.
async function docVisible(db, scope, row) {
  const docId = Number(jsonOf(row.plan, null)?.document_id);
  const doc = Number.isFinite(docId) && docId > 0 ? await db.get('SELECT id, access FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [docId, scope.workspaceId, scope.projectId]) : null;
  if (!doc || !documents.canRead({ role: scope.role }, doc)) fail(404, 'Document not found');
  return row;
}
const planDoc = async (db, scope, row) => docVisible(db, scope, planRow(row));
function editable(row, input) {
  if (row.status === 'final') fail(409, 'This measure is final and read-only. Start a new measure to change it.');
  if (input && input.revision !== undefined && Number(input.revision) !== Number(row.revision)) throw staleError('This measure changed. Reload before saving.', row.revision);
}

// ---------- row shapes ----------
function pageOut(r) {
  const ready = r.status === 'ready';
  return {
    id: Number(r.id), page_no: Number(r.page_no), status: r.status, error: r.error || null,
    width_pt: r.width_pt == null ? null : Number(r.width_pt), height_pt: r.height_pt == null ? null : Number(r.height_pt),
    rotation: Number(r.rotation || 0), crop_box: jsonOf(r.crop_box, null),
    raster_px_per_pt: r.raster_px_per_pt == null ? null : Number(r.raster_px_per_pt),
    pdf_viewports: jsonOf(r.pdf_viewports, []), scale: jsonOf(r.scale, null),
    raster_url: ready ? `/field/plan/page/${r.id}/raster.jpg` : null,
    thumb_url: ready ? `/field/plan/page/${r.id}/thumb.jpg` : null,
  };
}
function markupOut(r) {
  const appearance = jsonOf(r.appearance, null);
  const vertices = jsonOf(r.vertices_pt, []);
  return {
    id: Number(r.id), page_id: Number(r.page_id), type: r.type, subject: r.subject, label: r.label, color: r.color,
    vertices_pt: vertices,
    ...(appearance?.attrs?.path_kind === 'angle' ? { value_degrees: dimensionGeometry('angle', vertices)?.degrees ?? null } : {}),
    value_ft: r.value_ft == null ? null : Number(r.value_ft), value_sqft: r.value_sqft == null ? null : Number(r.value_sqft), count_n: r.count_n == null ? null : Number(r.count_n),
    ...depthQuantities(r.type, r.value_ft, r.value_sqft, appearance?.attrs?.depth),
    appearance, author_user_id: r.author_user_id == null ? null : Number(r.author_user_id),
  };
}

// ---------- derived values ----------
// value_ft / value_sqft / count_n from the vertices and the page scale (feet per point). No scale: length and area stay null.
export function derivedValues(type, vertices, ftPerPt, attrs = {}) {
  const has = Number.isFinite(ftPerPt) && ftPerPt > 0;
  const feet = type === 'length' && has ? pathLengthFt(vertices, ftPerPt, attrs) : null;
  const values = {
    value_ft: feet == null ? null : round3(feet),
    value_sqft: type === 'area' && !attrs?.space_name && has ? round3(areaSqft(vertices, ftPerPt, attrs?.cutouts, attrs?.slope)) : null,
    count_n: type === 'count' && !attrs?.legend ? vertices.length : null,
  };
  if (values.value_ft > 999999999.999 || values.value_sqft > 999999999.999) fail(400, 'Measurement exceeds the saved quantity limit.');
  return values;
}
const ftPerPtOf = page => { const s = jsonOf(page.scale, null); const n = Number(s?.ft_per_pt); return Number.isFinite(n) && n > 0 ? n : null; };

// The plan totals over every live markup of the measure, merged over MEASURE_KEYS zeros so the roof readers see 0.
async function planTotals(db, scope, measureId) {
  const rows = await db.all('SELECT page_id, type, subject, vertices_pt, appearance, value_ft, value_sqft, count_n FROM field_plan_markups WHERE measure_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [measureId, scope.workspaceId, scope.projectId]);
  const t = planQuantityTotals(rows.flatMap(r => {
    const attrs = jsonOf(r.appearance, null)?.attrs;
    if (attrs?.legend === true) return [];
    return [{ ...r, page_id: Number(r.page_id), space_name: attrs?.space_name, vertices_pt: jsonOf(r.vertices_pt, []),
      ...depthQuantities(r.type, r.value_ft, r.value_sqft, attrs?.depth) }];
  }));
  const depthTotals = r => Object.fromEntries(['wall_area_sqft', 'volume_cuft'].filter(k => r[k] != null).map(k => [k, round3(r[k])]));
  const plan = {
    by_subject: t.by_subject.map(s => ({ subject: s.subject, length_ft: round3(s.length_ft), area_sqft: round3(s.area_sqft), count: s.count, ...depthTotals(s) })),
    length_ft: round3(t.length_ft), area_sqft: round3(t.area_sqft), count: t.count, ...depthTotals(t),
    ...(t.by_space ? { by_space: t.by_space } : {}),
    pages: new Set(rows.map(r => Number(r.page_id))).size,
  };
  return { ...zeroTotals(), plan };
}

// ---------- open ----------
// Creates the plan measure + one queued page row per PDF page for a document on a job, or returns the one that exists.
export async function openPlan(scope, input) {
  const job = await ownedJob(reader, scope, input.job_id);
  const docId = idOf(input.document_id, 'Document');
  const existing = async (db) => db.get("SELECT id FROM field_measures WHERE workspace_id=? AND project_id=? AND job_id=? AND source='plan' AND CAST(JSON_UNQUOTE(JSON_EXTRACT(plan, '$.document_id')) AS UNSIGNED)=? ORDER BY id LIMIT 1", [scope.workspaceId, scope.projectId, job.id, docId]);
  const pagesOf = async (db, id) => Number((await db.get('SELECT COUNT(*) AS n FROM field_plan_pages WHERE measure_id=? AND workspace_id=?', [id, scope.workspaceId])).n);
  const doc = await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND job_id=?', [docId, scope.workspaceId, scope.projectId, job.id]);
  if (!doc || !documents.canRead({ role: scope.role }, doc)) fail(404, 'Document not found');
  const found = await existing(reader);
  if (found) return { measure_id: Number(found.id), created: false, pages: await pagesOf(reader, found.id) };
  if (job.archived_at) fail(409, 'This job is archived.');
  if (doc.archived_at) fail(404, 'Document not found');
  if (!/pdf/i.test(String(doc.mime || ''))) fail(400, 'A plan takeoff needs a PDF document');
  let pages = input.pages; // already parsed by the caller that just stored these bytes (src/field/plan-intake.js); the plan-open button never sends it
  if (!pages) {
    const bytes = await documents.documentBytes(doc); // reads the local cache or downloads from Drive and refills the cache (the "warm" step)
    if (!bytes) fail(404, 'Document file is not available');
    try { pages = await readPdfPages(bytes); } catch { fail(400, 'This PDF could not be read'); }
  }
  if (!pages.length) fail(400, 'This PDF has no pages');
  if (pages.length > MAX_PLAN_PAGES) fail(413, `This PDF has ${pages.length} pages. A plan takeoff opens at most ${MAX_PLAN_PAGES}; split the file and open the sheets you need.`);
  return tx(async db => {
    await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? FOR UPDATE', [job.id, scope.workspaceId]); // two opens of one document queue behind the job row
    const again = await existing(db);
    if (again) return { measure_id: Number(again.id), created: false, pages: await pagesOf(db, again.id) };
    const plan0 = { document_id: Number(doc.id), page_ids: [], units: 'ftin' };
    const r = await db.run('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, imagery_id, facets, edges, totals, waste_pct_recommended, created_by, plan) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, 'plan', 'draft', null, '[]', '[]', JSON.stringify({ ...zeroTotals(), plan: { by_subject: [], length_ft: 0, area_sqft: 0, count: 0, pages: 0 } }), null, scope.userId ?? null, JSON.stringify(plan0)]);
    const measureId = Number(r.insertId);
    const ids = [];
    for (const p of pages) {
      const ins = await db.run('INSERT INTO field_plan_pages (workspace_id, project_id, measure_id, document_id, page_no, crop_box, width_pt, height_pt, rotation, pdf_viewports, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, measureId, doc.id, p.page_no, JSON.stringify(p.crop_box), p.width_pt, p.height_pt, p.rotation, JSON.stringify(p.viewports || []), 'queued']);
      ids.push(Number(ins.insertId));
    }
    await db.run('UPDATE field_measures SET plan=? WHERE id=? AND workspace_id=?', [JSON.stringify({ ...plan0, page_ids: ids }), measureId, scope.workspaceId]);
    await writeLog(db, scope, job.id, 'measure', `Measure #${measureId} started as a plan takeoff from "${doc.name}" (${plural(pages.length, 'page')})`);
    return { measure_id: measureId, created: true, pages: pages.length };
  });
}

export async function planStatus(scope, input) {
  const row = await planDoc(reader, scope, await readRow(scope, input.measure_id));
  const pages = await q('SELECT * FROM field_plan_pages WHERE measure_id=? AND workspace_id=? ORDER BY page_no', [row.id, scope.workspaceId]);
  return { measure_id: Number(row.id), revision: Number(row.revision), pages: pages.map(pageOut) };
}

// Failed sheets go back to the queue (Task 7's plan-reraster action). Returns how many.
export async function requeueFailedPages(scope, input) {
  const row = await planDoc(reader, scope, await readRow(scope, input.measure_id));
  const r = await q("UPDATE field_plan_pages SET status='queued', error=NULL WHERE measure_id=? AND workspace_id=? AND status='failed'", [row.id, scope.workspaceId]);
  return { requeued: Number(r.affectedRows || 0) };
}

// The JPEG behind /field/plan/page/:page_id/raster.jpg and thumb.jpg. The scope's workspace and project come from the page row
// (the route reads them first), so this re-checks the measure is a plan inside that scope, the job is visible to the login and
// the document passes documents.canRead (an owner-only plan is a 404 for other roles). null = 404.
export async function pageFile(scope, { page_id, kind }) {
  if (kind !== 'raster' && kind !== 'thumb') return null;
  const id = Number(page_id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const page = await one('SELECT * FROM field_plan_pages WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!page || page.status !== 'ready') return null;
  const key = kind === 'raster' ? page.raster_key : page.thumb_key;
  if (!key) return null;
  try { await planDoc(reader, scope, await readRow(scope, page.measure_id)); } catch (e) { if (e instanceof CrmError) return null; throw e; }
  const abs = files.localPath(key);
  return fs.existsSync(abs) ? { abs, mime: 'image/jpeg' } : null;
}

// ---------- scale ----------
async function pageOf(db, scope, measureId, pageId, lock) {
  const page = await db.get(`SELECT * FROM field_plan_pages WHERE id=? AND measure_id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(pageId, 'Page'), measureId, scope.workspaceId, scope.projectId]);
  if (!page) fail(404, 'Page not found');
  return page;
}
async function recomputeMarkups(db, scope, measureId, pageId, ftPerPt) {
  const rows = await db.all('SELECT id, type, vertices_pt, appearance FROM field_plan_markups WHERE measure_id=? AND page_id=? AND workspace_id=? AND deleted_at IS NULL', [measureId, pageId, scope.workspaceId]);
  for (const m of rows) {
    const vertices = jsonOf(m.vertices_pt, []);
    const attrs = { ...jsonOf(m.appearance, {})?.attrs };
    if (attrs.cutouts !== undefined && cutoutError(vertices, attrs.cutouts)) delete attrs.cutouts;
    const v = derivedValues(m.type, vertices, ftPerPt, attrs);
    await db.run('UPDATE field_plan_markups SET value_ft=?, value_sqft=?, count_n=? WHERE id=? AND workspace_id=?', [v.value_ft, v.value_sqft, v.count_n, m.id, scope.workspaceId]);
  }
  return rows.length;
}

// A blank range retains the original single-sheet operation. Resolve sheet numbers inside the locked measure.
async function scaleTargets(db, scope, measureId, page, range) {
  if (range == null || range === '') return [page];
  if (typeof range !== 'string' || range.length > 1000) fail(400, 'Enter sheet numbers such as 1-3, 5.');
  const wanted = new Set();
  for (const item of range.split(',')) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(item.trim());
    const start = Number(match?.[1]), end = Number(match?.[2] ?? start);
    if (!match || start < 1 || end < start || end > MAX_PLAN_PAGES) fail(400, 'Enter a valid sheet range such as 1-3, 5.');
    for (let number = start; number <= end; number++) wanted.add(number);
  }
  if (!wanted.has(Number(page.page_no))) fail(400, 'Include the current sheet in the scale range.');
  const rows = await db.all('SELECT * FROM field_plan_pages WHERE workspace_id=? AND project_id=? AND measure_id=? ORDER BY page_no FOR UPDATE',
    [scope.workspaceId, scope.projectId, measureId]);
  const targets = rows.filter(target => wanted.has(Number(target.page_no)));
  if (targets.length !== wanted.size) fail(400, 'A sheet in that range does not exist in this plan.');
  return targets;
}

export async function setPageScale(scope, input) {
  const method = String(input.method || '');
  if (!['points', 'ratio', 'pdf'].includes(method)) fail(400, 'Scale method must be points, ratio or pdf');
  return tx(async db => {
    const row = await planDoc(db, scope, await lockMeasure(db, scope, input.measure_id));
    // Like a save, a scale change carries the revision the client holds: a stale one is a 409 with the server revision, so the
    // client never adopts a newer revision it has not loaded (which would let its next page save drop another user's markups).
    if (input.revision === undefined || input.revision === null || input.revision === '') fail(400, 'revision is required');
    if (!Number.isInteger(Number(input.revision))) fail(400, 'Revision must be a number');
    editable(row, input);
    const page = await pageOf(db, scope, row.id, input.page_id, true);
    const scale = { method, ft_per_pt: 0, ratio_text: '', set_by: scope.userId ?? null, set_at: new Date().toISOString() };
    try {
      if (method === 'points') {
        const c = calibratePoints(input.p1_pt, input.p2_pt, input.ref_len, input.ref_unit);
        Object.assign(scale, { ft_per_pt: c.ft_per_pt, ratio_text: ratioText(c.ft_per_pt), p1_pt: input.p1_pt.map(Number), p2_pt: input.p2_pt.map(Number), ref_len: Number(input.ref_len), ref_unit: String(input.ref_unit).toLowerCase() });
      } else if (method === 'ratio') {
        const c = parseRatio(input.ratio_text);
        Object.assign(scale, { ft_per_pt: c.ft_per_pt, ratio_text: c.normalized_text });
      } else {
        const vp = jsonOf(page.pdf_viewports, []).find(v => String(v.id) === String(input.viewport_id ?? ''));
        if (!vp || !(Number(vp.ft_per_pt) > 0)) fail(400, 'That viewport was not found on this page');
        Object.assign(scale, { ft_per_pt: Number(vp.ft_per_pt), ratio_text: vp.ratio_text || ratioText(Number(vp.ft_per_pt)), viewport_id: vp.id });
      }
    } catch (e) { if (e instanceof CrmError) throw e; fail(400, e.message); }
    const targets = await scaleTargets(db, scope, row.id, page, input.page_range);
    const pages = [];
    let recomputed = 0;
    for (const target of targets) {
      // A reference line or PDF viewport belongs only to the sheet on which it was selected.
      const applied = target.id === page.id ? scale : {
        method: 'ratio', ft_per_pt: scale.ft_per_pt, ratio_text: scale.ratio_text,
        set_by: scale.set_by, set_at: scale.set_at, source_page_no: Number(page.page_no),
      };
      const json = JSON.stringify(applied);
      await db.run('UPDATE field_plan_pages SET scale=? WHERE id=? AND workspace_id=? AND project_id=? AND measure_id=?',
        [json, target.id, scope.workspaceId, scope.projectId, row.id]);
      recomputed += await recomputeMarkups(db, scope, row.id, target.id, applied.ft_per_pt);
      pages.push(pageOut({ ...target, scale: json }));
    }
    const totals = await planTotals(db, scope, row.id);
    await db.run('UPDATE field_measures SET totals=?, revision=revision+1 WHERE id=? AND workspace_id=?', [JSON.stringify(totals), row.id, scope.workspaceId]);
    const sheetNumbers = pages.map(p => p.page_no).join(', ');
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id}: scale set to ${scale.ratio_text} on sheets ${sheetNumbers} (${method}; rev ${row.revision + 1})`);
    return { page: pages.find(p => p.id === Number(page.id)), pages, recomputed, revision: row.revision + 1 };
  });
}

// ---------- markups ----------
function cleanMarkup(m, n) {
  if (!m || typeof m !== 'object') fail(400, `Markup ${n} is not an object`);
  const type = String(m.type || '');
  if (!MARKUP_TYPES.includes(type)) fail(400, `Markup ${n} type must be length, area or count`);
  const v = m.vertices_pt;
  if (!Array.isArray(v)) fail(400, `Markup ${n} needs a list of points`);
  if (v.length > MAX_MARKUP_VERTICES) fail(413, `Markup ${n} has more than ${MAX_MARKUP_VERTICES} points`);
  if (v.length < MIN_POINTS[type]) fail(400, `Markup ${n} (${type}) needs at least ${MIN_POINTS[type]} point${MIN_POINTS[type] === 1 ? '' : 's'}`);
  const vertices = v.map(p => {
    if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number' || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) fail(400, `Markup ${n} has a point that is not a pair of numbers`);
    return [p[0], p[1]];
  });
  const color = m.color == null || m.color === '' ? '#2563eb' : String(m.color);
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) fail(400, `Markup ${n} colour must look like #2563eb`);
  const attrs = m.appearance?.attrs || {};
  if (attrs.legend != null && (attrs.legend !== true || type !== 'count' || vertices.length !== 1)) fail(400, 'A legend needs one anchor point.');
  if (attrs.layer_name != null && (typeof attrs.layer_name !== 'string' || !attrs.layer_name ||
      attrs.layer_name.trim() !== attrs.layer_name || attrs.layer_name.length > 120)) fail(400, 'Use a layer name of up to 120 characters.');
  if (attrs.space_name != null && (type !== 'area' || typeof attrs.space_name !== 'string' ||
      !attrs.space_name.trim() || attrs.space_name !== attrs.space_name.trim() || attrs.space_name.length > 120 ||
      attrs.depth || attrs.slope || attrs.cutouts?.length)) fail(400, 'Use a plain area and a space name of up to 120 characters.');
  if (attrs.count_style != null && (type !== 'count' || !COUNT_STYLES.includes(attrs.count_style))) fail(400, 'Choose a supported count marker style.');
  if (attrs.slope != null && (type === 'count' || attrs.path_kind || !Number.isFinite(slopePitch(attrs.slope)))) fail(400, 'Enter a non-negative slope on an area or length. Degrees must be below 90.');
  if (attrs.depth != null && (type === 'count' || attrs.path_kind === 'angle' || !Number.isFinite(depthFeet(attrs.depth)))) fail(400, 'Depth needs a positive distance and a supported unit on a length or area.');
  if (attrs.path_kind != null && (type !== 'length' || (!['polylength', 'perimeter'].includes(attrs.path_kind) && !dimensionSize(attrs.path_kind)))) fail(400, 'Unknown length path type');
  if (dimensionSize(attrs.path_kind) && !dimensionGeometry(attrs.path_kind, vertices)) fail(400, 'Place all defining points with a nonzero radius or angle arms.');
  if (attrs.path_kind === 'perimeter' && vertices.length < 3) fail(400, 'A perimeter needs at least three points');
  if (attrs.rise_drop_ft != null && (attrs.path_kind !== 'polylength' || !Number.isFinite(attrs.rise_drop_ft) || attrs.rise_drop_ft < 0 || attrs.rise_drop_ft > 999999999)) {
    fail(400, 'Polylength rise/drop must be a non-negative distance in feet');
  }
  let appearance = null;
  if (m.appearance != null) {
    if (typeof m.appearance !== 'object' || Array.isArray(m.appearance)) fail(400, `Markup ${n} appearance must be an object`);
    appearance = JSON.stringify(m.appearance);
    if (appearance.length > 2000) fail(400, `Markup ${n} appearance is too large`);
  }
  if (attrs.cutouts !== undefined) {
    if (type !== 'area') fail(400, 'Only an area can contain cutouts.');
    const error = cutoutError(vertices, attrs.cutouts);
    if (error) fail(400, error);
  }
  const label = str(m.label, { max: 200, label: `Markup ${n} label` });
  return { id: m.id == null || m.id === '' ? null : idOf(m.id, `Markup ${n} id`), type, subject: str(m.subject, { max: 120, label: `Markup ${n} subject` }), label: label || null, color: color.toLowerCase(), vertices, appearance, attrs };
}

async function liveMarkups(db, scope, measureId, pageId) {
  const rows = await db.all(`SELECT * FROM field_plan_markups WHERE measure_id=? AND workspace_id=? AND deleted_at IS NULL${pageId ? ' AND page_id=?' : ''} ORDER BY page_id, id`, pageId ? [measureId, scope.workspaceId, pageId] : [measureId, scope.workspaceId]);
  return rows.map(markupOut);
}

// Replaces the page's live markups: rows with an id are updated, rows without are inserted, live rows not listed are soft-deleted.
export async function savePageMarkups(scope, input) {
  if (!Array.isArray(input.markups)) fail(400, 'markups must be a list');
  if (input.markups.length > MAX_PAGE_MARKUPS) fail(413, `At most ${MAX_PAGE_MARKUPS} markups per page`);
  const list = input.markups.map((m, i) => cleanMarkup(m, i + 1));
  const spaces = list.filter(m => m.attrs.space_name);
  if (spaces.length) {
    const error = spaceBoundaryError(spaces.map(m => m.vertices));
    if (error) fail(400, error);
    if (new Set(spaces.map(m => m.attrs.space_name)).size !== spaces.length) fail(400, 'Give each space on this sheet a distinct name.');
  }
  const seen = new Set();
  for (const m of list) { if (m.id != null) { if (seen.has(m.id)) fail(400, `Markup ${m.id} is listed twice`); seen.add(m.id); } }
  return tx(async db => {
    const row = await planDoc(db, scope, await lockMeasure(db, scope, input.measure_id));
    if (input.revision === undefined || input.revision === null || input.revision === '') fail(400, 'revision is required');
    if (!Number.isInteger(Number(input.revision))) fail(400, 'Revision must be a number');
    editable(row, input);
    const page = await pageOf(db, scope, row.id, input.page_id, true);
    const ftPerPt = ftPerPtOf(page);
    const live = new Set((await db.all('SELECT id FROM field_plan_markups WHERE measure_id=? AND page_id=? AND workspace_id=? AND deleted_at IS NULL', [row.id, page.id, scope.workspaceId])).map(r => Number(r.id)));
    for (const m of list) if (m.id != null && !live.has(m.id)) fail(400, `Markup ${m.id} is not on this page`);
    for (const m of list) {
      const d = derivedValues(m.type, m.vertices, ftPerPt, m.attrs);
      if (m.id != null) {
        await db.run('UPDATE field_plan_markups SET type=?, subject=?, label=?, color=?, vertices_pt=?, value_ft=?, value_sqft=?, count_n=?, appearance=? WHERE id=? AND measure_id=? AND page_id=? AND workspace_id=?',
          [m.type, m.subject, m.label, m.color, JSON.stringify(m.vertices), d.value_ft, d.value_sqft, d.count_n, m.appearance, m.id, row.id, page.id, scope.workspaceId]);
      } else {
        await db.run('INSERT INTO field_plan_markups (workspace_id, project_id, measure_id, page_id, type, subject, label, color, vertices_pt, value_ft, value_sqft, count_n, appearance, author_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, row.id, page.id, m.type, m.subject, m.label, m.color, JSON.stringify(m.vertices), d.value_ft, d.value_sqft, d.count_n, m.appearance, scope.userId ?? null]);
      }
    }
    const keep = list.filter(m => m.id != null).map(m => m.id);
    const gone = [...live].filter(id => !keep.includes(id));
    if (gone.length) await db.run(`UPDATE field_plan_markups SET deleted_at=NOW(3) WHERE workspace_id=? AND measure_id=? AND page_id=? AND deleted_at IS NULL AND id IN (${gone.map(() => '?').join(',')})`, [scope.workspaceId, row.id, page.id, ...gone]);
    const totals = await planTotals(db, scope, row.id);
    await db.run('UPDATE field_measures SET totals=?, revision=revision+1 WHERE id=? AND workspace_id=?', [JSON.stringify(totals), row.id, scope.workspaceId]);
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id}: page ${page.page_no} saved, ${plural(list.length, 'markup')} (rev ${row.revision + 1})`);
    return { revision: row.revision + 1, markups: await liveMarkups(db, scope, row.id, page.id), totals };
  });
}

export async function listPlanMarkups(scope, input) {
  const row = await planDoc(reader, scope, await readRow(scope, input.measure_id));
  let pageId = null;
  if (input.page_id !== undefined && input.page_id !== null && input.page_id !== '') pageId = (await pageOf(reader, scope, row.id, input.page_id, false)).id;
  return { measure_id: Number(row.id), revision: Number(row.revision), markups: await liveMarkups(reader, scope, row.id, pageId) };
}

const EXPORT_FIELDS = [
  'workspace_id', 'project_id', 'job_id', 'document_id', 'measure_id', 'page_no', 'page_id', 'id',
  'type', 'path_kind', 'subject', 'label', 'color', 'layer_name', 'space_name', 'value_ft', 'value_sqft',
  'count_n', 'value_degrees', 'wall_area_sqft', 'volume_cuft', 'vertices_pt', 'appearance',
  'author_user_id', 'created_at', 'updated_at',
];
function xmlCell(value) {
  if (value == null) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
}
export async function exportPlanMarkups(scope, input) {
  const measure = await planDoc(reader, scope, await readRow(scope, input.measure_id));
  if (!['csv', 'xml'].includes(input.file_type)) fail(400, 'Choose CSV or XML.');
  const saved = await q(`SELECT m.*, p.page_no FROM field_plan_markups m
    JOIN field_plan_pages p ON p.id=m.page_id AND p.measure_id=m.measure_id AND p.workspace_id=m.workspace_id AND p.project_id=m.project_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.measure_id=? AND m.deleted_at IS NULL ORDER BY p.page_no, m.id`,
    [scope.workspaceId, scope.projectId, measure.id]);
  const rows = saved.map(raw => {
    const markup = markupOut(raw);
    const attrs = markup.appearance?.attrs || {};
    const timestamp = value => value instanceof Date ? value.toISOString() : value;
    return { ...markup, workspace_id: scope.workspaceId, project_id: scope.projectId, job_id: measure.job_id,
      document_id: jsonOf(measure.plan, {}).document_id, measure_id: measure.id, page_no: raw.page_no,
      path_kind: attrs.path_kind, layer_name: attrs.layer_name, space_name: attrs.space_name,
      created_at: timestamp(raw.created_at), updated_at: timestamp(raw.updated_at) };
  });
  if (input.file_type === 'csv') return { content: toCsv(EXPORT_FIELDS.map(key => ({ key })), rows) };
  const elements = rows.map(row => '<markup>' + EXPORT_FIELDS.map(k => `<${k}>${xmlCell(row[k])}</${k}>`).join('') + '</markup>');
  return { content: '<?xml version="1.0" encoding="UTF-8"?>\n<markups>\n' + elements.join('\n') + '\n</markups>\n' };
}

// ---------- drafts (whole-measure plan draft in field_measure_drafts.payload; named apart from the roof saveDraft/readDraft) ----------
export async function savePlanDraft(scope, input) {
  const payload = input.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail(400, 'payload must be an object');
  const json = JSON.stringify(payload);
  if (json.length > MAX_DRAFT_BYTES) fail(413, 'This draft is too large to autosave; press Save.');
  const row = await planDoc(reader, scope, await readRow(scope, input.measure_id));
  if (row.status === 'final') fail(409, 'This measure is final and read-only.');
  const base = input.base_revision != null && input.base_revision !== '' && Number.isInteger(Number(input.base_revision)) ? Number(input.base_revision) : Number(row.revision);
  await q(`INSERT INTO field_measure_drafts (workspace_id, project_id, measure_id, user_id, base_revision, facets, edges, payload) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE base_revision=VALUES(base_revision), payload=VALUES(payload), facets=VALUES(facets), edges=VALUES(edges), saves=saves+1`,
  [scope.workspaceId, scope.projectId, row.id, Number(scope.userId) || 0, base, '[]', '[]', json]);
  return { measure_id: Number(row.id), base_revision: base, stale: base !== Number(row.revision), bytes: json.length };
}
export async function readPlanDraft(scope, input) {
  const row = await planDoc(reader, scope, await readRow(scope, input.measure_id));
  const d = await one('SELECT base_revision, payload, saves, updated_at FROM field_measure_drafts WHERE measure_id=? AND user_id=? AND workspace_id=? AND payload IS NOT NULL', [row.id, Number(scope.userId) || 0, scope.workspaceId]);
  if (!d) return null;
  return { measure_id: Number(row.id), base_revision: Number(d.base_revision), stale: Number(d.base_revision) !== Number(row.revision), payload: jsonOf(d.payload, null), saves: Number(d.saves), updated_at: d.updated_at };
}

// ---------- delete ----------
// Called inside deleteMeasure's transaction. Removes the markups, AI analyses and pages; returns the raster / thumb storage keys so the
// caller can unlink the JPEGs after the commit.
export async function deletePlanRows(db, scope, measureId) {
  const pages = await db.all('SELECT raster_key, thumb_key FROM field_plan_pages WHERE measure_id=? AND workspace_id=?', [measureId, scope.workspaceId]);
  await db.run('DELETE FROM field_plan_markups WHERE measure_id=? AND workspace_id=?', [measureId, scope.workspaceId]);
  await db.run('DELETE FROM field_plan_analyses WHERE measure_id=? AND workspace_id=?', [measureId, scope.workspaceId]); // plan-ai.js, migration 339
  await db.run('DELETE FROM field_plan_pages WHERE measure_id=? AND workspace_id=?', [measureId, scope.workspaceId]);
  return [...new Set(pages.flatMap(p => [p.raster_key, p.thumb_key]).filter(Boolean))];
}
