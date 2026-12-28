// src/field/estimating.js — insurance-class estimates (migration 334; Cotality Estimate parity lane, design
// docs/superpowers/specs/2026-11-01-rankhub-estimating-design.md). Every function takes a scope { workspaceId, projectId,
// userId } from the session, never from the request body. Areas, items and the totals page arrive from the browser or the
// API; every quantity and every total is recomputed here with src/field/estimating-math.js, so a tampered or stale panel
// can never save a wrong number. Revision + 409 like field_measures; a locked estimate is read-only until unlocked.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { requireJobAccess, jobFilterSql } from './job-access.js';
import { writeLog } from './store.js';
import { jsonOf, readMeasure } from './measure.js';
import {
  applyRoofWaste, applyFacetDrop, AREA_KINDS, CEILING_TYPES, STAIR_TYPES, STAIR_TYPE_LABELS, STAIR_FIELDS, areaQuantities, normalizeStairGeometry, normalizeItem, normalizeLayout, mergeTotalsEdit, estimateTotals, recap, audit as auditOf, ITEM_KINDS, laborFromHours,
  prepareLineSave, pwiAllowed, lineMatches, applyLinePatch, patchHasChange, stampOriginals, lineForCopy, PRICE_PARTS,
  normalizeAuditRules, auditCorrections, revisionView, claimTotals, REVISION_VIEWS, validateQuantityFormula,
  normalizeActionCode, QUANTITY_SOURCES, UNITS,
} from './estimating-math.js';
import { estimateXml } from './estimating-xml.js';
import { estimatePdf } from './estimate-pdf.js';
import { config } from '../config.js';
import { documentBrand } from '../crm/doc-brand.js';
import { estimateXlsx } from './estimate-xlsx.js';
import { compareEstimateDocs, parseCarrierScopeCsv } from './estimate-compare.js';
import { flag as formFlag } from './estimating-form.js';
import { tradeLinkFor, MAX_HOURS_PER_UNIT, MAX_LABOR_CENTS } from './trades.js';
import * as catalog from './catalog.js';
import * as assemblies from './assemblies.js';
import * as batches from './catalog-batches.js';
import { recordPayment, listPayments, paymentBalance } from './estimate-payments.js';
import { knownEstimateUnit, pricedRows, snapshotFromPriced } from './item-picker.js';
import { quantityFromArea, confirmedQuantity, isPlanApply, planApplyQuantity, findSketchApplyTarget, sketchApplyTargets } from './estimate-mode.js';
import { sketchAreas, lengthOf, editRoofDocument, exteriorFromPlans as exteriorPlanOf } from './sketch-math.js';
import { cleanAnnotationList } from '../../public/field-sketch-annotations.js';
import { cleanScanDraft } from '../../public/field-scan-drafts.js';
import { stairOutline, stairRow, nextStairName, DEFAULT_ROOM } from '../../public/field-sketch-shapes.js';
import { presetOrigin } from '../../public/field-sketch-model.js';
import * as team from './team.js';

import { checkFieldLines } from './catalog-offices.js';

export const KINDS = ['structure', 'emergency', 'contents'];
export const STATUSES = ['draft', 'locked'];
export const RECAP_VIEWS = ['area', 'category', 'coverage', 'action', 'trade'];
export const MAX_AREAS = 200;
export const MAX_ITEMS = 2000;
export const QUANTITY_ORIGINS = ['measure', 'sketch'];

const parseJson = (v, label) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { fail(400, `${label} is not valid JSON`); } }
  return v;
};
function hydrate(row) {
  if (!row) return row;
  row.layout = normalizeLayout(jsonOf(row.layout, {}));
  row.totals = jsonOf(row.totals, null); row.audit = jsonOf(row.audit, []);
  row.audit_rules = normalizeAuditRules(jsonOf(row.audit_rules, null));
  row.revision = Number(row.revision); row.id = Number(row.id); row.job_id = Number(row.job_id);
  row.parent_estimate_id = row.parent_estimate_id == null ? null : Number(row.parent_estimate_id);
  row.root_estimate_id = row.root_estimate_id == null ? null : Number(row.root_estimate_id);
  return row;
}
const hydrateArea = (a) => ({ ...a, id: Number(a.id), parent_id: a.parent_id == null ? null : Number(a.parent_id), measure_id: a.measure_id == null ? null : Number(a.measure_id), geometry: jsonOf(a.geometry, {}), quantities: jsonOf(a.quantities, {}) });
const hydrateItem = (i) => ({ ...i, id: Number(i.id), area_id: i.area_id == null ? null : Number(i.area_id), catalog_id: i.catalog_id == null ? null : Number(i.catalog_id), trade_id: i.trade_id == null ? null : Number(i.trade_id), data: jsonOf(i.data, {}), totals: jsonOf(i.totals, null) });

async function ownedJob(db, scope, jobId) {
  const row = await db.get('SELECT j.id, j.job_code, j.address, c.name AS customer_name, j.status, j.archived_at FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.id=? AND j.workspace_id=? AND j.project_id=?', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  await requireJobAccess(scope, row.id, 'Job not found', db); // read in the caller's transaction (6-connection pool)
  return row;
}
async function lockEstimateRow(db, scope, id) {
  const row = await db.get('SELECT * FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL FOR UPDATE', [idOf(id, 'Estimate'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Estimate not found');
  await requireJobAccess(scope, row.job_id, 'Estimate not found', db); // read in this transaction (6-connection pool)
  return hydrate(row);
}
async function readRow(scope, id) {
  const row = await one('SELECT * FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(id, 'Estimate'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Estimate not found');
  await requireJobAccess(scope, row.job_id, 'Estimate not found');
  return hydrate(row);
}
const LIVE_REVISION = 'A revision of this estimate is still here. Delete that revision before you unlock or delete this one.';
async function liveRevision(db, scope, estimateId) {
  return db.get('SELECT id FROM field_estimates WHERE parent_estimate_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL LIMIT 1', [estimateId, scope.workspaceId, scope.projectId]);
}
function checkRevision(row, input) {
  if (row.status === 'locked') fail(409, 'This estimate is locked and read-only. Unlock it to change it.');
  if (row.revision !== Number(input.revision)) fail(409, 'This estimate changed. Reload before saving.');
}

// Everything the math needs, read inside the transaction: areas with quantities and items with their area's quantities.
async function loadParts(db, scope, estimateId) {
  const areas = (await db.all('SELECT * FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [estimateId, scope.workspaceId, scope.projectId])).map(hydrateArea);
  const items = (await db.all('SELECT * FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [estimateId, scope.workspaceId, scope.projectId])).map(hydrateItem);
  return { areas, items };
}
function compute(row, areas, items) {
  const qtyById = new Map(areas.map((a) => [a.id, a.quantities]));
  const entries = items.map((i) => ({ item: normalizeItem(i.data, row.layout), quantities: i.area_id ? qtyById.get(i.area_id) || {} : {}, area_id: i.area_id, item_id: i.id, trade_id: i.trade_id }));
  const result = estimateTotals(entries, row.layout);
  const violations = auditOf(areas, entries, result, row.audit_rules);
  return { result, violations, entries };
}
// Recompute and store the caches; bump the revision. Returns the fresh totals.
async function recompute(db, scope, row) {
  const { areas, items } = await loadParts(db, scope, row.id);
  await checkFieldLines(db, scope, row.job_id, items);
  const { result, violations } = compute(row, areas, items);
  for (const l of result.lines) await db.run('UPDATE field_estimate_items SET totals=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify({ ...l.totals, op_cents: l.op_cents, tax_cents: l.tax_cents, depreciation_cents: l.depreciation_cents, acv_cents: l.acv_cents, rcv_cents: l.rcv_cents }), l.item_id, scope.workspaceId, scope.projectId]);
  await db.run('UPDATE field_estimates SET totals=?, audit=?, revision=revision+1, xml_sha256=NULL WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(result.totals), JSON.stringify(violations), row.id, scope.workspaceId, scope.projectId]);
  return { totals: result.totals, audit: violations, revision: row.revision + 1 };
}

// ---------- estimates ----------
export async function listEstimates(scope, input = {}) {
  const where = ['e.workspace_id=?', 'e.project_id=?', 'e.deleted_at IS NULL']; const p = [scope.workspaceId, scope.projectId];
  if (input.job_id) { where.push('e.job_id=?'); p.push(idOf(input.job_id, 'Job')); }
  if (STATUSES.includes(input.status)) { where.push('e.status=?'); p.push(input.status); }
  const jf = await jobFilterSql(scope, 'e.job_id'); // assigned-only roles see their jobs' estimates only
  const rows = await q(`SELECT e.*, j.job_code, c.name AS customer_name, j.address FROM field_estimates e JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE ${where.join(' AND ')}${jf.sql} ORDER BY e.updated_at DESC, e.id DESC LIMIT 500`, [...p, ...jf.args]);
  return rows.map(hydrate).map((r) => ({ ...r, item_count: null }));
}

export async function createEstimate(scope, input = {}) {
  const name = str(input.name || 'Estimate', { max: 120, min: 1, label: 'Name' });
  const kind = KINDS.includes(input.kind) ? input.kind : 'structure';
  const layout = normalizeLayout(parseJson(input.layout, 'Layout') || {});
  return tx(async (db) => {
    const job = await ownedJob(db, scope, input.job_id);
    if (job.archived_at) fail(409, 'This job is archived.');
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimates WHERE job_id=? AND workspace_id=? AND deleted_at IS NULL', [job.id, scope.workspaceId]);
    if (Number(n.n) >= 50) fail(409, 'This job already has 50 estimates.');
    const r = await db.run('INSERT INTO field_estimates (workspace_id, project_id, job_id, name, kind, status, revision, layout, totals, audit, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, name, kind, 'draft', 1, JSON.stringify(layout), JSON.stringify(estimateTotals([], layout).totals), '[]', scope.userId]);
    await writeLog(db, scope, job.id, 'estimate', `Estimate "${name}" (#${r.insertId}, ${kind}) started`);
    // G-09 event spine (HARNESS_SPINE, default off): the estimate step lands on the job's
    // one shared event log. Lazy + best-effort — a spine failure never breaks the estimate.
    try {
      const m = await import('../harness/event-spine.js');
      await m.appendEventQuiet({ workspaceId: scope.workspaceId, projectId: scope.projectId, jobId: job.id, eventType: 'estimate.created', payload: { job_id: job.id, estimate_id: Number(r.insertId), name, kind, status: 'draft' }, actor: { kind: 'surface', source: 'field/estimating' } }, db);
    } catch { /* the spine never breaks the surface write */ }
    return { id: Number(r.insertId), job_id: job.id, name, kind, status: 'draft', revision: 1 };
  });
}

export async function updateEstimate(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const name = input.name === undefined ? row.name : str(input.name, { max: 120, min: 1, label: 'Name' });
    const kind = input.kind === undefined ? row.kind : KINDS.includes(input.kind) ? input.kind : fail(400, 'Kind must be structure, emergency or contents');
    await db.run('UPDATE field_estimates SET name=?, kind=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [name, kind, row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id} renamed to "${name}" (${kind})`);
    return { id: row.id, name, kind, revision: row.revision + 1 };
  });
}

const sent = (v) => v !== undefined && v !== null;
export async function saveTotalsEdit(scope, input = {}) {
  const part = input.part === 'op' ? 'op' : input.part === 'comments' ? 'comments' : '';
  const patch = {};
  if (part === 'comments' || part === '' && (sent(input.comments) || sent(input.print_comments))) {
    patch.comments = input.comments == null ? '' : input.comments;
    if (sent(input.print_comments)) {
      const p = input.print_comments;
      patch.print_comments = p === true || p === false ? p : formFlag(p);
    }
  }
  if (part === 'op' || part === '' && (sent(input.overhead_pct) || sent(input.profit_pct))) {
    const pctIn = (v, label) => {
      if (!sent(v) || String(v).trim() === '') return undefined;
      const n = typeof v === 'number' ? v : Number(String(v).trim().replace(/%$/, '').trim());
      if (!Number.isFinite(n) || n < 0 || n > 100) fail(400, `${label} must be a number from 0 to 100, like 10 or 10.5.`);
      return n;
    };
    const oh = pctIn(input.overhead_pct, 'Overhead'); const pr = pctIn(input.profit_pct, 'Profit');
    if (oh !== undefined) patch.overhead_pct = oh;
    if (pr !== undefined) patch.profit_pct = pr;
  }
  if (!Object.keys(patch).length) fail(400, 'Send comments, or an overhead or profit percent.');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const layout = mergeTotalsEdit(row.layout, patch);
    await db.run('UPDATE field_estimates SET layout=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(layout), row.id, scope.workspaceId, scope.projectId]);
    row.layout = layout;
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: totals comments or overhead and profit saved`);
    return { id: row.id, layout, ...out };
  });
}

export async function saveEstimatePayment(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const payment = await recordPayment(db, scope, row, input);
    const payments = await db.all("SELECT id, amount_cents, DATE_FORMAT(paid_on, '%Y-%m-%d') AS paid_on, method, note FROM field_estimate_payments WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY id", [row.id, scope.workspaceId, scope.projectId]);
    const shaped = payments.map((p) => ({ id: Number(p.id), amount_cents: Number(p.amount_cents), paid_on: p.paid_on || null, method: p.method || null, note: p.note || null }));
    return { ...payment, payments: shaped, balance_cents: paymentBalance(row.totals?.net_claim_cents, shaped) };
  });
}

export { listPayments, paymentBalance };


function assertDiscountPersistHasFlat(layout) {
  const sides = layout?.discounts || {};
  for (const side of ['before_tax', 'after_tax']) {
    for (const d of sides[side] || []) {
      const persist = d?.persist === true || d?.persist === 1 || d?.persist === '1';
      if (!persist) continue;
      // Blank, missing or zero is no flat amount: keeping it would drop the percent and leave a zero discount.
      if (!(Number(d?.flat_cents) > 0)) fail(400, 'A discount that keeps its flat amount needs a flat amount.');
    }
  }
}

export async function saveLayout(scope, input = {}) {
  const rawLayout = parseJson(input.layout, 'Layout') || {};
  assertDiscountPersistHasFlat(rawLayout);
  const layout = normalizeLayout(rawLayout);
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    await db.run('UPDATE field_estimates SET layout=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(layout), row.id, scope.workspaceId, scope.projectId]);
    row.layout = layout;
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: totals page changed (O&P ${layout.overhead_pct}/${layout.profit_pct} %, ${layout.taxes.length} tax rows, ${layout.coverages.length} coverages)`);
    return { id: row.id, layout, ...out };
  });
}

// Set one coverage's parent, or whether one discount keeps its typed flat amount. Other layout fields stay.
export async function saveSubcoverage(scope, input = {}) {
  const on = (v) => v === true || v === 1 || v === '1' || v === 'yes';
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const layout = normalizeLayout(row.layout);
    let touched = false;
    if (input.coverage_key != null && String(input.coverage_key).trim() !== '') {
      const key = String(input.coverage_key).trim();
      const cov = layout.coverages.find((c) => c.key === key);
      if (!cov) fail(404, 'That coverage is not on this estimate.');
      cov.parent_key = input.parent_key == null ? '' : String(input.parent_key).trim();
      touched = true;
    }
    if (input.discount_side != null && String(input.discount_side).trim() !== '') {
      const side = input.discount_side === 'after_tax' ? 'after_tax' : input.discount_side === 'before_tax' ? 'before_tax' : fail(400, 'Say before_tax or after_tax.');
      const list = layout.discounts[side] || [];
      const i = Number(input.discount_index);
      if (!Number.isInteger(i) || !list[i]) fail(404, 'That discount is not on this estimate.');
      if (on(input.persist)) {
        // The stored layout is already normalized, so a blank flat is 0 here: refuse 0, not only null.
        if (!(Number(list[i].flat_cents) > 0)) fail(400, 'A discount that keeps its flat amount needs a flat amount.');
      }
      list[i].persist = on(input.persist);
      touched = true;
    }
    if (!touched) fail(400, 'Send a coverage or a discount.');
    const next = normalizeLayout(layout);
    if (input.coverage_key != null && String(input.coverage_key).trim() !== '') {
      const key = String(input.coverage_key).trim();
      const want = input.parent_key == null ? '' : String(input.parent_key).trim();
      const got = next.coverages.find((c) => c.key === key)?.parent_key || '';
      if (want && got !== want) fail(400, 'That parent is not another coverage on this estimate, or it would loop.');
    }
    await db.run('UPDATE field_estimates SET layout=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(next), row.id, scope.workspaceId, scope.projectId]);
    row.layout = next;
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: subcoverage or discount persist saved`);
    return { id: row.id, layout: next, ...out };
  });
}

export async function setLocked(scope, input = {}, locked = true) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    if (row.revision !== Number(input.revision)) fail(409, 'This estimate changed. Reload before saving.');
    if (locked && row.status === 'locked') fail(409, 'Already locked.');
    if (!locked && row.status !== 'locked') fail(409, 'Not locked.');
    if (!locked && await liveRevision(db, scope, row.id)) fail(409, LIVE_REVISION);
    if (locked) await checkFieldLines(db, scope, row.job_id, (await loadParts(db, scope, row.id)).items);
    await db.run('UPDATE field_estimates SET status=?, locked_at=?, locked_by=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [locked ? 'locked' : 'draft', locked ? new Date() : null, locked ? scope.userId : null, row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id} ${locked ? 'locked' : 'unlocked'}`);
    return { id: row.id, status: locked ? 'locked' : 'draft', revision: row.revision + 1 };
  });
}

export async function deleteEstimate(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    if (await liveRevision(db, scope, row.id)) fail(409, LIVE_REVISION);
    if (row.status === 'locked') fail(409, 'Unlock the estimate before deleting it.');
    if (input.revision !== undefined && input.revision !== '' && row.revision !== Number(input.revision)) fail(409, 'This estimate changed. Reload before saving.');
    await db.run('UPDATE field_estimates SET deleted_at=NOW(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id} "${row.name}" deleted`);
    return { id: row.id, deleted: true };
  });
}

// ---------- areas ----------
async function measureTotalsFor(db, scope, measureId, jobId) {
  const m = await db.get('SELECT id, job_id, source, totals, status FROM field_measures WHERE id=? AND workspace_id=? AND project_id=?', [idOf(measureId, 'Measure'), scope.workspaceId, scope.projectId]);
  if (!m) fail(404, 'Measure not found');
  if (m.source === 'plan') fail(400, 'A plan takeoff has no roof totals; pick a roof measure.');
  if (Number(m.job_id) !== Number(jobId)) fail(400, 'That measure belongs to another job.');
  return jsonOf(m.totals, {});
}
export async function saveArea(scope, input = {}) {
  const area = parseJson(input.area, 'Area') || {};
  const kind = AREA_KINDS.includes(area.kind) ? area.kind : fail(400, `Area kind must be one of ${AREA_KINDS.join(', ')}`);
  const name = str(area.name || (kind === 'room' ? 'Room' : kind === 'roof' ? 'Roof' : kind === 'exterior' ? 'Exterior' : 'General'), { max: 120, min: 1, label: 'Area name' });
  const geometry = area.geometry && typeof area.geometry === 'object' ? area.geometry : {};
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const put = await putArea(db, scope, row, area, kind, name, geometry);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${area.id ? 'area changed' : 'area added'}: ${name} (${kind})`);
    return { id: row.id, area: { id: put.id, kind, name, parent_id: put.parentId, measure_id: put.measureId, geometry, quantities: put.quantities, sort_order: put.sort }, ...out };
  });
}
// Store one area inside the caller's transaction (the estimate row is locked and its revision checked); the caller recomputes the
// estimate. geometry.quantities_from picks where a roof's numbers come from: 'measure' (the linked measure's totals) or 'sketch'
// (geometry.sketch_totals, written by saveSketch); default measure when a measure is linked, else sketch.
async function putArea(db, scope, row, area, kind, name, geometry) {
  // An edit keeps what the caller did not send: the page's area form carries only its own fields (review finding, PR 2).
  const prev = area.id ? await db.get('SELECT id, parent_id, sort_order, geometry FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=?', [idOf(area.id, 'Area'), row.id, scope.workspaceId]) : null;
  if (area.id && !prev) fail(404, 'Area not found');
  if (prev) {
    if (area.parent_id === undefined) area.parent_id = prev.parent_id;
    if (area.sort_order === undefined) area.sort_order = prev.sort_order;
    for (const [k, v] of Object.entries(jsonOf(prev.geometry, {}))) if (!(k in geometry) && k !== 'totals' && k !== 'measure_id') geometry[k] = v;
  }
  let measureTotals = null; let measureId = null;
  if (kind === 'roof' && (area.measure_id || geometry.measure_id)) { measureId = Number(area.measure_id || geometry.measure_id); measureTotals = await measureTotalsFor(db, scope, measureId, row.job_id); geometry.totals = measureTotals; geometry.measure_id = measureId; }
  if (!QUANTITY_ORIGINS.includes(geometry.quantities_from)) delete geometry.quantities_from;
  if (kind === 'roof' && geometry.sketch_totals && typeof geometry.sketch_totals === 'object' && (geometry.quantities_from || (measureId ? 'measure' : 'sketch')) === 'sketch') { geometry.totals = geometry.sketch_totals; measureTotals = null; }
  if (kind === 'stair') {
    const n = normalizeStairGeometry(geometry);
    if (!n.ok) fail(400, n.error);
    geometry.stair_type = n.geometry.stair_type;
    for (const k of STAIR_FIELDS) geometry[k] = n.geometry[k];
  }
  const quantities = areaQuantities({ kind, geometry }, measureTotals);
  const stairType = kind === 'stair' ? geometry.stair_type : null;
  let parentId = null;
  if (area.parent_id) { const p = await db.get('SELECT id FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=?', [idOf(area.parent_id, 'Parent area'), row.id, scope.workspaceId]); if (!p) fail(404, 'Parent area not found'); parentId = Number(p.id); }
  const sort = Math.max(0, Math.round(Number(area.sort_order) || 0));
  let id;
  if (area.id) {
    const cur = await db.get('SELECT id FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=?', [idOf(area.id, 'Area'), row.id, scope.workspaceId]);
    if (!cur) fail(404, 'Area not found');
    id = Number(cur.id);
    await db.run('UPDATE field_estimate_areas SET kind=?, name=?, parent_id=?, measure_id=?, geometry=?, quantities=?, sort_order=?, stair_type=? WHERE id=? AND workspace_id=? AND project_id=?', [kind, name, parentId, measureId, JSON.stringify(geometry), JSON.stringify(quantities), sort, stairType, id, scope.workspaceId, scope.projectId]);
  } else {
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    if (Number(n.n) >= MAX_AREAS) fail(409, `An estimate holds at most ${MAX_AREAS} areas.`);
    const r = await db.run('INSERT INTO field_estimate_areas (workspace_id, project_id, estimate_id, parent_id, kind, name, measure_id, geometry, quantities, sort_order, stair_type) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, parentId, kind, name, measureId, JSON.stringify(geometry), JSON.stringify(quantities), sort, stairType]);
    id = Number(r.insertId);
  }
  return { id, parentId, measureId, quantities, sort };
}
export async function deleteArea(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const cur = await db.get('SELECT id, name FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=?', [idOf(input.area_id, 'Area'), row.id, scope.workspaceId]);
    if (!cur) fail(404, 'Area not found');
    await db.run('UPDATE field_estimate_items SET area_id=NULL WHERE area_id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [cur.id, row.id, scope.workspaceId, scope.projectId]);
    await db.run('UPDATE field_estimate_areas SET parent_id=NULL WHERE parent_id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [cur.id, row.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM field_estimate_areas WHERE id=? AND workspace_id=? AND project_id=?', [cur.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM field_estimate_area_photos WHERE area_id=? AND workspace_id=? AND project_id=?', [cur.id, scope.workspaceId, scope.projectId]); // photo packet links
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: area removed: ${cur.name} (its items stay on the estimate without an area)`);
    return { id: row.id, area_id: Number(cur.id), deleted: true, ...out };
  });
}

// Pick where a roof area's numbers come from, without sending its whole geometry: 'measure' (the linked measure's totals) or 'sketch'
// (the totals the last roof-sketch save wrote into geometry.sketch_totals). The area's other geometry is kept as it is.
export async function setAreaQuantitiesFrom(scope, input = {}) {
  const from = QUANTITY_ORIGINS.includes(input.quantities_from) ? input.quantities_from : fail(400, `quantities_from must be one of ${QUANTITY_ORIGINS.join(', ')}`);
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const cur = await db.get('SELECT id, kind, name, parent_id, measure_id, geometry, sort_order FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=?', [idOf(input.area_id, 'Area'), row.id, scope.workspaceId]);
    if (!cur) fail(404, 'Area not found');
    if (cur.kind !== 'roof') fail(400, 'Only a roof area has a choice of where its numbers come from.');
    const geo = jsonOf(cur.geometry, {});
    if (from === 'sketch' && !(geo.sketch_totals && typeof geo.sketch_totals === 'object')) fail(409, 'This roof area has no sketch numbers yet. Draw its face on the roof plan and save the sketch first.');
    if (from === 'measure' && !cur.measure_id) fail(400, 'This roof area has no measure to take its numbers from.');
    const geometry = { ...geo, quantities_from: from };
    const put = await putArea(db, scope, row, { id: Number(cur.id), kind: 'roof', name: cur.name, parent_id: cur.parent_id, sort_order: cur.sort_order, measure_id: cur.measure_id ?? undefined }, 'roof', cur.name, geometry);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${cur.name} now takes its roof numbers from ${from === 'sketch' ? 'the sketch' : `measure #${cur.measure_id}`}`);
    return { id: row.id, area: { id: put.id, kind: 'roof', name: cur.name, parent_id: put.parentId, measure_id: put.measureId, geometry, quantities: put.quantities, sort_order: put.sort }, ...out };
  });
}

// ---------- sketch ----------
// The drawing documents of an estimate (migration 336, several plans per kind in migration 377). Every closed room or roof face
// in a plan is also an area (geometry.shape_id = the shape's id), so lines, recap, totals and the XML read areas as before.
// A named shape (field_saved_shapes) is a drawing kept for every job in the project. It does not create areas until someone places it and saves a plan.
export const SKETCH_KINDS = ['floor', 'roof', 'exterior'];
export const MAX_SHAPES = 200;
export const SHAPE_TRAY = 8;
const PLAN_BASE = { floor: 'Floor plan', roof: 'Roof plan', exterior: 'Exterior plan' };
export const MAX_SHAPE_VERTICES = 200;
const SKETCH_MAX_JSON = 1000000;
const SHAPE_KINDS = { floor: ['room', 'block', 'stair'], roof: ['roof_face', 'hole'], exterior: ['wall'] };
const SKETCH_OPENINGS = ['door', 'window', 'opening'];
const COORD_LIMIT = 100000;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const rangedLength = (v, lo, hi, label) => {
  const n = lengthOf(v, NaN);
  if (!Number.isFinite(n) || n < lo || n > hi) fail(400, `${label} must be a length from ${lo} to ${hi} ft`);
  return n;
};

// The wire rows the plan editor produces, checked and trimmed: only closed area shapes, bounded numbers, known attrs checked.
function cleanSketch(kind, raw) {
  const data = parseJson(raw, 'Sketch data');
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.markups)) fail(400, 'Sketch data must be an object with a markups list');
  if (data.markups.length > MAX_SHAPES) fail(400, `A sketch holds at most ${MAX_SHAPES} shapes.`);
  const seen = new Set();
  const markups = data.markups.map((m, i) => {
    const at = `Shape ${i + 1}`;
    if (!m || typeof m !== 'object') fail(400, `${at} is not an object`);
    const id = str(m.id, { max: 80, min: 1, label: `${at} id` });
    if (seen.has(id)) fail(400, `${at}: id ${id} is used twice`);
    seen.add(id);
    if (m.type !== 'area') fail(400, `${at}: a sketch holds closed shapes (type area)`);
    if (!Array.isArray(m.vertices_pt) || m.vertices_pt.length < 3 || m.vertices_pt.length > MAX_SHAPE_VERTICES) fail(400, `${at}: a shape needs 3 to ${MAX_SHAPE_VERTICES} corners`);
    const vertices = m.vertices_pt.map((p) => {
      const x = Array.isArray(p) ? Number(p[0]) : NaN; const y = Array.isArray(p) ? Number(p[1]) : NaN;
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > COORD_LIMIT || Math.abs(y) > COORD_LIMIT) fail(400, `${at}: a corner is not a point in feet`);
      return [round6(x), round6(y)];
    });
    const a = m.appearance && typeof m.appearance === 'object' && !Array.isArray(m.appearance) ? m.appearance : {};
    const attrsIn = a.attrs && typeof a.attrs === 'object' && !Array.isArray(a.attrs) ? a.attrs : {};
    const allowed = SHAPE_KINDS[kind];
    const shapeKind = attrsIn.kind === undefined || attrsIn.kind === null || attrsIn.kind === '' ? allowed[0] : attrsIn.kind;
    if (!allowed.includes(shapeKind)) fail(400, `${at}: kind must be ${allowed.join(' or ')} on a ${kind} sketch`);
    const attrs = { ...attrsIn, kind: shapeKind };
    if (attrsIn.name !== undefined) attrs.name = str(attrsIn.name, { max: 120, label: `${at} name` });
    if (attrsIn.area_id !== undefined && attrsIn.area_id !== null && attrsIn.area_id !== '') attrs.area_id = idOf(attrsIn.area_id, `${at} area`); else delete attrs.area_id;
    if (attrsIn.ceiling_ft !== undefined && attrsIn.ceiling_ft !== '') attrs.ceiling_ft = rangedLength(attrsIn.ceiling_ft, 0, 60, `${at} ceiling height`);
    if (attrsIn.ceiling_type !== undefined && attrsIn.ceiling_type !== '') { if (!CEILING_TYPES.includes(attrsIn.ceiling_type)) fail(400, `${at}: ceiling type must be one of ${CEILING_TYPES.join(', ')}`); }
    if (attrsIn.ceiling_area_sf !== undefined && attrsIn.ceiling_area_sf !== '') { const n = Number(attrsIn.ceiling_area_sf); if (!Number.isFinite(n) || n < 0 || n > 1e6) fail(400, `${at}: ceiling area is invalid`); attrs.ceiling_area_sf = n; }
    if (attrsIn.base_in !== undefined && attrsIn.base_in !== '') { const n = Number(attrsIn.base_in); if (!Number.isFinite(n) || n < 0 || n > 60) fail(400, `${at}: base molding height is invalid`); attrs.base_in = n; }
    if (attrsIn.wall_base !== undefined) {
      if (!attrsIn.wall_base || typeof attrsIn.wall_base !== 'object' || Array.isArray(attrsIn.wall_base)) fail(400, `${at}: wall base molding must be a map of wall to inches`);
      for (const [k, v] of Object.entries(attrsIn.wall_base)) { const n = Number(v); if (!/^\d+$/.test(k) || !Number.isFinite(n) || n < 0 || n > 60) fail(400, `${at}: wall base molding is invalid`); }
    }
    if (attrsIn.wall_in !== undefined && attrsIn.wall_in !== '') { const n = Number(attrsIn.wall_in); if (!Number.isFinite(n) || n < 0 || n > 60) fail(400, `${at}: wall thickness is invalid`); attrs.wall_in = n; }
    if (attrsIn.pitch !== undefined && attrsIn.pitch !== '') { const n = Number(attrsIn.pitch); if (!Number.isFinite(n) || n < 0 || n > 18) fail(400, `${at}: pitch must be 0 to 18 (rise per 12)`); attrs.pitch = Math.round(n); }
    if (shapeKind === 'hole' && attrsIn.hole_kind !== undefined && attrsIn.hole_kind !== '') {
      if (!['skylight', 'opening', 'triangle', 'dormer'].includes(attrsIn.hole_kind)) fail(400, `${at}: hole kind must be skylight, opening, triangle or dormer`);
      attrs.hole_kind = attrsIn.hole_kind;
    } else delete attrs.hole_kind;
    if (shapeKind === 'wall') attrs.level = ['floor', 'roof', 'drawn'].includes(attrsIn.level) ? attrsIn.level : 'drawn';
    if (attrsIn.dormer_of !== undefined && attrsIn.dormer_of !== '') attrs.dormer_of = str(attrsIn.dormer_of, { max: 80, label: `${at} dormer` });
    if (attrsIn.openings !== undefined) {
      if (!Array.isArray(attrsIn.openings) || attrsIn.openings.length > 100) fail(400, `${at}: openings must be a list of at most 100`);
      attrs.openings = attrsIn.openings.map((o, k) => {
        const where = `${at} opening ${k + 1}`;
        if (!o || typeof o !== 'object' || !SKETCH_OPENINGS.includes(o.kind)) fail(400, `${where}: kind must be ${SKETCH_OPENINGS.join(', ')}`);
        const seg = Number(o.seg);
        if (!Number.isInteger(seg) || seg < 0 || seg >= vertices.length) fail(400, `${where}: seg is not a wall of this shape`);
        const out = { ...o, seg, kind: o.kind, count: Math.max(1, Math.min(50, Math.round(Number(o.count ?? 1)) || 1)) };
        for (const key of ['w_ft', 'h_ft', 'at_ft', 'from_floor_ft']) if (o[key] !== undefined && o[key] !== '') out[key] = rangedLength(o[key], 0, 200, `${where} ${key}`);
        if (o.casing_in !== undefined && o.casing_in !== '') { const n = Number(o.casing_in); if (!Number.isFinite(n) || n < 0 || n > 48) fail(400, `${where}: casing is invalid`); out.casing_in = n; }
        for (const key of ['type', 'material', 'shape']) if (o[key] !== undefined) out[key] = str(o[key], { max: 60, label: `${where} ${key}` });
        if (o.hinge !== undefined && o.hinge !== 'a' && o.hinge !== 'b') fail(400, `${where}: hinge must be a or b`);
        if (o.swing !== undefined && o.swing !== 'in' && o.swing !== 'out') fail(400, `${where}: swing must be in or out`);
        return out;
      });
    }
    if (attrsIn.partitions !== undefined) {
      // Partition walls drawn inside a room (floor plans only): segments with a height, kept with the room.
      if (kind !== 'floor' || shapeKind !== 'room') fail(400, `${at}: partitions belong on a room of a floor plan`);
      if (!Array.isArray(attrsIn.partitions) || attrsIn.partitions.length > 50) fail(400, `${at}: partitions must be a list of at most 50`);
      const pids = new Set();
      attrs.partitions = attrsIn.partitions.map((p, k) => {
        const where = `${at} partition ${k + 1}`;
        if (!p || typeof p !== 'object' || Array.isArray(p)) fail(400, `${where} is not an object`);
        const pid = str(p.id, { max: 80, min: 1, label: `${where} id` });
        if (pids.has(pid)) fail(400, `${where}: id ${pid} is used twice`);
        pids.add(pid);
        const pt = (v, label) => {
          const x = Array.isArray(v) ? Number(v[0]) : NaN; const y = Array.isArray(v) ? Number(v[1]) : NaN;
          if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > COORD_LIMIT || Math.abs(y) > COORD_LIMIT) fail(400, `${where}: ${label} is not a point in feet`);
          return [round6(x), round6(y)];
        };
        const out = { id: pid, a: pt(p.a, 'start'), b: pt(p.b, 'end') };
        if (p.height_ft !== undefined && p.height_ft !== '') out.height_ft = rangedLength(p.height_ft, 0, 60, `${where} height`);
        return out;
      });
    }
    if (shapeKind === 'stair') {
      const n = normalizeStairGeometry({
        stair_type: attrs.stair_type,
        risers: attrs.risers === '' ? null : attrs.risers,
        rise_ft: attrs.rise_ft === '' ? null : attrs.rise_ft,
        run_ft: attrs.run_ft === '' ? null : attrs.run_ft,
        overhang_ft: attrs.overhang_ft === '' ? null : attrs.overhang_ft,
        ceiling_type: attrs.ceiling_type === '' ? null : attrs.ceiling_type,
        base_in: attrs.base_in === '' ? null : attrs.base_in,
        floor_surface_sf: attrs.floor_surface_sf === '' ? null : attrs.floor_surface_sf,
        floor_perimeter_ft: attrs.floor_perimeter_ft === '' ? null : attrs.floor_perimeter_ft,
      });
      if (!n.ok) fail(400, `${at}: ${n.error}`);
      attrs.kind = 'stair';
      attrs.stair_type = n.geometry.stair_type;
      if (!attrs.name) attrs.name = STAIR_TYPE_LABELS[attrs.stair_type];
      for (const k of STAIR_FIELDS) {
        if (n.geometry[k] == null) delete attrs[k];
        else attrs[k] = n.geometry[k];
      }
    }
    const want = vertices.length;
    const tags = (Array.isArray(a.seg_tags) ? a.seg_tags : []).slice(0, want).map((t) => (t == null || t === '' ? null : str(t, { max: 40, label: `${at} edge tag` })));
    while (tags.length < want) tags.push(null);
    return { id, type: 'area', vertices_pt: vertices, appearance: { closed: true, seg_tags: tags, attrs } };
  });
  const out = { markups, units: data.units === 'ft' ? 'ft' : 'ftin', grid_ft: Number(data.grid_ft) > 0 && Number(data.grid_ft) <= 100 ? Number(data.grid_ft) : 0.5 };
  if (data.props && typeof data.props === 'object' && !Array.isArray(data.props)) {
    const p = data.props; const props = {};
    if (p.name !== undefined) props.name = str(p.name, { max: 120, label: 'Plan name' });
    if (p.ceiling_ft !== undefined && p.ceiling_ft !== '') props.ceiling_ft = rangedLength(p.ceiling_ft, 0, 60, 'Plan ceiling height');
    if (p.door_h_ft !== undefined && p.door_h_ft !== '') props.door_h_ft = rangedLength(p.door_h_ft, 0, 60, 'Plan door height');
    for (const key of ['base_in', 'casing_in', 'int_wall_in', 'ext_wall_in']) {
      if (p[key] === undefined || p[key] === '') continue;
      const n = Number(p[key]);
      if (!Number.isFinite(n) || n < 0 || n > 60) fail(400, `Plan ${key} is invalid`);
      props[key] = n;
    }
    if (p.pitch !== undefined && p.pitch !== '') {
      const n = Number(p.pitch);
      if (!Number.isInteger(n) || n < 0 || n > 18) fail(400, 'Plan pitch must be a whole number from 0 to 18');
      props.pitch = n;
    }
    for (const key of ['soffit_width_ft', 'fascia_height_ft']) {
      if (p[key] === undefined || p[key] === '') continue;
      const n = Number(p[key]);
      if (!Number.isFinite(n) || n < 0 || n > 200) fail(400, `Plan ${key} must be from 0 to 200 ft`);
      props[key] = n;
    }
    if (Array.isArray(p.locks)) props.locks = p.locks.filter((k) => ['ceiling_ft', 'base_in', 'casing_in', 'door_h_ft', 'int_wall_in', 'ext_wall_in'].includes(k));
    if (kind === 'exterior') {
      for (const key of ['footprint_sf', 'footprint_suggest_sf', 'perimeter_ft']) {
        if (p[key] === undefined || p[key] === '') continue;
        const n = Number(p[key]);
        if (!Number.isFinite(n) || n < 0 || n > 1e7) fail(400, `Plan ${key} is invalid`);
        props[key] = Math.round(n * 100) / 100;
      }
      if (p.roof_wall_height_ft !== undefined && p.roof_wall_height_ft !== '') props.roof_wall_height_ft = rangedLength(p.roof_wall_height_ft, 0, 60, 'Roof wall height');
      if (Array.isArray(p.levels)) props.levels = p.levels.filter((k) => k === 'floor' || k === 'roof');
    }
    if (p.blueprint && typeof p.blueprint === 'object' && !Array.isArray(p.blueprint)) {
      const b = p.blueprint;
      const doc = Number(b.doc_id);
      if (!Number.isInteger(doc) || doc <= 0) fail(400, 'Blueprint document id is not valid');
      const num = (v, lo, hi, label) => { const n = Number(v); if (!Number.isFinite(n) || n < lo || n > hi) fail(400, `Blueprint ${label} is out of range`); return n; };
      props.blueprint = { doc_id: doc, x_ft: num(b.x_ft, -5000, 5000, 'left'), y_ft: num(b.y_ft, -5000, 5000, 'top'), w_ft: num(b.w_ft, 0.01, 5000, 'width'), h_ft: num(b.h_ft, 0.01, 5000, 'height'), ...(b.transparent ? { transparent: true } : {}) };
    }
    out.props = props;
  }
  if (Object.prototype.hasOwnProperty.call(data, 'annotations')) {
    const cleaned = cleanAnnotationList(data.annotations);
    if (cleaned.error) fail(400, cleaned.error);
    out.annotations = cleaned.annotations;
  }
  if (JSON.stringify(out).length > SKETCH_MAX_JSON) fail(400, 'This sketch is too large to save.');
  return out;
}
// A photo mark points at an image already filed on this job. Anything else is refused.
async function assertPhotoDocs(db, scope, jobId, annotations) {
  const ids = [...new Set((annotations || []).filter((a) => a.kind === 'photo').map((a) => a.doc_id))];
  if (!ids.length) return;
  await team.requirePerm(scope, 'documents.view', 'Attaching a photo');
  // Owner-only documents (access=owner) need the admin permission, the same rule as field/documents.js.
  const ownerOk = await team.can(scope, 'admin');
  const marks = ids.map(() => '?').join(',');
  const rows = await db.all(`SELECT id, mime FROM field_documents WHERE workspace_id=? AND project_id=? AND job_id=? AND archived_at IS NULL ${ownerOk ? '' : "AND access <> 'owner'"} AND id IN (${marks})`, [scope.workspaceId, scope.projectId, jobId, ...ids]);
  const have = new Map(rows.map((r) => [Number(r.id), String(r.mime || '')]));
  for (const id of ids) {
    const mime = have.get(id);
    if (!mime) fail(400, 'That photo is not a document on this job.');
    if (!mime.startsWith('image/')) fail(400, 'A photo on the plan must be an image.');
  }
}
const areaIdOf = (m) => m?.appearance?.attrs?.area_id;
const planIds = (markups) => {
  const shapes = new Set();
  const areas = new Set();
  for (const m of markups || []) {
    if (m?.id != null) shapes.add(String(m.id));
    if (areaIdOf(m) != null && areaIdOf(m) !== '') areas.add(Number(areaIdOf(m)));
  }
  return { shapes, areas };
};
const sketchKindOf = (v) => (SKETCH_KINDS.includes(v) ? v : fail(400, `Sketch kind must be one of ${SKETCH_KINDS.join(', ')}`));
const sketchOut = (r) => (r ? { id: Number(r.id), kind: r.kind, name: r.name || '', data: jsonOf(r.data, { markups: [] }), revision: Number(r.revision), updated_at: r.updated_at } : null);
const planOut = (r) => ({ id: Number(r.id), kind: r.kind, name: r.name || '', revision: Number(r.revision), updated_at: r.updated_at });
export function planLabel(kind, name) {
  const base = PLAN_BASE[kind] || 'Plan';
  const n = String(name || '').trim();
  return n || base;
}
// The name a new plan gets when the person leaves the box empty. A blank stored name already shows as the base label, so it counts as taken.
export function nextPlanName(kind, names) {
  const k = sketchKindOf(kind);
  const base = PLAN_BASE[k];
  const taken = new Set((names || []).map((n) => planLabel(k, n)));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base} ${i}`)) i += 1;
  if (i > MAX_AREAS) fail(409, `An estimate holds at most ${MAX_AREAS} ${k} plans.`);
  return `${base} ${i}`;
}
// The first SHAPE_TRAY shapes are the tray. The rest are the drop-down. The list is already ordered (name, then id).
export function splitShapeTray(shapes, limit = SHAPE_TRAY) {
  const list = Array.isArray(shapes) ? shapes : [];
  const n = Number.isInteger(limit) && limit > 0 ? limit : SHAPE_TRAY;
  return { tray: list.slice(0, n), more: list.slice(n) };
}

// The other kind's outlines for View > Superimpose: corners and names from every plan of that kind.
export async function otherPlanShapes(scope, input = {}) {
  const kind = sketchKindOf(input.kind);
  const row = await readRow(scope, input.id);
  const plans = await q('SELECT data FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=? ORDER BY id', [row.id, kind, scope.workspaceId, scope.projectId]);
  const shapes = [];
  for (const p of plans) {
    const data = jsonOf(p.data, { markups: [] });
    for (const m of data.markups || []) if (m && m.type === 'area' && Array.isArray(m.vertices_pt)) shapes.push({ vertices_pt: m.vertices_pt, name: m.appearance?.attrs?.name || '' });
  }
  return { kind, shapes };
}

async function plansOf(scope, estimateId, kind) {
  return q('SELECT id, kind, name, data, revision, updated_at FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=? ORDER BY id', [estimateId, kind, scope.workspaceId, scope.projectId]);
}

export async function getSketch(scope, input = {}) {
  const kind = sketchKindOf(input.kind);
  const row = await readRow(scope, input.id);
  const plans = await plansOf(scope, row.id, kind);
  let sk = null;
  if (input.plan_id) {
    const id = idOf(input.plan_id, 'Plan');
    sk = plans.find((p) => Number(p.id) === id) || null;
    if (!sk) fail(404, 'Plan not found');
  } else sk = plans[0] || null;
  return { id: row.id, revision: row.revision, kind, plan_id: sk ? Number(sk.id) : null, plans: plans.map(planOut), sketch: sketchOut(sk) };
}

// All saved plans in one estimate: needed to detect a legacy area linked on multiple drawings.
const applyPlans = async (db, scope, estimateId) => (await db.all(
  'SELECT id, kind, name, revision, data FROM field_estimate_sketches WHERE estimate_id=? AND workspace_id=? AND project_id=?',
  [estimateId, scope.workspaceId, scope.projectId])).map(sketchOut);

export async function readSketchApplyTargets(scope, { id, planId, kind, estimateRevision, planRevision, areas }) {
  const row = await readRow(scope, id);
  const plans = await applyPlans({ all: q }, scope, row.id);
  const plan = plans.find((p) => p.id === planId && p.kind === kind);
  if (!plan || plan.revision !== planRevision || row.revision !== estimateRevision) return { stale: true, targets: [] };
  return { stale: false, targets: sketchApplyTargets(plan, plans, areas) };
}

// Save the drawing and upsert one area per closed room (floor) or roof face (roof): attrs.area_id links an existing area, else a new
// one is added and its id written back into the shape. The estimate is recomputed and its revision bumped once.
export async function saveSketch(scope, input = {}) {
  const kind = sketchKindOf(input.kind);
  const data = cleanSketch(kind, input.data);
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    if (Array.isArray(data.annotations)) await assertPhotoDocs(db, scope, row.job_id, data.annotations);
    let prev = null;
    if (input.plan_id) {
      prev = await db.get('SELECT id, data, revision, kind, name FROM field_estimate_sketches WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.plan_id, 'Plan'), row.id, scope.workspaceId, scope.projectId]);
      if (!prev) fail(404, 'Plan not found');
      if (prev.kind !== kind) fail(400, `That plan is a ${prev.kind} plan, not a ${kind} plan.`);
    } else {
      const rows = await db.all('SELECT id, data, revision, kind, name FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=? ORDER BY id FOR UPDATE', [row.id, kind, scope.workspaceId, scope.projectId]);
      if (rows.length > 1) fail(400, `This estimate has more than one ${kind} plan. Send plan_id.`);
      prev = rows[0] || null;
    }
    if (kind === 'exterior' && input.drop_missing) {
      // Only the walls this plan owns can go, and only when the new drawing no longer has them. A wall kept by shape id or by area id stays, with its lines.
      const owned = planIds(jsonOf(prev?.data, { markups: [] }).markups);
      const keep = planIds(data.markups);
      const olds = await db.all('SELECT id, geometry FROM field_estimate_areas WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=?', [row.id, 'exterior', scope.workspaceId, scope.projectId]);
      for (const a of olds) {
        const sid = jsonOf(a.geometry, {}).shape_id;
        const onPlan = owned.areas.has(Number(a.id)) || (sid && owned.shapes.has(String(sid)));
        if (!onPlan) continue;
        if ((sid && keep.shapes.has(String(sid))) || keep.areas.has(Number(a.id))) continue;
        await db.run('UPDATE field_estimate_items SET area_id=NULL WHERE area_id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [a.id, row.id, scope.workspaceId, scope.projectId]);
        await db.run('UPDATE field_estimate_areas SET parent_id=NULL WHERE parent_id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [a.id, row.id, scope.workspaceId, scope.projectId]);
        await db.run('DELETE FROM field_estimate_areas WHERE id=? AND workspace_id=? AND project_id=?', [a.id, scope.workspaceId, scope.projectId]);
        await db.run('DELETE FROM field_estimate_area_photos WHERE area_id=? AND workspace_id=? AND project_id=?', [a.id, scope.workspaceId, scope.projectId]); // photo packet links
      }
    }
    const have = new Map((await db.all('SELECT id, kind, name, parent_id, measure_id, geometry FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId])).map((a) => [Number(a.id), a]));
    const { areas, totals } = sketchAreas(kind, data.markups, data.props || null);
    const idByShape = new Map();
    const saved = [];
    // A subroom is stored after the room it joins, so the parent link can point at the row.
    const ordered = [...areas.filter((a) => !a.parent_shape), ...areas.filter((a) => a.parent_shape)];
    for (const a of ordered) {
      const cur = a.area_id != null ? have.get(Number(a.area_id)) : null; // a link to a deleted area adds a new one
      if (cur && cur.kind !== a.kind) fail(400, `Area ${cur.id} is a ${cur.kind}, not a ${a.kind}.`);
      const name = str(a.name || cur?.name || (a.kind === 'stair' ? 'Stairway' : kind === 'roof' ? 'Roof face' : kind === 'exterior' ? 'Wall' : 'Room'), { max: 120, min: 1, label: 'Area name' });
      const geometry = { ...a.geometry };
      if (kind === 'roof') {
        geometry.quantities_from = QUANTITY_ORIGINS.includes(jsonOf(cur?.geometry, {}).quantities_from) ? jsonOf(cur.geometry, {}).quantities_from : cur?.measure_id ? 'measure' : 'sketch';
        // The plan's typed soffit and fascia (Roof properties). Blank leaves whatever the area already stored.
        if (data.props && data.props.soffit_width_ft != null) geometry.soffit_width_ft = data.props.soffit_width_ft;
        if (data.props && data.props.fascia_height_ft != null) geometry.fascia_height_ft = data.props.fascia_height_ft;
      }
      else geometry.quantities_from = 'sketch';
      const parentShape = a.parent_shape ? areas.find((x) => x.shape_id === a.parent_shape) : null;
      const parentArea = parentShape ? idByShape.get(parentShape.shape_id) ?? (have.has(Number(parentShape.area_id)) ? Number(parentShape.area_id) : null) : null;
      const put = await putArea(db, scope, row, { id: cur ? Number(cur.id) : undefined, kind: a.kind, name, parent_id: parentArea, sort_order: cur ? undefined : saved.length, measure_id: cur?.measure_id ?? undefined }, a.kind, name, geometry);
      idByShape.set(a.shape_id, put.id);
      saved.push({ id: put.id, shape_id: a.shape_id, kind: a.kind, name, parent_id: put.parentId, measure_id: put.measureId, geometry, quantities: put.quantities, sort_order: put.sort });
    }
    for (const m of data.markups) if (idByShape.has(m.id)) m.appearance.attrs.area_id = idByShape.get(m.id);
    if (kind === 'floor') {
      // A room or stair taken off every floor plan is gone from the estimate too: its area goes and its lines stay
      // but lose the room (the exterior drop path above does the same for walls). An area the area form made
      // (no shape_id in its geometry) and an area another floor plan still draws are never touched.
      const liveShapes = new Set(data.markups.map((m) => String(m.id)));
      const otherPlans = await db.all('SELECT id, data FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=?', [row.id, 'floor', scope.workspaceId, scope.projectId]);
      for (const p of otherPlans) {
        if (prev && Number(p.id) === Number(prev.id)) continue; // this plan's stored drawing is the one just saved
        for (const m of jsonOf(p.data, { markups: [] }).markups || []) liveShapes.add(String(m.id));
      }
      for (const a of have.values()) {
        if (a.kind !== 'room' && a.kind !== 'stair') continue;
        const geo = jsonOf(a.geometry, {});
        if (!geo.shape_id || geo.quantities_from !== 'sketch') continue;
        if (liveShapes.has(String(geo.shape_id))) continue;
        await db.run('UPDATE field_estimate_items SET area_id=NULL WHERE area_id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [a.id, row.id, scope.workspaceId, scope.projectId]);
        await db.run('UPDATE field_estimate_areas SET parent_id=NULL WHERE parent_id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [a.id, row.id, scope.workspaceId, scope.projectId]);
        await db.run('DELETE FROM field_estimate_areas WHERE id=? AND workspace_id=? AND project_id=?', [a.id, scope.workspaceId, scope.projectId]);
        await db.run('DELETE FROM field_estimate_area_photos WHERE area_id=? AND workspace_id=? AND project_id=?', [a.id, scope.workspaceId, scope.projectId]); // photo packet links
      }
    }
    const old = prev ? jsonOf(prev.data, {}) : {};
    // Recovery captures are server-owned, not room markups. A drawing saved by an
    // older client (or a stale/injected draft list) must never erase these records.
    if (kind === 'floor' && Object.prototype.hasOwnProperty.call(old, 'scan_drafts')) {
      if (!Array.isArray(old.scan_drafts)) fail(400, 'The saved scan drafts could not be read.');
      data.scan_drafts = old.scan_drafts;
    }
    if (!Object.prototype.hasOwnProperty.call(data, 'annotations')) {
      if (Array.isArray(old.annotations)) data.annotations = old.annotations;
    } else if (!data.annotations.length && !Object.prototype.hasOwnProperty.call(old, 'annotations')) delete data.annotations; // no marks and none stored: do not add an empty key
    if (data.scan_drafts && Buffer.byteLength(JSON.stringify(data), 'utf8') > SKETCH_MAX_JSON) fail(400, 'This sketch and its scan drafts are too large to save. Download or remove a separate draft first.');
    let revision = 1;
    let planId;
    const planName = prev ? (prev.name || '') : '';
    if (prev) {
      revision = Number(prev.revision) + 1;
      planId = Number(prev.id);
      await db.run('UPDATE field_estimate_sketches SET data=?, revision=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(data), revision, prev.id, scope.workspaceId, scope.projectId]);
    } else {
      const count = await db.get('SELECT COUNT(*) AS n FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=?', [row.id, kind, scope.workspaceId, scope.projectId]);
      if (Number(count.n) >= MAX_AREAS) fail(409, `An estimate holds at most ${MAX_AREAS} ${kind} plans.`);
      const ins = await db.run('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, name, data, revision) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, kind, '', JSON.stringify(data), revision]);
      planId = Number(ins.insertId);
    }
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${kind} plan saved (${data.markups.length} shapes, ${saved.length} areas)`);
    return { id: row.id, sketch: { id: planId, kind, name: planName, data, revision, ...(totals ? { totals } : {}) }, areas: saved, ...out };
  });
}
// An incomplete architectural capture is durable recovery data, never an area.
// The estimate lock/revision also serializes this operation with ordinary Save.
export async function saveScanDraft(scope, input = {}) {
  if (typeof input.draft === 'string' && Buffer.byteLength(input.draft, 'utf8') > 500000) fail(400, 'This scan draft is too large to save.');
  const cleaned = cleanScanDraft(parseJson(input.draft, 'Scan draft'));
  if (cleaned.error) fail(400, cleaned.error);
  return changeScanDraft(scope, input, cleaned.draft);
}

export async function deleteScanDraft(scope, input = {}) {
  if (typeof input.draft_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(input.draft_id)) fail(400, 'Choose a valid scan draft identifier.');
  return changeScanDraft(scope, input, null);
}

async function changeScanDraft(scope, input, draft) {
  await team.requirePerm(scope, 'money.edit', 'Changing scan drafts');
  if (input.kind != null && input.kind !== 'floor') fail(400, 'Scan drafts belong to floor plans only.');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    let prev = null;
    if (input.plan_id) {
      prev = await db.get('SELECT id, data, revision, kind, name FROM field_estimate_sketches WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.plan_id, 'Plan'), row.id, scope.workspaceId, scope.projectId]);
      if (!prev) fail(404, 'Plan not found');
      if (prev.kind !== 'floor') fail(400, 'Scan drafts belong to floor plans only.');
    } else {
      const plans = await db.all('SELECT id, data, revision, kind, name FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=? ORDER BY id FOR UPDATE', [row.id, 'floor', scope.workspaceId, scope.projectId]);
      if (plans.length > 1) fail(400, 'This estimate has more than one floor plan. Send plan_id.');
      prev = plans[0] || null;
    }
    const data = prev ? jsonOf(prev.data, null) : { markups: [], units: 'ftin', grid_ft: 0.5 };
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.markups)) fail(400, 'The saved plan could not be read.');
    if (data.scan_drafts != null && !Array.isArray(data.scan_drafts)) fail(400, 'The saved scan drafts could not be read.');
    const drafts = [...(data.scan_drafts || [])];
    const at = drafts.findIndex(d => d?.id === (draft ? draft.id : input.draft_id));
    if (draft) {
      const saved = { ...draft, updated_at: new Date().toISOString() };
      if (at >= 0) drafts[at] = saved;
      else {
        if (drafts.length >= 20) fail(400, 'A floor plan holds at most 20 scan drafts. Download or remove a separate draft first.');
        drafts.push(saved);
      }
    } else {
      if (at < 0) fail(404, 'Scan draft not found');
      drafts.splice(at, 1);
    }
    data.scan_drafts = drafts;
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json, 'utf8') > SKETCH_MAX_JSON) fail(400, 'This sketch and its scan drafts are too large to save. Download or remove a separate draft first.');
    const sketchRevision = prev ? Number(prev.revision) + 1 : 1;
    let planId = prev ? Number(prev.id) : null;
    if (prev) {
      await db.run('UPDATE field_estimate_sketches SET data=?, revision=? WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [json, sketchRevision, prev.id, row.id, scope.workspaceId, scope.projectId]);
    } else {
      const inserted = await db.run('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, name, data, revision) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, 'floor', '', json, sketchRevision]);
      planId = Number(inserted.insertId);
    }
    await db.run('UPDATE field_estimates SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: scan draft ${draft ? 'saved' : 'removed'}; room quantities unchanged`);
    return { id: row.id, revision: row.revision + 1, plan_id: planId, drafts, sketch: { id: planId, kind: 'floor', name: prev?.name || '', data, revision: sketchRevision } };
  });
}
// Replace the marks on one plan. Rooms, roof faces and totals are left as they are. An empty list clears the marks.
// With no plan_id, the only plan of that kind (the old single drawing). Several plans need plan_id.
export async function saveAnnotations(scope, input = {}) {
  const kind = sketchKindOf(input.kind);
  const parsed = parseJson(input.annotations, 'Annotations');
  const cleaned = cleanAnnotationList(parsed === undefined ? input.annotations : parsed);
  if (cleaned.error) fail(400, cleaned.error);
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    await assertPhotoDocs(db, scope, row.job_id, cleaned.annotations);
    let prev = null;
    if (input.plan_id) {
      prev = await db.get('SELECT id, data, revision, kind, name FROM field_estimate_sketches WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.plan_id, 'Plan'), row.id, scope.workspaceId, scope.projectId]);
      if (!prev) fail(404, 'Plan not found');
      if (prev.kind !== kind) fail(400, `That plan is a ${prev.kind} plan, not a ${kind} plan.`);
    } else {
      const rows = await db.all('SELECT id, data, revision, kind, name FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=? ORDER BY id FOR UPDATE', [row.id, kind, scope.workspaceId, scope.projectId]);
      if (rows.length > 1) fail(400, `This estimate has more than one ${kind} plan. Send plan_id.`);
      prev = rows[0] || null;
    }
    const data = prev ? jsonOf(prev.data, { markups: [] }) : { markups: [], units: 'ftin', grid_ft: 0.5 };
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'The saved plan could not be read.');
    if (cleaned.annotations.length || Object.prototype.hasOwnProperty.call(data, 'annotations')) data.annotations = cleaned.annotations; // an empty list adds the key only when one is already stored
    if (JSON.stringify(data).length > SKETCH_MAX_JSON) fail(400, 'This sketch is too large to save.');
    let sketchRevision = 1;
    let planId;
    const planName = prev ? (prev.name || '') : '';
    if (prev) {
      sketchRevision = Number(prev.revision) + 1;
      planId = Number(prev.id);
      await db.run('UPDATE field_estimate_sketches SET data=?, revision=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(data), sketchRevision, prev.id, scope.workspaceId, scope.projectId]);
    } else {
      const ins = await db.run('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, name, data, revision) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, kind, '', JSON.stringify(data), sketchRevision]);
      planId = Number(ins.insertId);
    }
    await db.run('UPDATE field_estimates SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${kind} plan marks saved (${cleaned.annotations.length})`);
    return { id: row.id, revision: row.revision + 1, totals: row.totals, sketch: { id: planId, kind, name: planName, data, revision: sketchRevision } };
  });
}

// Remove one plan. With no plan_id, the only plan of that kind (the old single drawing). The areas it made stay.
export async function deleteSketch(scope, input = {}) {
  const kind = sketchKindOf(input.kind);
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    let cur = null;
    if (input.plan_id) {
      cur = await db.get('SELECT id, name FROM field_estimate_sketches WHERE id=? AND estimate_id=? AND kind=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.plan_id, 'Plan'), row.id, kind, scope.workspaceId, scope.projectId]);
      if (!cur) fail(404, 'Plan not found');
    } else {
      const rows = await db.all('SELECT id, name FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=? ORDER BY id FOR UPDATE', [row.id, kind, scope.workspaceId, scope.projectId]);
      if (!rows.length) fail(404, 'Sketch not found');
      if (rows.length > 1) fail(400, `This estimate has more than one ${kind} plan. Send plan_id.`);
      cur = rows[0];
    }
    await db.run('DELETE FROM field_estimate_sketches WHERE id=? AND workspace_id=? AND project_id=?', [cur.id, scope.workspaceId, scope.projectId]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${kind} plan removed (its areas stay)`);
    return { id: row.id, kind, plan_id: Number(cur.id), deleted: true, ...out };
  });
}

const EMPTY_PLAN = { markups: [], units: 'ftin', grid_ft: 0.5 };

export async function addPlan(scope, input = {}) {
  const kind = sketchKindOf(input.kind);
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const existing = await db.all('SELECT name FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=? ORDER BY id FOR UPDATE', [row.id, kind, scope.workspaceId, scope.projectId]);
    if (existing.length >= MAX_AREAS) fail(409, `An estimate holds at most ${MAX_AREAS} ${kind} plans.`);
    const requested = input.name == null || String(input.name).trim() === '' ? '' : str(input.name, { max: 120, min: 1, label: 'Plan name' });
    const names = existing.map((r) => r.name || '');
    const name = requested || nextPlanName(kind, names);
    if (new Set(names.map((n) => planLabel(kind, n))).has(name)) fail(400, 'This estimate already has a plan with that name.');
    const ins = await db.run('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, name, data, revision) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, kind, name, JSON.stringify(EMPTY_PLAN), 1]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${kind} plan "${name}" added`);
    return { id: row.id, plan: { id: Number(ins.insertId), kind, name, revision: 1, data: EMPTY_PLAN }, ...out };
  });
}

export async function renamePlan(scope, input = {}) {
  const name = str(input.name, { max: 120, min: 1, label: 'Plan name' });
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    if (row.status === 'locked') fail(409, 'This estimate is locked and read-only. Unlock it to change it.');
    const plan = await db.get('SELECT id, kind, name FROM field_estimate_sketches WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.plan_id, 'Plan'), row.id, scope.workspaceId, scope.projectId]);
    if (!plan) fail(404, 'Plan not found');
    const others = await db.all('SELECT name FROM field_estimate_sketches WHERE estimate_id=? AND kind=? AND workspace_id=? AND project_id=? AND id<>?', [row.id, plan.kind, scope.workspaceId, scope.projectId, plan.id]);
    if (others.some((r) => planLabel(plan.kind, r.name) === name)) fail(400, 'This estimate already has a plan with that name.');
    await db.run('UPDATE field_estimate_sketches SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, plan.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: plan renamed to "${name}"`);
    return { id: row.id, revision: row.revision, plan: { id: Number(plan.id), kind: plan.kind, name } };
  });
}

// A saved shape is the closed shapes of one drawing, checked the same way as a plan, with no link to an estimate area.
function shapePayload(kind, raw) {
  const data = cleanSketch(kind, raw);
  if (!data.markups.length) fail(400, 'A saved shape needs at least one closed shape.');
  for (const m of data.markups) if (m.appearance?.attrs) delete m.appearance.attrs.area_id;
  return { markups: data.markups, units: data.units, grid_ft: data.grid_ft };
}
// The list carries no drawing: id, name, kind and updated time only. A shape's data is read once, when it is placed (getShape).
const shapeMeta = (r) => ({ id: Number(r.id), name: r.name, kind: r.kind, updated_at: r.updated_at });
export const MAX_SHAPE_BYTES = 100 * 1024;

export async function listShapes(scope, input = {}) {
  const args = [scope.workspaceId, scope.projectId];
  let sql = 'SELECT id, name, kind, updated_at FROM field_saved_shapes WHERE workspace_id=? AND project_id=?';
  if (input.kind) { sql += ' AND kind=?'; args.push(sketchKindOf(input.kind)); }
  sql += ' ORDER BY name, id';
  return (await q(sql, args)).map(shapeMeta);
}

// One saved shape with its drawing, scoped by workspace, project and id. Another project's shape is not found.
export async function getShape(scope, input = {}) {
  const r = await q('SELECT id, name, kind, data, updated_at FROM field_saved_shapes WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.shape_id, 'Shape'), scope.workspaceId, scope.projectId]);
  if (!r.length) fail(404, 'Saved shape not found');
  return { ...shapeMeta(r[0]), data: jsonOf(r[0].data, { markups: [] }) };
}

export async function saveShape(scope, input = {}) {
  const kind = sketchKindOf(input.kind);
  // Named shapes are floor or roof outlines (field_saved_shapes.kind holds only those two), so an exterior plan is refused here, not by the database.
  if (kind === 'exterior') fail(400, 'A saved shape is a floor or roof outline. An exterior plan cannot be saved as a shape.');
  const name = str(input.name, { max: 120, min: 1, label: 'Shape name' });
  const data = shapePayload(kind, input.data);
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json, 'utf8') > MAX_SHAPE_BYTES) fail(400, 'A saved shape can be at most 100 KB. Save fewer shapes or simplify the outlines.');
  return tx(async (db) => {
    // The project row is locked so two saves cannot both pass the count (same pattern as src/crm/line-items.js).
    await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    const n = await db.get('SELECT COUNT(*) AS n FROM field_saved_shapes WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    if (Number(n.n) >= MAX_SHAPES) fail(409, `This project holds at most ${MAX_SHAPES} saved shapes.`);
    const ins = await db.run('INSERT INTO field_saved_shapes (workspace_id, project_id, name, kind, data) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, kind, json]);
    return { id: Number(ins.insertId), name, kind, data };
  });
}

export async function deleteShape(scope, input = {}) {
  return tx(async (db) => {
    const cur = await db.get('SELECT id, name FROM field_saved_shapes WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.shape_id, 'Shape'), scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Saved shape not found');
    await db.run('DELETE FROM field_saved_shapes WHERE id=? AND workspace_id=? AND project_id=?', [cur.id, scope.workspaceId, scope.projectId]);
    return { id: Number(cur.id), name: cur.name, deleted: true };
  });
}

// Roof plan extras. The geometry is editRoofDocument; this saves it and recomputes the estimate. A call with `data`
// edits that drawing (the page's unsaved sheet). Without it, the stored roof plan is the starting point.
export const MAX_ROOF_EDIT_BYTES = 1024 * 1024;
const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
async function saveRoofEdit(scope, input, op) {
  let base;
  if (input.data !== undefined && input.data !== null && input.data !== '') {
    // The page sends its unsaved drawing. Bound it before it is parsed or copied; saveSketch checks every shape again.
    const size = typeof input.data === 'string' ? Buffer.byteLength(input.data, 'utf8') : Buffer.byteLength(JSON.stringify(input.data) || '', 'utf8');
    if (size > MAX_ROOF_EDIT_BYTES) fail(400, 'The drawing is too large to edit (1 MB at most). Remove shapes and try again.');
    base = parseJson(input.data, 'Sketch data');
    if (!base || typeof base !== 'object' || Array.isArray(base)) fail(400, 'Sketch data must be an object with a markups list');
  } else {
    const got = await getSketch(scope, { id: input.id, kind: 'roof', plan_id: input.plan_id });
    base = got.sketch?.data || { markups: [], units: 'ftin', grid_ft: 0.5 };
  }
  let facets; let edges;
  if (op === 'from-measure') {
    const row = await readRow(scope, input.id);
    const m = await readMeasure(scope, input.measure_id);
    if (Number(m.job_id) !== Number(row.job_id)) fail(404, 'Measure not found');
    if (m.source === 'plan') fail(400, 'A plan takeoff has no roof facets.');
    facets = m.facets; edges = m.edges;
  }
  let n = 0;
  const idgen = () => `r${crypto.randomBytes(3).toString('hex')}${++n}`;
  const edited = editRoofDocument(base, { ...input, op, replace: truthy(input.replace), facets, edges }, idgen);
  if (!edited.ok) fail(edited.status || 400, edited.error);
  return saveSketch(scope, { id: input.id, revision: input.revision, kind: 'roof', plan_id: input.plan_id, data: edited.data });
}
export const roofCorner = (scope, input) => saveRoofEdit(scope, input, 'corner');
export const roofHole = (scope, input) => saveRoofEdit(scope, input, 'hole');
export const roofDormer = (scope, input) => saveRoofEdit(scope, input, 'dormer');
export const roofUnequal = (scope, input) => saveRoofEdit(scope, input, 'unequal');
export const roofProperties = (scope, input) => saveRoofEdit(scope, input, 'properties');
export const roofTransform = (scope, input) => saveRoofEdit(scope, input, 'transform');
export const roofFromMeasure = (scope, input) => saveRoofEdit(scope, input, 'from-measure');
// Add or change one stairway on the floor plan. The same write the Stairway buttons lead to once the sketch is saved:
// typed properties and the two stair quantities only. "blank" or "" clears a field. Omitted fields stay as they were.
export async function saveStair(scope, input = {}) {
  const type = STAIR_TYPES.includes(input.stair_type) ? input.stair_type : fail(400, `Stair type must be one of ${STAIR_TYPES.join(', ')}`);
  const current = await getSketch(scope, { id: input.id, kind: 'floor', plan_id: input.plan_id }); // no plan_id: the first floor plan
  const data = current.sketch?.data && typeof current.sketch.data === 'object' ? current.sketch.data : { markups: [], units: 'ftin', grid_ft: 0.5 };
  const markups = Array.isArray(data.markups) ? data.markups.map((m) => JSON.parse(JSON.stringify(m))) : [];
  const patch = {};
  for (const k of STAIR_FIELDS) if (input[k] !== undefined) patch[k] = input[k] === 'blank' ? '' : input[k];
  let shapeId = input.shape_id ? str(input.shape_id, { max: 80, min: 1, label: 'Stair' }) : '';
  if (shapeId) {
    const m = markups.find((x) => x.id === shapeId);
    if (!m) fail(404, 'Stair not found on this floor plan');
    const attrs = (m.appearance && m.appearance.attrs) || {};
    if (attrs.kind !== 'stair') fail(400, 'That shape is not a stairway');
    const kept = attrs.name && attrs.name !== STAIR_TYPE_LABELS[attrs.stair_type] ? attrs.name : STAIR_TYPE_LABELS[type];
    const name = input.name !== undefined && String(input.name).trim() !== '' ? str(input.name, { max: 120, min: 1, label: 'Stair name' }) : kept;
    const next = { ...attrs, kind: 'stair', stair_type: type, name };
    for (const k of STAIR_FIELDS) {
      if (!(k in patch)) continue;
      if (patch[k] === '') delete next[k];
      else next[k] = patch[k];
    }
    m.appearance = { ...(m.appearance || {}), closed: true, attrs: next };
  } else {
    const [x, y] = presetOrigin(markups);
    const outline = stairOutline([x, y], [x + DEFAULT_ROOM.w, y + DEFAULT_ROOM.h]);
    const id = `st${crypto.randomBytes(6).toString('hex')}`;
    const row = stairRow(outline, { id, stair_type: type, name: nextStairName(markups, STAIR_TYPE_LABELS[type]) });
    if (input.name !== undefined && String(input.name).trim() !== '') row.appearance.attrs.name = str(input.name, { max: 120, min: 1, label: 'Stair name' });
    for (const k of STAIR_FIELDS) {
      if (!(k in patch)) continue;
      if (patch[k] === '') delete row.appearance.attrs[k];
      else row.appearance.attrs[k] = patch[k];
    }
    markups.push(row);
    shapeId = id;
  }
  const saved = await saveSketch(scope, { id: input.id, revision: input.revision, kind: 'floor', plan_id: current.plan_id || undefined, data: { ...data, markups } });
  return { ...saved, stair: (saved.areas || []).find((a) => a.shape_id === shapeId) || null };
}

// Exterior plan from the saved floor plan and, when a roof wall height is typed, from roof edges tagged wall.
// The geometry is exteriorFromPlans; this saves it. data, when sent, is the exterior drawing on the page.
export async function buildExteriorPlan(scope, input = {}) {
  const floor = await getSketch(scope, { id: input.id, kind: 'floor', plan_id: input.floor_plan_id });
  const roof = await getSketch(scope, { id: input.id, kind: 'roof', plan_id: input.roof_plan_id });
  const exterior = await getSketch(scope, { id: input.id, kind: 'exterior', plan_id: input.plan_id });
  // Two plans of a kind and no id: refuse, so the walls are never drawn from a plan the person did not mean.
  for (const [got, id, label] of [[floor, input.floor_plan_id, 'floor_plan_id'], [roof, input.roof_plan_id, 'roof_plan_id'], [exterior, input.plan_id, 'plan_id']]) {
    if (!id && got.plans.length > 1) fail(400, `This estimate has more than one ${got.kind} plan. Send ${label}.`);
  }
  let existing;
  if (input.data !== undefined && input.data !== null && input.data !== '') existing = parseJson(input.data, 'Sketch data');
  else existing = exterior.sketch?.data || { markups: [] };
  let n = 0;
  const idgen = () => `e${crypto.randomBytes(3).toString('hex')}${++n}`;
  const edited = exteriorPlanOf({ floor: floor.sketch?.data || null, roof: roof.sketch?.data || null, existing }, { replace: truthy(input.replace), roof_wall_height_ft: input.roof_wall_height_ft }, idgen);
  if (!edited.ok) fail(edited.status || 400, edited.error);
  const saved = await saveSketch(scope, { id: input.id, revision: input.revision, kind: 'exterior', plan_id: input.plan_id || exterior.plan_id || undefined, data: edited.data, drop_missing: truthy(input.replace) });
  return { ...saved, note: edited.note || '' };
}

// ---------- items ----------
const idList = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean).map((x) => idOf(x, 'Line')))];
const pageAsk = (input) => String(input.from_page) === '1' && String(input.apply) !== '1' && String(input.page_confirm) !== '1';

async function areaOnEstimate(db, scope, estimateId, areaId) {
  if (!areaId) return null;
  const a = await db.get('SELECT id, kind FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(areaId, 'Area'), estimateId, scope.workspaceId, scope.projectId]);
  if (!a) fail(404, 'Area not found');
  return { id: Number(a.id), kind: a.kind };
}
async function assertPhoto(db, scope, jobId, rawDocId) {
  if (!rawDocId) fail(400, 'A photo line needs a photo from this job');
  const docId = idOf(rawDocId, 'Photo'); // a request value (an array or object) never reaches the placeholder raw
  await team.requirePerm(scope, 'documents.view', 'Attaching a photo');
  const doc = await db.get('SELECT id, mime, job_id, access FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [docId, scope.workspaceId, scope.projectId]);
  if (!doc || Number(doc.job_id) !== Number(jobId)) fail(404, 'Photo not found on this job');
  if (doc.access === 'owner' && !(await team.can(scope, 'admin'))) fail(404, 'Photo not found on this job');
  if (!String(doc.mime || '').startsWith('image/')) fail(400, 'That file is not a photo');
  return docId;
}
async function assertPwi(db, scope, estimateId, data, selfId) {
  if (!data.paid_when_incurred) return;
  if (!data.pwi_relation || !data.pwi_item_id) fail(400, 'Paid when incurred needs Overlaps or Replaces, and the other line');
  if (selfId && Number(data.pwi_item_id) === Number(selfId)) fail(400, 'A line cannot point at itself');
  const other = await db.get('SELECT id, area_id FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(data.pwi_item_id, 'Line'), estimateId, scope.workspaceId, scope.projectId]);
  if (!other) fail(404, 'The other line is not on this estimate');
  const areas = await db.all('SELECT id, kind FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=?', [estimateId, scope.workspaceId, scope.projectId]);
  const byId = new Map(areas.map((a) => [Number(a.id), a]));
  if (!pwiAllowed(data.area_id, other.area_id, byId)) fail(400, 'Paid when incurred stays in the same area, or one of the two lines is in General');
}

const roofApply = (v) => v === true || v === 1 || v === '1' || v === 'true';
// Keep a stored roof waste table when this save did not send one. apply copies a typed percent; a blank percent stays blank.
async function withRoofWaste(db, scope, row, raw, data) {
  const apply = roofApply(raw.roof_waste_apply);
  let incoming = raw.roof_waste;
  if (incoming === undefined && !apply && raw.id) {
    const prev = await db.get('SELECT data FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(raw.id, 'Item'), row.id, scope.workspaceId, scope.projectId]);
    incoming = jsonOf(prev?.data, {}).roof_waste;
    if (incoming === undefined) return { data, asked: false, applied: false };
  }
  if (incoming === undefined && !apply) return { data, asked: false, applied: false };
  const result = applyRoofWaste({ ...data, roof_waste: incoming }, { apply });
  if (result.reason === 'bad_number') fail(400, 'A roof waste number has to be a plain number.');
  if (result.reason === 'out_of_range') fail(400, 'Waste must be from 0 to 1000%.');
  return { data: result.item, asked: apply, applied: result.applied };
}
// One item, or a list (items) saved in one transaction. An item with an id is updated, else inserted.
export async function saveItems(scope, input = {}) {
  const one_ = parseJson(input.item, 'Item'); const many = parseJson(input.items, 'Items');
  const list = [].concat(many || [], one_ ? [one_] : []);
  if (!list.length) fail(400, 'Send item or items');
  if (list.length > 200) fail(400, 'At most 200 items per save');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    const saved = []; const notes = [];
    let count = Number(n.n);
    let roofAsked = false; let roofApplied = false; let roofItemId = null;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') fail(400, 'Each item must be an object');
      if (raw.labor_hours_per_unit !== undefined && raw.labor_hours_per_unit !== null && raw.labor_hours_per_unit !== '') {
        const hpu = Number(raw.labor_hours_per_unit);
        if (!Number.isFinite(hpu) || hpu < 0 || hpu > MAX_HOURS_PER_UNIT) fail(400, 'Labor hours per unit must be a number from 0 to 10000.');
      }
      let prev = null; let curTradeId = null;
      if (raw.id) {
        const cur = await db.get('SELECT id, data, trade_id FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(raw.id, 'Item'), row.id, scope.workspaceId, scope.projectId]);
        if (!cur) fail(404, 'Item not found');
        prev = normalizeItem(jsonOf(cur.data, {}), row.layout);
        prev.id = Number(cur.id);
        curTradeId = cur.trade_id == null ? null : Number(cur.trade_id);
      }
      const prepared = prepareLineSave(prev, raw, row.layout);
      let data = prepared.item;
      notes.push(...prepared.notes);
      const roof = await withRoofWaste(db, scope, row, raw, data);
      data = roof.data;
      if (roof.asked) { roofAsked = true; roofApplied = roofApplied || roof.applied; }
      if (!ITEM_KINDS.includes(data.kind)) fail(400, 'Bad item kind');
      if (data.kind === 'item' && !data.description) fail(400, 'An item needs a description');
      if (data.kind === 'item' && data.quantity_source === 'formula') {
        const fchk = validateQuantityFormula(data.quantity_formula);
        if (!fchk.ok) fail(400, fchk.error || 'Invalid quantity formula');
      }
      if (data.kind === 'photo') await assertPhoto(db, scope, row.job_id, data.doc_id);
      const area = await areaOnEstimate(db, scope, row.id, raw.area_id);
      data.area_id = area ? area.id : null;
      await assertPwi(db, scope, row.id, data, raw.id ? idOf(raw.id, 'Item') : null);
      const tradeId = await tradeLinkFor(db, scope, raw);
      let catalogId = null;
      if (data.catalog_id) { const c = await db.get('SELECT id FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [data.catalog_id, scope.workspaceId, scope.projectId]); if (!c) fail(404, 'Catalog item not found'); catalogId = Number(c.id); }
      const stored = { ...data }; delete stored.area_id;
      if (raw.id) {
        const cur = await db.get('SELECT id FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(raw.id, 'Item'), row.id, scope.workspaceId, scope.projectId]);
        if (!cur) fail(404, 'Item not found');
        const id = Number(cur.id);
        const keepTrade = tradeId === undefined ? curTradeId : tradeId;
        await db.run('UPDATE field_estimate_items SET area_id=?, catalog_id=?, kind=?, sort_order=?, data=?, trade_id=? WHERE id=? AND workspace_id=? AND project_id=?', [data.area_id, catalogId, data.kind, data.sort_order, JSON.stringify(stored), keepTrade, id, scope.workspaceId, scope.projectId]);
        saved.push({ id, area_id: data.area_id, trade_id: keepTrade, ...stored });
      } else {
        if (++count > MAX_ITEMS) fail(409, `An estimate holds at most ${MAX_ITEMS} lines.`);
        const newTrade = tradeId === undefined ? null : tradeId;
        const r = await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, trade_id) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, data.area_id, catalogId, data.kind, data.sort_order, JSON.stringify(stored), newTrade]);
        saved.push({ id: Number(r.insertId), area_id: data.area_id, trade_id: newTrade, ...stored });
      }
      if (roof.asked) roofItemId = saved[saved.length - 1].id;
    }
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${saved.length} line${saved.length === 1 ? '' : 's'} saved`);
    return { id: row.id, items: saved, notes: [...new Set(notes)], roof_waste_asked: roofAsked, roof_waste_applied: roofApplied, roof_waste_item_id: roofItemId, ...out };
  });
}

async function tradeIdFromName(db, scope, name) {
  const n = String(name || '').trim();
  if (!n) return null;
  const tr = await db.get('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, n]);
  return tr ? Number(tr.id) : null;
}

// Copy one priced catalog row onto a new line. The copy is the line's own numbers: a later catalog edit does not change it.
// An empty catalog part stays null. Quantity is not taken from a surface here.
export async function dropBatch(scope, input = {}) {
  const ids = await batches.batchCatalogIds(scope, idOf(input.batch_id, 'Batch'));
  if (!ids.length) fail(404, 'Batch not found');
  const snaps = [];
  for (const catalogId of ids) {
    const item = await catalog.readCatalogItem(scope, catalogId);
    if (!item || !Number(item.active)) fail(404, 'A catalog item in this batch was not found');
    const priced = pricedRows(item).find((r) => r.price_id == null);
    if (!priced) fail(404, 'A catalog item in this batch has no price row');
    snaps.push(snapshotFromPriced(priced));
  }
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const area = await areaOnEstimate(db, scope, row.id, input.area_id);
    const areaId = area ? area.id : null;
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    if (Number(n.n) + snaps.length > MAX_ITEMS) fail(409, `An estimate holds at most ${MAX_ITEMS} lines.`);
    const made = [];
    let sort = Number(n.n);
    for (const snap of snaps) {
      const prepared = prepareLineSave(null, snap, row.layout);
      const data = prepared.item;
      const stored = { ...data };
      delete stored.area_id;
      // Same trade link as a single catalog pick: the line points at the trade by id when the name matches.
      const tradeId = await tradeIdFromName(db, scope, data.trade);
      const ins = await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, trade_id) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, areaId, data.catalog_id, data.kind || 'item', sort, JSON.stringify(stored), tradeId]);
      made.push({ id: Number(ins.insertId), area_id: areaId, catalog_id: data.catalog_id, description: data.description, quantity: data.quantity, trade_id: tradeId });
      sort += 1;
    }
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: batch dropped (${made.length} lines)`);
    return { id: row.id, batch_id: Number(input.batch_id), area_id: areaId, items: made, ...out };
  });
}

export async function dropAssembly(scope, input = {}) {
  let rawAnswers = input.answers;
  if (typeof rawAnswers === 'string' && rawAnswers.trim()) {
    try { rawAnswers = JSON.parse(rawAnswers); } catch { fail(400, 'Answers must be JSON like {"12": "30"}'); }
  }
  const answers = { ...(rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers) ? rawAnswers : {}) };
  for (const [k, v] of Object.entries(input)) {
    const m = /^answer_(\d+)$/.exec(k);
    if (m) answers[m[1]] = v;
  }
  const snaps = await assemblies.assemblyLines(scope, input.assembly_id, answers);
  if (!snaps) fail(404, 'Assembly not found');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const area = await areaOnEstimate(db, scope, row.id, input.area_id);
    const areaId = area ? area.id : null;
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    if (Number(n.n) + snaps.length > MAX_ITEMS) fail(409, `An estimate holds at most ${MAX_ITEMS} lines.`);
    const made = [];
    let sort = Number(n.n);
    for (const snap of snaps) {
      const prepared = prepareLineSave(null, snap, row.layout);
      const data = prepared.item;
      const stored = { ...data };
      delete stored.area_id;
      const ins = await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, areaId, null, 'item', sort, JSON.stringify(stored)]);
      made.push({ id: Number(ins.insertId), area_id: areaId, description: data.description, quantity: data.quantity, unit_materials_cents: data.unit_materials_cents });
      sort += 1;
    }
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: assembly dropped (${made.length} lines)`);
    return { id: row.id, area_id: areaId, items: made, ...out };
  });
}

export async function itemFromCatalog(scope, input = {}) {
  const item = await catalog.readCatalogItem(scope, input.catalog_id);
  if (!item || !Number(item.active)) fail(404, 'Catalog item not found');
  const priceId = input.price_id === undefined || input.price_id === '' || input.price_id === null ? null : idOf(input.price_id, 'Price');
  const priced = pricedRows(item).find((r) => (priceId ? r.price_id === priceId : r.price_id == null));
  if (!priced) fail(404, 'Price row not found');
  const snap = snapshotFromPriced(priced);
  if (input.area_id) snap.area_id = input.area_id;
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    if (Number(n.n) + 1 > MAX_ITEMS) fail(409, `An estimate holds at most ${MAX_ITEMS} lines.`);
    const area = await areaOnEstimate(db, scope, row.id, snap.area_id);
    const prepared = prepareLineSave(null, snap, row.layout);
    const data = prepared.item;
    data.area_id = area ? area.id : null;
    const stored = { ...data };
    delete stored.area_id;
    const tradeId = await tradeIdFromName(db, scope, data.trade);
    const sort = Number(n.n);
    const r = await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, trade_id) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, data.area_id, data.catalog_id, data.kind, sort, JSON.stringify(stored), tradeId]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: line from catalog item #${data.catalog_id}`);
    return { id: row.id, items: [{ id: Number(r.insertId), area_id: data.area_id, trade_id: tradeId, ...stored }], ...out };
  });
}

// Swap the catalog item or grade on one line. Quantity, area and coverage stay. A locked price part stays as it is.
// The new prices are a snapshot, the same as a fresh pick. There is no list of related items.
export async function replaceItemWith(scope, input = {}) {
  const item = await catalog.readCatalogItem(scope, input.catalog_id);
  if (!item || !Number(item.active)) fail(404, 'Catalog item not found');
  const priceId = input.price_id === undefined || input.price_id === '' || input.price_id === null ? null : idOf(input.price_id, 'Price');
  const priced = pricedRows(item).find((r) => (priceId ? r.price_id === priceId : r.price_id == null));
  if (!priced) fail(404, 'Price row not found');
  const snap = snapshotFromPriced(priced);
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const cur = await db.get('SELECT id, area_id, data, trade_id FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(input.item_id, 'Item'), row.id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Item not found');
    const prev = normalizeItem(jsonOf(cur.data, {}), row.layout);
    if (prev.kind !== 'item') fail(400, 'Replace with applies to a priced line.');
    const next = {
      ...prev,
      description: snap.description,
      action: snap.action,
      grade: snap.grade,
      category: snap.category,
      unit: snap.unit,
      waste_pct: snap.waste_pct,
      labor_hours_per_unit: snap.labor_hours_per_unit,
      trade: snap.trade,
      min_charge_group: snap.min_charge_group,
      note: snap.note,
      catalog_id: snap.catalog_id,
      catalog_price_id: snap.catalog_price_id,
      quantity: prev.quantity,
      quantity_source: prev.quantity_source,
      quantity_multiplier: prev.quantity_multiplier,
      coverage_key: prev.coverage_key,
      include_subtractions: prev.include_subtractions,
      price_lock: prev.price_lock,
    };
    // The minimum charge and debris come from the new row, as on a fresh pick: an empty one clears the old item's value.
    next.min_charge_cents = snap.min_charge_cents ?? 0;
    next.debris_qty = snap.debris_qty ?? null;
    next.debris_unit = '';
    if (snap.apply_op !== undefined) next.apply_op = snap.apply_op;
    for (const k of PRICE_PARTS) {
      const unitKey = `unit_${k}_cents`;
      const origKey = `orig_unit_${k}_cents`;
      if (prev.price_lock?.[k]) {
        next[unitKey] = prev[unitKey];
        next[origKey] = prev[origKey];
      } else {
        next[unitKey] = snap[unitKey];
        next[origKey] = snap[origKey];
      }
    }
    // No previous line for the stamp: a new empty original must not keep the old original. Locked parts already carry their old original.
    const prepared = prepareLineSave(null, next, row.layout);
    const data = prepared.item;
    const stored = { ...data };
    delete stored.area_id;
    const tradeId = await tradeIdFromName(db, scope, data.trade);
    await db.run('UPDATE field_estimate_items SET catalog_id=?, data=?, trade_id=? WHERE id=? AND workspace_id=? AND project_id=?', [data.catalog_id, JSON.stringify(stored), tradeId, cur.id, scope.workspaceId, scope.projectId]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: line #${cur.id} replaced from catalog item #${data.catalog_id}`);
    return { id: row.id, items: [{ id: Number(cur.id), area_id: cur.area_id == null ? null : Number(cur.area_id), trade_id: tradeId, ...stored }], kept: { quantity: prev.quantity, area_id: cur.area_id == null ? null : Number(cur.area_id), coverage_key: prev.coverage_key }, ...out };
  });
}

const idListOf = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean))];

function noteForDrop(snap, area, surface, input) {
  const typed = input.note == null ? '' : String(input.note).trim();
  if (typed) return typed.slice(0, 1000);
  const auto = input.auto_note === true || input.auto_note === 1 || input.auto_note === '1';
  if (!auto) return snap.note || '';
  const where = `${area.name || 'Area'} ${surface}`.trim();
  return `${snap.note ? `${snap.note} ` : ''}Applied to ${where}.`.slice(0, 1000);
}

// Drop or confirm: one line per area, quantity from that area's stored surface, or from the box the person typed.
// Nothing is written until this function runs. A blank quantity stays empty.
export async function applyEstimateMode(scope, input = {}) {
  const item = await catalog.readCatalogItem(scope, input.catalog_id);
  if (!item || !Number(item.active)) fail(404, 'Catalog item not found');
  const priceId = input.price_id === undefined || input.price_id === '' || input.price_id === null ? null : idOf(input.price_id, 'Price');
  const priced = pricedRows(item).find((r) => (priceId ? r.price_id === priceId : r.price_id == null));
  if (!priced) fail(404, 'Price row not found');
  const surface = String(input.surface || '').trim();
  const scoped = isPlanApply(input);
  const snap = snapshotFromPriced(priced);
  snap.quantity_source = 'typed';
  const primary = String(input.area_id || '').trim();
  const extras = idListOf(input.area_ids).filter((id) => id !== primary);
  const areaIds = [primary, ...extras].filter(Boolean);
  if (!areaIds.length) fail(400, 'Pick a room, wall, ceiling, floor, corner or block');
  if (scoped && (!primary || !input.apply_shape_id || (extras.length && surface === 'block'))) fail(400, 'Pick one saved target on this drawing.');
  if (areaIds.length > 50) fail(400, 'At most 50 rooms at once');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    let plan = null;
    let plans = [];
    if (scoped) {
      const planId = idOf(input.apply_plan_id, 'Plan');
      const kind = sketchKindOf(input.apply_plan_kind);
      const revision = idOf(input.apply_plan_revision, 'Plan revision');
      plans = await applyPlans(db, scope, row.id);
      plan = plans.find((p) => p.id === planId && p.kind === kind);
      if (!plan) fail(404, 'Plan not found');
      if (plan.revision !== revision) fail(409, 'This drawing changed. Reload before applying the item.');
    }
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    if (Number(n.n) + areaIds.length > MAX_ITEMS) fail(409, `An estimate holds at most ${MAX_ITEMS} lines.`);
    let tradeId = null;
    if (snap.trade) {
      const tr = await db.get('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, snap.trade]);
      if (tr) tradeId = Number(tr.id);
    }
    const saved = [];
    let sort = Number(n.n);
    for (const [index, areaId] of areaIds.entries()) {
      const areaRow = await db.get('SELECT * FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(areaId, 'Area'), row.id, scope.workspaceId, scope.projectId]);
      if (!areaRow) fail(404, 'Area not found');
      const area = { ...areaRow, id: Number(areaRow.id), geometry: jsonOf(areaRow.geometry, {}), quantities: jsonOf(areaRow.quantities, {}) };
      let chosen;
      if (plan) {
        const areaTargets = sketchApplyTargets(plan, plans, [area]);
        const target = index === 0
          ? findSketchApplyTarget(areaTargets, { ...input, area_id: area.id, surface })
          : areaTargets.find((t) => t.area_id === area.id && t.surface === surface);
        if (!target) fail(400, 'That target is not available on this saved drawing. Choose it again.');
        const modeInput = index === 0 ? input : { apply_quantity_mode: input.apply_quantity_mode === 'blank' ? 'blank' : 'saved' };
        chosen = planApplyQuantity(modeInput, target, knownEstimateUnit(priced));
      } else {
        const found = quantityFromArea(area, surface, input.block_index);
        if (!found.ok) fail(400, found.error);
        // The typed box is for the first room. Each other room uses its own stored quantity.
        chosen = index === 0 ? confirmedQuantity(input.quantity, found.quantity) : found.quantity;
      }
      if (chosen && typeof chosen === 'object' && chosen.error) fail(400, chosen.error);
      const line = { ...snap, quantity: chosen, note: noteForDrop(snap, area, surface, index === 0 ? input : { auto_note: input.auto_note }) };
      const prepared = prepareLineSave(null, line, row.layout);
      const data = prepared.item;
      const stored = { ...data };
      delete stored.area_id;
      const r = await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, trade_id) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, area.id, data.catalog_id, 'item', sort++, JSON.stringify(stored), tradeId]);
      saved.push({ id: Number(r.insertId), area_id: area.id, quantity: data.quantity, catalog_id: data.catalog_id, unit_materials_cents: data.unit_materials_cents, unit_labor_cents: data.unit_labor_cents, unit_equipment_cents: data.unit_equipment_cents, unit_market_cents: data.unit_market_cents, description: data.description, note: data.note });
    }
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${saved.length} line${saved.length === 1 ? '' : 's'} from the drawing`);
    return { id: row.id, items: saved, surface, ...out, ...(plan ? { apply_plan: { id: plan.id, kind: plan.kind } } : {}) };
  });
}

// Fast 1-row scope entry: matches catalog item_code or name in this project, or creates an unpriced free-text line.
// Accepts numeric quantities, named area quantity sources, or dimension-variable algebraic formulas (WC, W+C, EAVE+RAKE).
export async function quickAddLine(scope, input = {}) {
  const qItem = String(input.q_item ?? input.item ?? '').trim();
  if (!qItem) fail(400, 'Type a catalog code or item description.');
  const row = await readRow(scope, input.id);
  const jobRow = await one('SELECT location_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [row.job_id, scope.workspaceId, scope.projectId]);
  const list = await catalog.listCatalog(scope, { active: '1', office: jobRow?.location_id ?? null });
  const low = qItem.toLowerCase();
  const catMatch = list.find((c) => String(c.item_code || '').trim().toLowerCase() === low)
    || list.find((c) => String(c.name || '').trim().toLowerCase() === low)
    || null;
  let snap;
  if (catMatch) {
    const full = await catalog.readCatalogItem(scope, catMatch.id);
    const priced = pricedRows(full).find((r) => r.price_id == null) || full;
    snap = snapshotFromPriced(priced);
  } else {
    snap = {
      kind: 'item',
      description: qItem.slice(0, 300),
      action: 'remove_replace',
      unit: 'EA',
      quantity_source: 'typed',
      quantity: null,
      unit_materials_cents: null,
      unit_labor_cents: null,
      unit_equipment_cents: null,
      unit_market_cents: null,
    };
  }
  if (snap.trade) {
    const trRow = await one('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, snap.trade]);
    if (trRow) snap.trade_id = Number(trRow.id);
  }
  const rawAct = input.q_action ?? input.line_action;
  if (rawAct !== undefined && rawAct !== null && String(rawAct).trim() !== '') {
    snap.action = normalizeActionCode(rawAct, snap.action || 'replace');
  }
  const rawUnit = String(input.q_unit ?? input.unit ?? '').trim().toUpperCase();
  if (rawUnit) {
    if (!UNITS.includes(rawUnit)) fail(400, `Unit must be one of ${UNITS.join(', ')}`);
    snap.unit = rawUnit;
  }
  const expr = String(input.q_qty_expr ?? input.qty_expr ?? '').trim();
  if (expr) {
    const cleanNum = expr.replace(/,/g, '');
    if (/^[+-]?\d+(?:\.\d+)?$/.test(cleanNum)) {
      const n = Number(cleanNum);
      if (!Number.isFinite(n) || n < 0) fail(400, 'Quantity must be zero or positive.');
      snap.quantity_source = 'typed';
      snap.quantity = n;
      snap.quantity_formula = '';
    } else {
      const srcMatch = QUANTITY_SOURCES.find((s) => s !== 'typed' && s !== 'formula' && s.toLowerCase() === expr.toLowerCase());
      if (srcMatch) {
        snap.quantity_source = srcMatch;
        snap.quantity = null;
        snap.quantity_formula = '';
      } else {
        const fchk = validateQuantityFormula(expr);
        if (!fchk.ok) fail(400, fchk.error || 'Invalid quantity formula.');
        snap.quantity_source = 'formula';
        snap.quantity = null;
        snap.quantity_formula = expr;
      }
    }
  }
  const rawPrice = input.q_unit_price ?? input.unit_price;
  if (rawPrice !== undefined && rawPrice !== null && String(rawPrice).trim() !== '') {
    const dollars = Number(String(rawPrice).trim().replace(/^\$/, '').replace(/,/g, ''));
    if (!Number.isFinite(dollars) || dollars < 0) fail(400, 'Unit price must be a non-negative dollar amount.');
    const cents = Math.round(dollars * 100);
    snap.unit_materials_cents = null;
    snap.unit_labor_cents = cents;
    snap.unit_equipment_cents = null;
    snap.unit_market_cents = null;
  }
  const rawArea = input.q_area_id ?? input.area_id;
  if (rawArea !== undefined && rawArea !== null && String(rawArea).trim() !== '') {
    snap.area_id = idOf(rawArea, 'Area');
  }
  const res = await saveItems(scope, { id: input.id, revision: input.revision, item: snap });
  return { ...res, item: res.items[0] };
}

async function loadModeLine(db, scope, row, itemId) {
  const cur = await db.get('SELECT * FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(itemId, 'Item'), row.id, scope.workspaceId, scope.projectId]);
  if (!cur) fail(404, 'Item not found');
  return cur;
}

// Typed wall height and a note. The quantity is not recalculated. There is no 3D wall in this save.
export async function setItemWallHeight(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const cur = await loadModeLine(db, scope, row, input.item_id);
    const prev = normalizeItem(jsonOf(cur.data, {}), row.layout);
    if (prev.kind !== 'item') fail(400, 'Wall height goes on a priced line.');
    const raw = input.wall_height_ft;
    let height = null;
    if (!(raw == null || String(raw).trim() === '')) {
      const n = Number(String(raw).trim());
      if (!Number.isFinite(n) || n < 0 || n > 100) fail(400, 'Wall height must be a number of feet, or blank.');
      height = n;
    }
    const next = { ...prev, wall_height_ft: height };
    if (input.note !== undefined && String(input.note).trim() !== '') next.note = String(input.note).trim().slice(0, 1000);
    const prepared = prepareLineSave(prev, next, row.layout);
    const stored = { ...prepared.item };
    delete stored.area_id;
    await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(stored), cur.id, scope.workspaceId, scope.projectId]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: wall height on line #${cur.id}`);
    return { id: row.id, item_id: Number(cur.id), wall_height_ft: stored.wall_height_ft, note: stored.note, quantity: stored.quantity, ...out };
  });
}

// Toolbar edits. Each one changes only what that button names. Quantity changes only for the walls selector, and only to a stored surface quantity.
export async function editEstimateMode(scope, input = {}) {
  const op = String(input.op || '').trim();
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    if (op === 'title' || op === 'text') {
      const description = String(input.text || input.description || '').trim();
      if (!description) fail(400, op === 'title' ? 'Type the title.' : 'Type the text.');
      const n = await db.get('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
      if (Number(n.n) + 1 > MAX_ITEMS) fail(409, `An estimate holds at most ${MAX_ITEMS} lines.`);
      const prepared = prepareLineSave(null, { kind: op, description, note: description }, row.layout);
      const stored = { ...prepared.item };
      delete stored.area_id;
      const r = await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, trade_id) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, null, null, op, Number(n.n), JSON.stringify(stored), null]);
      const out = await recompute(db, scope, row);
      return { id: row.id, items: [{ id: Number(r.insertId), kind: op, description }], ...out };
    }
    const cur = await loadModeLine(db, scope, row, input.item_id);
    const prev = normalizeItem(jsonOf(cur.data, {}), row.layout);
    const next = { ...prev };
    if (op === 'note') {
      next.note = String(input.note ?? '').slice(0, 1000);
    } else if (op === 'op') {
      next.apply_op = input.apply_op === true || input.apply_op === 1 || input.apply_op === '1';
    } else if (op === 'subtractions') {
      next.include_subtractions = input.include_subtractions === true || input.include_subtractions === 1 || input.include_subtractions === '1';
    } else if (op === 'properties') {
      const description = String(input.description || '').trim();
      if (!description) fail(400, 'Type a description.');
      next.description = description.slice(0, 300);
    } else if (op === 'depreciation') {
      next.depreciation = { ...prev.depreciation, type: String(input.dep_type || 'none'), pct: input.dep_pct == null || input.dep_pct === '' ? prev.depreciation.pct : Number(input.dep_pct) };
    } else if (op === 'photo') {
      next.doc_id = await assertPhoto(db, scope, row.job_id, input.doc_id);
    } else if (op === 'walls') {
      if (prev.kind !== 'item') fail(400, 'The walls selector is for a priced line.');
      if (!cur.area_id) fail(400, 'This line is not on a room.');
      const areaRow = await db.get('SELECT * FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [cur.area_id, row.id, scope.workspaceId, scope.projectId]);
      if (!areaRow) fail(404, 'Area not found');
      const found = quantityFromArea({ ...areaRow, geometry: jsonOf(areaRow.geometry, {}), quantities: jsonOf(areaRow.quantities, {}) }, String(input.surface || ''), input.block_index);
      if (!found.ok) fail(400, found.error);
      if (found.quantity == null) fail(400, 'That surface has no quantity yet.');
      next.quantity = found.quantity;
      next.quantity_source = 'typed';
    } else fail(400, 'Unknown estimate mode edit');
    const prepared = prepareLineSave(prev, next, row.layout);
    const stored = { ...prepared.item };
    delete stored.area_id;
    await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(stored), cur.id, scope.workspaceId, scope.projectId]);
    const out = await recompute(db, scope, row);
    return { id: row.id, item_id: Number(cur.id), quantity: stored.quantity, note: stored.note, apply_op: stored.apply_op, include_subtractions: stored.include_subtractions, wall_height_ft: stored.wall_height_ft, description: stored.description, ...out };
  });
}

// One roof face onto one existing priced line. prepareLineSave clears quantity_from_facets when the quantity
// changes, so the mark is put back after that save. A unit that is not the face measure's unit is a 409 and writes nothing.
export async function dropFacet(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const cur = await db.get('SELECT * FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(input.item_id, 'Line'), row.id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Line not found');
    if (cur.kind !== 'item') fail(400, 'A roof face drops onto a priced line.');
    const face = await db.get('SELECT * FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(input.area_id, 'Roof face'), row.id, scope.workspaceId, scope.projectId]);
    if (!face || face.kind !== 'roof') fail(404, 'Roof face not found');
    const lineArea = cur.area_id ? await db.get('SELECT * FROM field_estimate_areas WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [cur.area_id, row.id, scope.workspaceId, scope.projectId]) : null;
    const prev = normalizeItem(jsonOf(cur.data, {}), row.layout);
    const applied = applyFacetDrop(prev, {
      areaId: face.id,
      faceQuantities: jsonOf(face.quantities, {}),
      lineAreaId: cur.area_id,
      lineQuantities: lineArea ? jsonOf(lineArea.quantities, {}) : null,
    });
    if (applied.error) fail(409, applied.error);
    const prepared = prepareLineSave(prev, applied.item, row.layout);
    if (applied.item.quantity_from_facets === true) prepared.item.quantity_from_facets = true;
    const stored = { ...prepared.item };
    delete stored.area_id;
    await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(stored), cur.id, scope.workspaceId, scope.projectId]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: roof face ${face.id} dropped on line ${cur.id}`);
    return { id: row.id, item_id: Number(cur.id), area_id: Number(face.id), quantity: prepared.item.quantity, quantity_changed: applied.quantity_changed, waste_pct: prepared.item.waste_pct, ...out };
  });
}

// The roof waste table on one existing line. The same rules as the line form's Use this button: a typed waste percent
// is copied only when apply is set, and an empty percent does not become 0. Only a priced line (kind item) has one.
export async function saveRoofWaste(scope, input = {}) {
  const roof = parseJson(input.roof_waste, 'Roof waste');
  if (!roof || typeof roof !== 'object' || Array.isArray(roof)) fail(400, 'Send roof_waste');
  const apply = roofApply(input.apply);
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const cur = await db.get('SELECT id, kind, data FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(input.item_id, 'Item'), row.id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Item not found');
    if (cur.kind !== 'item') fail(400, 'Roof waste goes on a priced line, not on a title, text or note line.');
    const prev = jsonOf(cur.data, {});
    const wrapped = applyRoofWaste({ ...normalizeItem(prev, row.layout), roof_waste: roof }, { apply });
    if (wrapped.reason === 'bad_number') fail(400, 'A roof waste number has to be a plain number.');
    if (wrapped.reason === 'out_of_range') fail(400, 'Waste must be from 0 to 1000%.');
    const data = wrapped.item;
    await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(data), cur.id, scope.workspaceId, scope.projectId]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: roof waste saved on line ${cur.id}`);
    return { id: row.id, item_id: Number(cur.id), items: [{ id: Number(cur.id), ...data }], waste_pct: data.waste_pct, roof_waste: data.roof_waste, roof_waste_asked: apply, roof_waste_applied: wrapped.applied, roof_waste_item_id: Number(cur.id), ...out };
  });
}

// The page's first press does not delete. A direct API call (no from_page) still removes the line.
export async function deleteItem(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const cur = await db.get('SELECT id, data FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(input.item_id, 'Item'), row.id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Item not found');
    if (String(input.from_page) === '1' && String(input.page_confirm) !== '1') return { preview: true, id: row.id, item_id: Number(cur.id), message: 'Press again to remove this line. Nothing was removed.' };
    await db.run('DELETE FROM field_estimate_items WHERE id=? AND workspace_id=? AND project_id=?', [cur.id, scope.workspaceId, scope.projectId]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: line removed: ${jsonOf(cur.data, {}).description || ''}`);
    return { id: row.id, item_id: Number(cur.id), deleted: true, ...out };
  });
}

// Set one line's labor unit price from its saved hours times the matching trade rate.
// The browser does not send the cents. A line with no hours, or a trade with no rate, is refused.
// Other fields on the line stay as they were saved.
export async function applyLaborFromHours(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const cur = await db.get('SELECT id, data, trade_id FROM field_estimate_items WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [idOf(input.item_id, 'Item'), row.id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Item not found');
    const raw = jsonOf(cur.data, {});
    const data = normalizeItem(raw, row.layout);
    if (data.kind !== 'item') fail(400, 'Only a priced line has a labor part.');
    if (cur.trade_id == null) fail(400, 'This line has no trade.');
    if (!(Number(data.labor_hours_per_unit) > 0)) fail(400, 'This line has no hours per unit.');
    // The trade is found by its id on the line, in this project only. A rate that is empty or zero offers nothing.
    const trade = await db.get('SELECT id, hourly_rate_cents FROM field_trades WHERE id=? AND workspace_id=? AND project_id=?', [cur.trade_id, scope.workspaceId, scope.projectId]);
    if (!trade || trade.hourly_rate_cents == null || !(Number(trade.hourly_rate_cents) > 0)) fail(400, 'That trade has no rate yet.');
    const suggested = laborFromHours(data.labor_hours_per_unit, trade.hourly_rate_cents);
    if (suggested == null) fail(400, 'That trade has no rate yet.');
    if (!Number.isInteger(suggested) || suggested < 0 || suggested > MAX_LABOR_CENTS) fail(400, 'That labor price is too large to store. Check the hours and the rate.');
    const next = normalizeItem({ ...raw, unit_labor_cents: suggested }, row.layout);
    await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(next), cur.id, scope.workspaceId, scope.projectId]);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: labor price on line #${cur.id} set from hours times the trade rate`);
    return { id: row.id, item_id: Number(cur.id), unit_labor_cents: suggested, ...out };
  });
}

async function writePatched(db, scope, row, cur, mode, patch) {
  const prev = normalizeItem(jsonOf(cur.data, {}), row.layout);
  const { item, skipped } = applyLinePatch(prev, patch, mode);
  const stored = stampOriginals(prev, item);
  await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(stored), cur.id, scope.workspaceId, scope.projectId]);
  return skipped;
}

// Selected lines. The page asks twice (from_page, then apply). The API writes on the first call.
export async function bulkLines(scope, input = {}) {
  const ids = idList(input.line_id ?? input.item_ids);
  const patch = parseJson(input.patch, 'Patch') || {};
  if (!ids.length) fail(400, 'Select at least one line');
  if (!patchHasChange(patch)) fail(400, 'Nothing to change');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const items = await db.all(`SELECT id, data FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [row.id, scope.workspaceId, scope.projectId, ...ids]);
    if (items.length !== ids.length) fail(404, 'Line not found');
    if (pageAsk(input)) return { preview: true, message: `${items.length} line${items.length === 1 ? '' : 's'}. Press Apply to save.`, pending: { kind: 'bulk', ids, patch } };
    let skipped = 0;
    for (const cur of items) skipped += await writePatched(db, scope, row, cur, 'bulk', patch);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${items.length} lines edited together`);
    return { id: row.id, count: items.length, skipped_locks: skipped, ...out };
  });
}

// Find lines on this estimate and set a price or the depreciation. A blank find matches nothing.
export async function replaceLines(scope, input = {}) {
  const criteria = parseJson(input.criteria, 'Criteria') || {};
  const patch = parseJson(input.patch, 'Patch') || {};
  const active = ['description', 'category', 'trade', 'action', 'grade', 'note', 'coverage_key'].some((k) => criteria[k]) || criteria.provisional === true || criteria.provisional === false || criteria.apply_op === true || criteria.apply_op === false || criteria.tax != null;
  if (!active) fail(400, 'Say what to find');
  const pricePatch = {};
  for (const k of ['materials', 'labor', 'equipment', 'market']) if (patch[`unit_${k}_cents`] != null && patch[`unit_${k}_cents`] !== '') pricePatch[`unit_${k}_cents`] = patch[`unit_${k}_cents`];
  if (patch.depreciation) pricePatch.depreciation = patch.depreciation;
  if (!patchHasChange(pricePatch)) fail(400, 'Type a price or a depreciation to put in their place');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const all = await db.all('SELECT id, data FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [row.id, scope.workspaceId, scope.projectId]);
    const hits = all.filter((cur) => lineMatches(normalizeItem(jsonOf(cur.data, {}), row.layout), criteria));
    if (!hits.length) return { preview: true, id: row.id, count: 0, message: 'No lines match.' };
    if (pageAsk(input)) return { preview: true, message: `${hits.length === 1 ? '1 line matches' : `${hits.length} lines match`}. Press Apply to save.`, pending: { kind: 'replace', ids: hits.map((h) => Number(h.id)), criteria, patch: pricePatch } };
    let skipped = 0;
    for (const cur of hits) skipped += await writePatched(db, scope, row, cur, 'replace', pricePatch);
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: replace on ${hits.length} lines`);
    return { id: row.id, count: hits.length, skipped_locks: skipped, ...out };
  });
}

// Copy lines from another estimate on the same job. They land with no area unless area_id is sent. A line whose
// quantity comes from an area is stored as typed, with that area's computed quantity, when it lands on a different
// area. Paid-when-incurred links are rewritten when the other line is in the same copy, and cleared when it is not.
export async function importLines(scope, input = {}) {
  const fromId = idOf(input.from_id, 'Estimate');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    if (Number(fromId) === Number(row.id)) fail(400, 'Choose a different estimate');
    const src = await db.get('SELECT id FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL', [fromId, scope.workspaceId, scope.projectId, row.job_id]);
    if (!src) fail(404, 'That estimate is not on this job');
    const want = input.item_ids != null && input.item_ids !== '' ? new Set(idList(input.item_ids)) : null;
    let items = await db.all('SELECT i.id, i.area_id, i.data, i.catalog_id, i.sort_order, i.trade_id, a.quantities AS area_quantities FROM field_estimate_items i LEFT JOIN field_estimate_areas a ON a.id=i.area_id AND a.estimate_id=i.estimate_id AND a.workspace_id=i.workspace_id AND a.project_id=i.project_id WHERE i.estimate_id=? AND i.workspace_id=? AND i.project_id=? ORDER BY i.sort_order, i.id', [fromId, scope.workspaceId, scope.projectId]);
    if (want) items = items.filter((i) => want.has(Number(i.id)));
    if (!items.length) fail(400, 'No lines to copy');
    const area = await areaOnEstimate(db, scope, row.id, input.area_id);
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    if (Number(n.n) + items.length > MAX_ITEMS) fail(409, `An estimate holds at most ${MAX_ITEMS} lines.`);
    const made = [];
    for (const cur of items) {
      const prev = normalizeItem(jsonOf(cur.data, {}), row.layout);
      let catalogId = null;
      if (prev.catalog_id) { const c = await db.get('SELECT id FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [prev.catalog_id, scope.workspaceId, scope.projectId]); catalogId = c ? Number(c.id) : null; }
      const copied = lineForCopy(prev, jsonOf(cur.area_quantities, {}), { sourceAreaId: cur.area_id, targetAreaId: area ? area.id : null });
      const data = stampOriginals(null, { ...copied, catalog_id: catalogId, pwi_item_id: null, paid_when_incurred: false });
      // Same project only: the trade is kept when this project still has it, else the copy has no trade.
      const srcTrade = cur.trade_id == null ? null : ((await db.get('SELECT id FROM field_trades WHERE id=? AND workspace_id=? AND project_id=?', [cur.trade_id, scope.workspaceId, scope.projectId])) ? Number(cur.trade_id) : null);
      const r = await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, trade_id) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, area ? area.id : null, catalogId, data.kind, data.sort_order, JSON.stringify(data), srcTrade]);
      made.push({ oldId: Number(cur.id), newId: Number(r.insertId), data, oldPwi: prev.pwi_item_id, relation: prev.pwi_relation, flag: prev.paid_when_incurred });
    }
    const byOld = new Map(made.map((m) => [m.oldId, m.newId]));
    for (const m of made) {
      if (!m.flag || !m.oldPwi || !byOld.has(Number(m.oldPwi))) continue;
      const data = { ...m.data, paid_when_incurred: true, pwi_relation: m.relation, pwi_item_id: byOld.get(Number(m.oldPwi)) };
      await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(data), m.newId, scope.workspaceId, scope.projectId]);
    }
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: ${made.length} lines copied from estimate #${fromId}`);
    return { id: row.id, count: made.length, from_id: Number(fromId), item_ids: made.map((m) => m.newId), ...out };
  });
}

export async function jobPhotos(scope, jobId) {
  // No documents.view, no photo list. Owner-only photos are listed for the admin permission only.
  if (!(await team.can(scope, 'documents.view'))) return [];
  const ownerOk = await team.can(scope, 'admin');
  return q(`SELECT id, name FROM field_documents WHERE workspace_id=? AND project_id=? AND job_id=? AND archived_at IS NULL AND mime LIKE 'image/%' ${ownerOk ? '' : "AND access <> 'owner'"} ORDER BY name, id LIMIT 100`, [scope.workspaceId, scope.projectId, jobId]);
}

// ---------- reads ----------
export async function readEstimate(scope, id, { recapBy = 'area' } = {}) {
  const row = await readRow(scope, id);
  const job = await one('SELECT j.id, j.job_code, j.address, j.location_id, c.name AS customer_name, j.status FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id WHERE j.id=? AND j.workspace_id=? AND j.project_id=?', [row.job_id, scope.workspaceId, scope.projectId]);
  const insurance = await one('SELECT carrier, policy_number, claim_number, date_of_loss, loss_type, deductible_cents FROM field_job_insurance WHERE job_id=? AND workspace_id=? AND project_id=?', [row.job_id, scope.workspaceId, scope.projectId]);
  const reader = { all: q, get: one };
  const { areas, items } = await loadParts(reader, scope, row.id);
  const { result, violations, entries } = compute(row, areas, items);
  const areasById = new Map(areas.map((a) => [a.id, a]));
  // Every stored line in order: priced lines carry the math's figures; title, text and note lines carry zeros (the math
  // prices kind item only) so the Estimate page shows them where they sit.
  const priced = new Map(result.lines.map((l) => [l.item_id, l]));
  const ZERO = { quantity: 0, unit_price_cents: 0, materials_cents: 0, labor_cents: 0, equipment_cents: 0, market_cents: 0, total_cents: 0, hours: 0, op_cents: 0, tax_cents: 0, depreciation_pct: 0, depreciation_cents: 0, acv_cents: 0, rcv_cents: 0 };
  const lines = entries.map((e) => {
    const l = priced.get(e.item_id);
    const head = { id: e.item_id, area_id: e.area_id, area: areasById.get(e.area_id)?.name || '', trade_id: e.trade_id ?? null };
    return l ? { ...head, ...l.item, ...l.totals, op_cents: l.op_cents, tax_cents: l.tax_cents, depreciation_pct: l.depreciation_pct, depreciation_cents: l.depreciation_cents, acv_cents: l.acv_cents, rcv_cents: l.rcv_cents } : { ...head, ...e.item, ...ZERO };
  });
  const by = RECAP_VIEWS.includes(recapBy) ? recapBy : 'area';
  return {
    estimate: { id: row.id, job_id: row.job_id, name: row.name, kind: row.kind, status: row.status, revision: row.revision, layout: row.layout, parent_estimate_id: row.parent_estimate_id, root_estimate_id: row.root_estimate_id, audit_rules: row.audit_rules, created_at: row.created_at, updated_at: row.updated_at, locked_at: row.locked_at },
    job, insurance: insurance || null,
    areas: areas.map((a) => ({ id: a.id, parent_id: a.parent_id, kind: a.kind, name: a.name, measure_id: a.measure_id, geometry: a.geometry, quantities: a.quantities, sort_order: a.sort_order, item_count: items.filter((i) => i.area_id === a.id).length })),
    items: lines, adjustments: result.adjustments, totals: result.totals,
    recap: { by, rows: recap(result, by, areasById) },
    recaps: Object.fromEntries(RECAP_VIEWS.map((v) => [v, recap(result, v, areasById)])), // every view at once: the Recap tab shows them together
    audit: violations,
    summary: summaryOf(result),
  };
}
// The vendor's Summary tab: materials and labor hours rolled up over the estimate.
function summaryOf(result) {
  const materials = new Map(); const labor = new Map();
  for (const l of result.lines) {
    if (l.item.kind !== 'item') continue;
    for (const c of l.item.components.materials) { const k = c.description || l.item.description; const m = materials.get(k) || { description: k, quantity: 0, total_cents: 0 }; m.quantity += l.totals.quantity; m.total_cents += l.totals.materials_cents; materials.set(k, m); }
    if (!l.item.components.materials.length && l.totals.materials_cents) { const k = l.item.description; const m = materials.get(k) || { description: k, quantity: 0, total_cents: 0 }; m.quantity += l.totals.quantity; m.total_cents += l.totals.materials_cents; materials.set(k, m); }
    const t = l.item.trade || 'General'; const lb = labor.get(t) || { trade: t, hours: 0, total_cents: 0 }; lb.hours += l.totals.hours; lb.total_cents += l.totals.labor_cents; labor.set(t, lb);
  }
  return { materials: [...materials.values()], labor: [...labor.values()] };
}

// A revision is a new draft copied from a locked estimate. The locked one stays as it is. Each line remembers copied_from
// so a later read can tell a copy from a line added on the revision. Areas and both plan drawings are copied with it.
export async function createRevision(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    if (row.status !== 'locked') fail(409, 'Lock the estimate before you make a revision.');
    if (row.revision !== Number(input.revision)) fail(409, 'This estimate changed. Reload before saving.');
    const job = await ownedJob(db, scope, row.job_id);
    if (job.archived_at) fail(409, 'This job is archived.');
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimates WHERE job_id=? AND workspace_id=? AND deleted_at IS NULL', [job.id, scope.workspaceId]);
    if (Number(n.n) >= 50) fail(409, 'This job already has 50 estimates.');
    const rootId = row.root_estimate_id || row.id;
    const made = await db.run('INSERT INTO field_estimates (workspace_id, project_id, job_id, name, kind, status, revision, layout, totals, audit, audit_rules, parent_estimate_id, root_estimate_id, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, row.name, row.kind, 'draft', 1, JSON.stringify(row.layout), JSON.stringify(row.totals), '[]', JSON.stringify(row.audit_rules), row.id, rootId, scope.userId]);
    const id = Number(made.insertId);
    const child = { ...row, id, status: 'draft', revision: 1, parent_estimate_id: row.id, root_estimate_id: rootId };
    const areas = (await db.all('SELECT * FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [row.id, scope.workspaceId, scope.projectId])).map(hydrateArea);
    const ordered = [...areas.filter((a) => a.parent_id == null), ...areas.filter((a) => a.parent_id != null)];
    const areaMap = new Map();
    for (const a of ordered) {
      const parentId = a.parent_id == null ? null : (areaMap.get(Number(a.parent_id)) ?? null);
      const ins = await db.run('INSERT INTO field_estimate_areas (workspace_id, project_id, estimate_id, parent_id, kind, name, measure_id, geometry, quantities, sort_order) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, id, parentId, a.kind, a.name, a.measure_id, JSON.stringify(a.geometry), JSON.stringify(a.quantities), a.sort_order]);
      areaMap.set(Number(a.id), Number(ins.insertId));
    }
    const items = (await db.all('SELECT * FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [row.id, scope.workspaceId, scope.projectId])).map(hydrateItem);
    await checkFieldLines(db, scope, row.job_id, items);
    const copiedItems = [];
    for (const it of items) {
      const oldPwi = it.data && it.data.pwi_item_id ? Number(it.data.pwi_item_id) : null;
      const data = normalizeItem({ ...it.data, copied_from: it.id, pwi_item_id: null }, row.layout);
      delete data.pwi_item_id;
      const areaId = it.area_id == null ? null : (areaMap.get(Number(it.area_id)) ?? null);
      const ins = await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, totals, trade_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, id, areaId, it.catalog_id, data.kind, it.sort_order, JSON.stringify(data), it.totals ? JSON.stringify(it.totals) : null, it.trade_id ?? null]);
      copiedItems.push({ oldId: Number(it.id), newId: Number(ins.insertId), oldPwi, relation: it.data?.pwi_relation || '', flag: !!it.data?.paid_when_incurred });
    }
    const itemMap = new Map(copiedItems.map((c) => [c.oldId, c.newId]));
    for (const c of copiedItems) {
      const next = c.oldPwi != null ? itemMap.get(c.oldPwi) : null;
      if (!next) continue; // a pointer at a line that was not copied would still name the parent's line
      const cur = jsonOf((await db.get('SELECT data FROM field_estimate_items WHERE id=? AND workspace_id=?', [c.newId, scope.workspaceId])).data, {});
      cur.pwi_item_id = next;
      if (c.relation) cur.pwi_relation = c.relation;
      if (c.flag) cur.paid_when_incurred = true;
      await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(cur), c.newId, scope.workspaceId, scope.projectId]);
    }
    const sketchCols = new Set((await db.all('SHOW COLUMNS FROM field_estimate_sketches')).map((c) => c.Field));
    const sketches = await db.all('SELECT * FROM field_estimate_sketches WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY id', [row.id, scope.workspaceId, scope.projectId]);
    const planMap = new Map();
    const copiedPlans = [];
    const walkAreas = (o) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walkAreas); return; }
      if (o.area_id != null && areaMap.has(Number(o.area_id))) o.area_id = areaMap.get(Number(o.area_id));
      for (const v of Object.values(o)) if (v && typeof v === 'object') walkAreas(v);
    };
    for (const sk of sketches) {
      const data = jsonOf(sk.data, {});
      walkAreas(data);
      const ins = sketchCols.has('name')
        ? await db.run('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, name, data, revision) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, id, sk.kind, sk.name || '', JSON.stringify(data), 1])
        : await db.run('INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, data, revision) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, id, sk.kind, JSON.stringify(data), 1]);
      planMap.set(Number(sk.id), Number(ins.insertId));
      copiedPlans.push({ newId: Number(ins.insertId), data });
    }
    for (const p of copiedPlans) {
      let dirty = false;
      const walkPlans = (o) => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) { o.forEach(walkPlans); return; }
        if (o.plan_id != null && planMap.has(Number(o.plan_id))) {
          const next = planMap.get(Number(o.plan_id));
          if (Number(o.plan_id) !== next) { o.plan_id = next; dirty = true; }
        }
        for (const v of Object.values(o)) if (v && typeof v === 'object') walkPlans(v);
      };
      walkPlans(p.data);
      if (dirty) await db.run('UPDATE field_estimate_sketches SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(p.data), p.newId, scope.workspaceId, scope.projectId]);
    }
    const out = await recompute(db, scope, child);
    await writeLog(db, scope, job.id, 'estimate', `Estimate #${id} started as a revision of locked estimate #${row.id}`);
    return { id, parent_id: row.id, root_id: rootId, job_id: job.id, name: row.name, status: 'draft', ...out };
  });
}

function treeRows(scope, row) {
  const root = row.root_estimate_id || row.id;
  return q('SELECT id, name, status, parent_estimate_id, root_estimate_id, totals, revision, job_id FROM field_estimates WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL AND (id=? OR root_estimate_id=?) ORDER BY id',
    [scope.workspaceId, scope.projectId, row.job_id, root, root]);
}

export async function revisionBundle(scope, id, mode = 'separate') {
  const row = await readRow(scope, id);
  const viewName = REVISION_VIEWS.includes(mode) ? mode : 'separate';
  const nodes = (await treeRows(scope, row)).map((n) => ({ ...hydrate(n), parent_id: n.parent_estimate_id == null ? null : Number(n.parent_estimate_id) }));
  const view = revisionView(nodes.map((n) => ({ id: n.id, parent_id: n.parent_id, name: n.name, status: n.status, totals: n.totals })), viewName);
  return { root_id: row.root_estimate_id || row.id, current_id: row.id, ...view };
}

export async function claimTotalsForJob(scope, input = {}) {
  const jobId = idOf(input.job_id, 'Job');
  await ownedJob({ get: one, all: q }, scope, jobId);
  const rows = await listEstimates(scope, { job_id: jobId });
  const ids = Array.isArray(input.ids) ? input.ids : null;
  return {
    job_id: jobId,
    ...claimTotals(rows.map((r) => ({ id: r.id, name: r.name, status: r.status, parent_id: r.parent_estimate_id, totals: r.totals })), {
      ids, deductible_mode: input.deductible_mode, manual: input.manual,
      hide_components: !!input.hide_components, hide_zero: !!input.hide_zero, include_tax_op: !!input.include_tax_op,
      hide_separate_taxes: !!input.hide_separate_taxes, hide_coverage: !!input.hide_coverage,
    }),
  };
}

export async function saveAuditRules(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const rules = normalizeAuditRules(input.audit_rules === undefined ? row.audit_rules : input.audit_rules);
    if (input.keep_acks) rules.acked = row.audit_rules.acked;
    await db.run('UPDATE field_estimates SET audit_rules=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(rules), row.id, scope.workspaceId, scope.projectId]);
    row.audit_rules = rules;
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: audit rules saved`);
    return { id: row.id, audit_rules: rules, ...out };
  });
}

export async function previewAuditCorrect(scope, input = {}) {
  const row = await readRow(scope, input.id);
  if (row.status === 'locked') fail(409, 'This estimate is locked and read-only. Unlock it to change it.');
  const reader = { all: q, get: one };
  const { areas, items } = await loadParts(reader, scope, row.id);
  const { entries } = compute(row, areas, items);
  return { id: row.id, revision: row.revision, corrections: auditCorrections(entries, row.audit_rules) };
}

export async function applyAuditCorrect(scope, input = {}) {
  if (String(input.apply) !== '1') fail(400, 'Preview the corrections before applying them.');
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const { areas, items } = await loadParts(db, scope, row.id);
    const { entries } = compute(row, areas, items);
    const corrections = auditCorrections(entries, row.audit_rules);
    const byId = new Map(items.map((it) => [it.id, it]));
    for (const c of corrections) {
      const cur = byId.get(Number(c.item_id));
      if (!cur) continue;
      const data = normalizeItem({ ...cur.data, waste_pct: c.waste_pct }, row.layout);
      await db.run('UPDATE field_estimate_items SET data=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(data), cur.id, scope.workspaceId, scope.projectId]);
    }
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: waste set to the typed rule on ${corrections.length} line${corrections.length === 1 ? '' : 's'}`);
    return { id: row.id, changed: corrections.length, corrections, ...out };
  });
}

export async function compareEstimates(scope, id, baseId) {
  const targetDoc = await readEstimate(scope, id);
  const baseDoc = await readEstimate(scope, baseId);
  if (Number(baseDoc.estimate.job_id) !== Number(targetDoc.estimate.job_id)) {
    fail(400, 'Both estimates must belong to the same job.');
  }
  if (Number(baseDoc.estimate.id) === Number(targetDoc.estimate.id)) {
    fail(400, 'Choose a different estimate to compare.');
  }
  return compareEstimateDocs(baseDoc, targetDoc);
}

function inferAreaKind(name = '') {
  const s = String(name || '').toLowerCase();
  if (/\b(roof|slope|facet|shingle|gable|hip|dormer)\b/.test(s)) return 'roof';
  if (/\b(exterior|elevation|siding|fascia|soffit|gutter|deck|fence)\b/.test(s)) return 'exterior';
  if (/\b(general|debris|dumpster|permit|temporary|overhead)\b/.test(s)) return 'general';
  return 'room';
}

export async function importScopeCsv(scope, input = {}) {
  const rawCsv = String(input.csv_text ?? input.csv ?? '');
  const parsed = parseCarrierScopeCsv(rawCsv);
  const checkRow = await readRow(scope, input.id);
  if (checkRow.status === 'locked') fail(409, 'This estimate is locked and read-only. Unlock it to change it.');
  const doApply = String(input.apply) === '1' || input.apply === true;
  if (!doApply) {
    return {
      preview: true,
      id: checkRow.id,
      count: parsed.lines.length,
      areas: parsed.areas,
      summary: parsed.summary,
      sample: parsed.lines.slice(0, 25),
      csv_preview: {
        count: parsed.lines.length,
        areas: parsed.areas,
        summary: parsed.summary,
        csv_text: rawCsv,
      },
      message: `Parsed ${parsed.lines.length} scope line${parsed.lines.length === 1 ? '' : 's'}. Review and confirm import.`,
    };
  }
  return tx(async (db) => {
    const row = await lockEstimateRow(db, scope, input.id);
    checkRevision(row, input);
    const defaultArea = await areaOnEstimate(db, scope, row.id, input.area_id);
    const existingAreas = await db.all('SELECT id, name, kind, sort_order FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [row.id, scope.workspaceId, scope.projectId]);
    const areaByName = new Map(existingAreas.map((a) => [String(a.name || '').trim().toLowerCase(), Number(a.id)]));
    let areaSort = existingAreas.length;
    const allowCreateAreas = String(input.create_areas) !== '0' && input.create_areas !== false;
    const createdAreas = [];

    const itemCountRow = await db.get('SELECT COUNT(*) AS n FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    let sort = Number(itemCountRow.n);
    if (sort + parsed.lines.length > MAX_ITEMS) fail(409, `An estimate holds at most ${MAX_ITEMS} lines.`);

    const made = [];
    for (const rawLine of parsed.lines) {
      let targetAreaId = defaultArea ? defaultArea.id : null;
      const areaName = String(rawLine.area_name || '').trim();
      if (areaName) {
        const key = areaName.toLowerCase();
        if (areaByName.has(key)) {
          targetAreaId = areaByName.get(key);
        } else if (allowCreateAreas) {
          if (existingAreas.length + createdAreas.length >= MAX_AREAS) fail(409, `An estimate holds at most ${MAX_AREAS} areas.`);
          const kind = inferAreaKind(areaName);
          const put = await putArea(db, scope, row, { kind, name: areaName.slice(0, 120), sort_order: areaSort++ }, kind, areaName.slice(0, 120), {});
          areaByName.set(key, put.id);
          createdAreas.push({ id: put.id, name: areaName.slice(0, 120), kind });
          targetAreaId = put.id;
        }
      }
      const lineCopy = { ...rawLine };
      delete lineCopy.area_name;
      const prepared = prepareLineSave(null, lineCopy, row.layout);
      const data = prepared.item;
      const stored = { ...data };
      delete stored.area_id;
      const tradeId = await tradeIdFromName(db, scope, data.trade);
      const ins = await db.run(
        'INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, trade_id) VALUES (?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, row.id, targetAreaId, null, 'item', sort++, JSON.stringify(stored), tradeId],
      );
      made.push({ id: Number(ins.insertId), area_id: targetAreaId, description: data.description, action: data.action, quantity: data.quantity, unit: data.unit, unit_labor_cents: data.unit_labor_cents, unit_materials_cents: data.unit_materials_cents });
    }
    const out = await recompute(db, scope, row);
    await writeLog(db, scope, row.job_id, 'estimate', `Estimate #${row.id}: imported ${made.length} carrier scope lines from CSV/TSV`);
    return { id: row.id, imported: made.length, created_areas: createdAreas, items: made, ...out };
  });
}

async function exportDoc(scope, id, { compareId } = {}) {
  const r = await readEstimate(scope, id);
  const compare = compareId ? await compareEstimates(scope, id, compareId) : null;
  return { estimate: r.estimate, job: r.job, areas: r.areas, items: r.items, adjustments: r.adjustments, totals: r.totals, ...(compare ? { compare } : {}) };
}

export async function estimatePdfFile(scope, id, { compareId } = {}) {
  const input = await readEstimate(scope, id);
  const compare = compareId ? await compareEstimates(scope, id, compareId) : null;
  const withCmp = compare ? { ...input, compare } : input;
  let bytes;
  if (config.fieldEstimateBrand) {
    if (!input.job || !await team.can(scope, 'jobs.view')) fail(404, 'Estimate not found');
    if (!await team.can(scope, 'money.view')) fail(403, 'Financial access required');
    const brand = await documentBrand({ workspace_id: scope.workspaceId, project_id: scope.projectId });
    // Keep claim and policy identifiers out of the general download. Any
    // future carrier-specific copy must make its own disclosure decision.
    const insurance = input.insurance && { carrier: input.insurance.carrier, date_of_loss: input.insurance.date_of_loss };
    bytes = await estimatePdf({ ...withCmp, insurance }, { brand });
  } else {
    bytes = await estimatePdf(withCmp);
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const filename = compare ? `Estimate-${input.estimate.id}-vs-${compare.base_estimate.id}.pdf` : `Estimate-${input.estimate.id}.pdf`;
  return { bytes, sha256, filename, base64: bytes.toString('base64') };
}

export async function estimateXlsxFile(scope, id, { compareId } = {}) {
  const doc = await exportDoc(scope, id, { compareId });
  const bytes = estimateXlsx(doc);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const filename = doc.compare ? `Estimate-${doc.estimate.id}-vs-${doc.compare.base_estimate.id}.xlsx` : `Estimate-${doc.estimate.id}.xlsx`;
  return { bytes, sha256, filename, base64: bytes.toString('base64') };
}

export async function estimateXmlFile(scope, id) {
  return tx(async (db) => {
    // Work from the saved estimate, not readEstimate()'s display lines: their
    // quantity is already adjusted, and applying quantity-mode waste again changes it.
    // Keep the export and its existing hash cache on the same estimate revision.
    const row = await lockEstimateRow(db, scope, id);
    const { areas, items } = await loadParts(db, scope, row.id);
    const { result } = compute(row, areas, items);
    const job = await db.get(`SELECT j.job_code, j.address, i.claim_number
      FROM field_jobs j
      LEFT JOIN field_job_insurance i ON i.job_id=j.id AND i.workspace_id=j.workspace_id AND i.project_id=j.project_id
      WHERE j.id=? AND j.workspace_id=? AND j.project_id=?`, [row.job_id, scope.workspaceId, scope.projectId]);
    const xml = estimateXml({ estimate: row, areas, result, job });
    const sha = crypto.createHash('sha256').update(xml).digest('hex');
    await db.run('UPDATE field_estimates SET xml_sha256=? WHERE id=? AND workspace_id=? AND project_id=?', [sha, row.id, scope.workspaceId, scope.projectId]);
    return { xml, sha256: sha, filename: `Estimate-${row.id}-${String(row.name).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40)}.xml` };
  });
}
