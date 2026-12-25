// test/crm.payment-requests.db.test.js — Roofr re-audit row RF-11 (lane D), database: payment requests on an invoice
// through /crm/payments (percent, fixed, remainder = total minus the others), the prerequisites before a payment is
// recorded (due date and a line, with the message), a payment recorded against a request settles it and the balance
// due stays total minus payments, cancel, and the QuickBooks sync stub reporting "not connected". Run alone:
// TEST_DATABASE_URL=.../rankhub_test_payreq node --test test/crm.payment-requests.db.test.js. Figures are fixtures.
import { randomUUID } from 'node:crypto';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

for (const k of ['QUICKBOOKS_CLIENT_ID', 'QUICKBOOKS_CLIENT_SECRET', 'QUICKBOOKS_REALM_ID']) delete process.env[k]; // the stub must see no credential
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/payments?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url(), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; };
  const page = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  return { b, act, must, page, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId } };
}
// An issued invoice of $5,787.60: the observed costed line ($4,560.00) + a $900.00 labor line, 6 % tax.
async function issued({ dueDate = null } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS payment requests' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'payment-requests.example']);
  const t = client(userId, workspaceId, p.insertId);
  const c = await crm.createContactTx(t.scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c.id, title: 'Reroof', tax_rate: '6', due_date: dueDate });
  await t.must({ action: 'save-invoice-lines', document_id: inv.id, line_name_0: 'Shingles', line_cost_0: '38', line_qty_0: '84', line_profit_0: '30', line_name_1: 'Labor', line_price_1: '450', line_qty_1: '2' });
  await pay.finalize(t.scope, { document_id: inv.id });
  const d = await pay.readDocument(t.scope, inv.id);
  assert.equal(Number(d.total_cents), 578760); assert.equal(d.status, 'issued');
  return { ...t, contact: c, invoiceId: inv.id };
}
const doc = (t) => pay.readDocument(t.scope, t.invoiceId);

test('requests: 30 % then $1,000 then the remainder; the remainder equals total minus the others and moves with cancels', async () => {
  const t = await issued();
  const a = await t.must({ action: 'add-payment-request', document_id: t.invoiceId, kind: 'percent', percent: '30', due_date: '2026-11-05', label: 'Deposit' });
  assert.equal(a.amount_cents, 173628); assert.equal(a.label, 'Deposit'); assert.equal(a.due_date, '2026-11-05');
  const b = await t.must({ action: 'add-payment-request', document_id: t.invoiceId, kind: 'fixed', amount: '1000' });
  assert.equal(b.amount_cents, 100000); assert.equal(b.label, '$1,000.00 due');
  const c = await t.must({ action: 'add-payment-request', document_id: t.invoiceId, kind: 'remainder', due_date: '2026-12-01' });
  assert.equal(c.amount_cents, 578760 - 173628 - 100000); assert.equal(c.label, 'Remaining balance');
  const twice = await t.act({ action: 'add-payment-request', document_id: t.invoiceId, kind: 'remainder' });
  assert.equal(twice.statusCode, 409); assert.match(twice.json().error, /already has a remainder/);
  const over = await t.act({ action: 'add-payment-request', document_id: t.invoiceId, kind: 'fixed', amount: '5000' });
  assert.equal(over.statusCode, 400); assert.match(over.json().error, /Only \$3,051.32 is left to request/);
  let pg = await t.page(`&tab=invoices&doc=${t.invoiceId}`);
  assert.deepEqual(pg.extra.requests.map((r) => [r.kind, r.resolved_cents, r.status]), [['percent', 173628, 'requested'], ['fixed', 100000, 'requested'], ['remainder', 305132, 'requested']]);
  assert.deepEqual(pg.extra.requestSummary, { requested_cents: 578760, settled_cents: 0, open_cents: 578760, unrequested_cents: 0, balance_cents: 578760 });
  // cancel the fixed one: the remainder grows; a cancelled request cannot be paid
  await t.must({ action: 'cancel-payment-request', document_id: t.invoiceId, request_id: b.id });
  pg = await t.page(`&tab=invoices&doc=${t.invoiceId}`);
  assert.equal(pg.extra.requests.find((r) => r.kind === 'remainder').resolved_cents, 578760 - 173628);
  assert.equal(pg.extra.requests.find((r) => r.id === b.id).status, 'cancelled');
  assert.equal(Number((await doc(t)).paid_cents), 0, 'a request is not a payment');
  const upd = await t.must({ action: 'update-payment-request', document_id: t.invoiceId, request_id: a.id, due_date: '2026-11-10', label: 'Deposit (30 %)' });
  assert.deepEqual(upd, { id: a.id, due_date: '2026-11-10', label: 'Deposit (30 %)' });
});

test('prerequisites: no due date = no payment, with the message; the manual form on an invoice with requests is held the same way', async () => {
  const t = await issued();
  const a = await t.must({ action: 'add-payment-request', document_id: t.invoiceId, kind: 'percent', percent: '30' });
  const pg = await t.page(`&tab=invoices&doc=${t.invoiceId}`);
  assert.deepEqual(pg.extra.paymentReady, { ready: false, missing: ['an invoice due date'] });
  const r = await t.act({ action: 'record-request-payment', document_id: t.invoiceId, request_id: a.id, method: 'check', reference: '#1042', request_key: randomUUID() });
  assert.equal(r.statusCode, 409); assert.match(r.json().error, /not ready for a payment yet\. It still needs an invoice due date\. Edit the invoice, then record the payment\./);
  const manual = await t.act({ action: 'record-payment', document_id: t.invoiceId, amount: '100', method: 'cash', request_key: randomUUID() });
  assert.equal(manual.statusCode, 409); assert.match(manual.json().error, /Incomplete invoice: add a due date/); // RX-w4-13 gate answers before the older request check
  assert.equal(Number((await doc(t)).paid_cents), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_manual_payments')).n), 0, 'nothing was recorded');
  // a due date fixes it: the request is paid, the payment row is linked, the balance is total minus payments
  await q('UPDATE crm_documents SET due_date=? WHERE id=?', ['2026-11-30', t.invoiceId]); // issued invoices keep their fields; the date is set directly
  const key = randomUUID();
  const paid = await t.must({ action: 'record-request-payment', document_id: t.invoiceId, request_id: a.id, method: 'check', reference: '#1042', request_key: key });
  assert.equal(paid.status, 'paid'); assert.equal(paid.paid_cents, 173628); assert.equal(paid.invoice_status, 'partial'); assert.ok(paid.payment_id > 0);
  const replay = await t.must({ action: 'record-request-payment', document_id: t.invoiceId, request_id: a.id, method: 'check', reference: '#1042', request_key: key });
  assert.equal(replay.status, 'paid', 'the same key again is not a second payment');
  const d = await doc(t);
  assert.equal(Number(d.paid_cents), 173628); assert.equal(d.balance_cents, 578760 - 173628); assert.equal(d.payments.length, 1);
  const row = await one('SELECT status, payment_id, amount_cents FROM crm_payment_requests WHERE id=?', [a.id]);
  assert.equal(row.status, 'paid'); assert.equal(Number(row.payment_id), paid.payment_id); assert.equal(Number(row.amount_cents), 173628);
  const again = await t.act({ action: 'record-request-payment', document_id: t.invoiceId, request_id: a.id, method: 'cash', request_key: randomUUID() });
  assert.equal(again.statusCode, 409); assert.match(again.json().error, /This request is paid/);
  const cancelPaid = await t.act({ action: 'cancel-payment-request', document_id: t.invoiceId, request_id: a.id });
  assert.equal(cancelPaid.statusCode, 409); assert.match(cancelPaid.json().error, /paid request stays on file/);
  // the remainder now covers the rest and settles the invoice
  const rem = await t.must({ action: 'add-payment-request', document_id: t.invoiceId, kind: 'remainder' });
  assert.equal(rem.amount_cents, 578760 - 173628);
  const done = await t.must({ action: 'record-request-payment', document_id: t.invoiceId, request_id: rem.id, method: 'ach', request_key: randomUUID() });
  assert.equal(done.invoice_status, 'paid'); assert.equal((await doc(t)).balance_cents, 0);
});

test('an invoice without requests records payments as before; a draft takes requests but no payment', async () => {
  const t = await issued();
  const none = await t.act({ action: 'record-payment', document_id: t.invoiceId, amount: '100', method: 'cash', request_key: randomUUID() });
  assert.equal(none.statusCode, 409); assert.match(none.json().error, /Incomplete invoice: add a due date/); // Roofr RX-w4-13: gated even with no requests
  await t.must({ action: 'set-due-date', document_id: t.invoiceId, due_date: '2026-11-30' });
  const r = await t.must({ action: 'record-payment', document_id: t.invoiceId, amount: '100', method: 'cash', request_key: randomUUID() });
  assert.equal(r.paid_cents, 10000, 'a due date and a line: it records');
  const { workspaceId } = t;
  const c = await crm.createContactTx(t.scope, { name: 'Dan Draft', email: 'dan@example.com' });
  const draft = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c.id, title: 'Gutters', due_date: '2026-11-30' });
  const empty = await t.act({ action: 'add-payment-request', document_id: draft.id, kind: 'percent', percent: '50' });
  assert.equal(empty.statusCode, 409); assert.match(empty.json().error, /total is zero/);
  await t.must({ action: 'save-invoice-lines', document_id: draft.id, line_name_0: 'Gutter run', line_cost_0: '8', line_qty_0: '120', line_profit_0: '40' });
  const half = await t.must({ action: 'add-payment-request', document_id: draft.id, kind: 'percent', percent: '50' });
  assert.equal(half.amount_cents, 80000, '8 x 120 / 0.6 = 1,600.00; half');
  const early = await t.act({ action: 'record-request-payment', document_id: draft.id, request_id: half.id, method: 'cash', request_key: randomUUID() });
  assert.equal(early.statusCode, 409); assert.match(early.json().error, /Issue the invoice first/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_payment_requests WHERE workspace_id=?', [workspaceId])).n), 1);
});

test('QuickBooks: the sync stub stores and reports "not connected" and sends nothing; the state reads back on the page', async () => {
  const t = await issued();
  const realFetch = globalThis.fetch; let fetches = 0;
  globalThis.fetch = async (...a) => { fetches++; return realFetch(...a); };
  try {
    const r = await t.must({ action: 'quickbooks-sync', document_id: t.invoiceId });
    assert.equal(r.synced, false); assert.equal(r.connected, false); assert.equal(r.status, 'not_connected'); assert.match(r.message, /QuickBooks is not connected/); assert.match(r.message, /PENDING-MARCOS item 27/);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(fetches, 0, 'no HTTP call left the server');
  const row = await one('SELECT status, quickbooks_id, last_message FROM crm_quickbooks_links WHERE document_id=?', [t.invoiceId]);
  assert.equal(row.status, 'not_connected'); assert.equal(row.quickbooks_id, null);
  const pg = await t.page(`&tab=invoices&doc=${t.invoiceId}`);
  assert.equal(pg.extra.quickbooks.status, 'not_connected'); assert.deepEqual(pg.extra.quickbooks.outdated_fields, []);
  // a second check updates the same row
  await t.must({ action: 'quickbooks-sync', document_id: t.invoiceId });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_quickbooks_links')).n), 1);
});
