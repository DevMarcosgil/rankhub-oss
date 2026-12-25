// Shelf v1 against a real database (own DB per run, migration 892 over the 810 engine).
// Covers: categories/tags, variants + one-of-one unique numbers, CSV import, multi-vendor
// items, per-location reorder + low stock, PO lifecycle with approval gate, auto-draft POs
// split by vendor, partial receiving with damaged/won't-fulfill lines, the scan picture,
// the price guardrail in the store, checkout decrement + sale margin, return dispositions,
// count sessions that change nothing until a manager approves, department reports with
// exact margin/sell-through/GMROI, role gates, and the job-transfer rule (§0).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
process.env.MERCH = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const merch = await import('../src/merch/store.js');
const shelf = await import('../src/merch/shelf.js');

let app, browser, owner, n = 0;
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({ logger: false });
  owner = await createWorkspaceWithOwner({ name: 'Ana', email: 'shelf@example.com', password: 'owner-secret-123', workspaceName: 'Gorge Goods' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });
async function project() {
  const row = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [owner.workspaceId, 'Shelf ' + (++n), 'shelf' + n + '.example.com']);
  return { workspaceId: owner.workspaceId, userId: owner.userId, role: 'owner', projectId: row.insertId };
}
const asRole = (s, shelfRole) => ({ ...s, shelfRole });

async function seeded(s) {
  const location = await merch.createLocation(s, { name: 'Main Street' });
  const dept = await merch.createDepartment(s, { locationId: location.id, name: 'Grocery' });
  const vendor = await merch.createVendor(s, { name: 'Bluegrass Wholesale', leadDays: '3' });
  const vendor2 = await merch.createVendor(s, { name: 'River Supply', leadDays: '5' });
  return { location, dept, vendor, vendor2 };
}

test('categories nest under departments; tags attach; variants and one-of-one numbers (§9/§11)', async () => {
  const s = await project();
  const { dept } = await seeded(s);
  const cat = await shelf.createCategory(s, { departmentId: dept.id, name: 'Snacks' });
  assert.equal(cat.departmentId, dept.id);
  const parent = await shelf.createShelfItem(s, { name: 'Trail Mix', cost: '5.00', price: '10.00', departmentId: dept.id, categoryId: cat.id, description: 'House blend', binLocation: 'Aisle 3' });
  assert.equal(parent.item.categoryId, cat.id);
  assert.equal(parent.item.description, 'House blend');
  const variant = await shelf.createShelfItem(s, { name: 'Trail Mix — Spicy', cost: '5.50', price: '11.00', variantOfId: parent.item.id });
  assert.equal(variant.item.variantOfId, parent.item.id);
  const oneOff = await shelf.createShelfItem(s, { name: 'Vintage Denim Jacket', cost: '8.00', price: '24.00', unique: true });
  assert.match(oneOff.item.uniqueNumber, /^UQ-\d{6}$/);
  await shelf.setItemTags(s, { itemId: parent.item.id, tags: ['Local', 'local', 'Hiking'] });
  const view = await shelf.getShelfItem(s, parent.item.id);
  assert.deepEqual(view.tags, ['hiking', 'local']);
  // Scan finds the one-of-one piece by its unique number (§13).
  const scanned = await shelf.scanLookup(s, { code: oneOff.item.uniqueNumber });
  assert.equal(scanned.item.id, oneOff.item.id);
});

test('CSV import creates items and reports bad rows instead of hiding them (§11)', async () => {
  const s = await project();
  await seeded(s);
  const csv = 'name,sku,barcode,cost,price,unique\nCoffee,CF-1,111,6.00,12.00,\nMug,,,,9.00,1\nCoffee,CF-1,,6.00,12.00,';
  const out = await shelf.importItemsCsv(s, csv);
  assert.equal(out.created.length, 2);
  assert.equal(out.errors.length, 1); // duplicate SKU row, reported
  assert.match(out.created[1].uniqueNumber, /^UQ-/);
});

test('multi-vendor items, per-location reorder points and the low-stock list (§20/§35)', async () => {
  const s = await project();
  const { location, vendor, vendor2 } = await seeded(s);
  const item = await shelf.createShelfItem(s, { name: 'Honey', cost: '4.00', price: '8.00' });
  const vendors = await shelf.setItemVendor(s, { itemId: item.item.id, vendorId: vendor2.id, vendorSku: 'RS-HON-1', leadDays: '5', isPrimary: true });
  assert.equal(vendors[0].vendorId, vendor2.id);
  assert.equal(vendors[0].vendorSku, 'RS-HON-1');
  await shelf.setItemVendor(s, { itemId: item.item.id, vendorId: vendor.id });
  assert.equal((await shelf.listItemVendors(s, item.item.id)).length, 2);
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.item.id, qty: '3', unitCost: '4.00' }] });
  await shelf.setLocationReorder(s, { itemId: item.item.id, locationId: location.id, reorderPoint: 5, orderUpTo: 12 });
  const low = await shelf.lowStock(s);
  assert.equal(low.length, 1);
  assert.equal(low[0].onHand, 3);
  assert.equal(low[0].orderUpTo, 12);
});

test('PO lifecycle: approval is a manager act, partial receiving records damaged lines (§23/§24)', async () => {
  const s = await project();
  const { location, vendor } = await seeded(s);
  const item = await shelf.createShelfItem(s, { name: 'Jam', cost: '3.00', price: '7.00', vendorId: vendor.id });
  const po = await shelf.createPurchaseOrder(s, { vendorId: vendor.id, locationId: location.id, lines: [{ itemId: item.item.id, qty: 10, unitCost: '3.00' }] });
  assert.equal(po.status, 'draft');
  // A cashier cannot even create, and a dept employee cannot approve.
  await assert.rejects(shelf.createPurchaseOrder(asRole(s, 'cashier'), { locationId: location.id, lines: [{ itemId: item.item.id, qty: 1 }] }), { statusCode: 403 });
  await shelf.transitionPurchaseOrder(s, { id: po.id, to: 'pending_approval' });
  await assert.rejects(shelf.transitionPurchaseOrder(asRole(s, 'dept_employee'), { id: po.id, to: 'approved' }), { statusCode: 403 });
  await shelf.transitionPurchaseOrder(s, { id: po.id, to: 'approved' });
  await shelf.transitionPurchaseOrder(s, { id: po.id, to: 'ordered' });
  const part = await shelf.receivePurchaseOrder(s, { id: po.id, lines: [{ lineId: po.lines[0].id, qtyReceived: 6, qtyDamaged: 1, qtyWontFulfill: 0 }] });
  assert.equal(part.purchaseOrder.status, 'partially_received');
  assert.equal(part.purchaseOrder.lines[0].qtyReceived, 6);
  assert.equal(part.purchaseOrder.lines[0].qtyDamaged, 1);
  assert.equal((await merch.getItem(s, item.item.id)).stock.find((r) => r.locationId === location.id).onHand, 6); // damaged never entered stock
  const rest = await shelf.receivePurchaseOrder(s, { id: po.id, lines: [{ lineId: po.lines[0].id, qtyReceived: 3, qtyDamaged: 0, qtyWontFulfill: 0 }] });
  assert.equal(rest.purchaseOrder.status, 'received');
  assert.equal((await merch.getItem(s, item.item.id)).stock.find((r) => r.locationId === location.id).onHand, 9);
  // Illegal jumps are refused.
  await assert.rejects(shelf.transitionPurchaseOrder(s, { id: po.id, to: 'approved' }), { statusCode: 400 });
});

test('auto-draft POs split by vendor and skip vendorless items out loud (§35)', async () => {
  const s = await project();
  const { location, vendor, vendor2 } = await seeded(s);
  const a = await shelf.createShelfItem(s, { name: 'A Item', cost: '1.00', price: '2.00', vendorId: vendor.id, reorderPoint: '5', reorderUpTo: '10' });
  const b = await shelf.createShelfItem(s, { name: 'B Item', cost: '1.00', price: '2.00', vendorId: vendor2.id, reorderPoint: '5', reorderUpTo: '8' });
  const c = await shelf.createShelfItem(s, { name: 'C Item', cost: '1.00', price: '2.00', reorderPoint: '5', reorderUpTo: '8' });
  for (const it of [a, b, c]) await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: it.item.id, qty: '2', unitCost: '1.00' }] });
  const out = await shelf.draftPurchaseOrders(s, { locationId: location.id });
  assert.equal(out.created.length, 2);
  assert.deepEqual(out.created.map((p) => p.vendorId).sort(), [vendor.id, vendor2.id].sort());
  assert.equal(out.created.find((p) => p.vendorId === vendor.id).lines[0].qtyOrdered, 8); // up to 10, have 2
  assert.equal(out.skipped.length, 1);
  assert.equal(out.skipped[0].itemId, c.item.id);
});

test('scan picture + store-level price guardrail (§13/§26)', async () => {
  const s = await project();
  const { location } = await seeded(s);
  const item = await shelf.createShelfItem(s, { name: 'Water', cost: '0.60', price: '1.50', barcode: '999888' });
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.item.id, qty: '10', unitCost: '0.60' }] });
  const pic = await shelf.scanLookup(s, { code: '999888', locationId: location.id });
  assert.equal(pic.item.marginPct, 60);
  assert.equal(pic.stockHere, 10);
  assert.deepEqual(pic.onOrder, []);
  assert.equal(pic.lastCount, null);
  // Employee markdown within limit passes; a raise is refused at the store, not just hidden.
  const ev = await shelf.shelfPriceChange(asRole(s, 'dept_employee'), { itemId: item.item.id, price: '1.30', reasonCode: 'markdown' });
  assert.equal(ev.priceAfterCents, 130);
  await assert.rejects(shelf.shelfPriceChange(asRole(s, 'dept_employee'), { itemId: item.item.id, price: '2.00', reasonCode: 'correction' }), { statusCode: 403 });
  await assert.rejects(shelf.shelfPriceChange(s, { itemId: item.item.id, price: '2.00', reasonCode: 'because' }), { statusCode: 400 });
  const pic2 = await shelf.scanLookup(s, { code: '999888' });
  assert.equal(pic2.lastPriceChange.afterCents, 130);
  assert.equal(pic2.lastPriceChange.reason, 'markdown');
});

test('checkout decrements with margin on the sale; returns follow disposition (§32/§33)', async () => {
  const s = await project();
  const { location } = await seeded(s);
  const item = await shelf.createShelfItem(s, { name: 'Granola', cost: '5.00', price: '10.00' });
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.item.id, qty: '10', unitCost: '5.00' }] });
  const cashier = asRole(s, 'cashier');
  const sale = await shelf.checkout(cashier, { locationId: location.id, lines: [{ itemId: item.item.id, qty: 4 }] });
  assert.equal(sale.revenueCents, 4000);
  assert.equal(sale.costCents, 2000);
  assert.equal(sale.marginCents, 2000);
  assert.equal((await merch.getItem(s, item.item.id)).stock[0].onHand, 6);
  await assert.rejects(shelf.checkout(cashier, { locationId: location.id, lines: [{ itemId: item.item.id, qty: 99 }] }), { statusCode: 400 });
  // A stocking-crew login cannot run the register.
  await assert.rejects(shelf.checkout(asRole(s, 'stocking'), { locationId: location.id, lines: [{ itemId: item.item.id, qty: 1 }] }), { statusCode: 403 });
  const back = await shelf.createReturn(cashier, { itemId: item.item.id, locationId: location.id, qty: 1, disposition: 'restock', reasonCode: 'changed_mind', saleId: sale.id });
  assert.equal(back.disposition, 'restock');
  assert.equal((await merch.getItem(s, item.item.id)).stock[0].onHand, 7);
  await shelf.createReturn(cashier, { itemId: item.item.id, locationId: location.id, qty: 1, disposition: 'write_off', reasonCode: 'damaged' });
  assert.equal((await merch.getItem(s, item.item.id)).stock[0].onHand, 7); // write-off stays out of stock
});

test('count sessions change nothing until a manager approves; variance $ by session (§34)', async () => {
  const s = await project();
  const { location, dept } = await seeded(s);
  const item = await shelf.createShelfItem(s, { name: 'Honey Jar', cost: '4.00', price: '8.00', departmentId: dept.id });
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.item.id, qty: '20', unitCost: '4.00' }] });
  const session = await shelf.createCountSession(asRole(s, 'stocking'), { locationId: location.id, departmentId: dept.id, kind: 'cycle' });
  assert.equal(session.lines[0].expectedQty, 20);
  const entered = await shelf.enterCount(asRole(s, 'stocking'), { sessionId: session.id, itemId: item.item.id, countedQty: 17 });
  assert.equal(entered.lines[0].varianceQty, -3);
  assert.equal(entered.varianceCents, -1200); // 3 jars x $4 cost
  // Levels have NOT moved yet — approval is the gate.
  assert.equal((await merch.getItem(s, item.item.id)).stock[0].onHand, 20);
  await assert.rejects(shelf.approveCountSession(asRole(s, 'stocking'), { sessionId: session.id }), { statusCode: 403 });
  const approved = await shelf.approveCountSession(asRole(s, 'dept_head'), { sessionId: session.id });
  assert.equal(approved.status, 'approved');
  assert.equal((await merch.getItem(s, item.item.id)).stock[0].onHand, 17);
});

test('reports: exact department margin, sell-through, GMROI and dead stock (§§10/39/40)', async () => {
  const s = await project();
  const { location, dept } = await seeded(s);
  const item = await shelf.createShelfItem(s, { name: 'Granola', cost: '5.00', price: '10.00', departmentId: dept.id });
  const dead = await shelf.createShelfItem(s, { name: 'Old Calendar', cost: '2.00', price: '6.00', departmentId: dept.id });
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.item.id, qty: '10', unitCost: '5.00' }, { itemId: dead.item.id, qty: '5', unitCost: '2.00' }] });
  await shelf.checkout(s, { locationId: location.id, lines: [{ itemId: item.item.id, qty: 4 }] });
  const rep = await shelf.shelfReports(s);
  const d = rep.departments.find((x) => x.departmentId === dept.id);
  assert.equal(d.unitsSold, 4);
  assert.equal(d.marginCents, 2000);
  assert.equal(d.revenueCents, 4000);
  assert.equal(d.inventoryCostCents, 4000); // 6 granola x 500 + 5 calendars x 200
  assert.equal(d.gmroi, 0.5);
  assert.equal(d.sellThroughPct, 26.67); // 4 sold of 15 available
  assert.equal(rep.totals.gmroi, 0.5);
  const deadRow = rep.deadStock.find((x) => x.itemId === dead.item.id);
  assert.ok(deadRow);
  assert.equal(deadRow.tiedUpCents, 1000);
  assert.equal(rep.bestSellers[0].itemId, item.item.id);
  // Reports are a manager surface.
  await assert.rejects(shelf.shelfReports(asRole(s, 'cashier')), { statusCode: 403 });
});

test('labels carry barcode + price for item and shelf-edge kinds (§§27-31)', async () => {
  const s = await project();
  await seeded(s);
  const item = await shelf.createShelfItem(s, { name: 'Jam', cost: '3.00', price: '7.50', barcode: 'ABC123', binLocation: 'Aisle 1' });
  const [itemLabel] = await shelf.labelData(s, { kind: 'item', itemIds: [item.item.id] });
  assert.equal(itemLabel.barcode, 'ABC123');
  assert.equal(itemLabel.priceCents, 750);
  const [shelfLabel] = await shelf.labelData(s, { kind: 'shelf', itemIds: [item.item.id] });
  assert.equal(shelfLabel.kind, 'shelf');
  assert.equal(shelfLabel.binLocation, 'Aisle 1');
});

test('a for-sale item pulled for a job leaves as a transfer, never a sale (§0)', async () => {
  const s = await project();
  const { location } = await seeded(s);
  const item = await shelf.createShelfItem(s, { name: 'Work Gloves', cost: '6.00', price: '12.00' });
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.item.id, qty: '5', unitCost: '6.00' }] });
  await shelf.transferToJob(s, { itemId: item.item.id, locationId: location.id, qty: 2, jobRef: '26-198', reason: 'Crew use on site' });
  const view = await merch.getItem(s, item.item.id);
  assert.equal(view.stock[0].onHand, 3);
  const mv = view.movements.at(-1);
  assert.equal(mv.kind, 'transfer');
  const metrics = await merch.itemMetrics(s, item.item.id);
  assert.equal(metrics.unitsSold, 0); // the transfer did not pollute sales margin
});

test('role assignment is a GM act and stored roles resolve (§§2-8)', async () => {
  const s = await project();
  await seeded(s);
  await assert.rejects(shelf.setShelfRole(asRole(s, 'dept_head'), { userId: 42, role: 'cashier' }), { statusCode: 403 });
  await shelf.setShelfRole(s, { userId: 4242, role: 'stocking' });
  const resolved = await shelf.shelfRoleFor({ workspaceId: s.workspaceId, projectId: s.projectId, userId: 4242 });
  assert.equal(resolved, 'stocking');
  assert.equal(await shelf.shelfRoleFor(s), 'gm'); // workspace owner
});

test('ROS Shelf pages render for the owner and POST through CSRF; Classic tool is registered', async () => {
  const s = await project();
  const home = await browser.get('/ros/merch?project=' + s.projectId);
  assert.equal(home.statusCode, 200, home.body.slice(0, 200));
  assert.match(home.body, /Shelf — Merchandising &amp; Inventory/);
  for (const p of ['scan', 'orders', 'checkout', 'reports', 'labels', 'counts']) {
    const res = await browser.get('/ros/shelf/' + p + '?project=' + s.projectId);
    assert.equal(res.statusCode, 200, `${p}: ${res.statusCode} ${res.body.slice(0, 150)}`);
  }
  const alias = await browser.get('/ros/shelf?project=' + s.projectId);
  assert.equal(alias.statusCode, 302);
  // No CSRF token, no write.
  const raw = await app.inject({ url: '/ros/shelf?project=' + s.projectId, method: 'POST', payload: { action: 'category', name: 'Nope' }, headers: { cookie: browser.cookie() } });
  assert.equal(raw.statusCode, 403);
  // A real POST through the browser helper (which carries CSRF) creates a location via
  // the Wave 1 form, then a Shelf count session page lists it.
  const save = await browser.post('/ros/merch?project=' + s.projectId, { action: 'location', name: 'Depot' });
  assert.equal(save.statusCode, 303, save.body.slice(0, 200));
  const { getTool } = await import('../src/tools/registry.js');
  assert.ok(getTool('field/shelf'), 'Classic field/shelf tool must be registered while MERCH is on');
});
