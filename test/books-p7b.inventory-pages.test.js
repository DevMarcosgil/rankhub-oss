// test/books-p7b.inventory-pages.test.js — Closeout 3c #105 regression: the Books › Inventory and
// Inventory Value pages crashed for every started book with "p7b.fmtQty is not a function"
// (src/tools/books-p7b.js called a module-private helper in src/books/p7b.js). This exercises the
// page path end to end: add an item, record stock, and read both pages back with quantities rendered.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { makeBook } = await import('./books-p7-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('inventory pages render quantities instead of crashing (fmtQty regression)', async () => {
  const t = await makeBook('p7b-inv-pages@example.com', { app });
  const post = async (url, body) => { const r = await t.b.post(url, body); return { status: r.statusCode, vm: /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };
  let r = await post(t.url('inventory'), {
    action: 'add-item', sku: 'SHG-TP', name: 'Tar paper roll', unit: 'roll', unit_cost: '10.00', reorder_at: '5',
    asset_account_id: await t.acct('1300'), expense_account_id: await t.acct('5000'), receipt_account_id: await t.acct('1000'),
  });
  assert.equal(r.status, 200, r.body);
  const page = await t.read('inventory');
  assert.equal(page.state, 'ok', JSON.stringify(page).slice(0, 300));
  const item = page.extra.items.find((x) => x.sku === 'SHG-TP');
  assert.ok(item, 'the added item is listed');

  r = await post(t.url('inventory'), { action: 'record-move', item_id: item.id, reason: 'in', moved_on: '2026-06-01', quantity: '2.5' });
  assert.equal(r.status, 200, r.body);

  const inv = await t.read('inventory');
  assert.equal(inv.state, 'ok');
  const row = inv.tables[0].rows.find((x) => x.sku === 'SHG-TP');
  assert.ok(row, 'inventory table lists the item');
  assert.equal(row.quantity, '2.5', 'on-hand quantity renders through fmtQty');
  assert.equal(row.value, '25.00');
  assert.equal(row.status, 'Reorder', 'below the reorder point reads as low stock');

  const val = await t.read('inventory-value');
  assert.equal(val.state, 'ok');
  const vrow = val.tables[0].rows.find((x) => x.sku === 'SHG-TP');
  assert.ok(vrow, 'valuation table lists the item');
  assert.equal(vrow.quantity, '2.5');
  assert.equal(val.kpis[0].value, '$25.00');
});

test('fmtQty is exported from the books p7b module', async () => {
  const p7b = await import('../src/books/p7b.js');
  assert.equal(typeof p7b.fmtQty, 'function');
  assert.equal(p7b.fmtQty(2500), '2.5');
  assert.equal(p7b.fmtQty(2000), '2');
  assert.equal(p7b.fmtQty(0), '0');
  assert.equal(p7b.fmtQty(-1500), '-1.5');
});
