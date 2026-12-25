// Merch Wave 1: engine store + ROS screens against a real database (own DB per run).
// Covers §9/§11 CRUD + scoping, §24 receiving with weighted-average cost (§14),
// §34 count variance, §26 price-change ledger, §25/§39 metrics with exact values,
// and the §0 rule that Merch and Stock Room items never mix in a section.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
process.env.MERCH = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const merch = await import('../src/merch/store.js');

let app, browser, owner, n = 0;
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({ logger: false });
  owner = await createWorkspaceWithOwner({ name: 'Ana', email: 'merch@example.com', password: 'owner-secret-123', workspaceName: 'Corner Store' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });
async function project() {
  const row = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [owner.workspaceId, 'Project ' + (++n), 'project' + n + '.example.com']);
  return { workspaceId: owner.workspaceId, userId: owner.userId, role: 'owner', projectId: row.insertId };
}

async function seededStore(s) {
  const location = await merch.createLocation(s, { name: 'Main Street' });
  const dept = await merch.createDepartment(s, { locationId: location.id, name: 'Grocery', defaultMarkupPct: '100' });
  const vendor = await merch.createVendor(s, { name: 'Bluegrass Wholesale', leadDays: '3' });
  return { location, dept, vendor };
}

test('locations, departments, vendors and items are created scoped; other projects see nothing', async () => {
  const s = await project();
  const { location, dept, vendor } = await seededStore(s);
  const item = await merch.createItem(s, {
    name: 'Trail Mix 16oz', barcode: '012345678905', itemType: 'merch',
    departmentId: dept.id, vendorId: vendor.id, cost: '5.00', price: '10.00', reorderPoint: '4',
  });
  assert.match(item.sku, /^MER-\d{6}$/); // auto-generated, store-prefixed (§11)
  assert.equal(item.costCents, 500);
  assert.equal(item.priceCents, 1000);
  assert.equal(item.markupPct, 100);
  assert.equal(item.marginPct, 50);

  const other = await project();
  assert.deepEqual(await merch.listItems(other, {}), []);
  await assert.rejects(merch.getItem(other, item.id), { statusCode: 404 });
  // References across the scope line are refused, not silently linked.
  await assert.rejects(merch.createItem(other, { name: 'X', itemType: 'merch', departmentId: dept.id }), { statusCode: 404 });
  await assert.rejects(merch.createItem(s, { name: 'Dup', sku: item.sku, itemType: 'merch' }), { statusCode: 409 });
  // The same SKU is fine in a different project.
  const twin = await merch.createItem(other, { name: 'Twin', sku: item.sku, itemType: 'merch' });
  assert.equal(twin.sku, item.sku);
  // Search finds by name, SKU and barcode (§13 lookup inputs).
  assert.equal((await merch.listItems(s, { q: 'trail' })).length, 1);
  assert.equal((await merch.listItems(s, { q: item.sku })).length, 1);
  assert.equal((await merch.listItems(s, { q: '012345678905' })).length, 1);
  assert.equal(location.name, 'Main Street');
});

test('receiving blends weighted-average cost, updates on-hand and writes the ledger (§24/§14)', async () => {
  const s = await project();
  const { location, vendor } = await seededStore(s);
  const item = await merch.createItem(s, { name: 'Coffee Beans 1lb', itemType: 'merch', price: '12.00' });
  const r1 = await merch.receiveStock(s, { locationId: location.id, vendorId: vendor.id, reference: 'PO-1', lines: [{ itemId: item.id, qty: '10', unitCost: '5.00' }] });
  assert.equal(r1.lines.length, 1);
  let view = await merch.getItem(s, item.id);
  assert.equal(view.item.costCents, 500);
  assert.equal(view.stock.find(r => r.locationId === location.id).onHand, 10);

  await merch.receiveStock(s, { locationId: location.id, reference: 'PO-2', lines: [{ itemId: item.id, qty: '10', unitCost: '7.00' }] });
  view = await merch.getItem(s, item.id);
  assert.equal(view.item.costCents, 600); // (10*500 + 10*700) / 20 — weighted average, §14
  assert.equal(view.stock.find(r => r.locationId === location.id).onHand, 20);
  const receives = view.movements.filter(m => m.kind === 'receive');
  assert.equal(receives.length, 2);
  assert.equal(receives[0].qtyDelta, 10);
  assert.equal(receives[0].qtyAfter, 10);
  assert.equal(receives[1].qtyAfter, 20);
  // A receipt cannot land in another project's location or carry another project's item.
  const other = await project();
  await assert.rejects(merch.receiveStock(other, { locationId: location.id, lines: [{ itemId: item.id, qty: '1', unitCost: '1.00' }] }), { statusCode: 404 });
  await assert.rejects(merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.id, qty: '0', unitCost: '1.00' }] }), { statusCode: 400 });
});

test('counts post the variance, adjustments demand a reason and stock cannot go negative (§34/§12)', async () => {
  const s = await project();
  const { location } = await seededStore(s);
  const item = await merch.createItem(s, { name: 'Honey Jar', itemType: 'merch', price: '8.00' });
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.id, qty: '20', unitCost: '4.00' }] });
  const counted = await merch.countStock(s, { itemId: item.id, locationId: location.id, countedQty: '17' });
  assert.equal(counted.qtyDelta, -3);
  assert.equal(counted.qtyAfter, 17);
  assert.equal(counted.countedQty, 17);
  let view = await merch.getItem(s, item.id);
  assert.equal(view.stock.find(r => r.locationId === location.id).onHand, 17);

  await assert.rejects(merch.adjustStock(s, { itemId: item.id, locationId: location.id, delta: '-2', reason: '' }), { statusCode: 400 });
  const adj = await merch.adjustStock(s, { itemId: item.id, locationId: location.id, delta: '-2', reason: 'Damaged jar' });
  assert.equal(adj.qtyAfter, 15);
  await assert.rejects(merch.adjustStock(s, { itemId: item.id, locationId: location.id, delta: '-100', reason: 'Nope' }), { statusCode: 400 });
  view = await merch.getItem(s, item.id);
  assert.equal(view.stock.find(r => r.locationId === location.id).onHand, 15);
  const kinds = view.movements.map(m => m.kind);
  assert.deepEqual(kinds, ['receive', 'count', 'adjust']); // append-only, in order
});

test('a price change is a ledger event with before/after, never a silent edit (§26)', async () => {
  const s = await project();
  await seededStore(s);
  const item = await merch.createItem(s, { name: 'Jam', itemType: 'merch', cost: '3.00', price: '10.00' });
  await assert.rejects(merch.changePrice(s, { itemId: item.id, price: '12.00', reason: '' }), { statusCode: 400 });
  const ev = await merch.changePrice(s, { itemId: item.id, price: '12.00', reason: 'regular reprice' });
  assert.equal(ev.priceBeforeCents, 1000);
  assert.equal(ev.priceAfterCents, 1200);
  const view = await merch.getItem(s, item.id);
  assert.equal(view.item.priceCents, 1200);
  assert.equal(view.item.markupPct, 300); // (1200-300)/300
  // updateItem must not move price or cost behind the ledger's back.
  await assert.rejects(merch.updateItem(s, { id: item.id, price: '1.00' }), { statusCode: 400 });
  const renamed = await merch.updateItem(s, { id: item.id, name: 'Jam — Seedless', reorderPoint: '2' });
  assert.equal(renamed.name, 'Jam — Seedless');
  assert.equal(renamed.priceCents, 1200);
});

test('metrics carry exact seeded values: item GMROI and the department rollup (§39/§10)', async () => {
  const s = await project();
  const { location, dept } = await seededStore(s);
  const item = await merch.createItem(s, {
    name: 'Granola', itemType: 'merch', departmentId: dept.id, cost: '5.00', price: '10.00',
  });
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: item.id, qty: '10', unitCost: '5.00' }] });
  await merch.recordSale(s, { itemId: item.id, locationId: location.id, qty: '4' });
  const m = await merch.itemMetrics(s, item.id);
  assert.equal(m.unitsSold, 4);
  assert.equal(m.marginCents, 2000); // 4 x (1000 - 500)
  assert.equal(m.inventoryCostCents, 3000); // 6 left x 500 average cost
  assert.equal(m.gmroi, 0.67);
  await assert.rejects(merch.recordSale(s, { itemId: item.id, locationId: location.id, qty: '99' }), { statusCode: 400 });

  const home = await merch.homeView(s);
  const loc = home.locations.find(l => l.id === location.id);
  const sec = loc.sections.merch;
  assert.equal(sec.units, 6);
  assert.equal(sec.valueCostCents, 3000);
  assert.equal(sec.valueRetailCents, 6000);
  assert.equal(sec.marginCents, 2000);
  assert.equal(sec.gmroi, 0.67);
  const drow = sec.departments.find(d => d.id === dept.id);
  assert.equal(drow.items, 1);
  assert.equal(drow.units, 6);
  assert.equal(drow.marginCents, 2000);
  assert.equal(drow.gmroi, 0.67);
  assert.equal(loc.sections.stock_room.units, 0);
});

test('merch and stock_room items live in separate sections on the one engine (§0)', async () => {
  const s = await project();
  const { location } = await seededStore(s);
  const sold = await merch.createItem(s, { name: 'Mug', itemType: 'merch', price: '9.00' });
  const used = await merch.createItem(s, { name: 'Paper Towels (case)', itemType: 'stock_room', cost: '18.00' });
  await merch.receiveStock(s, { locationId: location.id, lines: [{ itemId: sold.id, qty: '3', unitCost: '4.00' }, { itemId: used.id, qty: '2', unitCost: '18.00' }] });
  assert.deepEqual((await merch.listItems(s, { itemType: 'merch' })).map(i => i.id), [sold.id]);
  assert.deepEqual((await merch.listItems(s, { itemType: 'stock_room' })).map(i => i.id), [used.id]);
  const home = await merch.homeView(s);
  const loc = home.locations.find(l => l.id === location.id);
  assert.equal(loc.sections.merch.units, 3);
  assert.equal(loc.sections.stock_room.units, 2);
  assert.equal(loc.sections.stock_room.valueCostCents, 3600);
  await assert.rejects(merch.createItem(s, { name: 'Bad', itemType: 'both' }), { statusCode: 400 });
});

test('owner screens render and forms post through CSRF; a non-owner is refused', async () => {
  const s = await project();
  const home = '/ros/merch?project=' + s.projectId;
  const res = await browser.get(home);
  assert.equal(res.statusCode, 200, res.body.slice(0, 250));
  assert.match(res.body, /Merch/);
  // No CSRF token, no write (raw inject keeps the negative honest).
  const raw = await app.inject({ url: home, method: 'POST', payload: { action: 'location', name: 'Nope' }, headers: { cookie: browser.cookie() } });
  assert.equal(raw.statusCode, 403);
  const save = await browser.post(home, { action: 'location', name: 'Depot' });
  assert.equal(save.statusCode, 303, save.body.slice(0, 250));
  const list = await browser.get(home + '&format=json');
  assert.equal(list.json().view.locations.length, 1);
  const locId = list.json().view.locations[0].id;
  const itemSave = await browser.post(home, { action: 'item', name: 'Bottled Water', item_type: 'merch', price: '1.50', cost: '0.60' });
  assert.equal(itemSave.statusCode, 303, itemSave.body.slice(0, 250));
  const itemsPage = await browser.get('/ros/merch/items?project=' + s.projectId);
  assert.equal(itemsPage.statusCode, 200);
  assert.match(itemsPage.body, /Bottled Water/);
  const recv = await browser.post(home, { action: 'receive', location_id: locId, item_id: (await merch.listItems(s, {}))[0].id, qty: '12', unit_cost: '0.60' });
  assert.equal(recv.statusCode, 303, recv.body.slice(0, 250));
  assert.equal((await merch.listItems(s, {}))[0].onHand, 12);
  // Wrong project in the query is a 404, and an admin (not the owner) is refused outright.
  assert.equal((await browser.get('/ros/merch?project=' + (s.projectId + 999))).statusCode, 404);
  await q("UPDATE users SET role='admin' WHERE id=? AND workspace_id=?", [s.userId, s.workspaceId]);
  try {
    assert.equal((await browser.get(home)).statusCode, 403);
  } finally { await q("UPDATE users SET role='owner' WHERE id=? AND workspace_id=?", [s.userId, s.workspaceId]); }
});
