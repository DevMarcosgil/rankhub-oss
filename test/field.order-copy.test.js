// test/field.order-copy.test.js - Roofr walk lane L4 (RX-w4-24, 26, 31; migration 345): copy a material order, the job picker's list,
// and the purchase tax saved on an order (and, when ticked, on every catalog item). Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';
import { dbAvailable, resetTables } from './helpers.js';
import { setWorkspaceApps } from '../src/entitlements.js';
import { tx } from '../src/crm/store.js';
import { seedChart } from '../src/books/charts.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const copy = await import('../src/field/order-copy.js');
const orders = await import('../src/field/order.js');
const { jobProfit } = await import('../src/field/store.js');
const settings = await import('../src/field/settings.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

async function setup(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `ord-${workspaceId}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address) VALUES (?,?,?,?)', [workspaceId, scope.projectId, '26-01-Elm', '12 Elm St'])).insertId);
  const order = Number((await q("INSERT INTO field_material_orders (workspace_id, project_id, proposal_id, job_id, status, po_number, supplier_ref, sent_at, delivery_mode, delivery_address, notes_to_supplier) VALUES (?,?,NULL,?,'sent','PO-9','SUP-77',NOW(),'custom','5 Back Rd','Gate code 1234')", [workspaceId, scope.projectId, job])).insertId);
  await q('INSERT INTO field_material_order_lines (workspace_id, order_id, position, supplier, name, sku, qty, unit, unit_cost_cents) VALUES (?,?,0,?,?,?,?,?,?), (?,?,1,?,?,?,?,?,?)',
    [workspaceId, order, 'ABC', 'Shingles', 'S1', 30, 'bundle', 4500, workspaceId, order, 'ABC', 'Nails', null, 4, 'box', null]);
  return { scope, job, order };
}

test('copy: a new draft on the same job with the same lines; the supplier reference, PO and sent time are not copied', async () => {
  const t = await setup();
  const r = await copy.duplicateOrder(t.scope, { order_id: String(t.order) });
  assert.notEqual(r.id, t.order); assert.equal(r.status, 'draft'); assert.equal(r.lines, 2); assert.equal(r.copied_from, t.order);
  const [o] = await q('SELECT * FROM field_material_orders WHERE id=?', [r.id]);
  assert.equal(o.status, 'draft'); assert.equal(Number(o.job_id), t.job); assert.equal(o.po_number, null); assert.equal(o.supplier_ref, null); assert.equal(o.sent_at, null);
  assert.equal(o.delivery_address, '5 Back Rd'); assert.equal(o.notes_to_supplier, 'Gate code 1234');
  const lines = await q('SELECT name, qty, unit_cost_cents FROM field_material_order_lines WHERE order_id=? ORDER BY position', [r.id]);
  assert.deepEqual(lines.map(l => [l.name, Number(l.qty), l.unit_cost_cents == null ? null : Number(l.unit_cost_cents)]), [['Shingles', 30, 4500], ['Nails', 4, null]]);
  assert.equal((await q('SELECT status FROM field_material_orders WHERE id=?', [t.order]))[0].status, 'sent', 'the original is untouched');
});

test('copy: another workspace cannot copy it, and an unknown id is a 404', async () => {
  const a = await setup('a@example.com'); const b = await setup('b@example.com');
  await assert.rejects(() => copy.duplicateOrder(b.scope, { order_id: String(a.order) }), /not found/i);
  await assert.rejects(() => copy.duplicateOrder(a.scope, { order_id: '999999' }), /not found/i);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_material_orders'))[0].n), 2);
});

test('order charges: purchase tax per supplier and one flat delivery fee reach bills, Books and job profit once', async () => {
  const { scope, order, job } = await setup();
  await setWorkspaceApps(scope.workspaceId, ['field', 'books'], { source: 'owner' });
  await tx(db => seedChart(db, scope, 'contractor'));
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [scope.projectId]);
  await q('UPDATE field_jobs SET price_cents=200000 WHERE id=?', [job]);
  await q("UPDATE field_material_order_lines SET supplier='Beacon', unit_cost_cents=101 WHERE order_id=? AND name='Nails'", [order]);
  const named = await q('INSERT INTO field_tax_rates (workspace_id,project_id,name,rate_bp) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, 'Purchase 6.25', 625]);
  await assert.rejects(orders.saveOrderDetails(scope, { order_id: order, delivery_fee: '48.20' }), /supplier/i);
  await orders.saveOrderDetails(scope, { order_id: order, purchase_tax_rate_id: named.insertId, delivery_fee: '48.20', delivery_fee_supplier: 'Beacon' });
  const view = await orders.orderForRecord(scope, order);
  assert.equal(view.record.purchase_tax_pct, 6.25);
  assert.equal(view.totals.purchase_tax_cents, 8438 + 25);
  assert.equal(view.totals.delivery_fee_cents, 4820);
  assert.equal(view.totals.total_cents, 148687);
  assert.equal(orders.customerSafe(view).totals.total_cents, null);
  for (const full of [true, false]) {
    const { bytes } = await orders.orderPdfById(scope, order, { full });
    const pdf = await PDFDocument.load(bytes);
    const streams = pdf.getPages().flatMap(page => {
      const contents = page.node.Contents();
      return (contents instanceof PDFArray ? contents.asArray() : [contents]).map(ref => {
        const stream = pdf.context.lookup(ref);
        return Buffer.from(stream.dict.get(PDFName.of('Filter')) ? inflateSync(stream.contents) : stream.contents).toString('latin1');
      });
    }).join('\n');
    for (const label of ['Purchase tax (6.25%)', '$84.63', 'Delivery fee', '$48.20', 'Order total', '$1,486.87']) {
      assert.equal(streams.includes(Buffer.from(label).toString('hex').toUpperCase()), full, label);
    }
  }
  const draft = await copy.duplicateOrder(scope, { order_id: order });
  assert.equal((await orders.orderForRecord(scope, draft.id)).totals.total_cents, 148687);
  const other = await setup('other@example.com');
  await assert.rejects(orders.saveOrderDetails(other.scope, { order_id: order, delivery_fee: '10' }), /not found/i);
  await assert.rejects(orders.saveOrderDetails(other.scope, { order_id: other.order, purchase_tax_rate_id: named.insertId }), /tax rate/i);
  await orders.setOrderStatus(scope, { order_id: order, status: 'delivered' });
  const result = await orders.setOrderStatus(scope, { order_id: order, status: 'invoiced' });
  assert.deepEqual(result.bills.map(b => [b.supplier, b.amount_cents]).sort(), [['ABC', 143438], ['Beacon', 5249]]);
  assert.ok((await orders.setOrderStatus(scope, { order_id: order, status: 'invoiced' })).unchanged);
  const journal = await q(`SELECT COUNT(DISTINCT j.id) AS entries_count, SUM(l.debit_cents) AS debits, SUM(l.credit_cents) AS credits
    FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id JOIN field_ap a ON j.source_kind='bill' AND j.source_id=a.id
    WHERE a.material_order_id=? AND j.workspace_id=? AND j.project_id=?`, [order, scope.workspaceId, scope.projectId]);
  assert.deepEqual([journal[0].entries_count, journal[0].debits, journal[0].credits].map(Number), [2, 148687, 148687]);
  await assert.rejects(orders.saveOrderDetails(scope, { order_id: order, delivery_fee: '1' }), /final/);
  const row = (await jobProfit(scope)).rows.find(r => Number(r.id) === job);
  assert.equal(row.ap_cents, 148687);
  assert.equal(row.total_cost_cents, 148687);
  assert.equal(row.gross_profit_cents, 51313);
  assert.equal((await orders.orderForRecord(scope, order)).totals.total_cents, 148687);
});

test('order charges: the workspace switch refuses new charges and a legacy invoiced order retains its pretax total', async () => {
  const { scope, order } = await setup();
  await settings.setFeature(scope.workspaceId, 'jobs.material_order_charges', false);
  await assert.rejects(orders.saveOrderDetails(scope, { order_id: order, purchase_tax_pct: '5', delivery_fee: '1' }), /turned off/i);
  await orders.saveOrderDetails(scope, { order_id: order, po_number: 'PO-9B' });
  await q("UPDATE field_material_orders SET status='invoiced', purchase_tax_pct=6 WHERE id=?", [order]);
  const legacy = await orders.orderForRecord(scope, order);
  assert.equal(legacy.totals.purchase_tax_cents, 0);
  assert.equal(legacy.totals.total_cents, 135000);
});

test('job picker: newest jobs of this project only, capped', async () => {
  const a = await setup('a@example.com'); const b = await setup('b@example.com');
  for (let i = 0; i < 30; i++) await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address) VALUES (?,?,?,?)', [a.scope.workspaceId, a.scope.projectId, `26-01-J${i}`, 'x']);
  const list = await copy.recentJobs(a.scope);
  assert.equal(list.length, copy.RECENT_JOBS);
  assert.equal(list[0].job_code, '26-01-J29');
  assert.ok(!list.some(j => j.id === b.job));
});

test('purchase tax: saved on the order, and on every catalog item only when ticked', async () => {
  const t = await setup();
  await q("INSERT INTO field_catalog (workspace_id, project_id, name, type, measure_key, unit, tax_pct) VALUES (?,?,?,?,?,?,?)", [t.scope.workspaceId, t.scope.projectId, 'Item one', 'material', 'each', 'each', 0]);
  const saved = await orders.saveOrderDetails(t.scope, { order_id: String(t.order), purchase_tax_pct: '6' });
  assert.ok(saved.revision);
  assert.equal(Number((await q('SELECT purchase_tax_pct FROM field_material_orders WHERE id=?', [t.order]))[0].purchase_tax_pct), 6);
  assert.equal((await orders.orderForRecord(t.scope, t.order)).record.purchase_tax_pct, 6, 'the page reads the saved tax');
  assert.deepEqual((await q('SELECT tax_pct FROM field_catalog')).map(r => Number(r.tax_pct)), [0], 'not applied to the catalog without the tick');
  await orders.saveOrderDetails(t.scope, { order_id: String(t.order), purchase_tax_pct: '7.25', apply_tax_to_catalog: '1' });
  assert.deepEqual((await q('SELECT tax_pct FROM field_catalog')).map(r => Number(r.tax_pct)), [7.25]);
  await assert.rejects(() => orders.saveOrderDetails(t.scope, { order_id: String(t.order), purchase_tax_pct: '40' }), /Purchase tax/);
});

test('apply-to-catalog needs money.edit, the permission the Catalog page enforces: 403 and the catalog is unchanged', async () => {
  const t = await setup();
  const team = await import('../src/field/team.js');
  await q('INSERT INTO field_catalog (workspace_id, project_id, name, type, measure_key, unit, tax_pct) VALUES (?,?,?,?,?,?,?)', [t.scope.workspaceId, t.scope.projectId, 'Item one', 'material', 'each', 'each', 0]);
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, 'office@example.com', 'x', 'office', 'member']);
  const role = await team.createRole(t.scope, { name: 'Office', permissions: ['jobs.view', 'jobs.edit'] });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  const office = { ...t.scope, userId: u.insertId };
  await assert.rejects(() => orders.saveOrderDetails(office, { order_id: String(t.order), purchase_tax_pct: '9', apply_tax_to_catalog: '1' }), (e) => e.statusCode === 403);
  assert.deepEqual((await q('SELECT tax_pct FROM field_catalog')).map(r => Number(r.tax_pct)), [0]);
  assert.equal(Number((await q('SELECT purchase_tax_pct FROM field_material_orders WHERE id=?', [t.order]))[0].purchase_tax_pct), 0, 'nothing was saved either');
});
