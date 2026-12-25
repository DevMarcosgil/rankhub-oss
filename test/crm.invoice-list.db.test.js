// test/crm.invoice-list.db.test.js - Roofr walk lane K (migration 333), database: the invoice list tab (derived statuses,
// filter, search), saved defaults landing on a new invoice and the next number, a lower number that would repeat one being
// refused, the customer-copy choices changing the PDF, the CSV route, and the material order delete guard.
// Run alone: TEST_DATABASE_URL=.../rankhub_test_invlistk node --test test/crm.invoice-list.db.test.js. Figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const defaults = await import('../src/crm/invoice-defaults.js');
const orders = await import('../src/field/order-list.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS invoice list k' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'invoice-list-k.example']);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const scope = { workspaceId, projectId: p.insertId, userId };
  const c = await crm.createContactTx(scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  return { b, scope, contact: c, url: (extra = '') => `/crm/payments?format=json&project=${p.insertId}${extra}` };
}
const draftWithLine = async (t, o = {}) => {
  const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Reroof', tax_rate: '6', ...o });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Shingles', quantity: '10', unit_price: '100.00' });
  return d.id;
};

test('defaults land on a new invoice, the next number is used, and a repeat is refused', async () => {
  const t = await setup();
  await defaults.saveDefaults(t.scope, { default_memo: 'Thank you for your business', default_footer: 'Pay within 15 days', starting_number: '2001' });
  const a = await draftWithLine(t);
  const doc = await pay.readDocument(t.scope, a);
  assert.equal(doc.memo, 'Thank you for your business'); assert.equal(doc.footer, 'Pay within 15 days');
  await pay.finalize(t.scope, { document_id: a });
  assert.equal((await pay.readDocument(t.scope, a)).number, 'INV-2001');
  const b2 = await draftWithLine(t); await pay.finalize(t.scope, { document_id: b2 });
  assert.equal((await pay.readDocument(t.scope, b2)).number, 'INV-2002');
  await assert.rejects(() => defaults.saveDefaults(t.scope, { starting_number: '2001' }), /repeat/);
  assert.equal((await defaults.readDefaults(t.scope)).next_number, 2003, 'a refused change leaves the counter alone');
  await defaults.saveDefaults(t.scope, { default_memo: '', default_footer: '', starting_number: '5000' });
  const c = await draftWithLine(t);
  assert.equal((await pay.readDocument(t.scope, c)).memo, '', 'clearing the default leaves new invoices without a memo');
});

test('the Invoices tab shows derived statuses and filters by several at once', async () => {
  const t = await setup();
  const plain = await draftWithLine(t);                         // no due date: draft
  const ready = await draftWithLine(t, { due_date: '2030-01-01' }); // due date + line: ready to send
  const late = await draftWithLine(t, { due_date: '2020-01-01' }); await pay.finalize(t.scope, { document_id: late });
  const r = await t.b.get(t.url());
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const L = r.json().extra.invList;
  assert.equal(L.counts.draft, 1); assert.equal(L.counts.ready_to_send, 1); assert.equal(L.counts.past_due, 1);
  const f = (await t.b.get(t.url('&invs=past_due,ready_to_send'))).json().extra.invList;
  assert.deepEqual(f.rows.map((x) => x.id).sort(), [ready, late].sort());
  assert.equal(f.total_cents, String(2 * 106000), 'two invoices of $1,060.00 (1,000 + 6% tax)');
  const s = (await t.b.get(t.url(`&invq=${encodeURIComponent('Ivy')}`))).json().extra.invList;
  assert.equal(s.total, 3);
  assert.ok(plain);
});

test('customer-copy choices change the PDF and the CSV route returns the list', async () => {
  const t = await setup();
  const id = await draftWithLine(t, { due_date: '2030-01-01' }); await pay.finalize(t.scope, { document_id: id });
  const pdf = async () => (await t.b.get(`/crm/export/document.pdf?project=${t.scope.projectId}&doc=${id}`)).rawPayload?.length;
  const full = await pdf();
  await defaults.saveView(t.scope, { document_id: id, view_quantity: '1', view_prices: '', view_total: '1' });
  assert.notEqual(await pdf(), full, 'hiding the price column changes the paper');
  const row = await one('SELECT view_quantity, view_prices, view_total FROM crm_documents WHERE id=?', [id]);
  assert.deepEqual([row.view_quantity, row.view_prices, row.view_total].map(Number), [1, 0, 1]);
  const csv = await t.b.get(`/crm/export/invoices.csv?project=${t.scope.projectId}`);
  assert.equal(csv.statusCode, 200); assert.match(csv.headers['content-type'], /text\/csv/);
  assert.ok(csv.body.startsWith('Invoice,Status,Customer'));
  assert.ok(csv.body.includes('1060.00'), 'total in dollars from cents');
});

test('material order delete: draft goes, sent needs the tick, delivered stays', async () => {
  const t = await setup();
  const job = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address) VALUES (?,?,?,?)', [t.scope.workspaceId, t.scope.projectId, '26-01-Elm', '12 Elm St']);
  const mk = async (status, n) => (await q('INSERT INTO field_material_orders (workspace_id, project_id, proposal_id, job_id, status) VALUES (?,?,?,?,?)', [t.scope.workspaceId, t.scope.projectId, 9000 + n, job.insertId, status])).insertId;
  const draft = await mk('draft', 1); const sent = await mk('sent', 2); const delivered = await mk('delivered', 3);
  await q('INSERT INTO field_material_order_lines (workspace_id, order_id, position, supplier, name, qty, unit_cost_cents) VALUES (?,?,?,?,?,?,?)', [t.scope.workspaceId, draft, 0, 'ABC', 'Shingle bundle', '12.5', 4699]);
  const listed = await orders.listOrders(t.scope, {});
  assert.equal(listed.total, 3);
  assert.equal(listed.rows.find((r) => r.id === draft || String(r.id) === String(draft)).total_cents, '58738');
  await orders.deleteOrder(t.scope, { order_id: draft });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_material_order_lines WHERE order_id=?', [draft])).n), 0, 'its lines go with it');
  await assert.rejects(() => orders.deleteOrder(t.scope, { order_id: sent }), /does not cancel it with the supplier/);
  await orders.deleteOrder(t.scope, { order_id: sent, confirm_sent: '1' });
  await assert.rejects(() => orders.deleteOrder(t.scope, { order_id: delivered, confirm_sent: '1' }), /stays on file/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_material_orders WHERE workspace_id=?', [t.scope.workspaceId])).n), 1);
});
