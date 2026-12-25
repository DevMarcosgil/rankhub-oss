// Merch Wave 1 store: the shared inventory engine (plan §0 — one engine, two sections).
// Every quantity change writes a merch_movements ledger row and updates the merch_stock
// cache inside the same transaction, so on-hand is always the ledger's sum (§12).
// Cost is the item's weighted-average cost, blended at receiving (§14); margin is computed
// on that cost (§25). Prices of record change only through changePrice (§26) — updateItem
// refuses price/cost so no edit ever bypasses the ledger.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, emailOf } from '../crm/store.js';
import { dollarsToCents, markupPct, marginPct, weightedAvgCostCents, gmroi, qtyInt, ITEM_TYPES } from './core.js';

const DAY_MS = 86400000;

function scopeOf(scope) {
  const workspaceId = Number(scope?.workspaceId);
  const projectId = Number(scope?.projectId);
  if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0 || !Number.isSafeInteger(projectId) || projectId <= 0) {
    fail(404, 'Project not found');
  }
  return { workspaceId, projectId, userId: scope?.userId ?? null };
}
const sp = (sc) => [sc.workspaceId, sc.projectId];

function itemRow(r) {
  if (!r) return null;
  const costCents = Number(r.cost_cents);
  const priceCents = Number(r.price_cents);
  return {
    id: Number(r.id), sku: r.sku, name: r.name, itemType: r.item_type,
    departmentId: r.department_id == null ? null : Number(r.department_id),
    vendorId: r.vendor_id == null ? null : Number(r.vendor_id),
    costCents, priceCents,
    reorderPoint: Number(r.reorder_point), unit: r.unit, status: r.status,
    markupPct: markupPct(costCents, priceCents), marginPct: marginPct(costCents, priceCents),
  };
}

function movementRow(r) {
  return {
    id: Number(r.id), itemId: Number(r.item_id),
    locationId: r.location_id == null ? null : Number(r.location_id),
    kind: r.kind, qtyDelta: Number(r.qty_delta),
    qtyAfter: r.qty_after == null ? null : Number(r.qty_after),
    countedQty: r.counted_qty == null ? null : Number(r.counted_qty),
    unitCostCents: r.unit_cost_cents == null ? null : Number(r.unit_cost_cents),
    unitPriceCents: r.unit_price_cents == null ? null : Number(r.unit_price_cents),
    priceBeforeCents: r.price_before_cents == null ? null : Number(r.price_before_cents),
    priceAfterCents: r.price_after_cents == null ? null : Number(r.price_after_cents),
    reason: r.reason, createdAt: r.created_at,
  };
}

async function locationRow(db, sc, locationId) {
  const row = await db.get('SELECT * FROM merch_locations WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), locationId]);
  if (!row) fail(404, 'Location not found');
  return row;
}
async function departmentRow(db, sc, departmentId) {
  const row = await db.get('SELECT * FROM merch_departments WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), departmentId]);
  if (!row) fail(404, 'Department not found');
  return row;
}
async function vendorRow(db, sc, vendorId) {
  const row = await db.get('SELECT * FROM merch_vendors WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), vendorId]);
  if (!row) fail(404, 'Vendor not found');
  return row;
}
async function itemDbRow(db, sc, itemId, lock = false) {
  const row = await db.get(`SELECT * FROM merch_items WHERE workspace_id=? AND project_id=? AND id=?${lock ? ' FOR UPDATE' : ''}`, [...sp(sc), itemId]);
  if (!row) fail(404, 'Item not found');
  return row;
}
const reader = { all: q, get: one, run: q };

function pctToBps(v, label) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100000) fail(400, `${label} must be a percent between 0 and 100000`);
  return Math.round(n * 100);
}
function moneyOrZero(v, label) {
  if (v == null || v === '') return 0;
  return dollarsToCents(v, { label });
}

// ---------- structure: locations, departments, vendors ----------

export async function createLocation(scope, input = {}) {
  const sc = scopeOf(scope);
  const name = str(input.name, { max: 120, min: 1, label: 'Location name' });
  const r = await q('INSERT INTO merch_locations (workspace_id, project_id, name) VALUES (?,?,?)', [...sp(sc), name]);
  return { id: Number(r.insertId), name };
}

export async function createDepartment(scope, input = {}) {
  const sc = scopeOf(scope);
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  await locationRow(reader, sc, locationId);
  const name = str(input.name, { max: 120, min: 1, label: 'Department name' });
  const markupBps = pctToBps(input.defaultMarkupPct ?? input.default_markup_pct, 'Default markup');
  const floorBps = pctToBps(input.marginFloorPct ?? input.margin_floor_pct, 'Margin floor');
  const r = await q(
    'INSERT INTO merch_departments (workspace_id, project_id, location_id, name, default_markup_bps, margin_floor_bps) VALUES (?,?,?,?,?,?)',
    [...sp(sc), locationId, name, markupBps, floorBps],
  );
  return { id: Number(r.insertId), locationId, name };
}

export async function createVendor(scope, input = {}) {
  const sc = scopeOf(scope);
  const name = str(input.name, { max: 160, min: 1, label: 'Vendor name' });
  const email = emailOf(input.email ?? '');
  const phone = str(input.phone ?? '', { max: 40, label: 'Phone' }) || null;
  const contactName = str(input.contactName ?? input.contact_name ?? '', { max: 120, label: 'Contact name' }) || null;
  const website = str(input.website ?? '', { max: 300, label: 'Website' }) || null;
  let leadDays = null;
  if (input.leadDays != null && input.leadDays !== '' || input.lead_days != null && input.lead_days !== '') {
    leadDays = qtyInt(input.leadDays ?? input.lead_days, { min: 0, label: 'Lead time (days)' });
  }
  const r = await q(
    'INSERT INTO merch_vendors (workspace_id, project_id, name, contact_name, email, phone, website, lead_days) VALUES (?,?,?,?,?,?,?,?)',
    [...sp(sc), name, contactName, email, phone, website, leadDays],
  );
  return { id: Number(r.insertId), name };
}

// ---------- items ----------

export async function createItem(scope, input = {}) {
  const sc = scopeOf(scope);
  const name = str(input.name, { max: 200, min: 1, label: 'Item name' });
  const itemType = String(input.itemType ?? input.item_type ?? 'merch');
  if (!ITEM_TYPES.includes(itemType)) fail(400, 'Item type must be merch or stock_room');
  const departmentId = input.departmentId ?? input.department_id;
  const vendorId = input.vendorId ?? input.vendor_id;
  if (departmentId != null && departmentId !== '') await departmentRow(reader, sc, idOf(departmentId, 'Department'));
  if (vendorId != null && vendorId !== '') await vendorRow(reader, sc, idOf(vendorId, 'Vendor'));
  const costCents = moneyOrZero(input.cost ?? input.costCents, 'Cost');
  const priceCents = moneyOrZero(input.price ?? input.priceCents, 'Price');
  const reorderPoint = input.reorderPoint == null && input.reorder_point == null ? 0
    : qtyInt(input.reorderPoint ?? input.reorder_point, { min: 0, label: 'Reorder point' });
  const unit = str(input.unit ?? 'each', { max: 24, min: 1, label: 'Unit' });
  const givenSku = input.sku ? str(input.sku, { max: 64, min: 1, label: 'SKU' }) : null;
  const barcode = input.barcode ? str(input.barcode, { max: 64, min: 1, label: 'Barcode' }) : null;
  try {
    return await tx(async (db) => {
      const r = await db.run(
        `INSERT INTO merch_items (workspace_id, project_id, sku, name, item_type, department_id, vendor_id, cost_cents, price_cents, reorder_point, unit)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [...sp(sc), givenSku || `GEN-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`, name, itemType,
          departmentId ? Number(departmentId) : null, vendorId ? Number(vendorId) : null, costCents, priceCents, reorderPoint, unit],
      );
      const id = Number(r.insertId);
      if (!givenSku) {
        const sku = `MER-${String(id).padStart(6, '0')}`;
        await db.run('UPDATE merch_items SET sku=? WHERE workspace_id=? AND project_id=? AND id=?', [sku, ...sp(sc), id]);
      }
      if (barcode) {
        await db.run('INSERT INTO merch_item_barcodes (workspace_id, project_id, item_id, barcode, is_primary) VALUES (?,?,?,?,1)', [...sp(sc), id, barcode]);
      }
      return itemRow(await itemDbRow(db, sc, id));
    });
  } catch (e) {
    if (e && e.code === 'ER_DUP_ENTRY') fail(409, 'That SKU or barcode already exists in this project');
    throw e;
  }
}

export async function updateItem(scope, input = {}) {
  const sc = scopeOf(scope);
  if ('price' in input || 'cost' in input || 'priceCents' in input || 'costCents' in input) {
    fail(400, 'Price and cost are never edited directly: use a price change for price, receiving for cost');
  }
  const id = idOf(input.id, 'Item');
  return tx(async (db) => {
    const row = await itemDbRow(db, sc, id, true);
    const sets = [];
    const vals = [];
    if (input.name != null) { sets.push('name=?'); vals.push(str(input.name, { max: 200, min: 1, label: 'Item name' })); }
    const departmentId = input.departmentId ?? input.department_id;
    if (departmentId !== undefined) {
      if (departmentId === null || departmentId === '') { sets.push('department_id=NULL'); }
      else { await departmentRow(db, sc, idOf(departmentId, 'Department')); sets.push('department_id=?'); vals.push(Number(departmentId)); }
    }
    const vendorId = input.vendorId ?? input.vendor_id;
    if (vendorId !== undefined) {
      if (vendorId === null || vendorId === '') { sets.push('vendor_id=NULL'); }
      else { await vendorRow(db, sc, idOf(vendorId, 'Vendor')); sets.push('vendor_id=?'); vals.push(Number(vendorId)); }
    }
    if (input.reorderPoint != null || input.reorder_point != null) {
      sets.push('reorder_point=?'); vals.push(qtyInt(input.reorderPoint ?? input.reorder_point, { min: 0, label: 'Reorder point' }));
    }
    if (input.unit != null) { sets.push('unit=?'); vals.push(str(input.unit, { max: 24, min: 1, label: 'Unit' })); }
    if (input.status != null) {
      if (!['active', 'archived'].includes(String(input.status))) fail(400, 'Status must be active or archived');
      sets.push('status=?'); vals.push(String(input.status));
    }
    if (!sets.length) fail(400, 'Nothing to update');
    await db.run(`UPDATE merch_items SET ${sets.join(', ')} WHERE workspace_id=? AND project_id=? AND id=?`, [...vals, ...sp(sc), id]);
    return itemRow(await itemDbRow(db, sc, id));
  });
}

// ---------- stock movements (the ledger is the truth, §12) ----------

async function stockRowForUpdate(db, sc, itemId, locationId) {
  const row = await db.get('SELECT on_hand FROM merch_stock WHERE workspace_id=? AND project_id=? AND item_id=? AND location_id=? FOR UPDATE', [...sp(sc), itemId, locationId]);
  return row ? Number(row.on_hand) : 0;
}

async function setStock(db, sc, itemId, locationId, onHand) {
  await db.run(
    `INSERT INTO merch_stock (workspace_id, project_id, item_id, location_id, on_hand) VALUES (?,?,?,?,?)
     ON DUPLICATE KEY UPDATE on_hand=VALUES(on_hand)`,
    [...sp(sc), itemId, locationId, onHand],
  );
}

async function addMovement(db, sc, fields) {
  const r = await db.run(
    `INSERT INTO merch_movements (workspace_id, project_id, item_id, location_id, kind, qty_delta, qty_after, counted_qty,
       unit_cost_cents, unit_price_cents, price_before_cents, price_after_cents, reason, ref_type, ref_id, actor_user_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [...sp(sc), fields.itemId, fields.locationId ?? null, fields.kind, fields.qtyDelta ?? 0, fields.qtyAfter ?? null,
      fields.countedQty ?? null, fields.unitCostCents ?? null, fields.unitPriceCents ?? null,
      fields.priceBeforeCents ?? null, fields.priceAfterCents ?? null, fields.reason ?? null,
      fields.refType ?? null, fields.refId ?? null, sc.userId],
  );
  const row = await db.get('SELECT * FROM merch_movements WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), Number(r.insertId)]);
  return movementRow(row);
}

export async function receiveStock(scope, input = {}) {
  const sc = scopeOf(scope);
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const vendorId = input.vendorId ?? input.vendor_id;
  const reference = input.reference ? str(input.reference, { max: 100, label: 'Reference' }) : null;
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (!lines.length || lines.length > 100) fail(400, 'A receipt needs between 1 and 100 lines');
  const parsed = lines.map((l) => ({
    itemId: idOf(l.itemId ?? l.item_id, 'Item'),
    qty: qtyInt(l.qty, { label: 'Received quantity' }),
    unitCostCents: dollarsToCents(l.unitCost ?? l.unit_cost, { label: 'Unit cost' }),
  }));
  return tx(async (db) => {
    await locationRow(db, sc, locationId);
    if (vendorId != null && vendorId !== '') await vendorRow(db, sc, idOf(vendorId, 'Vendor'));
    const r = await db.run(
      'INSERT INTO merch_receipts (workspace_id, project_id, vendor_id, location_id, reference, received_by) VALUES (?,?,?,?,?,?)',
      [...sp(sc), vendorId ? Number(vendorId) : null, locationId, reference, sc.userId],
    );
    const receiptId = Number(r.insertId);
    const outLines = [];
    for (const line of parsed) {
      const item = await itemDbRow(db, sc, line.itemId, true);
      const total = await db.get('SELECT COALESCE(SUM(on_hand),0) AS qty FROM merch_stock WHERE workspace_id=? AND project_id=? AND item_id=?', [...sp(sc), line.itemId]);
      const newCost = weightedAvgCostCents(Number(total.qty), Number(item.cost_cents), line.qty, line.unitCostCents);
      if (newCost !== Number(item.cost_cents)) {
        await db.run('UPDATE merch_items SET cost_cents=? WHERE workspace_id=? AND project_id=? AND id=?', [newCost, ...sp(sc), line.itemId]);
      }
      const before = await stockRowForUpdate(db, sc, line.itemId, locationId);
      const after = before + line.qty;
      await setStock(db, sc, line.itemId, locationId, after);
      await db.run('INSERT INTO merch_receipt_lines (workspace_id, project_id, receipt_id, item_id, qty, unit_cost_cents) VALUES (?,?,?,?,?,?)',
        [...sp(sc), receiptId, line.itemId, line.qty, line.unitCostCents]);
      await addMovement(db, sc, {
        itemId: line.itemId, locationId, kind: 'receive', qtyDelta: line.qty, qtyAfter: after,
        unitCostCents: line.unitCostCents, reason: reference ? `Receipt ${reference}` : 'Receipt', refType: 'receipt', refId: receiptId,
      });
      outLines.push({ itemId: line.itemId, qty: line.qty, unitCostCents: line.unitCostCents });
    }
    return { id: receiptId, locationId, reference, lines: outLines };
  });
}

export async function adjustStock(scope, input = {}) {
  const sc = scopeOf(scope);
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const reason = str(input.reason ?? '', { max: 200, min: 1, label: 'Reason' });
  const raw = String(input.delta ?? '').trim();
  if (!/^-?\d{1,9}$/.test(raw) || Number(raw) === 0) fail(400, 'Adjustment must be a non-zero whole number');
  const delta = Number(raw);
  return tx(async (db) => {
    const item = await itemDbRow(db, sc, itemId, true);
    await locationRow(db, sc, locationId);
    const before = await stockRowForUpdate(db, sc, itemId, locationId);
    const after = before + delta;
    if (after < 0) fail(400, 'Adjustment would drive stock below zero');
    await setStock(db, sc, itemId, locationId, after);
    return addMovement(db, sc, {
      itemId, locationId, kind: 'adjust', qtyDelta: delta, qtyAfter: after,
      unitCostCents: Number(item.cost_cents), reason,
    });
  });
}

export async function countStock(scope, input = {}) {
  const sc = scopeOf(scope);
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const countedQty = qtyInt(input.countedQty ?? input.counted_qty, { min: 0, label: 'Counted quantity' });
  const reason = input.reason ? str(input.reason, { max: 200, label: 'Reason' }) : 'Cycle count';
  return tx(async (db) => {
    const item = await itemDbRow(db, sc, itemId, true);
    await locationRow(db, sc, locationId);
    const before = await stockRowForUpdate(db, sc, itemId, locationId);
    await setStock(db, sc, itemId, locationId, countedQty);
    return addMovement(db, sc, {
      itemId, locationId, kind: 'count', qtyDelta: countedQty - before, qtyAfter: countedQty,
      countedQty, unitCostCents: Number(item.cost_cents), reason,
    });
  });
}

export async function changePrice(scope, input = {}) {
  const sc = scopeOf(scope);
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const reason = str(input.reason ?? '', { max: 200, min: 1, label: 'Reason code' });
  const priceCents = dollarsToCents(input.price, { label: 'New price' });
  return tx(async (db) => {
    const item = await itemDbRow(db, sc, itemId, true);
    const before = Number(item.price_cents);
    if (priceCents === before) fail(400, 'New price matches the current price');
    await db.run('UPDATE merch_items SET price_cents=? WHERE workspace_id=? AND project_id=? AND id=?', [priceCents, ...sp(sc), itemId]);
    return addMovement(db, sc, {
      itemId, kind: 'price_change', priceBeforeCents: before, priceAfterCents: priceCents,
      unitPriceCents: priceCents, reason,
    });
  });
}

// Engine-level sale (the §32 register decrements through here in Wave 2; Wave 1 exposes the
// movement so margin/GMROI are computed from real sale records, never typed in).
export async function recordSale(scope, input = {}) {
  const sc = scopeOf(scope);
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const qty = qtyInt(input.qty, { label: 'Sold quantity' });
  return tx(async (db) => {
    const item = await itemDbRow(db, sc, itemId, true);
    await locationRow(db, sc, locationId);
    const before = await stockRowForUpdate(db, sc, itemId, locationId);
    if (before < qty) fail(400, 'Not enough stock on hand for that sale');
    const after = before - qty;
    await setStock(db, sc, itemId, locationId, after);
    return addMovement(db, sc, {
      itemId, locationId, kind: 'sale', qtyDelta: -qty, qtyAfter: after,
      unitCostCents: Number(item.cost_cents), unitPriceCents: Number(item.price_cents), reason: 'Sale',
    });
  });
}

// ---------- reads ----------

export async function listItems(scope, filter = {}) {
  const sc = scopeOf(scope);
  const where = ['i.workspace_id=?', 'i.project_id=?'];
  const vals = [...sp(sc)];
  if (filter.itemType ?? filter.item_type) {
    const t = String(filter.itemType ?? filter.item_type);
    if (!ITEM_TYPES.includes(t)) fail(400, 'Item type must be merch or stock_room');
    where.push('i.item_type=?'); vals.push(t);
  }
  if (filter.departmentId ?? filter.department_id) { where.push('i.department_id=?'); vals.push(idOf(filter.departmentId ?? filter.department_id, 'Department')); }
  const query = String(filter.q ?? '').trim();
  if (query) {
    where.push('(i.name LIKE ? OR i.sku LIKE ? OR EXISTS (SELECT 1 FROM merch_item_barcodes b WHERE b.workspace_id=i.workspace_id AND b.project_id=i.project_id AND b.item_id=i.id AND b.barcode LIKE ?))');
    vals.push(`%${query}%`, `%${query}%`, `%${query}%`);
  }
  const locationId = filter.locationId ?? filter.location_id;
  const stockJoin = locationId
    ? 'LEFT JOIN merch_stock s ON s.workspace_id=i.workspace_id AND s.project_id=i.project_id AND s.item_id=i.id AND s.location_id=?'
    : 'LEFT JOIN merch_stock s ON s.workspace_id=i.workspace_id AND s.project_id=i.project_id AND s.item_id=i.id';
  const joinVals = locationId ? [idOf(locationId, 'Location')] : [];
  const rows = await q(
    `SELECT i.*, COALESCE(SUM(s.on_hand),0) AS on_hand FROM merch_items i ${stockJoin}
     WHERE ${where.join(' AND ')} GROUP BY i.id ORDER BY i.name, i.id`,
    [...joinVals, ...vals],
  );
  return rows.map((r) => ({ ...itemRow(r), onHand: Number(r.on_hand) }));
}

export async function getItem(scope, itemId) {
  const sc = scopeOf(scope);
  const id = idOf(itemId, 'Item');
  const item = itemRow(await itemDbRow(reader, sc, id));
  const barcodes = await q('SELECT barcode, is_primary FROM merch_item_barcodes WHERE workspace_id=? AND project_id=? AND item_id=? ORDER BY is_primary DESC, id', [...sp(sc), id]);
  const stock = await q(
    `SELECT s.location_id, l.name AS location_name, s.on_hand FROM merch_stock s
     JOIN merch_locations l ON l.workspace_id=s.workspace_id AND l.project_id=s.project_id AND l.id=s.location_id
     WHERE s.workspace_id=? AND s.project_id=? AND s.item_id=? ORDER BY l.name`,
    [...sp(sc), id],
  );
  const movements = await q('SELECT * FROM merch_movements WHERE workspace_id=? AND project_id=? AND item_id=? ORDER BY id ASC LIMIT 200', [...sp(sc), id]);
  return {
    item,
    barcodes: barcodes.map((b) => ({ barcode: b.barcode, primary: Number(b.is_primary) === 1 })),
    stock: stock.map((r) => ({ locationId: Number(r.location_id), locationName: r.location_name, onHand: Number(r.on_hand) })),
    movements: movements.map(movementRow),
  };
}

function cutoff(days) {
  const d = Number(days ?? 365);
  return new Date(Date.now() - (Number.isFinite(d) && d > 0 ? d : 365) * DAY_MS);
}

export async function itemMetrics(scope, itemId, { days = 365 } = {}) {
  const sc = scopeOf(scope);
  const id = idOf(itemId, 'Item');
  const item = itemRow(await itemDbRow(reader, sc, id));
  const sales = await one(
    `SELECT COALESCE(SUM(-qty_delta),0) AS units, COALESCE(SUM(-qty_delta * (unit_price_cents - unit_cost_cents)),0) AS margin_cents
     FROM merch_movements WHERE workspace_id=? AND project_id=? AND item_id=? AND kind='sale' AND created_at>=?`,
    [...sp(sc), id, cutoff(days)],
  );
  const stock = await one('SELECT COALESCE(SUM(on_hand),0) AS qty FROM merch_stock WHERE workspace_id=? AND project_id=? AND item_id=?', [...sp(sc), id]);
  const inventoryCostCents = Number(stock.qty) * item.costCents;
  const marginCents = Number(sales.margin_cents);
  return {
    itemId: id, unitsSold: Number(sales.units), marginCents, inventoryCostCents,
    gmroi: gmroi(marginCents, inventoryCostCents), markupPct: item.markupPct, marginPct: item.marginPct,
  };
}

// Home view model: per location, the two sections (merch / stock_room) with department
// rollups. Sales margin comes from sale movements inside the window; GMROI divides it by
// the section's current inventory at cost (core.js states the Wave 1 simplification).
export async function homeView(scope, { days = 365 } = {}) {
  const sc = scopeOf(scope);
  const locations = await q('SELECT * FROM merch_locations WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name, id', sp(sc));
  const departments = await q('SELECT * FROM merch_departments WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name, id', sp(sc));
  const vendors = await q('SELECT * FROM merch_vendors WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name, id', sp(sc));
  const deptName = new Map(departments.map((d) => [Number(d.id), d.name]));
  const since = cutoff(days);
  const outLocations = [];
  const totals = {};
  for (const type of ITEM_TYPES) totals[type] = { units: 0, valueCostCents: 0, valueRetailCents: 0, marginCents: 0 };
  for (const loc of locations) {
    const stockRows = await q(
      `SELECT i.item_type, i.department_id, COUNT(DISTINCT i.id) AS items, COALESCE(SUM(s.on_hand),0) AS units,
              COALESCE(SUM(s.on_hand * i.cost_cents),0) AS value_cost, COALESCE(SUM(s.on_hand * i.price_cents),0) AS value_retail
       FROM merch_stock s JOIN merch_items i ON i.workspace_id=s.workspace_id AND i.project_id=s.project_id AND i.id=s.item_id
       WHERE s.workspace_id=? AND s.project_id=? AND s.location_id=? GROUP BY i.item_type, i.department_id`,
      [...sp(sc), Number(loc.id)],
    );
    const saleRows = await q(
      `SELECT i.item_type, i.department_id, COALESCE(SUM(-m.qty_delta * (m.unit_price_cents - m.unit_cost_cents)),0) AS margin_cents
       FROM merch_movements m JOIN merch_items i ON i.workspace_id=m.workspace_id AND i.project_id=m.project_id AND i.id=m.item_id
       WHERE m.workspace_id=? AND m.project_id=? AND m.location_id=? AND m.kind='sale' AND m.created_at>=? GROUP BY i.item_type, i.department_id`,
      [...sp(sc), Number(loc.id), since],
    );
    const marginByKey = new Map(saleRows.map((r) => [`${r.item_type}|${r.department_id ?? ''}`, Number(r.margin_cents)]));
    const sections = {};
    for (const type of ITEM_TYPES) {
      const deptMap = new Map();
      let units = 0; let valueCostCents = 0; let valueRetailCents = 0; let marginCents = 0;
      for (const r of stockRows.filter((x) => x.item_type === type)) {
        const key = r.department_id ?? '';
        const m = marginByKey.get(`${type}|${key}`) || 0;
        marginByKey.delete(`${type}|${key}`);
        const row = {
          id: r.department_id == null ? null : Number(r.department_id),
          name: r.department_id == null ? 'Unfiled' : (deptName.get(Number(r.department_id)) || 'Unfiled'),
          items: Number(r.items), units: Number(r.units),
          valueCostCents: Number(r.value_cost), valueRetailCents: Number(r.value_retail),
          marginCents: m, gmroi: gmroi(m, Number(r.value_cost)),
        };
        deptMap.set(key, row);
        units += row.units; valueCostCents += row.valueCostCents; valueRetailCents += row.valueRetailCents; marginCents += m;
      }
      // Sales for items since fully sold out (no stock row left to group under) still count.
      for (const [key, m] of marginByKey) {
        if (!key.startsWith(`${type}|`)) continue;
        const deptId = key.slice(type.length + 1);
        const row = {
          id: deptId === '' ? null : Number(deptId),
          name: deptId === '' ? 'Unfiled' : (deptName.get(Number(deptId)) || 'Unfiled'),
          items: 0, units: 0, valueCostCents: 0, valueRetailCents: 0, marginCents: m, gmroi: null,
        };
        deptMap.set(deptId, row);
        marginCents += m;
      }
      sections[type] = {
        units, valueCostCents, valueRetailCents, marginCents,
        gmroi: gmroi(marginCents, valueCostCents),
        departments: [...deptMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
      };
      totals[type].units += units; totals[type].valueCostCents += valueCostCents;
      totals[type].valueRetailCents += valueRetailCents; totals[type].marginCents += marginCents;
    }
    outLocations.push({ id: Number(loc.id), name: loc.name, sections });
  }
  for (const type of ITEM_TYPES) totals[type].gmroi = gmroi(totals[type].marginCents, totals[type].valueCostCents);
  return {
    locations: outLocations,
    departments: departments.map((d) => ({ id: Number(d.id), locationId: Number(d.location_id), name: d.name })),
    vendors: vendors.map((v) => ({ id: Number(v.id), name: v.name })),
    totals,
  };
}

// Select data shared by the receiving / count / item screens.
export async function formData(scope) {
  const sc = scopeOf(scope);
  const home = await homeView(sc);
  const items = await listItems(sc, {});
  return { locations: home.locations.map((l) => ({ id: l.id, name: l.name })), departments: home.departments, vendors: home.vendors, items };
}
