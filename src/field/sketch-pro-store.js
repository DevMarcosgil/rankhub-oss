/**
 * RankHub Sketch Pro Real Store (Node 22 ESM)
 *
 * Persists Sketch Pro JSON into the real `field_estimate_sketches` table
 * (migrations 336 + 377 + 378 + 724: workspace_id, project_id, estimate_id,
 * kind='sketch-pro', name, data, revision) and transfers checked takeoff lines
 * into `field_estimate_items` through the real `src/field/estimating.js`
 * `saveItems()` path so estimate `revision` bumps and `totals` recompute
 * identically to hand-added lines.
 *
 * Hard guardrail: zero invented prices — transferred lines carry description,
 * trade, quantity, unit, and formula note, with all four unit_*_cents price
 * components left null for the estimator to price.
 */
import { one } from '../db.js';
import { tx, fail } from '../crm/store.js';
import { readEstimate, saveItems } from './estimating.js';
import { UNITS } from './estimating-math.js';

export const SKETCH_PRO_KIND = 'sketch-pro';
export const SKETCH_PRO_DEFAULT_NAME = 'Sketch Pro';
export const MAX_TRANSFER_LINES = 200;

const VALID_UNITS = new Set(UNITS);

export function isSketchProEnabled(env = process.env) {
  return String(env?.SKETCH_PRO || '') === '1';
}

export function normalizePositiveInt(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseJsonValue(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(String(v));
  } catch {
    return null;
  }
}

export function normalizeUnit(rawUnit) {
  const upper = String(rawUnit || 'EA').trim().toUpperCase().slice(0, 24);
  if (VALID_UNITS.has(upper)) return upper;
  return 'EA';
}

/**
 * Sanitize a raw Sketch Pro takeoff line.
 * Never invents prices: unverified prices are stripped to null; explicit
 * catalog-sourced integer cents are preserved only when priceSource==='field_catalog'.
 */
export function sanitizeSketchLine(raw, idx = 0) {
  const qty = Number(raw && raw.qty);
  const safeQty = Number.isFinite(qty) && qty >= 0 ? Math.round(qty * 100) / 100 : 0;

  const hasExplicitCatalogPrice = Boolean(
    raw &&
    raw.unit_price_cents !== null &&
    raw.unit_price_cents !== undefined &&
    raw.unit_price_cents !== '' &&
    Number.isFinite(Number(raw.unit_price_cents)) &&
    raw.priceSource === 'field_catalog'
  );

  const unitPriceCents = hasExplicitCatalogPrice ? Math.round(Number(raw.unit_price_cents)) : null;

  return {
    id: String((raw && raw.id) || `sketch_line_${idx + 1}`),
    trade: String((raw && raw.trade) || 'General').trim().slice(0, 60) || 'General',
    description: String((raw && raw.description) || 'Sketch Takeoff Item').trim().slice(0, 300) || 'Sketch Takeoff Item',
    qty: safeQty,
    unit: normalizeUnit(raw && raw.unit),
    formula: String((raw && raw.formula) || '').trim().slice(0, 255),
    unit_price_cents: unitPriceCents,
    line_total_cents: unitPriceCents !== null ? Math.round(safeQty * unitPriceCents) : null,
  };
}

/**
 * Convert a sanitized Sketch Pro line into the exact item input accepted by
 * `src/field/estimating.js` `saveItems()`. Unit prices are ALWAYS left null
 * so the estimator sets their own prices (zero invented prices).
 */
export function buildEstimateItemInput(raw, idx = 0) {
  const line = sanitizeSketchLine(raw, idx);
  const noteParts = [];
  if (line.formula) noteParts.push(line.formula);
  noteParts.push('From Sketch Pro');
  return {
    kind: 'item',
    description: line.description,
    trade: line.trade,
    unit: line.unit,
    quantity_source: 'typed',
    quantity: line.qty,
    unit_materials_cents: null,
    unit_labor_cents: null,
    unit_equipment_cents: null,
    unit_market_cents: null,
    note: noteParts.join(' · ').slice(0, 1000),
  };
}

function assertScope(scope) {
  const workspaceId = normalizePositiveInt(scope?.workspaceId);
  const projectId = normalizePositiveInt(scope?.projectId);
  if (!workspaceId || !projectId) {
    fail(400, 'Valid workspaceId and projectId are required.');
  }
  return {
    workspaceId,
    projectId,
    userId: normalizePositiveInt(scope?.userId) || null,
  };
}

/**
 * Load the saved Sketch Pro JSON document for an estimate from `field_estimate_sketches`
 * (336/377/378/724 schema) scoped strictly to (workspace_id, project_id, estimate_id, kind='sketch-pro').
 */
export async function loadSketchPro(scope, estimateId, deps = {}) {
  const sc = assertScope(scope);
  const estId = normalizePositiveInt(estimateId);
  if (!estId) fail(400, 'Valid estimate id is required.');

  const getOne = deps.one || one;
  const estRow = await getOne(
    'SELECT id FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL',
    [estId, sc.workspaceId, sc.projectId]
  );
  if (!estRow) fail(404, 'Estimate not found');

  const row = await getOne(
    'SELECT id, name, data, revision, updated_at FROM field_estimate_sketches WHERE workspace_id=? AND project_id=? AND estimate_id=? AND kind=? ORDER BY id ASC LIMIT 1',
    [sc.workspaceId, sc.projectId, estId, SKETCH_PRO_KIND]
  );
  if (!row) {
    return { ok: true, found: false, payload: null };
  }

  const parsed = parseJsonValue(row.data);
  return {
    ok: true,
    found: Boolean(parsed),
    sketchId: Number(row.id),
    kind: SKETCH_PRO_KIND,
    name: row.name || SKETCH_PRO_DEFAULT_NAME,
    revision: Number(row.revision) || 1,
    schemaVersion: (parsed && parsed.schemaVersion) || 'sketch-pro-2.3',
    updatedAt: row.updated_at || null,
    payload: parsed,
  };
}

/**
 * Upsert a Sketch Pro JSON payload into `field_estimate_sketches.data` under
 * `kind = 'sketch-pro'` scoped to (workspace_id, project_id, estimate_id).
 */
export async function saveSketchPro(scope, estimateId, payload, deps = {}) {
  const sc = assertScope(scope);
  const estId = normalizePositiveInt(estimateId);
  if (!estId) fail(400, 'Valid estimate id is required.');

  const body = payload && typeof payload === 'object' ? payload : {};
  if (!Array.isArray(body.rooms)) {
    fail(400, 'Sketch payload must include a rooms array.');
  }

  const name = String(body.name || SKETCH_PRO_DEFAULT_NAME).trim().slice(0, 120) || SKETCH_PRO_DEFAULT_NAME;
  const serialized = JSON.stringify(body);
  const runTx = deps.tx || tx;

  return runTx(async (db) => {
    const estRow = await db.get(
      'SELECT id, status FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL FOR UPDATE',
      [estId, sc.workspaceId, sc.projectId]
    );
    if (!estRow) fail(404, 'Estimate not found');
    if (estRow.status === 'locked') fail(409, 'This estimate is locked and read-only. Unlock it to change it.');

    const existing = await db.get(
      'SELECT id, revision FROM field_estimate_sketches WHERE workspace_id=? AND project_id=? AND estimate_id=? AND kind=? ORDER BY id ASC LIMIT 1 FOR UPDATE',
      [sc.workspaceId, sc.projectId, estId, SKETCH_PRO_KIND]
    );

    let sketchId;
    let nextRevision;
    if (existing) {
      sketchId = Number(existing.id);
      nextRevision = (Number(existing.revision) || 1) + 1;
      await db.run(
        'UPDATE field_estimate_sketches SET name=?, data=?, revision=? WHERE id=? AND workspace_id=? AND project_id=?',
        [name, serialized, nextRevision, sketchId, sc.workspaceId, sc.projectId]
      );
    } else {
      nextRevision = 1;
      const ins = await db.run(
        'INSERT INTO field_estimate_sketches (workspace_id, project_id, estimate_id, kind, name, data, revision) VALUES (?,?,?,?,?,?,1)',
        [sc.workspaceId, sc.projectId, estId, SKETCH_PRO_KIND, name, serialized]
      );
      sketchId = Number(ins.insertId);
    }

    return {
      ok: true,
      workspaceId: sc.workspaceId,
      projectId: sc.projectId,
      estimateId: estId,
      sketchId,
      kind: SKETCH_PRO_KIND,
      revision: nextRevision,
      roomCount: body.rooms.length,
      savedAt: new Date().toISOString(),
    };
  });
}

/**
 * Transfer checked Sketch Pro takeoff lines into `field_estimate_items` through
 * the REAL `src/field/estimating.js` `saveItems()` path so estimate `revision`
 * bumps and `totals` recompute automatically.
 *
 * Unit prices are always left blank/null for the estimator to set.
 */
export async function transferSketchLinesToEstimate(scope, estimateId, input = {}, deps = {}) {
  const sc = assertScope(scope);
  const estId = normalizePositiveInt(estimateId);
  if (!estId) fail(400, 'Valid estimate id is required.');

  const rawLines = input && Array.isArray(input.lines) ? input.lines : [];
  if (rawLines.length === 0) {
    fail(400, 'At least one checked line item is required.');
  }
  if (rawLines.length > MAX_TRANSFER_LINES) {
    fail(400, `At most ${MAX_TRANSFER_LINES} lines may be transferred at once.`);
  }

  const readEst = deps.readEstimate || readEstimate;
  const saveEstItems = deps.saveItems || saveItems;

  let revision = normalizePositiveInt(input.revision);
  if (!revision) {
    const current = await readEst(sc, estId);
    revision = Number(current.estimate.revision);
  }

  const items = rawLines.map((line, idx) => buildEstimateItemInput(line, idx));
  const saved = await saveEstItems(sc, {
    id: estId,
    revision,
    items,
  });

  const viewMode = input.viewMode === 'ros' ? 'ros' : 'classic';
  const redirectUrl = `/field/estimate?project=${sc.projectId}&id=${estId}&tab=estimate${viewMode === 'ros' ? '&ui=ros' : ''}`;

  return {
    ok: true,
    workspaceId: sc.workspaceId,
    projectId: sc.projectId,
    estimateId: estId,
    viewMode,
    insertedCount: Array.isArray(saved.items) ? saved.items.length : items.length,
    revision: saved.revision,
    totals: saved.totals,
    zeroInventedPrices: items.every(
      (i) =>
        i.unit_materials_cents === null &&
        i.unit_labor_cents === null &&
        i.unit_equipment_cents === null &&
        i.unit_market_cents === null
    ),
    redirectUrl,
    items: saved.items || [],
    lines: rawLines.map((line, idx) => ({
      ...sanitizeSketchLine(line, idx),
      unit_price_cents: null,
      line_total_cents: null,
    })),
  };
}
