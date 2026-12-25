// src/field/measure.js — roof measures (migration 091). Every function takes a scope { workspaceId, projectId, userId } from the
// session (never from the request body). Facets and edge types arrive from the browser; areas, edge lengths and totals are
// recomputed here with the same geometry module the browser runs (src/field/geometry.js), so a tampered or stale panel can
// never save a wrong number. Revision + 409 like field_jobs. Contract: docs/superpowers/specs/2026-10-04-roofr-contracts.md §4.
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { requireJobAccess, jobFilterSql } from './job-access.js'; // BUG-002
import { writeLog, dateOf, fmtDate } from './store.js';
import { enqueue } from '../jobs.js';
import { MEASURE_KEYS, EDGE_TYPES, PITCH_MIN, PITCH_MAX, SLOPED_EDGES, PITCH_SOURCES, openRing, isSimpleRing, planAreaSqft, trueArea, azimuthDeg, facetAzimuthDeg, ensureUuid, deriveEdges, totalsOf, wasteTable, manualTotals, round2, centroid, offsetLngLat } from './geometry.js';
import { tileFor } from './lidar.js';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { measureReportPdf, REPORT_PAGES, isImportSource, IMPORT_LABEL } from './pdf.js';
import { parseGaf, buildGafMeasure, sha256Of, MAX_IMPORT_BYTES, IMPORT_VENDORS } from './measure-import.js'; // Roofr lane 4
import { parseHoverSummarized, buildHoverMeasure } from './hover-import.js';
import { ventilationOf } from './ventilation.js';
import { dimensionSize, dimensionGeometry, depthQuantities, depthFeet } from './plan-scale.js';
import { csvCell } from '../util/csv.js';
import { qtyFor, wasteFor, listCatalog, MEASURE_LABELS } from './catalog.js'; // r12 BQ-26: catalog quantities on the report
import { cleanLines } from '../../public/field-lines.js';
import { branding as workspaceBranding } from './settings.js'; // r12 BQ-26: logo + colour on the report cover
import { stripMetadata } from './exif-strip.js';
import crypto from 'node:crypto';
import { sameSegment } from '../../public/field-geometry.js';
import { sourceFor } from './imagery-sources.js';
import { typeClause, TYPE_KEYS } from './measure-pages.js';
import { deletePlanRows } from './plan.js'; // plan takeoff (migration 335): deleteMeasure removes the sheets and marks (plan.js imports this file back; both only call at run time, so the cycle is safe)

export { MEASURE_KEYS, EDGE_TYPES, PITCH_MIN, PITCH_MAX, SLOPED_EDGES };
export const SOURCES = ['draw', 'draw+lidar', 'manual', 'auto'];
// 2026-10-30 auto measure (migration 321): facets, pitch and edge types computed from the LiDAR around the job's pin by
// src/field/roof-auto.js (job field/measure-auto). Edited in the same editor as a drawn measure; keeps source 'auto' on save.
// Roofr lane 4: a measure read from a vendor file. Its own source value; the accuracy gate counts only GATE_SOURCES (measure-gate.js).
export const IMPORT_SOURCES = Object.values(IMPORT_VENDORS).concat(['import_hover']);
export { isImportSource };
const noEditImport = (row, what = 'edited') => { if (isImportSource(row.source)) fail(400, `This measure was imported from a ${IMPORT_LABEL[row.source]} file and cannot be ${what}. Import the file again to replace it.`); };
// 2026-10-31 plan takeoff: a plan measure (source 'plan') is edited only through src/field/plan.js; the roof writers refuse it.
const noPlan = row => { if (row.source === 'plan') fail(400, 'This is a plan takeoff; open it from the plan page'); };
export const IMAGERY_ID = 'kyraster:Ky_KYAPED_Phase3_3IN_WGS84WM';
export const PITCH_JOB_TYPE = 'field/measure-pitch';
export const AUTO_JOB_TYPE = 'field/measure-auto';
const AUTO_CREATE = Symbol('auto-create');
export const MIN_FACET_SQFT = 10;
export const MAX_FACETS = 60;
// Injection seams: tests replace enqueue; Task 7 sets renderPdf = writeMeasurePdf so finalize renders the report.
export const measureDeps = { enqueue, renderPdf: null, tileFor };
const reader = { all: q, get: one, run: q };

// MySQL returns JSON columns as objects, MariaDB as strings; both must read the same.
export function jsonOf(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return fallback; } }
  return v;
}
function parseList(v, label) {
  if (v === undefined || v === null || v === '') return [];
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { fail(400, `${label} is not valid JSON`); } }
  if (!Array.isArray(v)) fail(400, `${label} must be a list`);
  return v;
}
function pitchOf(v, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < PITCH_MIN || n > PITCH_MAX) fail(400, `${label} must be a whole number from ${PITCH_MIN} to ${PITCH_MAX}`);
  return n;
}
const bool = v => v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
function lidarOf(l) {
  if (!l || typeof l !== 'object') return null;
  return { rms_ft: num(l.rms_ft), points: num(l.points), inliers: num(l.inliers), slope12: num(l.slope12), tile: l.tile ? String(l.tile).slice(0, 20) : null, crs: l.crs ? String(l.crs).slice(0, 20) : null, reason: l.reason ? String(l.reason).slice(0, 120) : null };
}
// Validated contract facets. Areas and azimuths are computed here; a facet keeps its own azimuth only when LiDAR set it.
export function facetsOf(input) {
  const list = parseList(input, 'Facets');
  if (list.length > MAX_FACETS) fail(400, `At most ${MAX_FACETS} facets per measure`);
  const seen = new Set();
  return list.map((f, i) => {
    const n = i + 1;
    if (!f || typeof f !== 'object') fail(400, `Facet ${n} is not an object`);
    const raw = str(f.id, { max: 40, min: 1, label: `Facet ${n} id` });
    if (seen.has(raw)) fail(400, `Facet ${n} id repeats`);
    seen.add(raw);
    const id = ensureUuid(raw); // API/MCP callers may send any id; the editor only opens UUID v4 facets (T1 side-by-side 2026-10-31)
    const ring = openRing(Array.isArray(f.ring) ? f.ring : []);
    if (ring.length < 3) fail(400, `Facet ${n} needs at least 3 corners`);
    for (const p of ring) if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90) fail(400, `Facet ${n} has a corner that is not a lng,lat pair`);
    if (!isSimpleRing(ring)) fail(400, `Facet ${n} crosses itself`);
    const plan = planAreaSqft(ring);
    if (plan < MIN_FACET_SQFT) fail(400, `Facet ${n} is smaller than ${MIN_FACET_SQFT} sq ft (a stray click?)`);
    const pitch = pitchOf(f.pitch ?? 0, `Facet ${n} pitch`);
    const pitch_source = PITCH_SOURCES.includes(f.pitch_source) ? f.pitch_source : 'drawn';
    const az = Number(f.azimuth_deg);
    return {
      id, ring, pitch, pitch_source, pitch_locked: bool(f.pitch_locked),
      azimuth_deg: pitch_source === 'lidar' && Number.isFinite(az) ? round2(az) : azimuthDeg(ring),
      area_plan_sqft: round2(plan), area_sqft: round2(trueArea(plan, pitch)),
      lidar: pitch_source === 'drawn' ? null : lidarOf(f.lidar),
      // The user's drawn pitch, kept beside a LiDAR pitch so a later unverified run can restore it (set by applyPitchResults).
      ...(pitch_source !== 'drawn' && f.pitch_drawn != null && Number.isInteger(Number(f.pitch_drawn)) && Number(f.pitch_drawn) >= PITCH_MIN && Number(f.pitch_drawn) <= PITCH_MAX ? { pitch_drawn: Number(f.pitch_drawn) } : {}),
      ...structureField(f.structure), // r13 Roofr #23: which building the facet is on (blank = the main structure)
      ...(bool(f.two_story) ? { two_story: true } : {}), ...(bool(f.two_layer) ? { two_layer: true } : {}), ...(bool(f.dormer) ? { dormer: true } : {}), // Roofr lane 4: report area lines; Dormer = Roofr Facets tab flag
    };
  });
}
// Edge type assignments: [{ id, type }] (or full edge objects — only id and type are read).
export function edgeTypesOf(input) {
  const out = {};
  for (const e of parseList(input, 'Edges')) {
    if (!e || typeof e !== 'object') fail(400, 'Each edge needs an id and a type');
    const id = str(e.id, { max: 80, min: 1, label: 'Edge id' });
    if (!EDGE_TYPES.includes(e.type)) fail(400, `Edge type must be one of: ${EDGE_TYPES.join(', ')}`);
    out[id] = e.type;
  }
  return out;
}
export function recompute(facets, typeById) {
  const edges = deriveEdges(facets, typeById);
  // The stored facet azimuth is the one the edges were corrected against: a tagged eave's normal for a drawn facet (Roofr rule).
  const out = facets.map(f => f.pitch_source === 'lidar' ? f : { ...f, azimuth_deg: facetAzimuthDeg(f, edges, typeById) });
  const totals = totalsOf(out, edges);
  return { facets: out, edges, totals, waste_pct_recommended: wasteTable(totals).recommended };
}
export function hydrate(row) {
  if (!row) return row;
  row.facets = jsonOf(row.facets, []); row.edges = jsonOf(row.edges, []); row.totals = jsonOf(row.totals, {});
  row.revision = Number(row.revision);
  row.waste_pct_recommended = row.waste_pct_recommended == null ? null : Number(row.waste_pct_recommended);
  row.imagery_date = fmtDate(row.imagery_date);
  if ('parent_measure_id' in row) row.parent_measure_id = row.parent_measure_id == null ? null : Number(row.parent_measure_id); // Roofr lane 1 (migration 256)
  // r12 BQ-26: the aerial snapshot is bytes for the PDF only; views and JSON carry a flag, never the blob.
  if ('aerial_jpeg' in row) { row.has_aerial = !!(row.aerial_jpeg && row.aerial_jpeg.length); delete row.aerial_jpeg; }
  if ('image_scale' in row) row.image_scale = jsonOf(row.image_scale, null); // r13 Roofr #22: self-measured, scaled image
  if ('import_meta' in row) row.import_meta = jsonOf(row.import_meta, null); // Roofr lane 4 (migration 259)
  if ('report_options' in row) row.report_options = jsonOf(row.report_options, null);
  if ('plan' in row) row.plan = jsonOf(row.plan, null); // plan takeoff (migration 335)
  return row;
}
export async function ownedJob(db, scope, jobId) {
  const row = await db.get('SELECT id, job_code, address, lat, lng, status, archived_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  await requireJobAccess(scope, row.id); // BUG-002: assigned-only roles
  return row;
}
export async function readRow(scope, id) {
  const row = await one('SELECT * FROM field_measures WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Measure'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Measure not found');
  await requireJobAccess(scope, row.job_id, 'Measure not found'); // r11: assigned-only roles
  return row;
}
export async function lockMeasure(db, scope, id) {
  const row = await db.get('SELECT * FROM field_measures WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Measure'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Measure not found');
  await requireJobAccess(scope, row.job_id, 'Measure not found'); // r11: assigned-only roles
  return hydrate(row);
}
function checkRevision(row, input) {
  if (row.status === 'final') fail(409, 'This measure is final and read-only. Start a new measure to change it.');
  if (row.revision !== Number(input.revision)) fail(409, 'This measure changed. Reload before saving.');
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
// r12 BQ-26: the measure page sends the map canvas as a JPEG data URL on save (optional). Only a real JPEG (magic bytes
// FF D8 FF) up to 1 MB is kept, with its metadata stripped; anything else is ignored rather than failing the save.
export const MAX_AERIAL_BYTES = 1024 * 1024;
export function aerialOf(v) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(v || ''));
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 4 || buf.length > MAX_AERIAL_BYTES || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  return stripMetadata(buf) || null;
}

// An internal caller may supply its transaction so a measurement and its quote commit together.
// This connection is a separate argument, never a field accepted from request input.
export async function createMeasure(scope, input, transactionDb = null) {
  const source = input.source === 'manual' ? 'manual' : input.source === 'auto' && input[AUTO_CREATE] ? 'auto' : 'draw'; // 'auto' only via requestAuto (the marker is not reachable from a request body)
  const run = transactionDb ? fn => fn(transactionDb) : tx;
  return run(async db => {
    const job = await ownedJob(db, scope, input.job_id);
    if (job.archived_at) fail(409, 'This job is archived.');
    const totals = totalsOf([], []);
    const r = await db.run('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, imagery_id, facets, edges, totals, waste_pct_recommended, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, source, 'draft', source === 'manual' ? null : (sourceFor(job.lng, job.lat)?.id ?? IMAGERY_ID), '[]', '[]', JSON.stringify(totals), wasteTable(totals).recommended, scope.userId ?? null]);
    await writeLog(db, scope, job.id, 'measure', `Measure #${r.insertId} started (${source})`);
    return { id: r.insertId, job_id: job.id, revision: 1, source, status: 'draft' };
  });
}

export async function saveMeasure(scope, input, transactionDb = null) {
  const facets = facetsOf(input.facets);
  const typeById = edgeTypesOf(input.edges);
  const imageryId = input.imagery_id === undefined ? undefined : (input.imagery_id ? str(input.imagery_id, { max: 80, label: 'Imagery id' }) : null);
  const imageryDate = input.imagery_date === undefined ? undefined : dateOf(input.imagery_date, 'Imagery date');
  const aerial = aerialOf(input.aerial);
  const run = transactionDb ? fn => fn(transactionDb) : tx;
  return run(async db => {
    const row = await lockMeasure(db, scope, input.id);
    noPlan(row);
    checkRevision(row, input);
    noEditImport(row);
    if (row.source === 'manual') fail(400, 'This measure was typed by hand; start a new drawn measure instead');
    if (row.image_scale) fail(400, 'This measure is traced on an uploaded image; save it from the image tracer.'); // r13 Roofr #22
    if (aerial) await db.run('UPDATE field_measures SET aerial_jpeg=? WHERE id=?', [aerial, row.id]);
    await db.run('DELETE FROM field_measure_drafts WHERE measure_id=?', [row.id]); // r12 BQ-27: a save supersedes every autosaved draft
    const r = recompute(facets, typeById);
    const source = row.source === 'auto' ? 'auto' : facets.some(f => f.pitch_source === 'lidar') ? 'draw+lidar' : 'draw';
    await db.run('UPDATE field_measures SET facets=?, edges=?, totals=?, waste_pct_recommended=?, source=?, imagery_id=?, imagery_date=?, pdf_path=NULL, revision=revision+1 WHERE id=?',
      [JSON.stringify(r.facets), JSON.stringify(r.edges), JSON.stringify(r.totals), r.waste_pct_recommended, source, imageryId === undefined ? row.imagery_id : imageryId, imageryDate === undefined ? row.imagery_date : imageryDate, row.id]);
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id} saved: ${plural(facets.length, 'facet')}, ${r.totals.squares} sq (rev ${row.revision + 1})`);
    return hydrate(await db.get('SELECT * FROM field_measures WHERE id=?', [row.id]));
  });
}

export async function setManualTotals(scope, input, transactionDb = null) {
  let src = input.totals === undefined ? input : input.totals;
  if (typeof src === 'string') { try { src = JSON.parse(src); } catch { fail(400, 'Totals is not valid JSON'); } }
  let totals;
  try { totals = manualTotals(src || {}); } catch (e) { fail(400, e.message); }
  const run = transactionDb ? fn => fn(transactionDb) : tx;
  return run(async db => {
    const row = await lockMeasure(db, scope, input.id);
    noPlan(row);
    checkRevision(row, input);
    noEditImport(row, 'replaced with typed totals');
    await db.run('DELETE FROM field_measure_drafts WHERE measure_id=?', [row.id]); // r12 BQ-27: typed totals replace any drawing draft
    await db.run("UPDATE field_measures SET source='manual', facets='[]', edges='[]', totals=?, waste_pct_recommended=?, imagery_id=NULL, imagery_date=NULL, pdf_path=NULL, revision=revision+1 WHERE id=?",
      [JSON.stringify(totals), wasteTable(totals).recommended, row.id]);
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id} typed: ${totals.squares} sq${totals.predominant_pitch ? `, ${totals.predominant_pitch}` : ''} (rev ${row.revision + 1})`);
    return hydrate(await db.get('SELECT * FROM field_measures WHERE id=?', [row.id]));
  });
}

export async function finalizeMeasure(scope, input) {
  const out = await tx(async db => {
    const row = await lockMeasure(db, scope, input.id);
    noPlan(row);
    checkRevision(row, input);
    if (!(Number(row.totals.area_sqft) > 0)) fail(400, 'Nothing to finalize: draw at least one facet or type the totals first.');
    await db.run("UPDATE field_measures SET status='final', revision=revision+1 WHERE id=?", [row.id]);
    await db.run('DELETE FROM field_measure_drafts WHERE measure_id=?', [row.id]); // r12 BQ-27: a final measure has no drafts
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id} final: ${row.totals.squares} sq, ${row.totals.predominant_pitch || 'pitch not set'}, ${row.accuracy}`);
    return hydrate(await db.get('SELECT * FROM field_measures WHERE id=?', [row.id]));
  });
  if (measureDeps.renderPdf) {
    try { const pdf = await measureDeps.renderPdf(scope, out.id); out.pdf_path = pdf.path; }
    catch (e) { out.pdf_error = String(e.message || e).slice(0, 200); }
  }
  return out;
}

// Queues the LiDAR pitch job for this measure (deduped on payload.key while queued/running). Refused (409) before any job
// when no tile covers the roof's centroid or the tile is a Phase 1 plain LAZ file (copc = 0, not range-readable).
export async function requestPitch(scope, input) {
  const row = hydrate(await readRow(scope, input.id));
  if (row.status === 'final') fail(409, 'This measure is final.');
  if (!row.facets.length) fail(400, 'Draw at least one facet before asking for LiDAR pitch.');
  noEditImport(row, 'sent for LiDAR pitch');
  if (row.image_scale) fail(409, 'This measure was traced on an uploaded image, not on the map: LiDAR has no location for it. Set each pitch by hand.'); // r13
  const c = centroid(row.facets.flatMap(f => f.ring));
  const tile = measureDeps.tileFor(c[0], c[1]);
  if (!tile) fail(409, 'No LiDAR tile covers this roof. Keep the drawn pitch or use manual entry.');
  if (!tile.copc) fail(409, `LiDAR for this area (${tile.tilename}) is not range-readable yet (Phase 1 file); the drawn pitch stays.`);
  const jobId = await measureDeps.enqueue(PITCH_JOB_TYPE, { key: `measure-pitch:${row.id}`, measure_id: row.id, workspace_id: scope.workspaceId, project_id: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
  await q('UPDATE field_measures SET pitch_job_id=?, pitch_note=NULL WHERE id=?', [jobId, row.id]);
  await writeLog(reader, scope, row.job_id, 'measure', `Measure #${row.id}: LiDAR pitch requested (job ${jobId})`);
  return { measure_id: row.id, job_id: Number(jobId), state: 'queued' };
}

// Auto measure from the pin (plan docs/superpowers/plans/2026-10-30-measure-auto.md). Needs the job's location (the pin) and
// a range-readable LiDAR tile under it; makes a new draft with source 'auto' and queues field/measure-auto (dedupe per measure,
// so two clicks are two drafts and two jobs, never a job without its row). The page polls pitch_job_id like the pitch job.
export async function requestAuto(scope, input) {
  const job = await ownedJob(reader, scope, input.job_id);
  if (job.archived_at) fail(409, 'This job is archived.');
  if (job.lat == null || job.lng == null) fail(409, 'Set the job location on the map first (pan to the roof and press Set job location), then measure from the pin.');
  const tile = measureDeps.tileFor(Number(job.lng), Number(job.lat));
  if (!tile) fail(409, 'No LiDAR tile covers this pin. Draw the roof instead.');
  if (!tile.copc) fail(409, `LiDAR for this area (${tile.tilename}) is not range-readable yet (Phase 1 file). Draw the roof instead.`);
  const made = await createMeasure(scope, { job_id: job.id, source: 'auto', [AUTO_CREATE]: true });
  const jobId = await measureDeps.enqueue(AUTO_JOB_TYPE, { key: `measure-auto:${made.id}`, measure_id: made.id, workspace_id: scope.workspaceId, project_id: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
  await q('UPDATE field_measures SET pitch_job_id=?, pitch_note=NULL WHERE id=? AND workspace_id=?', [jobId, made.id, scope.workspaceId]);
  await writeLog(reader, scope, job.id, 'measure', `Measure #${made.id}: auto measure from the pin requested (job ${jobId})`);
  return { measure_id: made.id, job_id: Number(jobId), state: 'queued' };
}

export async function listMeasures(scope, input = {}) {
  const job = await one('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.job_id, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id); // BUG-002: assigned-only roles
  const rows = await q('SELECT id, job_id, source, status, accuracy, imagery_id, imagery_date, totals, waste_pct_recommended, pdf_path, pitch_job_id, pitch_note, parent_measure_id, revision, created_at, updated_at FROM field_measures WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [job.id, scope.workspaceId, scope.projectId]);
  return rows.map(r => {
    const t = jsonOf(r.totals, {});
    const { totals, ...rest } = r;
    return { ...rest, revision: Number(r.revision), parent_measure_id: r.parent_measure_id == null ? null : Number(r.parent_measure_id), imagery_date: fmtDate(r.imagery_date), waste_pct_recommended: r.waste_pct_recommended == null ? null : Number(r.waste_pct_recommended), area_sqft: Number(t.area_sqft || 0), squares: Number(t.squares || 0), predominant_pitch: t.predominant_pitch ?? null, facets: Number(t.facets || 0) };
  });
}

// Roofr lane 1: every measure in the project on one page, newest first, for the "Measurements" list. Scoped to the
// workspace and project; an assigned-only login sees only the measures of the jobs it may see (jobFilterSql). Jobs in the
// trash, merged away or archived are left out, like the job lists. Filters: status (draft | final), q (job code, address or
// customer name), limit (1 to 200, default 100). The totals JSON stays server side; each row carries the four numbers the list shows.
export const ALL_MEASURES_LIMIT = 200;
export async function listAllMeasures(scope, input = {}) {
  const status = ['draft', 'final'].includes(input.status) ? input.status : '';
  const search = String(input.q ?? '').replace(/[%_\\]/g, ' ').trim().slice(0, 80);
  const limit = Math.min(Math.max(parseInt(input.limit, 10) || 100, 1), ALL_MEASURES_LIMIT);
  const only = await jobFilterSql(scope, 'm.job_id');
  const args = [scope.workspaceId, scope.projectId];
  let where = 'm.workspace_id=? AND m.project_id=? AND j.deleted_at IS NULL AND j.merged_into_id IS NULL AND j.archived_at IS NULL';
  if (status) { where += ' AND m.status=?'; args.push(status); }
  if (TYPE_KEYS.includes(input.type)) where += typeClause(input.type); // lane G (RX-w7-22): Type filter, constant SQL only
  if (search) { where += ' AND (j.job_code LIKE ? OR j.address LIKE ? OR c.name LIKE ?)'; args.push(`%${search}%`, `%${search}%`, `%${search}%`); }
  const rows = await q(`SELECT m.id, m.job_id, m.source, m.status, m.accuracy, m.totals, m.waste_pct_recommended, m.parent_measure_id, m.revision, m.created_at, m.updated_at, (m.image_scale IS NOT NULL) AS image_scaled,
      CASE WHEN m.source='plan' THEN (SELECT COUNT(*) FROM field_plan_pages pp WHERE pp.measure_id=m.id AND pp.workspace_id=m.workspace_id) ELSE NULL END AS plan_sheets,
      j.job_code, j.address, c.name AS customer_name,
      (SELECT GROUP_CONCAT(u.name ORDER BY a.id SEPARATOR ', ') FROM field_job_assignments a JOIN users u ON u.id=a.user_id WHERE a.job_id=j.id AND a.workspace_id=j.workspace_id AND a.user_id IS NOT NULL) AS assignees
    FROM field_measures m JOIN field_jobs j ON j.id=m.job_id AND j.workspace_id=m.workspace_id AND j.project_id=m.project_id LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE ${where}${only.sql} ORDER BY m.id DESC LIMIT ${limit}`, [...args, ...only.args]);
  return rows.map(r => {
    const t = jsonOf(r.totals, {});
    const { totals, plan_sheets, ...rest } = r;
    return { ...rest, id: Number(r.id), job_id: Number(r.job_id), revision: Number(r.revision), image_scaled: !!Number(r.image_scaled), parent_measure_id: r.parent_measure_id == null ? null : Number(r.parent_measure_id), waste_pct_recommended: r.waste_pct_recommended == null ? null : Number(r.waste_pct_recommended), area_sqft: Number(t.area_sqft || 0), squares: Number(t.squares || 0), predominant_pitch: t.predominant_pitch ?? null, facets: Number(t.facets || 0), ...(r.source === 'plan' ? { plan: t.plan ?? null, plan_sheets: plan_sheets == null ? null : Number(plan_sheets) } : {}) };
  });
}

// Roofr lane 1: "edit a final measure". A final measure is read-only (and a proposal may have frozen it), so the edit is a
// new draft on the same job with the same facets, edges, totals, imagery and aerial snapshot, parent_measure_id pointing at
// the final one. The copy is always accuracy 'unverified' (nothing here ever writes 'verified'), starts at revision 1 with
// no PDF and no LiDAR job, and the final measure is not touched.
export async function copyMeasure(scope, input) {
  return tx(async db => {
    const src = await lockMeasure(db, scope, input.id);
    noEditImport(src, 'copied for editing');
    if (src.status !== 'final') fail(409, 'Only a final measure is copied. This one is still a draft: edit it directly.');
    const job = await ownedJob(db, scope, src.job_id);
    if (job.archived_at) fail(409, 'This job is archived.');
    const r = await db.run(`INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, imagery_id, imagery_date, facets, edges, totals, accuracy, waste_pct_recommended, image_scale, aerial_jpeg, parent_measure_id, created_by)
      SELECT workspace_id, project_id, job_id, source, 'draft', imagery_id, imagery_date, facets, edges, totals, 'unverified', waste_pct_recommended, image_scale, aerial_jpeg, id, ? FROM field_measures WHERE id=?`, [scope.userId ?? null, src.id]);
    await writeLog(db, scope, job.id, 'measure', `Measure #${r.insertId} started as a copy of final measure #${src.id} (unverified)`);
    return { id: Number(r.insertId), job_id: Number(job.id), revision: 1, source: src.source, status: 'draft', accuracy: 'unverified', parent_measure_id: Number(src.id) };
  });
}

export async function readMeasure(scope, id) {
  const row = hydrate(await readRow(scope, id));
  const job = await one('SELECT id, job_code, address, lat, lng, status, archived_at FROM field_jobs WHERE id=?', [row.job_id]);
  if (job) { job.lat = job.lat == null ? null : Number(job.lat); job.lng = job.lng == null ? null : Number(job.lng); }
  const pitch_job = row.pitch_job_id ? await one('SELECT id, state, attempts, last_error, result, updated_at FROM jobs WHERE id=?', [row.pitch_job_id]) : null;
  if (pitch_job) pitch_job.result = jsonOf(pitch_job.result, null);
  return { ...row, job, pitch_job };
}

// A plan takeoff as CSV: one row per live markup, page then id. value is the length (ft), area (sqft) or count the markup measured.
async function planCsv(scope, m) {
  const rows = await q(`SELECT p.page_no, k.subject, k.label, k.type, k.appearance, k.vertices_pt, k.value_ft, k.value_sqft, k.count_n, k.color FROM field_plan_markups k JOIN field_plan_pages p ON p.id=k.page_id
    WHERE k.measure_id=? AND k.workspace_id=? AND k.project_id=? AND k.deleted_at IS NULL ORDER BY p.page_no, k.id`, [m.id, scope.workspaceId, scope.projectId]);
  const num = v => (v == null ? '' : Number(v));
  const val = { length: r => [num(r.value_ft), 'ft'], area: r => [num(r.value_sqft), 'sqft'], count: r => [num(r.count_n), 'count'] };
  const withDepth = rows.some(r => Number.isFinite(depthFeet(jsonOf(r.appearance, null)?.attrs?.depth)) && r.type !== 'count');
  const lines = ['page,subject,label,type,value,unit,color' + (withDepth ? ',depth,depth_unit,volume_cuft,wall_area_sqft' : '')];
  for (const r of rows) {
    const attrs = jsonOf(r.appearance, null)?.attrs || {};
    const pathKind = attrs.path_kind;
    const namedPath = r.type === 'length' && (dimensionSize(pathKind) || ['polylength', 'perimeter'].includes(pathKind));
    const annotation = attrs.legend ? 'legend' : attrs.space_name ? 'space' : null;
    const type = annotation || (namedPath ? pathKind : r.type);
    const quantity = annotation ? ['', ''] : type === 'angle'
      ? [dimensionGeometry(type, jsonOf(r.vertices_pt, []))?.degrees.toFixed(3) ?? '', 'deg']
      : val[r.type]?.(r) || ['', ''];
    const fields = [r.page_no, r.subject, attrs.space_name || r.label, type, ...quantity, r.color];
    if (withDepth) {
      const depth = attrs.depth;
      const q = depthQuantities(r.type, r.value_ft, r.value_sqft, depth);
      fields.push(...(Object.keys(q).length ? [depth.value, depth.unit, q.volume_cuft ?? '', q.wall_area_sqft ?? ''] : ['', '', '', '']));
    }
    lines.push(fields.map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export async function measureCsv(scope, id) {
  const m = hydrate(await readRow(scope, id));
  if (m.source === 'plan') return planCsv(scope, m);
  const cell = csvCell; // formula guard + RFC 4180 (BUG-004)
  const lines = [MEASURE_KEYS.join(','), MEASURE_KEYS.map(k => cell(m.totals[k] ?? 0)).join(',')];
  if (m.facets.length) {
    lines.push('', 'facet,pitch,pitch_source,area_plan_sqft,area_sqft,azimuth_deg');
    m.facets.forEach((f, i) => lines.push([i + 1, f.pitch, f.pitch_source, f.area_plan_sqft, f.area_sqft, f.azimuth_deg].map(cell).join(',')));
    // r13 Roofr #23: per-structure subtotals when the facets are on more than one building.
    const per = structureTotals(m.facets, m.edges);
    if (per.length > 1) {
      lines.push('', ['structure', 'facets', ...MEASURE_KEYS].join(','));
      for (const st of per) lines.push([st.name, st.facets, ...MEASURE_KEYS.map(k => st.totals[k] ?? 0)].map(cell).join(','));
    }
  }
  if (isImportSource(m.source)) lines.push('', cell(`Imported from a ${IMPORT_LABEL[m.source]} report: the figures are the vendor's, not measured here; never counted by the accuracy gate.`));
  if (m.image_scale) lines.push('', cell('Self-measured, scaled image: traced on an uploaded plan or aerial with a two-point scale; not KyFromAbove imagery.'));
  return `${lines.join('\n')}\n`;
}

const round6 = n => Math.round(Number(n) * 1e6) / 1e6;
// The measure map's "Set job location" button: field_jobs.lat/lng is what the map centres on and what the gate script matches.
export async function setJobLocation(scope, input) {
  const lat = Number(input.lat), lng = Number(input.lng);
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) fail(400, 'Latitude and longitude must be numbers (lat −90…90, lng −180…180)');
  return tx(async db => {
    const job = await ownedJob(db, scope, input.job_id);
    if (job.archived_at) fail(409, 'This job is archived.');
    await db.run('UPDATE field_jobs SET lat=?, lng=?, revision=revision+1 WHERE id=?', [round6(lat), round6(lng), job.id]);
    await writeLog(db, scope, job.id, 'measure', `Job location set from the measure map (${round6(lat)}, ${round6(lng)})`);
    return { job_id: job.id, lat: round6(lat), lng: round6(lng) };
  });
}

// Written by the field/measure-pitch job (src/jobs/measure-pitch.js) under the row lock: facet patches by id, totals
// recomputed from the stored edge types, revision bumped, PDF invalidated, one log line. Locked facets are never changed.
// results: Map<facetId, { pitch?, pitch_source: 'lidar'|'unverified', azimuth_deg?, lidar, ring? }>. `ring` is the ring the
// job read the points for: when the stored facet's ring differs (redrawn and saved while the job ran) the fit belongs to an
// outline that no longer exists, so that facet is left exactly as saved and counted unverified with reason 'stale_ring'.
// A facet's drawn pitch is kept as `pitch_drawn` when LiDAR sets the pitch; an unverified result restores it (and the drawn
// azimuth), so a failed re-run never leaves an older LiDAR pitch under an 'unverified' label.
const ringKey = ring => JSON.stringify(openRing(ring || []).map(p => [Number(p[0]).toFixed(7), Number(p[1]).toFixed(7)]));
export async function applyPitchResults({ measureId, workspaceId, projectId }, results, meta = {}) {
  const scope = { workspaceId, projectId, userId: null };
  return tx(async db => {
    const row = await lockMeasure(db, scope, measureId);
    if (isImportSource(row.source)) return { applied: 0, revision: row.revision, note: 'imported measure', fitted: 0, unverified: 0, reasons: [], stale: [] }; // Roofr lane 4
    if (row.status === 'final') return { applied: 0, revision: row.revision, note: 'measure is final', fitted: 0, unverified: 0, reasons: [], stale: [] };
    let applied = 0;
    const outcomes = []; const stale = [];
    const facets = row.facets.map(f => {
      const p = results.get(f.id);
      if (!p || f.pitch_locked) return f;
      if (p.ring && ringKey(p.ring) !== ringKey(f.ring)) { stale.push(f.id); outcomes.push({ fitted: false, reason: 'stale_ring' }); return f; }
      applied++;
      const drawnPitch = f.pitch_source === 'lidar' ? (Number.isInteger(f.pitch_drawn) ? f.pitch_drawn : f.pitch) : f.pitch;
      const next = { ...f, pitch_source: p.pitch_source, lidar: p.lidar || null, pitch_drawn: drawnPitch };
      if (p.pitch_source === 'lidar') { next.pitch = p.pitch; next.azimuth_deg = p.azimuth_deg ?? f.azimuth_deg; }
      else { next.pitch = drawnPitch; if (f.pitch_source === 'lidar') next.azimuth_deg = azimuthDeg(f.ring); }
      next.area_sqft = round2(trueArea(f.area_plan_sqft, next.pitch));
      outcomes.push({ fitted: p.pitch_source === 'lidar', reason: p.pitch_source === 'lidar' ? null : (p.lidar?.reason || null) });
      return next;
    });
    const r = recompute(facets, Object.fromEntries(row.edges.map(e => [e.id, e.type])));
    const source = row.source === 'auto' ? 'auto' : facets.some(f => f.pitch_source === 'lidar') ? 'draw+lidar' : (row.source === 'manual' ? 'manual' : 'draw');
    const fitted = outcomes.filter(o => o.fitted).length;
    const reasons = [...new Set(outcomes.filter(o => !o.fitted).map(o => o.reason).filter(Boolean))];
    const note = `LiDAR: ${fitted} fitted, ${outcomes.length - fitted} unverified${reasons.length ? ` (${reasons.join(', ')})` : ''}${meta.tile ? ` · tile ${meta.tile}` : ''}${meta.wall_ms != null ? ` · ${(meta.wall_ms / 1000).toFixed(1)} s` : ''}`.slice(0, 255);
    await db.run('UPDATE field_measures SET facets=?, edges=?, totals=?, waste_pct_recommended=?, source=?, pitch_note=?, pdf_path=NULL, revision=revision+1 WHERE id=?',
      [JSON.stringify(r.facets), JSON.stringify(r.edges), JSON.stringify(r.totals), r.waste_pct_recommended, source, note, row.id]);
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id}: ${note}`);
    return { applied, revision: row.revision + 1, note, fitted, unverified: outcomes.length - fitted, reasons, stale };
  });
}

// Write-back of the auto measure (job field/measure-auto). `out` is autoMeasure()'s output with rings already in lng/lat:
// facets through the same validation as a drawn save (facetsOf: simple rings, ≥ MIN_FACET_SQFT, ≤ MAX_FACETS), edge types
// matched to the derived edges by their endpoints (SNAP_FT), totals recomputed. A failure (out.reason) leaves the draft empty
// with the reason in pitch_note; nothing is invented. Final or imported rows are left alone.
export async function applyAutoResults({ measureId, workspaceId, projectId }, out, meta = {}) {
  const scope = { workspaceId, projectId, userId: null };
  return tx(async db => {
    const row = await lockMeasure(db, scope, measureId);
    if (isImportSource(row.source)) return { applied: 0, revision: row.revision, note: 'imported measure' };
    if (row.status === 'final') return { applied: 0, revision: row.revision, note: 'measure is final' };
    const st = out.stats || {};
    const tail = `${meta.tile ? ` · tile ${meta.tile}` : ''}${meta.wall_ms != null ? ` · ${(meta.wall_ms / 1000).toFixed(1)} s` : ''}`;
    if (out.reason || !(out.facets || []).length) {
      const note = `Auto measure failed: ${out.reason || 'no_facets'}${tail}`.slice(0, 255);
      await db.run('UPDATE field_measures SET pitch_note=?, revision=revision+1 WHERE id=? AND workspace_id=?', [note, row.id, workspaceId]);
      await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id}: ${note}`);
      return { applied: 0, revision: row.revision + 1, note };
    }
    const facets = facetsOf(out.facets.slice(0, MAX_FACETS).map(f => ({ id: crypto.randomUUID(), ring: f.ring, pitch: f.pitch, pitch_source: f.pitch_source || 'lidar', azimuth_deg: f.azimuth_deg, lidar: f.lidar || null })));
    const first = recompute(facets, {});
    const typeById = {};
    for (const e of first.edges) { const t = (out.edgeTypes || []).find(x => sameSegment(e, x.a, x.b)); if (t && EDGE_TYPES.includes(t.type)) typeById[e.id] = t.type; }
    const r = recompute(facets, typeById);
    const note = `Auto measure: ${plural(facets.length, 'facet')}, ${plural(st.planes ?? facets.length, 'plane')}, ${st.points ?? 0} points${tail}`.slice(0, 255);
    await db.run('UPDATE field_measures SET facets=?, edges=?, totals=?, waste_pct_recommended=?, pitch_note=?, pdf_path=NULL, revision=revision+1 WHERE id=? AND workspace_id=?',
      [JSON.stringify(r.facets), JSON.stringify(r.edges), JSON.stringify(r.totals), r.waste_pct_recommended, note, row.id, workspaceId]);
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id}: ${note} · ${r.totals.squares} sq`);
    return { applied: facets.length, revision: row.revision + 1, note };
  });
}

// Report PDF on disk (contracts §2 "Files"): FILE_STORAGE_DIR/<workspace_id>/<job_code>/Measure-<id>.pdf. Any write to a
// draft sets pdf_path NULL; the route re-renders on the next request; finalize renders right away. drive_file_id stays NULL
// until the Drive mirror (follow-up using src/field/files.js on main).
// A path segment from a job code: unsafe characters become '_'; a name made only of dots ('.', '..') would leave <workspace>/, so it becomes 'job'.
export const safeName = s => { const n = String(s || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60); return /^\.*$/.test(n) ? 'job' : n; };
// r12 BQ-26: the material estimate page. Squares with the recommended waste, the lengths a roofer orders by, drip edge
// (eaves + rakes, 10 ft pieces), starter (eaves + rakes), underlayment rolls (10 squares a roll, with waste), hip and
// ridge cap, ice and water along valleys (66 ft rolls), and every active material catalog item through the catalog's
// own qtyFor (its coverage and waste). Pure: totals + catalog rows in, rows out.
const ceil = n => Math.ceil(Number(Number(n).toFixed(6)));
export function materialEstimate(totals = {}, wastePct = null, catalog = []) {
  const t = totals || {}; const n = k => Number(t[k] || 0);
  const waste = wastePct == null ? 0 : Number(wastePct);
  const sqW = Math.round(n('squares') * (1 + waste / 100) * 100) / 100;
  const perim = n('eave_ft') + n('rake_ft');
  const rows = [
    { name: 'Roof squares with waste', basis: `${n('squares')} sq + ${waste}% waste`, qty: sqW, unit: 'sq', decimals: 2 },
    { name: 'Shingle bundles (3 a square)', basis: 'squares with waste x 3', qty: ceil(sqW * 3), unit: 'bundle' },
    { name: 'Underlayment rolls (10 sq a roll)', basis: 'squares with waste / 10', qty: sqW > 0 ? ceil(sqW / 10) : 0, unit: 'roll' },
    { name: 'Starter strip', basis: 'eaves + rakes', qty: Math.round(perim * 10) / 10, unit: 'lf', decimals: 1 },
    { name: 'Drip edge', basis: 'eaves + rakes, 10 ft pieces', qty: perim > 0 ? ceil(perim / 10) : 0, unit: 'piece' },
    { name: 'Hip and ridge cap', basis: 'ridges + hips', qty: Math.round((n('ridge_ft') + n('hip_ft')) * 10) / 10, unit: 'lf', decimals: 1 },
    { name: 'Ice and water shield (valleys)', basis: 'valleys / 66 ft a roll', qty: n('valley_ft') > 0 ? ceil(n('valley_ft') / 66) : 0, unit: 'roll' },
    { name: 'Ridge', basis: 'measured', qty: n('ridge_ft'), unit: 'lf', decimals: 1 },
    { name: 'Hip', basis: 'measured', qty: n('hip_ft'), unit: 'lf', decimals: 1 },
    { name: 'Valley', basis: 'measured', qty: n('valley_ft'), unit: 'lf', decimals: 1 },
    { name: 'Eave', basis: 'measured', qty: n('eave_ft'), unit: 'lf', decimals: 1 },
    { name: 'Rake', basis: 'measured', qty: n('rake_ft'), unit: 'lf', decimals: 1 },
  ];
  const cat = (catalog || []).filter(i => i.type === 'material' && i.measure_key !== 'each' && Number(i.active ?? 1))
    .map(i => ({ name: i.name, basis: `${MEASURE_LABELS[i.measure_key] || i.measure_key}${Number(i.waste_pct) ? ` + ${Number(i.waste_pct)}% waste` : ''} / ${Number(i.coverage)}`, qty: qtyFor(i, t), unit: i.unit }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  // Roofr lane 4: per-brand columns. A catalog category is a brand or product group (Marcos types the coverage on each item);
  // every item of a category shows its quantity at several waste levels. Items with no category go under "Other" once any
  // category exists. Area items take the level as their waste (wasteFor); linear and each items keep their own.
  const levels = [...new Set([0, 10, waste, 15, 20].map(Number))].sort((a, b) => a - b).slice(0, 6);
  const groups = new Map();
  for (const i of (catalog || []).filter(x => x.type === 'material' && x.measure_key !== 'each' && Number(x.active ?? 1))) {
    const cname = String(i.category || '').trim();
    if (!groups.has(cname)) groups.set(cname, []);
    groups.get(cname).push({ name: i.name, unit: i.unit, qty: levels.map(l => qtyFor(i, t, null, wasteFor(i, l))) });
  }
  const named = [...groups].filter(([k]) => k).sort((a, b) => a[0].localeCompare(b[0], 'en'));
  const by_brand = named.length ? [...named, ...(groups.has('') ? [['Other', groups.get('')]] : [])].map(([category, items]) => ({ category, items: items.sort((a, b) => a.name.localeCompare(b.name, 'en')) })) : [];
  return { waste_pct: waste, squares_with_waste: sqW, rows, catalog: cat, levels, by_brand,
    note: "Estimate only: order quantities depend on the product. Catalog rows use the item's own coverage and waste; the rows above use common sizes (3 bundles a square, 10-square underlayment rolls, 10 ft drip edge, 66 ft ice and water rolls)." };
}
// Roofr lane 4: the report's pages. `pages` null = every standard page, plus the ventilation page when the measure's
// report_options asks for it; a list of REPORT_PAGES keys draws just those (a proposal's page picker).
export function reportPagesOf(v) {
  if (v === undefined || v === null || v === '') return null;
  let list = v;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = list.split(','); } }
  if (!Array.isArray(list)) fail(400, 'Report pages must be a list');
  const keys = [...new Set(list.map(x => String(x).trim()).filter(Boolean))];
  for (const k of keys) if (!REPORT_PAGES.includes(k)) fail(400, `Unknown report page "${String(k).slice(0, 20)}". Pages: ${REPORT_PAGES.join(', ')}`);
  if (!keys.length) fail(400, 'Choose at least one report page');
  return REPORT_PAGES.filter(k => keys.includes(k));
}
export async function reportBuffer(scope, id, pages = null) {
  const m = await readMeasure(scope, id);
  const ws = await one('SELECT name FROM workspaces WHERE id=?', [scope.workspaceId]);
  const aerial = (await one('SELECT aerial_jpeg FROM field_measures WHERE id=?', [m.id]))?.aerial_jpeg || null;
  const catalog = await listCatalog(scope, { type: 'material' }).catch(() => []);
  const wantVent = pages ? pages.includes('ventilation') : !!m.report_options?.ventilation;
  const buf = await measureReportPdf(m, { business: { name: ws?.name || '' }, branding: await workspaceBranding(scope.workspaceId), aerial: aerial ? Buffer.from(aerial) : null, materials: materialEstimate(m.totals, m.waste_pct_recommended, catalog), structures: structureTotals(m.facets, m.edges), pages, ventilation: wantVent ? ventilationOf(m.facets) : null }); // r13: per-structure page
  return { m, buf };
}
// A page selection is drawn fresh (not cached): the proposal PDF hashes these exact bytes and the render is deterministic.
export async function renderReportPages(scope, id, pages) {
  const list = reportPagesOf(pages);
  const { buf } = await reportBuffer(scope, id, list);
  return buf;
}
// The measure page's report options (presentation only, so a final measure may change them): { ventilation: bool }.
export async function setReportOptions(scope, input) {
  return tx(async db => {
    const row = await lockMeasure(db, scope, input.id);
    const opts = { ventilation: bool(input.ventilation) };
    await db.run('UPDATE field_measures SET report_options=?, pdf_path=NULL WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(opts), row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id} report options: attic ventilation page ${opts.ventilation ? 'on' : 'off'}`);
    return hydrate(await db.get('SELECT * FROM field_measures WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]));
  });
}
export async function writeMeasurePdf(scope, id) {
  const { m, buf } = await reportBuffer(scope, id, null);
  const rel = `${scope.workspaceId}/${safeName(m.job?.job_code || `job-${m.job_id}`)}/Measure-${m.id}.pdf`;
  const abs = path.join(config.fileStorageDir, ...rel.split('/'));
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, buf);
  await q('UPDATE field_measures SET pdf_path=? WHERE id=?', [rel, m.id]);
  return { path: rel, abs, bytes: buf.length };
}
export async function measurePdfFile(scope, id) {
  const m = await readRow(scope, id);
  if (m.pdf_path) {
    const abs = path.join(config.fileStorageDir, ...String(m.pdf_path).split('/'));
    if (fs.existsSync(abs)) return { abs, path: m.pdf_path, cached: true };
  }
  const w = await writeMeasurePdf(scope, id);
  return { ...w, cached: false };
}
measureDeps.renderPdf = writeMeasurePdf;

// ---------- r12 BQ-27: autosaved draw drafts (migration 130, field_measure_drafts) ----------
// The draw page posts its working copy a moment after every change. A draft is per measure and per login, never
// touches the measure row, and is checked only lightly (a half-drawn roof may still cross itself): ids, corners as
// lng,lat pairs, whole pitches, known edge types, at most MAX_FACETS facets and MAX_DRAFT_BYTES of JSON. Saving the
// measure (or typing totals, or finalizing) deletes the drafts. A draft drawn on an older revision is reported as
// stale: the page offers it and never applies it silently.
export const MAX_DRAFT_BYTES = 512 * 1024;
export const MAX_DRAFT_CORNERS = 500;
function draftFacet(f, i) {
  const n = i + 1;
  if (!f || typeof f !== 'object') fail(400, `Facet ${n} is not an object`);
  const ring = Array.isArray(f.ring) ? f.ring : [];
  if (ring.length > MAX_DRAFT_CORNERS) fail(400, `Facet ${n} has more than ${MAX_DRAFT_CORNERS} corners`);
  for (const p of ring) if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90) fail(400, `Facet ${n} has a corner that is not a lng,lat pair`);
  const pitch = Number(f.pitch ?? 0);
  return {
    id: str(f.id, { max: 40, min: 1, label: `Facet ${n} id` }), ring: ring.map(p => [Number(p[0]), Number(p[1])]),
    pitch: Number.isInteger(pitch) && pitch >= PITCH_MIN && pitch <= PITCH_MAX ? pitch : 0,
    pitch_source: PITCH_SOURCES.includes(f.pitch_source) ? f.pitch_source : 'drawn', pitch_locked: bool(f.pitch_locked),
    lidar: f.pitch_source === 'drawn' ? null : lidarOf(f.lidar), azimuth_deg: num(f.azimuth_deg), pitch_drawn: num(f.pitch_drawn),
    ...structureField(f.structure), // r13 Roofr #23
    ...(bool(f.two_story) ? { two_story: true } : {}), ...(bool(f.two_layer) ? { two_layer: true } : {}), ...(bool(f.dormer) ? { dormer: true } : {}), // Roofr lane 4
  };
}
export function draftSettingsOf(v) {
  let s = v;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = {}; } }
  s = s && typeof s === 'object' ? s : {};
  const step = Number(s.grid_ft);
  const rot = Number(s.rotation);
  const out = { grid: bool(s.grid), grid_ft: Number.isFinite(step) && step >= 0.5 && step <= 10 ? Math.round(step * 10) / 10 : 1, rotation: Number.isFinite(rot) ? Math.round((((rot % 360) + 360) % 360) * 10) / 10 : 0 };
  const lines = cleanLines(s.lines); // Draw lines mode: open segments ride in the draft only, never in a saved measure
  if (lines.length) out.lines = lines;
  return out;
}
export async function saveDraft(scope, input) {
  const facets = parseList(input.facets, 'Facets');
  if (facets.length > MAX_FACETS) fail(400, `At most ${MAX_FACETS} facets per measure`);
  const clean = facets.map(draftFacet);
  const edges = edgeTypesOf(input.edges);
  const settings = draftSettingsOf(input.settings);
  const fJson = JSON.stringify(clean), eJson = JSON.stringify(Object.entries(edges).map(([id, type]) => ({ id, type })));
  if (fJson.length + eJson.length > MAX_DRAFT_BYTES) fail(413, 'This draft is too large to autosave; press Save.');
  const row = await readRow(scope, input.id);
  noPlan(row);
  if (row.status === 'final') fail(409, 'This measure is final and read-only.');
  noEditImport(row);
  if (row.source === 'manual') fail(400, 'This measure was typed by hand; there is no drawing to autosave.');
  const base = input.base_revision != null && input.base_revision !== '' && Number.isInteger(Number(input.base_revision)) ? Number(input.base_revision) : Number(row.revision);
  await q(`INSERT INTO field_measure_drafts (workspace_id, project_id, measure_id, user_id, base_revision, facets, edges, settings) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE base_revision=VALUES(base_revision), facets=VALUES(facets), edges=VALUES(edges), settings=VALUES(settings), saves=saves+1`,
  [scope.workspaceId, scope.projectId, row.id, Number(scope.userId) || 0, base, fJson, eJson, JSON.stringify(settings)]);
  return { measure_id: Number(row.id), base_revision: base, stale: base !== Number(row.revision), facets: clean.length, settings };
}
export async function readDraft(scope, measureId) {
  const row = await readRow(scope, measureId);
  const d = await one('SELECT base_revision, facets, edges, settings, saves, updated_at FROM field_measure_drafts WHERE measure_id=? AND user_id=? AND workspace_id=?', [row.id, Number(scope.userId) || 0, scope.workspaceId]);
  if (!d) return null;
  return { measure_id: Number(row.id), base_revision: Number(d.base_revision), stale: Number(d.base_revision) !== Number(row.revision), facets: jsonOf(d.facets, []), edges: jsonOf(d.edges, []), settings: draftSettingsOf(jsonOf(d.settings, {})), saves: Number(d.saves), updated_at: d.updated_at };
}
export async function discardDraft(scope, input) {
  const row = await readRow(scope, input.id);
  const r = await q('DELETE FROM field_measure_drafts WHERE measure_id=? AND user_id=? AND workspace_id=?', [row.id, Number(scope.userId) || 0, scope.workspaceId]);
  return { measure_id: Number(row.id), discarded: Number(r.affectedRows || 0) };
}

// ---- r13-sales ----
// Roofr #23: multi-building measures. A facet may name its structure ("House", "Garage", "Barn"); blank is the main
// structure. structureTotals groups the facets by structure and gives each its own totals (area, squares, every edge
// length, pitch mix): an edge counts toward the structure of the first facet that has it, so the subtotals add up to the
// whole roof. One structure only (the usual house) returns one row and the pages show no breakdown.
export const MAIN_STRUCTURE = 'Main';
export const MAX_STRUCTURES = 12;
export function structureField(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 40);
  return s && s.toLowerCase() !== MAIN_STRUCTURE.toLowerCase() ? { structure: s } : {};
}
export function structureTotals(facets = [], edges = []) {
  const order = [];
  const of = new Map();
  for (const f of facets) {
    const name = String(f.structure || '').trim() || MAIN_STRUCTURE;
    if (!order.includes(name)) order.push(name);
    of.set(f.id, name);
  }
  if (order.length > MAX_STRUCTURES) fail(400, `At most ${MAX_STRUCTURES} structures per measure`);
  return order.map(name => {
    const fs = facets.filter(f => of.get(f.id) === name);
    const es = (edges || []).filter(e => of.get((e.facet_ids || [])[0]) === name);
    return { name, facets: fs.length, totals: totalsOf(fs, es) };
  });
}

// Roofr #22 P3: measure on an uploaded image. Marcos uploads a plan or an aerial (JPEG or PNG, up to MAX_IMAGE_BYTES),
// clicks two points a known distance apart and types that distance (feet or metres); every traced corner is then
// scaled to feet and placed on a local plane around the job (or the default market point), so the same geometry module
// computes areas, edge lengths and totals as for a drawn measure. The image is stored by sha256 like a File Manager
// file; the measure is marked image_scale and every page, CSV and PDF says "self-measured, scaled image". No map, no
// KyFromAbove credit, no LiDAR.
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const M_TO_FT = 1 / 0.3048;
export const SELF_MEASURED = 'Self-measured, scaled image';
export const IMAGE_ORIGIN = { lng: -84.39, lat: 37.9 };
export function imageInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) fail(400, 'Choose a JPEG or PNG image');
  if (buf.length > MAX_IMAGE_BYTES) fail(413, `The image must be ${MAX_IMAGE_BYTES / 1048576} MB or less`);
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { mime: 'image/jpeg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    fail(400, 'That JPEG could not be read (no size found)');
  }
  return fail(400, 'Only JPEG or PNG images can be measured (the file does not start like one)');
}
const pxPt = (p, label) => {
  const a = Array.isArray(p) ? p : typeof p === 'string' ? p.split(',') : [p?.x, p?.y];
  const x = Number(a[0]), y = Number(a[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 100000 || Math.abs(y) > 100000) fail(400, `${label} must be an x,y pixel pair`);
  return [x, y];
};
// Pure: feet per pixel from two clicked points and the real distance between them.
export function calibrate(p1, p2, length, unit = 'ft') {
  const a = pxPt(p1, 'Scale point 1'), b = pxPt(p2, 'Scale point 2');
  const px = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (!(px >= 10)) fail(400, 'The two scale points must be at least 10 pixels apart');
  const n = Number(String(length ?? '').replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0 || n > 10000) fail(400, 'Type the real distance between the two points (more than 0)');
  const u = String(unit || 'ft').toLowerCase();
  if (!['ft', 'm'].includes(u)) fail(400, 'Unit must be ft or m');
  const ft = u === 'm' ? n * M_TO_FT : n;
  return { p1: a, p2: b, ref_px: Math.round(px * 1000) / 1000, ref_len: n, ref_unit: u, ref_ft: Math.round(ft * 1e6) / 1e6, ft_per_px: ft / px };
}
// Pure: a pixel (x right, y down) to lng/lat on the local plane: east = x x scale, north = -y x scale.
export function pxToLngLat(origin, ftPerPx, p) {
  const ll = offsetLngLat([origin.lng, origin.lat], p[0] * ftPerPx, -p[1] * ftPerPx);
  return [Math.round(ll[0] * 1e9) / 1e9, Math.round(ll[1] * 1e9) / 1e9];
}
export async function imageOrigin(scope, jobId) {
  const j = await one('SELECT lat, lng FROM field_jobs WHERE id=? AND workspace_id=?', [jobId, scope.workspaceId]);
  const lat = Number(j?.lat), lng = Number(j?.lng);
  return j && j.lat != null && j.lng != null && Number.isFinite(lat) && Number.isFinite(lng) ? { lng, lat } : { ...IMAGE_ORIGIN };
}
// Upload: a new draft measure on the job holding the image (no calibration yet).
export async function createImageMeasure(scope, input) {
  const f = input.image ?? input.file;
  const buf = f && typeof f === 'object' && Buffer.isBuffer(f.buffer) ? f.buffer : Buffer.isBuffer(f) ? f : null;
  const info = imageInfo(buf);
  if (!info.width || !info.height || info.width > 20000 || info.height > 20000) fail(400, 'The image size could not be read');
  const clean = info.mime === 'image/jpeg' ? (stripMetadata(buf) || buf) : buf;
  const files = await import('./files.js');
  const stored = await files.putBytes(scope, clean);
  return tx(async db => {
    const job = await ownedJob(db, scope, input.job_id);
    if (job.archived_at) fail(409, 'This job is archived.');
    const totals = totalsOf([], []);
    const scale = { storage_key: stored.storage_key, sha256: stored.sha256, mime: info.mime, width: info.width, height: info.height, filename: String(f?.filename || 'image').slice(0, 120) };
    const r = await db.run('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, imagery_id, facets, edges, totals, waste_pct_recommended, created_by, image_scale) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, 'draw', 'draft', null, '[]', '[]', JSON.stringify(totals), wasteTable(totals).recommended, scope.userId ?? null, JSON.stringify(scale)]);
    await writeLog(db, scope, job.id, 'measure', `Measure #${r.insertId} started on an uploaded image (${info.width} x ${info.height} px): self-measured, scaled image`);
    return { id: Number(r.insertId), job_id: Number(job.id), revision: 1, source: 'draw', status: 'draft', image: { width: info.width, height: info.height } };
  });
}
// Save: scale points + real distance + facets traced in pixels ([{ id, ring_px: [[x, y], ...], pitch, structure }]) and
// edge types by edge id (the page derives the same ids). Recomputed here like any drawn measure.
export async function saveImageMeasure(scope, input) {
  const row0 = hydrate(await readRow(scope, input.id));
  noEditImport(row0);
  if (!row0.image_scale) fail(400, 'This measure is not on an uploaded image');
  const cal = calibrate(input.p1 ?? input.scale_p1, input.p2 ?? input.scale_p2, input.ref_len ?? input.length, input.ref_unit ?? input.unit);
  const origin = await imageOrigin(scope, row0.job_id);
  const list = parseList(input.facets, 'Facets');
  if (list.length > MAX_FACETS) fail(400, `At most ${MAX_FACETS} facets per measure`);
  const pxFacets = list.map((f, i) => ({ id: String(f?.id ?? `f${i + 1}`).slice(0, 40), ring_px: (Array.isArray(f?.ring_px) ? f.ring_px : []).map((p, k) => pxPt(p, `Facet ${i + 1} corner ${k + 1}`)), pitch: f?.pitch ?? 0, ...structureField(f?.structure) }));
  const facets = facetsOf(pxFacets.map(f => ({ id: f.id, ring: f.ring_px.map(p => pxToLngLat(origin, cal.ft_per_px, p)), pitch: f.pitch, pitch_source: 'drawn', structure: f.structure })));
  const typeById = edgeTypesOf(input.edges);
  return tx(async db => {
    const row = await lockMeasure(db, scope, input.id);
    checkRevision(row, input);
    const r = recompute(facets, typeById);
    const scale = { ...jsonOf(row.image_scale, {}), p1: cal.p1, p2: cal.p2, ref_px: cal.ref_px, ref_len: cal.ref_len, ref_unit: cal.ref_unit, ref_ft: cal.ref_ft, ft_per_px: cal.ft_per_px, origin, facets_px: pxFacets, rotation: rotationOf(input.rotation) };
    await db.run('UPDATE field_measures SET facets=?, edges=?, totals=?, waste_pct_recommended=?, source=?, imagery_id=NULL, imagery_date=NULL, image_scale=?, pdf_path=NULL, revision=revision+1 WHERE id=?',
      [JSON.stringify(r.facets), JSON.stringify(r.edges), JSON.stringify(r.totals), r.waste_pct_recommended, 'draw', JSON.stringify(scale), row.id]);
    await db.run('DELETE FROM field_measure_drafts WHERE measure_id=?', [row.id]);
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id} saved on an uploaded image: ${plural(facets.length, 'facet')}, ${r.totals.squares} sq, scale ${cal.ref_len} ${cal.ref_unit} over ${cal.ref_px} px (self-measured, scaled image; rev ${row.revision + 1})`);
    return hydrate(await db.get('SELECT * FROM field_measures WHERE id=?', [row.id]));
  });
}
// 2026-10-30 (measure tracer fixes): delete a draft measure. Final measures stay (copy-to-edit keeps the final one as the
// record); a draft a proposal, material order or AI run still names is refused rather than detached. The uploaded image
// bytes go after commit only when no other measure or document shares the content-addressed key.
const MEASURE_REFS = [['field_proposals', 'measure_id'], ['field_material_orders', 'measure_id'], ['field_proposal_ai_runs', 'measure_id'], ['field_measures', 'parent_measure_id']];
async function measureInUse(db, id) {
  for (const [t, col] of MEASURE_REFS) {
    try { const r = await db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col}=?`, [id]); if (Number(r?.n)) return t; }
    catch (e) { if (e.errno !== 1146 && e.errno !== 1054) throw e; } // a table or column this deployment lacks: nothing points here
  }
  return null;
}
async function unlinkMeasureFiles(scope, rows) {
  const files = await import('./files.js');
  for (const r of rows) {
    for (const pk of r.plan_keys || []) { // plan takeoff: raster/thumb JPEGs; keys are content-addressed, so keep one another sheet or document still names
      const pages = await one('SELECT COUNT(*) AS n FROM field_plan_pages WHERE workspace_id=? AND (raster_key=? OR thumb_key=?)', [scope.workspaceId, pk, pk]).catch(() => ({ n: 1 }));
      const docs = await one('SELECT COUNT(*) AS n FROM field_documents WHERE workspace_id=? AND storage_key=?', [scope.workspaceId, pk]).catch(() => ({ n: 1 }));
      if (Number(pages.n) + Number(docs.n)) continue;
      try { await fs.promises.unlink(files.localPath(pk)); } catch { /* already gone or a bad key */ }
    }
    const k = r.image_key; if (!k) continue; // keys are per (workspace, project, sha256), so the usage check stays in the workspace
    const docs = await one('SELECT COUNT(*) AS n FROM field_documents WHERE workspace_id=? AND storage_key=?', [scope.workspaceId, k]).catch(() => ({ n: 1 }));
    const measures = await one("SELECT COUNT(*) AS n FROM field_measures WHERE workspace_id=? AND JSON_UNQUOTE(JSON_EXTRACT(image_scale, '$.storage_key'))=?", [scope.workspaceId, k]).catch(() => ({ n: 1 }));
    if (Number(docs.n) + Number(measures.n)) continue;
    try { await fs.promises.unlink(files.localPath(k)); } catch { /* already gone or a bad key */ }
  }
}
export async function deleteMeasure(scope, input) {
  const gone = await tx(async db => {
    const row = await lockMeasure(db, scope, input.id);
    if (row.status === 'final') fail(409, 'A final measure cannot be deleted. It is the record a proposal was built on.');
    const used = await measureInUse(db, row.id);
    if (used) fail(409, `Measure #${row.id} is used by ${used === 'field_proposals' ? 'a proposal' : used === 'field_material_orders' ? 'a material order' : used === 'field_measures' ? 'a copy of it' : 'a proposal draft'} and cannot be deleted.`);
    await db.run('DELETE FROM field_measure_drafts WHERE measure_id=? AND workspace_id=?', [row.id, scope.workspaceId]);
    const plan_keys = row.source === 'plan' ? await deletePlanRows(db, scope, row.id) : []; // plan takeoff: pages + markups go in the same transaction
    await db.run('DELETE FROM field_measures WHERE id=? AND workspace_id=?', [row.id, scope.workspaceId]);
    await writeLog(db, scope, row.job_id, 'measure', `Measure #${row.id} (${row.source}, draft, ${row.totals?.squares ?? 0} sq) deleted`);
    return { id: Number(row.id), job_id: Number(row.job_id), image_key: row.image_scale?.storage_key || null, plan_keys };
  });
  await unlinkMeasureFiles(scope, [gone]);
  return gone;
}
// Every draft on the job with no facets and no typed totals (0 squares), never a final, an import or a measure something
// still names. Returns the ids removed so the page can say how many went.
export async function deleteEmptyDrafts(scope, input) {
  const out = await tx(async db => {
    const job = await ownedJob(db, scope, input.job_id);
    const rows = (await db.all('SELECT * FROM field_measures WHERE job_id=? AND workspace_id=? AND project_id=? AND status=? FOR UPDATE', [job.id, scope.workspaceId, scope.projectId, 'draft'])).map(hydrate);
    const empty = [];
    for (const r of rows) {
      if (r.source === 'plan' || isImportSource(r.source) || (r.facets || []).length || Number(r.totals?.squares || 0) > 0 || Number(r.totals?.area_sqft || 0) > 0) continue;
      if (input.keep_id && Number(input.keep_id) === Number(r.id)) continue;
      if (await measureInUse(db, r.id)) continue;
      empty.push(r);
    }
    if (empty.length) {
      const ids = empty.map(r => r.id);
      await db.run(`DELETE FROM field_measure_drafts WHERE workspace_id=? AND measure_id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]);
      await db.run(`DELETE FROM field_measures WHERE workspace_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]);
      await writeLog(db, scope, job.id, 'measure', `${plural(ids.length, 'empty draft measure')} deleted (${ids.map(i => `#${i}`).join(', ')})`);
    }
    return { job_id: Number(job.id), deleted: empty.map(r => Number(r.id)), files: empty.map(r => ({ image_key: r.image_scale?.storage_key || null })) };
  });
  await unlinkMeasureFiles(scope, out.files);
  return { job_id: out.job_id, deleted: out.deleted };
}
// Rotation of the uploaded image as shown in the tracer (0, 90, 180 or 270 degrees clockwise); the pixel corners are stored
// in the rotated frame, so every length is unaffected and the picture reads the right way up.
export const ROTATIONS = [0, 90, 180, 270];
export function rotationOf(v) { const n = Number(v ?? 0); return ROTATIONS.includes(n) ? n : 0; }
// The stored image bytes for the measure page (staff only; the route checks the session and the job).
export async function measureImage(scope, id) {
  const m = hydrate(await readRow(scope, id));
  if (!m.image_scale?.storage_key) return null;
  const files = await import('./files.js');
  const bytes = await files.readLocal(m.image_scale.storage_key);
  return bytes ? { bytes, mime: m.image_scale.mime || 'image/jpeg' } : null;
}
// ---- end r13-sales ----

// ---------- Roofr lane 4: import a GAF QuickMeasure XML file ----------
// A new draft measure on the job, source 'import_gaf', accuracy 'unverified' always. The numbers are the file's (facet area =
// the file's size, edge length = 3D distance between its points); nothing in the app can edit them afterwards (noEditImport).
// import_meta keeps the vendor, file name, sha256, counts and skipped line types. The file itself is not stored.
export async function importMeasure(scope, input) {
  let vendor = String(input.vendor || 'gaf').toLowerCase();
  const f = input.file ?? input.xml ?? input.upload;
  const buf = f && typeof f === 'object' && Buffer.isBuffer(f.buffer) ? f.buffer : Buffer.isBuffer(f) ? f : typeof f === 'string' ? Buffer.from(f, 'utf8') : null;
  if (vendor === 'hover') {
    if (!buf) fail(400, 'Choose a HOVER summarized JSON file');
    if (buf.length > MAX_IMPORT_BYTES) fail(413, `The JSON file must be ${MAX_IMPORT_BYTES / 1048576} MB or less`);
    const parsed = parseHoverSummarized(buf);
    return tx(async db => {
      const job = await ownedJob(db, scope, input.job_id);
      if (job.archived_at) fail(409, 'This job is archived.');
      const built = buildHoverMeasure(parsed, { filename: f?.filename, sha256: sha256Of(buf) });
      const source = 'import_hover';
      const r = await db.run("INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, imagery_id, facets, edges, totals, accuracy, waste_pct_recommended, import_meta, created_by) VALUES (?,?,?,?,?,?,?,?,?,'unverified',?,?,?)",
        [scope.workspaceId, scope.projectId, job.id, source, 'draft', null, JSON.stringify(built.facets), JSON.stringify(built.edges), JSON.stringify(built.totals), built.waste_pct_recommended, JSON.stringify(built.meta), scope.userId ?? null]);
      await writeLog(db, scope, job.id, 'measure', `Measure #${r.insertId} imported from a HOVER summarized JSON file: ${built.totals.squares} sq, totals only, no roof drawing (the vendor's figures; not counted by the accuracy gate)`);
      return { id: Number(r.insertId), job_id: Number(job.id), revision: 1, source, status: 'draft', accuracy: 'unverified', facets: 0, squares: built.totals.squares, skipped_lines: {} };
    });
  }
  if (!IMPORT_VENDORS[vendor]) fail(400, 'Choose the report maker: gaf, eagleview, or hover');
  if (!buf) fail(400, 'Choose a GAF QuickMeasure XML file');
  if (buf.length > MAX_IMPORT_BYTES) fail(413, `The XML file must be ${MAX_IMPORT_BYTES / 1048576} MB or less`);
  const parsed = parseGaf(buf);
  // The file's root wins: an EAGLEVIEW_EXPORT uploaded on the GAF form is still EagleView.
  if (parsed.vendor === 'eagleview') vendor = 'eagleview';
  else if (vendor === 'eagleview') fail(400, 'That file is not an EagleView export. The root element has to be EAGLEVIEW_EXPORT.');
  return tx(async db => {
    const job = await ownedJob(db, scope, input.job_id);
    if (job.archived_at) fail(409, 'This job is archived.');
    const origin = job.lat != null && job.lng != null && Number.isFinite(Number(job.lat)) && Number.isFinite(Number(job.lng)) ? { lat: Number(job.lat), lng: Number(job.lng) } : undefined;
    const built = buildGafMeasure(parsed, { origin, filename: f?.filename, sha256: sha256Of(buf) });
    const source = IMPORT_VENDORS[vendor];
    const r = await db.run("INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, imagery_id, facets, edges, totals, accuracy, waste_pct_recommended, import_meta, created_by) VALUES (?,?,?,?,?,?,?,?,?,'unverified',?,?,?)",
      [scope.workspaceId, scope.projectId, job.id, source, 'draft', null, JSON.stringify(built.facets), JSON.stringify(built.edges), JSON.stringify(built.totals), built.waste_pct_recommended, JSON.stringify(built.meta), scope.userId ?? null]);
    await writeLog(db, scope, job.id, 'measure', `Measure #${r.insertId} imported from a ${IMPORT_LABEL[source]} file: ${plural(built.facets.length, 'facet')}, ${built.totals.squares} sq (the vendor's figures; not counted by the accuracy gate)`);
    return { id: Number(r.insertId), job_id: Number(job.id), revision: 1, source, status: 'draft', accuracy: 'unverified', facets: built.facets.length, squares: built.totals.squares, skipped_lines: built.meta.skipped_lines };
  });
}
