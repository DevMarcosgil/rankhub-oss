// test/roofr-l4.payment-gate.db.test.js — Roofr L4, row RX-w4-13: "Record payment" is refused for an incomplete invoice
// (no line item or no due date) on the server, for an invoice with no payment requests too, with Roofr's wording.
// An invoice that already has a payment is left alone. Figures are fixtures.
import { randomUUID } from 'node:crypto';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const { incompleteMessage } = await import('../src/crm/payment-requests.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('incompleteMessage names what is missing in Roofr wording', () => {
  assert.equal(incompleteMessage(['an invoice due date', 'at least one line item']), 'Incomplete invoice: add a line item and a due date');
  assert.equal(incompleteMessage(['at least one line item']), 'Incomplete invoice: add a line item');
  assert.equal(incompleteMessage(['an invoice due date']), 'Incomplete invoice: add a due date');
});

async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS pay gate' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'pay-gate.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (payload) => b.post(`/crm/payments?format=json&project=${p.insertId}`, payload);
  const contact = await crm.createContactTx(scope, { name: 'Gail Gate', email: 'gail@example.com' });
  return { scope, b, act, contact };
}
// An issued invoice. It is marked issued in SQL because the screen refuses to issue one without a due date.
async function invoice(t, { lines, due }) {
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Gate test', due_date: due ?? null });
  if (lines) {
    const r = await t.act({ action: 'save-invoice-lines', document_id: inv.id, line_name_0: 'Labor', line_price_0: '500', line_qty_0: '1' });
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  }
  await q("UPDATE crm_documents SET status='issued', number=?, total_cents=50000, issue_date=CURDATE() WHERE id=?", [`G-${inv.id}`, inv.id]);
  return inv.id;
}
const rec = (t, id, amount = '100') => t.act({ action: 'record-payment', document_id: id, amount, method: 'cash', request_key: randomUUID() });
const paid = async (id) => Number((await one('SELECT paid_cents FROM crm_documents WHERE id=?', [id])).paid_cents);

test('refused with no line item and no due date; nothing is written', async () => {
  const t = await setup();
  const id = await invoice(t, { lines: false, due: null });
  const r = await rec(t, id);
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'Incomplete invoice: add a line item and a due date');
  assert.equal(await paid(id), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_manual_payments WHERE document_id=?', [id])).n), 0);
});

test('refused with lines but no due date, also straight through the payments module', async () => {
  const t = await setup();
  const id = await invoice(t, { lines: true, due: null });
  const r = await rec(t, id);
  assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'Incomplete invoice: add a due date');
  await assert.rejects(() => pay.recordPayment(t.scope, { document_id: id, amount: '100', method: 'cash', request_key: randomUUID() }), /Incomplete invoice/);
  assert.equal(await paid(id), 0);
});

test('refused with a due date but no line item', async () => {
  const t = await setup();
  const id = await invoice(t, { lines: false, due: '2026-12-15' });
  const r = await rec(t, id);
  assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'Incomplete invoice: add a line item');
  assert.equal(await paid(id), 0);
});

test('allowed with a line item and a due date', async () => {
  const t = await setup();
  const id = await invoice(t, { lines: true, due: '2026-12-15' });
  const r = await rec(t, id, '100');
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal(await paid(id), 10000);
});

test('an invoice that already has a payment is unaffected, even if it later lost its due date', async () => {
  const t = await setup();
  const id = await invoice(t, { lines: true, due: '2026-12-15' });
  assert.equal((await rec(t, id, '100')).statusCode, 200);
  await q('UPDATE crm_documents SET due_date=NULL WHERE id=?', [id]);
  const r = await rec(t, id, '50');
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal(await paid(id), 15000);
});

test('the invoice page shows the reason instead of the form while incomplete', async () => {
  const t = await setup();
  const id = await invoice(t, { lines: false, due: null });
  const page = await t.b.get(`/crm/payments?project=${t.scope.projectId}&tab=invoices&doc=${id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Incomplete invoice: add a line item and a due date/);
  assert.doesNotMatch(page.body, /name="action" value="record-payment"/);
});
