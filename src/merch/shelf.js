// Shelf v1 store (2026-12-18): the store-owner layer over the Merch Wave 1 engine
// (src/merch/store.js, migration 810; Shelf tables in migration 892). Plan citations:
// roles §§2-8, categories §9, variants/unique items §11, scan §13, POs §23/§35,
// labels §§27-31, checkout/returns §32-33, count sessions §34, reports §§39-40.
// Every quantity change still writes merch_movements + merch_stock in one transaction
// (§12) — this module never invents a second ledger. External sends do not exist here:
// a PO's furthest state is 'ordered' (order-ready); nothing is emailed or transmitted.
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import * as merch from './store.js';
import {
  SHELF_ROLES, PRICE_REASON_CODES, RETURN_REASON_CODES, RETURN_DISPOSITIONS,
  ADJUST_REASON_CODES, roleCan, priceChangeGuard, sellThroughPct, gmroi, qtyInt, dollarsToCents, parseCsv,
} from './core.js';

export { SHELF_ROLES, PRICE_REASON_CODES, RETURN_REASON_CODES, RETURN_DISPOSITIONS, ADJUST_REASON_CODES };

const DAY_MS = 86400000;
function scopeOf(scope) {
  const workspaceId = Number(scope?.workspaceId);
  const projectId = Number(scope?.projectId);
  if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0 || !Number.isSafeInteger(projectId) || projectId <= 0) fail(404, 'Project not found');
  return { workspaceId, projectId, userId: scope?.userId ?? null, role: scope?.role ?? null, shelfRole: scope?.shelfRole ?? null };
}
const sp = (sc) => [sc.workspaceId, sc.projectId];
const reader = { all: q, get: one, run: q };

// ---------- roles (§§2-8, on the Wave 8c seat idea: one role per member login) ----------
// Resolution: an explicit scope.shelfRole (tests / harness) wins; then the stored
// per-project role; then the workspace owner is the GM; everyone else defaults to the
// least-privilege selling role (cashier) until a manager assigns one.
export async function shelfRoleFor(scope) {
  const sc = scopeOf(scope);
  if (sc.shelfRole) {
    if (!SHELF_ROLES.includes(sc.shelfRole)) fail(400, 'Unknown Shelf role');
    return sc.shelfRole;
  }
  if (sc.userId) {
    const row = await one('SELECT shelf_role FROM merch_shelf_roles WHERE workspace_id=? AND project_id=? AND user_id=?', [...sp(sc), sc.userId]);
    if (row) return row.shelf_role;
  }
  return sc.role === 'owner' ? 'gm' : 'cashier';
}
export async function requireRole(scope, action) {
  const role = await shelfRoleFor(scope);
  if (!roleCan(role, action)) fail(403, `Your Shelf role (${role}) cannot do that`);
  return role;
}
export async function setShelfRole(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'role_assign');
  const userId = idOf(input.userId ?? input.user_id, 'User');
  const role = String(input.role ?? '');
  if (!SHELF_ROLES.includes(role)) fail(400, 'Role must be one of: ' + SHELF_ROLES.join(', '));
  await q(`INSERT INTO merch_shelf_roles (workspace_id, project_id, user_id, shelf_role) VALUES (?,?,?,?)
           ON DUPLICATE KEY UPDATE shelf_role=VALUES(shelf_role)`, [...sp(sc), userId, role]);
  return { userId, role };
}

// ---------- categories & tags (§9) ----------
export async function createCategory(scope, input = {}) {
  const sc = scopeOf(scope);
  const departmentId = idOf(input.departmentId ?? input.department_id, 'Department');
  const dept = await one('SELECT id FROM merch_departments WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), departmentId]);
  if (!dept) fail(404, 'Department not found');
  const name = str(input.name, { max: 120, min: 1, label: 'Category name' });
  const r = await q('INSERT INTO merch_categories (workspace_id, project_id, department_id, name) VALUES (?,?,?,?)', [...sp(sc), departmentId, name]);
  return { id: Number(r.insertId), departmentId, name };
}
export async function listCategories(scope) {
  const sc = scopeOf(scope);
  const rows = await q('SELECT * FROM merch_categories WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name, id', sp(sc));
  return rows.map((r) => ({ id: Number(r.id), departmentId: Number(r.department_id), name: r.name }));
}
export async function setItemTags(scope, input = {}) {
  const sc = scopeOf(scope);
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  await merch.getItem(sc, itemId); // scope check
  const tags = [...new Set((input.tags || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  await tx(async (db) => {
    await db.run('DELETE FROM merch_item_tags WHERE workspace_id=? AND project_id=? AND item_id=?', [...sp(sc), itemId]);
    for (const name of tags) {
      await db.run('INSERT INTO merch_tags (workspace_id, project_id, name) VALUES (?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name)', [...sp(sc), name]);
      const tag = await db.get('SELECT id FROM merch_tags WHERE workspace_id=? AND project_id=? AND name=?', [...sp(sc), name]);
      await db.run('INSERT INTO merch_item_tags (workspace_id, project_id, item_id, tag_id) VALUES (?,?,?,?)', [...sp(sc), itemId, Number(tag.id)]);
    }
  });
  return { itemId, tags };
}

// ---------- items: Shelf fields, variants, unique items, CSV (§11) ----------
export async function createShelfItem(scope, input = {}) {
  const sc = scopeOf(scope);
  const item = await merch.createItem(sc, input);
  const sets = []; const vals = [];
  if (input.description != null) { sets.push('description=?'); vals.push(str(input.description, { max: 5000, label: 'Description' })); }
  if (input.photoUrl ?? input.photo_url) { sets.push('photo_url=?'); vals.push(str(input.photoUrl ?? input.photo_url, { max: 500, label: 'Photo URL' })); }
  if (input.categoryId ?? input.category_id) {
    const catId = idOf(input.categoryId ?? input.category_id, 'Category');
    const cat = await one('SELECT id FROM merch_categories WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), catId]);
    if (!cat) fail(404, 'Category not found');
    sets.push('category_id=?'); vals.push(catId);
  }
  if (input.variantOfId ?? input.variant_of_id) { sets.push('variant_of_id=?'); vals.push(idOf(input.variantOfId ?? input.variant_of_id, 'Item')); }
  if (input.lot) { sets.push('lot=?'); vals.push(str(input.lot, { max: 80, label: 'Lot' })); }
  if (input.expiryDate ?? input.expiry_date) { sets.push('expiry_date=?'); vals.push(str(input.expiryDate ?? input.expiry_date, { max: 10, label: 'Expiry date' })); }
  if (input.binLocation ?? input.bin_location) { sets.push('bin_location=?'); vals.push(str(input.binLocation ?? input.bin_location, { max: 80, label: 'Bin location' })); }
  if (input.reorderUpTo != null || input.reorder_up_to != null) { sets.push('reorder_up_to=?'); vals.push(qtyInt(input.reorderUpTo ?? input.reorder_up_to, { min: 0, label: 'Order up to' })); }
  // One-of-one goods (thrift/consignment, §11/§45): every physical piece gets its own
  // unique number, printed on its label, distinct from the shared SKU.
  if (input.unique) { sets.push('unique_number=?'); vals.push(`UQ-${String(item.id).padStart(6, '0')}`); }
  else if (input.uniqueNumber ?? input.unique_number) { sets.push('unique_number=?'); vals.push(str(input.uniqueNumber ?? input.unique_number, { max: 64, label: 'Unique number' })); }
  if (sets.length) await q(`UPDATE merch_items SET ${sets.join(', ')} WHERE workspace_id=? AND project_id=? AND id=?`, [...vals, ...sp(sc), item.id]);
  return getShelfItem(sc, item.id);
}
export async function getShelfItem(scope, itemId) {
  const sc = scopeOf(scope);
  const base = await merch.getItem(sc, itemId);
  const row = await one('SELECT description, photo_url, category_id, variant_of_id, lot, expiry_date, bin_location, reorder_up_to, unique_number FROM merch_items WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), base.item.id]);
  const tagRows = await q(`SELECT t.name FROM merch_item_tags it JOIN merch_tags t ON t.workspace_id=it.workspace_id AND t.project_id=it.project_id AND t.id=it.tag_id
                           WHERE it.workspace_id=? AND it.project_id=? AND it.item_id=? ORDER BY t.name`, [...sp(sc), base.item.id]);
  const vendors = await listItemVendors(sc, base.item.id);
  return {
    ...base,
    item: {
      ...base.item,
      description: row.description, photoUrl: row.photo_url,
      categoryId: row.category_id == null ? null : Number(row.category_id),
      variantOfId: row.variant_of_id == null ? null : Number(row.variant_of_id),
      lot: row.lot, expiryDate: row.expiry_date, binLocation: row.bin_location,
      reorderUpTo: Number(row.reorder_up_to), uniqueNumber: row.unique_number,
    },
    tags: tagRows.map((t) => t.name), vendors,
  };
}
// parseCsv lives in core.js (pure, unit-tested); re-exported for callers of this module.
export { parseCsv } from './core.js';
export async function importItemsCsv(scope, csvText, defaults = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'item_edit');
  const rows = parseCsv(csvText);
  if (!rows.length) fail(400, 'The CSV is empty');
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (name) => head.indexOf(name);
  if (idx('name') < 0) fail(400, 'The CSV needs a name column');
  const created = []; const errors = [];
  for (let r = 1; r < rows.length; r++) {
    const get = (name) => { const i = idx(name); return i < 0 ? '' : (rows[r][i] ?? '').trim(); };
    try {
      const item = await createShelfItem(sc, {
        name: get('name'), sku: get('sku') || undefined, barcode: get('barcode') || undefined,
        cost: get('cost') || '0', price: get('price') || '0',
        departmentId: get('department_id') || defaults.departmentId, itemType: get('item_type') || 'merch',
        description: get('description') || undefined, binLocation: get('bin_location') || undefined,
        reorderPoint: get('reorder_point') || '0', reorderUpTo: get('reorder_up_to') || undefined,
        unique: /^(1|true|yes)$/i.test(get('unique')),
      });
      created.push(item.item);
    } catch (e) { errors.push({ row: r + 1, error: e.message }); }
  }
  return { created, errors };
}

// ---------- item vendors (§20) ----------
export async function setItemVendor(scope, input = {}) {
  const sc = scopeOf(scope);
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const vendorId = idOf(input.vendorId ?? input.vendor_id, 'Vendor');
  await merch.getItem(sc, itemId);
  const v = await one('SELECT id FROM merch_vendors WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), vendorId]);
  if (!v) fail(404, 'Vendor not found');
  const primary = input.isPrimary || input.is_primary ? 1 : 0;
  await tx(async (db) => {
    if (primary) await db.run('UPDATE merch_item_vendors SET is_primary=0 WHERE workspace_id=? AND project_id=? AND item_id=?', [...sp(sc), itemId]);
    await db.run(`INSERT INTO merch_item_vendors (workspace_id, project_id, item_id, vendor_id, vendor_sku, lead_days, is_primary)
                  VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE vendor_sku=VALUES(vendor_sku), lead_days=VALUES(lead_days), is_primary=VALUES(is_primary)`,
      [...sp(sc), itemId, vendorId, input.vendorSku ?? input.vendor_sku ?? null,
        input.leadDays != null && input.leadDays !== '' ? qtyInt(input.leadDays, { min: 0, label: 'Lead time (days)' }) : null, primary]);
  });
  return listItemVendors(sc, itemId);
}
export async function listItemVendors(scope, itemId) {
  const sc = scopeOf(scope);
  const id = idOf(itemId, 'Item');
  const rows = await q(`SELECT iv.*, v.name AS vendor_name FROM merch_item_vendors iv JOIN merch_vendors v
                        ON v.workspace_id=iv.workspace_id AND v.project_id=iv.project_id AND v.id=iv.vendor_id
                        WHERE iv.workspace_id=? AND iv.project_id=? AND iv.item_id=? ORDER BY iv.is_primary DESC, v.name`, [...sp(sc), id]);
  return rows.map((r) => ({
    vendorId: Number(r.vendor_id), vendorName: r.vendor_name, vendorSku: r.vendor_sku,
    leadDays: r.lead_days == null ? null : Number(r.lead_days), primary: Number(r.is_primary) === 1,
  }));
}

// ---------- reorder points per location + low stock (§35) ----------
export async function setLocationReorder(scope, input = {}) {
  const sc = scopeOf(scope);
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  await q(`INSERT INTO merch_location_reorder (workspace_id, project_id, item_id, location_id, reorder_point, order_up_to)
           VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE reorder_point=VALUES(reorder_point), order_up_to=VALUES(order_up_to)`,
    [...sp(sc), itemId, locationId,
      qtyInt(input.reorderPoint ?? input.reorder_point ?? 0, { min: 0, label: 'Reorder point' }),
      qtyInt(input.orderUpTo ?? input.order_up_to ?? 0, { min: 0, label: 'Order up to' })]);
  return { itemId, locationId };
}
export async function lowStock(scope, filter = {}) {
  const sc = scopeOf(scope);
  const rows = await q(
    `SELECT i.id, i.sku, i.name, i.reorder_point, i.reorder_up_to, s.location_id, s.on_hand,
            COALESCE(lr.reorder_point, i.reorder_point) AS eff_point, COALESCE(NULLIF(lr.order_up_to,0), i.reorder_up_to) AS eff_up_to,
            l.name AS location_name
     FROM merch_stock s
     JOIN merch_items i ON i.workspace_id=s.workspace_id AND i.project_id=s.project_id AND i.id=s.item_id
     JOIN merch_locations l ON l.workspace_id=s.workspace_id AND l.project_id=s.project_id AND l.id=s.location_id
     LEFT JOIN merch_location_reorder lr ON lr.workspace_id=s.workspace_id AND lr.project_id=s.project_id AND lr.item_id=s.item_id AND lr.location_id=s.location_id
     WHERE s.workspace_id=? AND s.project_id=? AND i.item_type='merch' AND i.status='active'
     ORDER BY i.name, l.name`, sp(sc));
  return rows
    .map((r) => ({ itemId: Number(r.id), sku: r.sku, name: r.name, locationId: Number(r.location_id), locationName: r.location_name, onHand: Number(r.on_hand), reorderPoint: Number(r.eff_point), orderUpTo: Number(r.eff_up_to) }))
    .filter((r) => r.reorderPoint > 0 && r.onHand <= r.reorderPoint)
    .filter((r) => !filter.locationId || r.locationId === Number(filter.locationId));
}

// ---------- purchase orders (§23/§35): drafts only, approval-gated, never sent ----------
const PO_FLOW = { draft: ['pending_approval', 'cancelled'], pending_approval: ['approved', 'cancelled'], approved: ['ordered', 'cancelled'], ordered: ['received', 'partially_received'], partially_received: ['received'], received: [], cancelled: [] };
export async function createPurchaseOrder(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'po_create');
  const vendorId = input.vendorId ?? input.vendor_id;
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (!lines.length || lines.length > 200) fail(400, 'A purchase order needs between 1 and 200 lines');
  const parsed = lines.map((l) => ({
    itemId: idOf(l.itemId ?? l.item_id, 'Item'),
    qty: qtyInt(l.qty, { label: 'Order quantity' }),
    unitCostCents: l.unitCost != null ? dollarsToCents(l.unitCost, { label: 'Unit cost' }) : null,
  }));
  const poId = await tx(async (db) => {
    const loc = await db.get('SELECT id FROM merch_locations WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), locationId]);
    if (!loc) fail(404, 'Location not found');
    if (vendorId != null && vendorId !== '') {
      const v = await db.get('SELECT id FROM merch_vendors WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), Number(vendorId)]);
      if (!v) fail(404, 'Vendor not found');
    }
    const r = await db.run('INSERT INTO merch_purchase_orders (workspace_id, project_id, vendor_id, location_id, expected_date, created_by) VALUES (?,?,?,?,?,?)',
      [...sp(sc), vendorId ? Number(vendorId) : null, locationId, input.expectedDate ?? input.expected_date ?? null, sc.userId]);
    const id = Number(r.insertId);
    for (const line of parsed) {
      const item = await db.get('SELECT cost_cents FROM merch_items WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), line.itemId]);
      if (!item) fail(404, 'Item not found');
      await db.run('INSERT INTO merch_po_lines (workspace_id, project_id, po_id, item_id, qty_ordered, unit_cost_cents) VALUES (?,?,?,?,?,?)',
        [...sp(sc), id, line.itemId, line.qty, line.unitCostCents ?? Number(item.cost_cents)]);
    }
    return id;
  });
  // Read back after commit: a pool read inside the tx cannot see its own uncommitted rows.
  return getPurchaseOrder(sc, poId);
}
export async function getPurchaseOrder(scope, poId) {
  const sc = scopeOf(scope);
  const id = idOf(poId, 'Purchase order');
  const po = await one('SELECT * FROM merch_purchase_orders WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), id]);
  if (!po) fail(404, 'Purchase order not found');
  const lines = await q(`SELECT pl.*, i.name, i.sku FROM merch_po_lines pl JOIN merch_items i
                         ON i.workspace_id=pl.workspace_id AND i.project_id=pl.project_id AND i.id=pl.item_id
                         WHERE pl.workspace_id=? AND pl.project_id=? AND pl.po_id=? ORDER BY pl.id`, [...sp(sc), id]);
  return {
    id: Number(po.id), vendorId: po.vendor_id == null ? null : Number(po.vendor_id),
    locationId: Number(po.location_id), status: po.status,
    expectedDate: po.expected_date, createdBy: po.created_by, approvedBy: po.approved_by,
    lines: lines.map((l) => ({
      id: Number(l.id), itemId: Number(l.item_id), name: l.name, sku: l.sku,
      qtyOrdered: Number(l.qty_ordered), qtyReceived: Number(l.qty_received),
      qtyDamaged: Number(l.qty_damaged), qtyWontFulfill: Number(l.qty_wont_fulfill),
      unitCostCents: Number(l.unit_cost_cents),
    })),
  };
}
export async function listPurchaseOrders(scope) {
  const sc = scopeOf(scope);
  const rows = await q('SELECT id FROM merch_purchase_orders WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 200', sp(sc));
  const out = [];
  for (const r of rows) out.push(await getPurchaseOrder(sc, r.id));
  return out;
}
export async function transitionPurchaseOrder(scope, input = {}) {
  const sc = scopeOf(scope);
  const po = await getPurchaseOrder(sc, input.id ?? input.poId ?? input.po_id);
  const to = String(input.to ?? input.status ?? '');
  if (!(PO_FLOW[po.status] || []).includes(to)) fail(400, `A ${po.status} purchase order cannot move to ${to}`);
  if (to === 'approved') await requireRole(sc, 'po_approve'); // approval is a manager act (§23)
  else await requireRole(sc, 'po_create');
  await q('UPDATE merch_purchase_orders SET status=? , approved_by=? WHERE workspace_id=? AND project_id=? AND id=?',
    [to, to === 'approved' ? sc.userId : po.approvedBy, ...sp(sc), po.id]);
  return getPurchaseOrder(sc, po.id);
}
// Auto-draft (§35): every low-stock item with a vendor becomes a draft PO line, split by
// vendor. Items with no vendor are reported back as skipped, never silently dropped.
export async function draftPurchaseOrders(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'po_create');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const low = (await lowStock(sc, { locationId })).filter((r) => r.locationId === locationId);
  const byVendor = new Map(); const skipped = [];
  for (const row of low) {
    const vendors = await listItemVendors(sc, row.itemId);
    const item = (await merch.getItem(sc, row.itemId)).item;
    const vendorId = vendors.find((v) => v.primary)?.vendorId ?? item.vendorId ?? null;
    if (!vendorId) { skipped.push({ itemId: row.itemId, name: row.name, reason: 'no vendor' }); continue; }
    const target = row.orderUpTo > row.onHand ? row.orderUpTo : Math.max(row.reorderPoint * 2, row.onHand + 1);
    if (!byVendor.has(vendorId)) byVendor.set(vendorId, []);
    byVendor.get(vendorId).push({ itemId: row.itemId, qty: target - row.onHand });
  }
  const created = [];
  for (const [vendorId, lines] of byVendor) {
    created.push(await createPurchaseOrder(sc, { vendorId, locationId, lines }));
  }
  return { created, skipped };
}
// Receiving against a PO (§24): partials stay open; damaged / won't-fulfill quantities
// are recorded on the line and never enter stock. Good quantities ride the engine's
// receiveStock, so weighted-average cost and the ledger stay the single truth (§14/§12).
export async function receivePurchaseOrder(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'receive');
  const po = await getPurchaseOrder(sc, input.id ?? input.poId ?? input.po_id);
  if (!['approved', 'ordered', 'partially_received'].includes(po.status)) fail(400, `Cannot receive against a ${po.status} purchase order`);
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (!lines.length) fail(400, 'Receiving needs at least one line');
  const good = [];
  for (const l of lines) {
    const poLine = po.lines.find((x) => x.id === Number(l.lineId ?? l.line_id) || x.itemId === Number(l.itemId ?? l.item_id));
    if (!poLine) fail(404, 'PO line not found');
    const received = qtyInt(l.qtyReceived ?? l.qty_received ?? 0, { min: 0, label: 'Received quantity' });
    const damaged = qtyInt(l.qtyDamaged ?? l.qty_damaged ?? 0, { min: 0, label: 'Damaged quantity' });
    const wont = qtyInt(l.qtyWontFulfill ?? l.qty_wont_fulfill ?? 0, { min: 0, label: "Won't-fulfill quantity" });
    if (received + damaged + wont > poLine.qtyOrdered - poLine.qtyReceived - poLine.qtyDamaged - poLine.qtyWontFulfill) {
      fail(400, `Line for ${poLine.name} accounts for more than was ordered`);
    }
    await q('UPDATE merch_po_lines SET qty_received=qty_received+?, qty_damaged=qty_damaged+?, qty_wont_fulfill=qty_wont_fulfill+? WHERE workspace_id=? AND project_id=? AND id=?',
      [received, damaged, wont, ...sp(sc), poLine.id]);
    if (received > 0) good.push({ itemId: poLine.itemId, qty: received, unitCostCents: poLine.unitCostCents });
  }
  let receipt = null;
  if (good.length) {
    receipt = await merch.receiveStock(sc, {
      locationId: po.locationId, vendorId: po.vendorId, reference: `PO-${po.id}`,
      lines: good.map((g) => ({ itemId: g.itemId, qty: String(g.qty), unitCost: (g.unitCostCents / 100).toFixed(2) })),
    });
  }
  const fresh = await getPurchaseOrder(sc, po.id);
  const done = fresh.lines.every((l) => l.qtyReceived + l.qtyDamaged + l.qtyWontFulfill >= l.qtyOrdered);
  const status = done ? 'received' : 'partially_received';
  await q('UPDATE merch_purchase_orders SET status=? WHERE workspace_id=? AND project_id=? AND id=?', [status, ...sp(sc), po.id]);
  return { purchaseOrder: await getPurchaseOrder(sc, po.id), receipt };
}

// ---------- scan (§13): one code -> the whole item picture ----------
export async function scanLookup(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'scan');
  const code = str(input.code ?? input.q ?? '', { max: 64, min: 1, label: 'Barcode or SKU' });
  const found = await one(
    `SELECT i.id FROM merch_items i
     LEFT JOIN merch_item_barcodes b ON b.workspace_id=i.workspace_id AND b.project_id=i.project_id AND b.item_id=i.id
     WHERE i.workspace_id=? AND i.project_id=? AND (b.barcode=? OR i.sku=? OR i.unique_number=?) LIMIT 1`,
    [...sp(sc), code, code, code]);
  if (!found) fail(404, 'No item matches that code');
  const view = await getShelfItem(sc, found.id);
  const onOrder = await q(
    `SELECT pl.po_id, pl.qty_ordered, pl.qty_received, po.expected_date, po.status FROM merch_po_lines pl
     JOIN merch_purchase_orders po ON po.workspace_id=pl.workspace_id AND po.project_id=pl.project_id AND po.id=pl.po_id
     WHERE pl.workspace_id=? AND pl.project_id=? AND pl.item_id=? AND po.status IN ('draft','pending_approval','approved','ordered','partially_received')`,
    [...sp(sc), view.item.id]);
  const lastCount = view.movements.filter((m) => m.kind === 'count').at(-1) || null;
  const lastPrice = view.movements.filter((m) => m.kind === 'price_change').at(-1) || null;
  const locationId = input.locationId ?? input.location_id;
  return {
    ...view,
    stockHere: locationId ? (view.stock.find((s) => s.locationId === Number(locationId))?.onHand ?? 0) : null,
    onOrder: onOrder.map((r) => ({ poId: Number(r.po_id), qtyOpen: Number(r.qty_ordered) - Number(r.qty_received), expectedDate: r.expected_date, status: r.status })),
    lastCount: lastCount ? { countedQty: lastCount.countedQty, at: lastCount.createdAt } : null,
    lastPriceChange: lastPrice ? { beforeCents: lastPrice.priceBeforeCents, afterCents: lastPrice.priceAfterCents, reason: lastPrice.reason, at: lastPrice.createdAt } : null,
  };
}
export async function shelfPriceChange(scope, input = {}) {
  const sc = scopeOf(scope);
  const role = await shelfRoleFor(sc);
  const reasonCode = String(input.reasonCode ?? input.reason_code ?? '');
  if (!PRICE_REASON_CODES.includes(reasonCode)) fail(400, 'Reason code must be one of: ' + PRICE_REASON_CODES.join(', '));
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const item = (await merch.getItem(sc, itemId)).item;
  const newCents = dollarsToCents(input.price, { label: 'New price' });
  const guard = priceChangeGuard(role, item.priceCents, newCents, { maxDownPct: Number(input.maxDownPct ?? 20) });
  if (!guard.ok) fail(403, `Price change refused for role ${role}: ${guard.code}`);
  const note = input.note ? str(input.note, { max: 120, label: 'Note' }) : '';
  return merch.changePrice(sc, { itemId, price: input.price, reason: note ? `${reasonCode}: ${note}` : reasonCode });
}

// ---------- labels (§§27-31): one data source for item + shelf-edge labels ----------
export async function labelData(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'labels');
  const kind = String(input.kind ?? 'item');
  if (!['item', 'shelf'].includes(kind)) fail(400, "Label kind must be 'item' or 'shelf'");
  const ids = (input.itemIds ?? input.item_ids ?? []).map((x) => idOf(x, 'Item'));
  if (!ids.length || ids.length > 500) fail(400, 'Pick between 1 and 500 items for labels');
  const out = [];
  for (const id of ids) {
    const view = await getShelfItem(sc, id);
    out.push({
      kind, name: view.item.name, sku: view.item.sku, uniqueNumber: view.item.uniqueNumber,
      barcode: view.barcodes.find((b) => b.primary)?.barcode ?? view.barcodes[0]?.barcode ?? view.item.sku,
      priceCents: view.item.priceCents, binLocation: view.item.binLocation,
    });
  }
  return out;
}

// ---------- checkout & returns (§32/§33) ----------
async function moveStock(db, sc, { itemId, locationId, delta, kind, reason, refType, refId }) {
  const item = await db.get('SELECT * FROM merch_items WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE', [...sp(sc), itemId]);
  if (!item) fail(404, 'Item not found');
  const cur = await db.get('SELECT on_hand FROM merch_stock WHERE workspace_id=? AND project_id=? AND item_id=? AND location_id=? FOR UPDATE', [...sp(sc), itemId, locationId]);
  const before = cur ? Number(cur.on_hand) : 0;
  const after = before + delta;
  if (after < 0) fail(400, 'Not enough stock on hand');
  await db.run(`INSERT INTO merch_stock (workspace_id, project_id, item_id, location_id, on_hand) VALUES (?,?,?,?,?)
                ON DUPLICATE KEY UPDATE on_hand=VALUES(on_hand)`, [...sp(sc), itemId, locationId, after]);
  const r = await db.run(`INSERT INTO merch_movements (workspace_id, project_id, item_id, location_id, kind, qty_delta, qty_after,
                            unit_cost_cents, unit_price_cents, reason, ref_type, ref_id, actor_user_id)
                          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [...sp(sc), itemId, locationId, kind, delta, after, Number(item.cost_cents), Number(item.price_cents), reason ?? null, refType ?? null, refId ?? null, sc.userId]);
  return { movementId: Number(r.insertId), qtyAfter: after, item };
}
export async function checkout(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'checkout');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (!lines.length || lines.length > 100) fail(400, 'A sale needs between 1 and 100 lines');
  const parsed = lines.map((l) => ({ itemId: idOf(l.itemId ?? l.item_id, 'Item'), qty: qtyInt(l.qty, { label: 'Sold quantity' }) }));
  return tx(async (db) => {
    const loc = await db.get('SELECT id FROM merch_locations WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), locationId]);
    if (!loc) fail(404, 'Location not found');
    const r = await db.run('INSERT INTO merch_sales (workspace_id, project_id, location_id, sold_by) VALUES (?,?,?,?)', [...sp(sc), locationId, sc.userId]);
    const saleId = Number(r.insertId);
    let revenue = 0; let cost = 0;
    const outLines = [];
    for (const line of parsed) {
      const mv = await moveStock(db, sc, { itemId: line.itemId, locationId, delta: -line.qty, kind: 'sale', reason: 'Checkout sale', refType: 'sale', refId: saleId });
      revenue += line.qty * Number(mv.item.price_cents); cost += line.qty * Number(mv.item.cost_cents);
      await db.run('INSERT INTO merch_sale_lines (workspace_id, project_id, sale_id, item_id, qty, unit_price_cents, unit_cost_cents) VALUES (?,?,?,?,?,?,?)',
        [...sp(sc), saleId, line.itemId, line.qty, Number(mv.item.price_cents), Number(mv.item.cost_cents)]);
      outLines.push({ itemId: line.itemId, qty: line.qty, unitPriceCents: Number(mv.item.price_cents), unitCostCents: Number(mv.item.cost_cents) });
    }
    await db.run('UPDATE merch_sales SET revenue_cents=?, cost_cents=?, margin_cents=? WHERE workspace_id=? AND project_id=? AND id=?',
      [revenue, cost, revenue - cost, ...sp(sc), saleId]);
    return { id: saleId, locationId, revenueCents: revenue, costCents: cost, marginCents: revenue - cost, lines: outLines };
  });
}
export async function createReturn(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'return');
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const qty = qtyInt(input.qty, { label: 'Returned quantity' });
  const disposition = String(input.disposition ?? '');
  if (!RETURN_DISPOSITIONS.includes(disposition)) fail(400, 'Disposition must be one of: ' + RETURN_DISPOSITIONS.join(', '));
  const reasonCode = String(input.reasonCode ?? input.reason_code ?? '');
  if (!RETURN_REASON_CODES.includes(reasonCode)) fail(400, 'Reason code must be one of: ' + RETURN_REASON_CODES.join(', '));
  return tx(async (db) => {
    const r = await db.run('INSERT INTO merch_returns (workspace_id, project_id, sale_id, item_id, location_id, qty, disposition, reason_code, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [...sp(sc), input.saleId ?? input.sale_id ?? null, itemId, locationId, qty, disposition, reasonCode, sc.userId]);
    // Only 'restock' re-enters sellable stock; write-off and quarantine stay out (§33).
    if (disposition === 'restock') {
      await moveStock(db, sc, { itemId, locationId, delta: qty, kind: 'return', reason: `Return (${reasonCode})`, refType: 'return', refId: Number(r.insertId) });
    }
    return { id: Number(r.insertId), itemId, locationId, qty, disposition, reasonCode };
  });
}
export async function shelfAdjust(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'adjust');
  const reasonCode = String(input.reasonCode ?? input.reason_code ?? '');
  if (!ADJUST_REASON_CODES.includes(reasonCode)) fail(400, 'Reason code must be one of: ' + ADJUST_REASON_CODES.join(', '));
  return merch.adjustStock(sc, { ...input, reason: input.reason ? `${reasonCode}: ${input.reason}` : reasonCode });
}
// A for-sale item pulled for a job (§0): stock leaves the Shelf, the movement carries the
// job reference, and Stock Room reports never see it as a sale — margin stays clean.
export async function transferToJob(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'adjust');
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const qty = qtyInt(input.qty, { label: 'Quantity' });
  const jobRef = str(input.jobRef ?? input.job_ref ?? '', { max: 100, min: 1, label: 'Job reference' });
  const reason = str(input.reason ?? '', { max: 200, min: 1, label: 'Reason' });
  return tx(async (db) => moveStock(db, sc, { itemId, locationId, delta: -qty, kind: 'transfer', reason: `${reason} (job ${jobRef})`, refType: 'job', refId: null }));
}

// ---------- count sessions (§34): counted first, approved before levels change ----------
export async function createCountSession(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'count_enter');
  const locationId = idOf(input.locationId ?? input.location_id, 'Location');
  const kind = String(input.kind ?? 'cycle');
  if (!['cycle', 'full'].includes(kind)) fail(400, "Count kind must be 'cycle' or 'full'");
  const departmentId = input.departmentId ?? input.department_id ?? null;
  const categoryId = input.categoryId ?? input.category_id ?? null;
  const sessionId = await tx(async (db) => {
    const loc = await db.get('SELECT id FROM merch_locations WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), locationId]);
    if (!loc) fail(404, 'Location not found');
    const r = await db.run('INSERT INTO merch_count_sessions (workspace_id, project_id, location_id, department_id, category_id, kind, created_by) VALUES (?,?,?,?,?,?,?)',
      [...sp(sc), locationId, departmentId, categoryId, kind, sc.userId]);
    const id = Number(r.insertId);
    const stock = await db.all(
      `SELECT s.item_id, s.on_hand FROM merch_stock s JOIN merch_items i
       ON i.workspace_id=s.workspace_id AND i.project_id=s.project_id AND i.id=s.item_id
       WHERE s.workspace_id=? AND s.project_id=? AND s.location_id=? AND i.item_type='merch'
         AND (? IS NULL OR i.department_id=?) AND (? IS NULL OR i.category_id=?)`,
      [...sp(sc), locationId, departmentId, departmentId, categoryId, categoryId]);
    for (const row of stock) {
      await db.run('INSERT INTO merch_count_lines (workspace_id, project_id, session_id, item_id, expected_qty) VALUES (?,?,?,?,?)',
        [...sp(sc), id, Number(row.item_id), Number(row.on_hand)]);
    }
    return id;
  });
  return countSessionView(sc, sessionId);
}
export async function countSessionView(scope, sessionId) {
  const sc = scopeOf(scope);
  const id = idOf(sessionId, 'Count session');
  const s = await one('SELECT * FROM merch_count_sessions WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), id]);
  if (!s) fail(404, 'Count session not found');
  const lines = await q(`SELECT cl.*, i.name, i.sku, i.cost_cents FROM merch_count_lines cl JOIN merch_items i
                         ON i.workspace_id=cl.workspace_id AND i.project_id=cl.project_id AND i.id=cl.item_id
                         WHERE cl.workspace_id=? AND cl.project_id=? AND cl.session_id=? ORDER BY i.name`, [...sp(sc), id]);
  const mapped = lines.map((l) => {
    const expected = Number(l.expected_qty);
    const counted = l.counted_qty == null ? null : Number(l.counted_qty);
    return {
      id: Number(l.id), itemId: Number(l.item_id), name: l.name, sku: l.sku, expectedQty: expected,
      countedQty: counted, varianceQty: counted == null ? null : counted - expected,
      varianceCents: counted == null ? null : (counted - expected) * Number(l.cost_cents),
      countedBy: l.counted_by,
    };
  });
  return {
    id: Number(s.id), locationId: Number(s.location_id), departmentId: s.department_id, categoryId: s.category_id,
    kind: s.kind, status: s.status,
    varianceCents: mapped.reduce((a, l) => a + (l.varianceCents ?? 0), 0),
    lines: mapped,
  };
}
export async function listCountSessions(scope) {
  const sc = scopeOf(scope);
  const rows = await q('SELECT id FROM merch_count_sessions WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', sp(sc));
  const out = [];
  for (const r of rows) out.push(await countSessionView(sc, r.id));
  return out;
}
export async function enterCount(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'count_enter');
  const sessionId = idOf(input.sessionId ?? input.session_id, 'Count session');
  const itemId = idOf(input.itemId ?? input.item_id, 'Item');
  const countedQty = qtyInt(input.countedQty ?? input.counted_qty, { min: 0, label: 'Counted quantity' });
  const s = await one('SELECT status FROM merch_count_sessions WHERE workspace_id=? AND project_id=? AND id=?', [...sp(sc), sessionId]);
  if (!s) fail(404, 'Count session not found');
  if (s.status !== 'open') fail(400, `A ${s.status} count session cannot be edited`);
  const r = await q('UPDATE merch_count_lines SET counted_qty=?, counted_by=? WHERE workspace_id=? AND project_id=? AND session_id=? AND item_id=?',
    [countedQty, sc.userId, ...sp(sc), sessionId, itemId]);
  if (!r.affectedRows) fail(404, 'That item is not in this count session');
  return countSessionView(sc, sessionId);
}
export async function approveCountSession(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'count_approve'); // levels change only on a manager's approval (§34)
  const sessionId = idOf(input.sessionId ?? input.session_id ?? input.id, 'Count session');
  const view = await countSessionView(sc, sessionId);
  if (view.status !== 'open') fail(400, `A ${view.status} count session cannot be approved`);
  for (const line of view.lines) {
    if (line.countedQty == null) continue;
    if (line.countedQty !== line.expectedQty) {
      await merch.countStock(sc, { itemId: line.itemId, locationId: view.locationId, countedQty: String(line.countedQty), reason: `Count session ${sessionId} approved` });
    }
  }
  await q("UPDATE merch_count_sessions SET status='approved', approved_by=? WHERE workspace_id=? AND project_id=? AND id=?", [sc.userId, ...sp(sc), sessionId]);
  return countSessionView(sc, sessionId);
}
export async function rejectCountSession(scope, input = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'count_approve');
  const sessionId = idOf(input.sessionId ?? input.session_id ?? input.id, 'Count session');
  const view = await countSessionView(sc, sessionId);
  if (view.status !== 'open') fail(400, `A ${view.status} count session cannot be rejected`);
  await q("UPDATE merch_count_sessions SET status='rejected' WHERE workspace_id=? AND project_id=? AND id=?", [...sp(sc), sessionId]);
  return countSessionView(sc, sessionId);
}

// ---------- reports (§§10/14/39/40): real numbers from the ledger + stock ----------
export async function shelfReports(scope, { days = 365 } = {}) {
  const sc = scopeOf(scope);
  await requireRole(sc, 'reports');
  const since = new Date(Date.now() - days * DAY_MS);
  const deptRows = await q(
    `SELECT i.department_id, d.name AS dept_name,
            COALESCE(SUM(CASE WHEN m.kind='sale' THEN -m.qty_delta ELSE 0 END),0) AS units_sold,
            COALESCE(SUM(CASE WHEN m.kind='sale' THEN -m.qty_delta * (m.unit_price_cents - m.unit_cost_cents) ELSE 0 END),0) AS margin_cents,
            COALESCE(SUM(CASE WHEN m.kind='sale' THEN -m.qty_delta * m.unit_price_cents ELSE 0 END),0) AS revenue_cents
     FROM merch_items i
     LEFT JOIN merch_departments d ON d.workspace_id=i.workspace_id AND d.project_id=i.project_id AND d.id=i.department_id
     LEFT JOIN merch_movements m ON m.workspace_id=i.workspace_id AND m.project_id=i.project_id AND m.item_id=i.id AND m.created_at>=?
     WHERE i.workspace_id=? AND i.project_id=? AND i.item_type='merch'
     GROUP BY i.department_id, d.name`, [since, ...sp(sc)]);
  const stockRows = await q(
    `SELECT i.department_id, COALESCE(SUM(s.on_hand),0) AS units, COALESCE(SUM(s.on_hand * i.cost_cents),0) AS value_cost
     FROM merch_stock s JOIN merch_items i ON i.workspace_id=s.workspace_id AND i.project_id=s.project_id AND i.id=s.item_id
     WHERE s.workspace_id=? AND s.project_id=? AND i.item_type='merch' GROUP BY i.department_id`, sp(sc));
  const stockByDept = new Map(stockRows.map((r) => [r.department_id ?? '', { units: Number(r.units), valueCost: Number(r.value_cost) }]));
  const departments = deptRows.map((r) => {
    const stock = stockByDept.get(r.department_id ?? '') || { units: 0, valueCost: 0 };
    const margin = Number(r.margin_cents);
    return {
      departmentId: r.department_id == null ? null : Number(r.department_id),
      name: r.dept_name || 'Unfiled',
      unitsSold: Number(r.units_sold), revenueCents: Number(r.revenue_cents), marginCents: margin,
      onHandUnits: stock.units, inventoryCostCents: stock.valueCost,
      gmroi: gmroi(margin, stock.valueCost),
      sellThroughPct: sellThroughPct(Number(r.units_sold), stock.units),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const itemSales = await q(
    `SELECT i.id, i.name, i.sku, COALESCE(SUM(-m.qty_delta),0) AS units, COALESCE(SUM(-m.qty_delta * (m.unit_price_cents - m.unit_cost_cents)),0) AS margin_cents
     FROM merch_items i JOIN merch_movements m ON m.workspace_id=i.workspace_id AND m.project_id=i.project_id AND m.item_id=i.id AND m.kind='sale' AND m.created_at>=?
     WHERE i.workspace_id=? AND i.project_id=? AND i.item_type='merch' GROUP BY i.id, i.name, i.sku ORDER BY units DESC, margin_cents DESC`,
    [since, ...sp(sc)]);
  const items = [];
  for (const r of itemSales) {
    const view = await merch.getItem(sc, r.id);
    const onHand = view.stock.reduce((a, s) => a + s.onHand, 0);
    items.push({
      itemId: Number(r.id), name: r.name, sku: r.sku, unitsSold: Number(r.units), marginCents: Number(r.margin_cents),
      onHand, sellThroughPct: sellThroughPct(Number(r.units), onHand),
    });
  }
  // Dead stock (§40/§50-lite): on hand, no sale in 90 days; age from the last receipt
  // (or item creation), bucketed 30/60/90+ with the dollars tied up.
  const deadRows = await q(
    `SELECT i.id, i.name, i.sku, COALESCE(SUM(s.on_hand),0) AS units, i.cost_cents,
            (SELECT MAX(m2.created_at) FROM merch_movements m2 WHERE m2.workspace_id=i.workspace_id AND m2.project_id=i.project_id AND m2.item_id=i.id AND m2.kind='receive') AS last_receipt,
            i.created_at
     FROM merch_items i JOIN merch_stock s ON s.workspace_id=i.workspace_id AND s.project_id=i.project_id AND s.item_id=i.id
     WHERE i.workspace_id=? AND i.project_id=? AND i.item_type='merch' AND i.status='active'
       AND NOT EXISTS (SELECT 1 FROM merch_movements ms WHERE ms.workspace_id=i.workspace_id AND ms.project_id=i.project_id AND ms.item_id=i.id AND ms.kind='sale' AND ms.created_at>=?)
     GROUP BY i.id, i.name, i.sku, i.cost_cents, i.created_at HAVING units>0`,
    [...sp(sc), new Date(Date.now() - 90 * DAY_MS)]);
  const deadStock = deadRows.map((r) => {
    const anchor = r.last_receipt ? new Date(r.last_receipt) : new Date(r.created_at);
    const ageDays = Math.max(0, Math.floor((Date.now() - anchor.getTime()) / DAY_MS));
    return {
      itemId: Number(r.id), name: r.name, sku: r.sku, units: Number(r.units),
      tiedUpCents: Number(r.units) * Number(r.cost_cents), ageDays,
      bucket: ageDays > 90 ? '90+' : ageDays > 60 ? '60-90' : ageDays > 30 ? '30-60' : '0-30',
    };
  }).sort((a, b) => b.tiedUpCents - a.tiedUpCents);
  const totals = departments.reduce((a, d) => ({
    revenueCents: a.revenueCents + d.revenueCents, marginCents: a.marginCents + d.marginCents,
    inventoryCostCents: a.inventoryCostCents + d.inventoryCostCents, unitsSold: a.unitsSold + d.unitsSold,
  }), { revenueCents: 0, marginCents: 0, inventoryCostCents: 0, unitsSold: 0 });
  return {
    days, departments, items,
    bestSellers: [...items].sort((a, b) => b.unitsSold - a.unitsSold).slice(0, 10),
    worstSellers: [...items].sort((a, b) => a.unitsSold - b.unitsSold).slice(0, 10),
    deadStock,
    deadStockTiedUpCents: deadStock.reduce((a, d) => a + d.tiedUpCents, 0),
    totals: { ...totals, gmroi: gmroi(totals.marginCents, totals.inventoryCostCents) },
    lowStock: await lowStock(sc),
  };
}
