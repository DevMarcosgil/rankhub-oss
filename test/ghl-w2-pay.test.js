// GHL parity wave 2, lane 17 (migrations 312-313), Payments, against a real database. Every charge is made by the FAKE processor
// (src/crm/processor/fake.js): no network, no Stripe, no real money. Covers: everything off until keys + switch + channel, sealed
// keys, paying an invoice, signed and replayed webhooks, partial payments, refunds, saved cards and autopay, payment links and
// order forms priced to the cent, text to pay, subscriptions, the store settings, the workflow triggers and steps, and workspace isolation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const catalog = await import('../src/crm/catalog.js');
const online = await import('../src/crm/online-pay.js');
const links = await import('../src/crm/pay-links.js');
const orders = await import('../src/crm/pay-orders.js');
const subs = await import('../src/crm/pay-subscriptions.js');
const payWf = await import('../src/crm/pay-workflow.js');
const sched = await import('../src/crm/recurring-invoices.js');
const contracts = await import('../src/crm/contracts.js');
const proc = await import('../src/crm/processor/index.js');

const KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_'); // shape-valid fixture built at runtime, not a credential
const WHSEC = ['whsec', 'fixture', 'secret', 'value1'].join('_');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { proc.useProcessorForTests(null); await app?.close(); await closePool(); });
beforeEach(async () => { proc.useProcessorForTests(null); await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
// Turns online payments on with a fake processor and returns the fake.
async function enable(t) {
  const f = proc.createFake();
  proc.useProcessorForTests(f);
  await online.saveAccount(t.scope, { secret_key: KEY, webhook_secret: WHSEC, online_enabled: '1', methods: ['card'] });
  return f;
}
const contact = async (t, name, email) => (await crm.createContactTx(t.scope, { name, email })).id;
async function issued(t, contactId, price = '100.00') {
  const doc = await t.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: contactId, title: 'Job' });
  await t.must('payments', { action: 'add-line', document_id: doc.id, description: 'Work', quantity: '1', unit_price: price, taxable: '0' });
  await t.must('payments', { action: 'finalize', document_id: doc.id });
  return doc.id;
}
const view = (t, id) => pay.readDocument(t.scope, id);
const hookToken = async (t) => (await one('SELECT hook_token FROM crm_pay_accounts WHERE project_id=?', [t.projectId])).hook_token;
async function deliver(t, f, neutral, opts) {
  const d = f.webhook(neutral, opts);
  return online.handleWebhook(await hookToken(t), d.body, d.signature);
}
const manual = (docId) => q('SELECT * FROM crm_manual_payments WHERE document_id=? ORDER BY id', [docId]);
async function startPay(t, f, docId, extra = {}) {
  const out = await online.startInvoicePayment(t.scope, { document_id: docId, request_key: randomUUID(), ...extra }, { successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no' });
  const tx = await one('SELECT * FROM crm_pay_transactions WHERE id=?', [out.transaction_id]);
  return { ...out, tx };
}
// A completed hosted payment, as the processor would report it.
async function complete(t, f, tx) {
  f.completeCharge(tx.provider_ref, Number(tx.amount_cents));
  return deliver(t, f, { type: 'checkout.completed', ref: tx.checkout_ref, paymentRef: tx.provider_ref, paid: true, amount_cents: Number(tx.amount_cents), metadata: { rh_tx: String(tx.id) } });
}
const must409 = (p, re) => assert.rejects(p, (e) => e.crm && /^4/.test(String(e.statusCode)) && re.test(e.message));
async function parkOutbound() { await q("UPDATE jobs SET state='done', active_dedupe_key=NULL WHERE type IN ('crm_webhook_deliver','crm_doc_email') AND state='queued'"); }
async function drain(rounds = 6) { for (let i = 0; i < rounds; i++) { await parkOutbound(); const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } await parkOutbound(); }
async function build(a, name, definition) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify(definition) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  return w;
}

// ------------------------------------------------------------------------------------------------------- switches and keys
test('nothing can be charged until keys, the project switch, the channel and the server flag are all in place', async () => {
  const t = await tenant('off@example.com'); const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c);
  const attempt = () => online.startInvoicePayment(t.scope, { document_id: doc, request_key: randomUUID() }, { successUrl: 'https://a/ok', cancelUrl: 'https://a/no' });
  await must409(attempt(), /No Stripe keys are saved/);
  // keys saved but the project switch off, with the test fake standing in for the server flag
  const f = proc.createFake(); proc.useProcessorForTests(f);
  await online.saveAccount(t.scope, { secret_key: KEY, webhook_secret: WHSEC, online_enabled: '0' });
  await must409(attempt(), /switched off for this project/);
  await online.saveAccount(t.scope, { online_enabled: '1' });
  await online.setChannel(t.scope, { channel: 'invoice', enabled: '0' });
  await must409(attempt(), /Invoice pay page is switched off/);
  await online.setChannel(t.scope, { channel: 'invoice', enabled: '1' });
  assert.equal(f.calls.length, 0, 'the processor was never called while anything was off');
  // with no fake installed the server flag decides
  proc.useProcessorForTests(null);
  await must409(attempt(), /CRM_STRIPE_ENABLED is not set/);
  proc.useProcessorForTests(f);
  const ok1 = await attempt();
  assert.ok(ok1.url.startsWith('https://pay.example.test/'));
  assert.equal(f.calls.length, 1);
});

test('keys are sealed: the page, the JSON and the database row never hold the secret; PayPal and friends are refused; enabling needs both keys', async () => {
  const t = await tenant('keys@example.com');
  await assert.rejects(online.saveAccount(t.scope, { secret_key: 'sk_nope', online_enabled: '0' }), /does not look like a Stripe secret key/);
  await assert.rejects(online.saveAccount(t.scope, { secret_key: KEY, online_enabled: '1' }), /before switching online payments on/);
  await assert.rejects(online.saveAccount(t.scope, { provider: 'square', secret_key: KEY }), /not built yet/);
  await assert.rejects(online.saveAccount(t.scope, { provider: 'paypal', online_enabled: '1' }), /PayPal client id and secret/);
  await assert.rejects(online.saveAccount(t.scope, { statement_descriptor: 'x', secret_key: KEY, webhook_secret: WHSEC }), /5 to 22/);
  await online.saveAccount(t.scope, { secret_key: KEY, webhook_secret: WHSEC, online_enabled: '0', methods: ['card', 'bitcoin', 'us_bank_account'] });
  const row = await one('SELECT * FROM crm_pay_accounts WHERE project_id=?', [t.projectId]);
  assert.ok(!JSON.stringify(row).includes(KEY) && !JSON.stringify(row).includes(WHSEC), 'sealed at rest');
  assert.equal(row.methods, 'card,us_bank_account', 'a method the provider does not take is dropped');
  assert.equal(row.mode, 'test'); assert.equal(row.key_hint, KEY.slice(-4));
  const json = JSON.stringify(await t.read('payments', '&tab=online'));
  assert.ok(!json.includes(KEY) && !json.includes(WHSEC), 'the Online tab never prints a key');
  assert.match(json, /\/hooks\/pay\/[a-f0-9]{32}/);
  await online.saveAccount(t.scope, { statement_descriptor: 'ACME ROOFING' }); // blank key fields keep what is saved
  assert.equal((await one('SELECT sealed_keys FROM crm_pay_accounts WHERE project_id=?', [t.projectId])).sealed_keys.length > 20, true);
  const f = proc.createFake(); proc.useProcessorForTests(f);
  await online.saveAccount(t.scope, { online_enabled: '1' });
  assert.equal((await online.resolveStatus(t.scope, { channel: 'invoice' })).ready, true, 'the saved keys still work after a save with blank key fields');
  await online.removeKeys(t.scope, {});
  assert.equal((await online.resolveStatus(t.scope, { channel: 'invoice' })).ready, false);
  assert.equal(Number((await one('SELECT online_enabled FROM crm_pay_accounts WHERE project_id=?', [t.projectId])).online_enabled), 0);
});

test('only an owner or admin can change keys, switches and refunds on the page; a member with money.edit cannot', async () => {
  const t = await tenant('perm@example.com');
  const m = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'member@example.com', hashPassword('longenough123'), 'member']);
  const b = createBrowser(app, { cookie: `rh_session=${session(m.insertId, t.workspaceId)}` });
  const r = await b.post(`/crm/payments?format=json&project=${t.projectId}`, { action: 'save-pay-account', secret_key: KEY, webhook_secret: WHSEC });
  assert.equal(r.statusCode, 403);
  assert.equal(await one('SELECT id FROM crm_pay_accounts WHERE project_id=?', [t.projectId]), null);
  const r2 = await b.post(`/crm/payments?format=json&project=${t.projectId}`, { action: 'refund-transaction', transaction_id: 1, request_key: randomUUID() });
  assert.equal(r2.statusCode, 403);
});

// ------------------------------------------------------------------------------------------------------- paying an invoice
test('pay an invoice online: one hosted session, the webhook posts one payment, a redelivery changes nothing', async () => {
  const t = await tenant('inv@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c, '100.00');
  const key = randomUUID();
  const a = await online.startInvoicePayment(t.scope, { document_id: doc, request_key: key }, { successUrl: 'https://a/ok', cancelUrl: 'https://a/no' });
  const b = await online.startInvoicePayment(t.scope, { document_id: doc, request_key: key }, { successUrl: 'https://a/ok', cancelUrl: 'https://a/no' });
  assert.equal(a.transaction_id, b.transaction_id, 'the same click is the same transaction');
  assert.equal(a.url, b.url, 'and the same hosted page');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pay_transactions WHERE project_id=?', [t.projectId])).n), 1);
  const checkout = f.calls.filter((x) => x.kind === 'checkout');
  assert.equal(checkout[0].amount_cents, 10000); assert.equal(checkout[0].mode, 'payment');
  assert.equal(checkout[0].idempotencyKey, `inv:${doc}:10000:${key}`);
  const tx = await one('SELECT * FROM crm_pay_transactions WHERE id=?', [a.transaction_id]);
  assert.equal(tx.status, 'pending'); assert.equal(tx.source, 'invoice'); assert.equal(Number(tx.amount_cents), 10000);
  assert.equal((await manual(doc)).length, 0, 'nothing is recorded before the processor says the money arrived');
  const ev = f.webhook({ type: 'checkout.completed', ref: tx.checkout_ref, paymentRef: tx.provider_ref, paid: true, amount_cents: 10000, metadata: { rh_tx: String(tx.id) } }, { id: 'evt_pay_1' });
  const token = await hookToken(t);
  assert.deepEqual((await online.handleWebhook(token, ev.body, ev.signature)).body, { received: true });
  const rows = await manual(doc);
  assert.equal(rows.length, 1); assert.equal(rows[0].method, 'card'); assert.equal(Number(rows[0].amount_cents), 10000);
  const d = await view(t, doc);
  assert.equal(d.status, 'paid'); assert.equal(Number(d.paid_cents), 10000);
  const done = await one('SELECT * FROM crm_pay_transactions WHERE id=?', [tx.id]);
  assert.equal(done.status, 'succeeded'); assert.equal(Number(done.manual_payment_id), Number(rows[0].id));
  // the exact same delivery again, then a different event for the same money
  assert.deepEqual((await online.handleWebhook(token, ev.body, ev.signature)).body, { received: true, duplicate: true });
  await deliver(t, f, { type: 'payment.succeeded', ref: tx.provider_ref, amount_cents: 10000, metadata: { rh_tx: String(tx.id) } });
  assert.equal((await manual(doc)).length, 1, 'still one payment');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pay_events WHERE project_id=?', [t.projectId])).n), 2);
  await must409(online.startInvoicePayment(t.scope, { document_id: doc, request_key: randomUUID() }, {}), /already paid/);
});

test('a webhook with a bad or stale signature, an unknown address, or the wrong amount records nothing', async () => {
  const t = await tenant('hook@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c, '50.00');
  const { tx } = await startPay(t, f, doc);
  const token = await hookToken(t);
  const good = f.webhook({ type: 'payment.succeeded', ref: tx.provider_ref, amount_cents: 5000, metadata: { rh_tx: String(tx.id) } });
  assert.equal((await online.handleWebhook(token, good.body.replace('5000', '1'), good.signature)).status, 400, 'tampered body');
  const old = f.webhook({ type: 'payment.succeeded', ref: tx.provider_ref, amount_cents: 5000 }, { timestamp: Math.floor(Date.now() / 1000) - 4000 });
  assert.equal((await online.handleWebhook(token, old.body, old.signature)).status, 400, 'replayed after the window');
  assert.equal((await online.handleWebhook(token, good.body, '')).status, 400, 'no signature');
  assert.equal((await online.handleWebhook('f'.repeat(32), good.body, good.signature)).status, 404, 'unknown address');
  assert.equal((await online.handleWebhook('nope', good.body, good.signature)).status, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pay_events WHERE project_id=?', [t.projectId])).n), 0, 'a refused delivery is not stored');
  assert.equal((await manual(doc)).length, 0);
  // a signed event whose amount is not the one we asked for is parked for a person, never posted
  await deliver(t, f, { type: 'payment.succeeded', ref: tx.provider_ref, amount_cents: 4999, metadata: { rh_tx: String(tx.id) } });
  const parked = await one('SELECT * FROM crm_pay_transactions WHERE id=?', [tx.id]);
  assert.equal(parked.status, 'review'); assert.match(parked.failure, /Nothing was recorded/);
  assert.equal((await manual(doc)).length, 0); assert.equal((await view(t, doc)).status, 'issued');
});

test('the webhook route: raw body, signature checked, no CSRF, wrong signature is 400', async () => {
  const t = await tenant('route@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c, '20.00');
  const { tx } = await startPay(t, f, doc);
  const token = await hookToken(t);
  const d = f.webhook({ type: 'payment.succeeded', ref: tx.provider_ref, amount_cents: 2000, metadata: { rh_tx: String(tx.id) } });
  const bad = await app.inject({ method: 'POST', url: `/hooks/pay/${token}`, headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=00' }, payload: d.body });
  assert.equal(bad.statusCode, 400);
  const good = await app.inject({ method: 'POST', url: `/hooks/pay/${token}`, headers: { 'content-type': 'application/json', 'stripe-signature': d.signature }, payload: d.body });
  assert.equal(good.statusCode, 200, good.body);
  assert.equal((await view(t, doc)).status, 'paid');
  assert.equal((await app.inject({ method: 'POST', url: `/hooks/pay/${'0'.repeat(32)}`, headers: { 'content-type': 'application/json', 'stripe-signature': d.signature }, payload: d.body })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/hooks/pay/${token}` })).statusCode, 404, 'GET is not a webhook');
});

test('partial payments: the amount may be less than the balance, never more, and never under the processor minimum', async () => {
  const t = await tenant('part@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c, '100.00');
  const s = await startPay(t, f, doc, { amount: '40.00' });
  assert.equal(s.amount_cents, 4000);
  await complete(t, f, s.tx);
  const d = await view(t, doc);
  assert.equal(d.status, 'partial'); assert.equal(Number(d.paid_cents), 4000);
  await must409(online.startInvoicePayment(t.scope, { document_id: doc, request_key: randomUUID(), amount: '60.01' }, {}), /more than the balance/);
  await must409(online.startInvoicePayment(t.scope, { document_id: doc, request_key: randomUUID(), amount: '0.10' }, {}), /smallest online payment/);
  await must409(online.startInvoicePayment(t.scope, { document_id: doc, request_key: randomUUID(), amount: '12.345' }, {}), /dollar amount/);
  const rest = await startPay(t, f, doc);
  assert.equal(rest.amount_cents, 6000, 'default is the balance');
  const draft = await t.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c, title: 'Draft' });
  await must409(online.startInvoicePayment(t.scope, { document_id: draft.id, request_key: randomUUID() }, {}), /not issued yet/);
});

test('an invoice paid by check while the customer was on the payment page: the online money is kept, flagged, never posted twice', async () => {
  const t = await tenant('race@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c, '30.00');
  const s = await startPay(t, f, doc);
  await t.must('payments', { action: 'record-payment', document_id: doc, amount: '30.00', method: 'check', request_key: randomUUID() });
  await complete(t, f, s.tx);
  const tx = await one('SELECT * FROM crm_pay_transactions WHERE id=?', [s.tx.id]);
  assert.equal(tx.status, 'succeeded'); assert.match(tx.failure, /Refund this payment/); assert.equal(tx.manual_payment_id, null);
  assert.equal((await manual(doc)).length, 1, 'only the check');
  assert.equal(Number((await view(t, doc)).paid_cents), 3000);
});

// ------------------------------------------------------------------------------------------------------- refunds
test('refunds: partial then the rest; the payment on the invoice follows; a repeated request or a refund past the money does nothing', async () => {
  const t = await tenant('refund@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c, '100.00');
  const s = await startPay(t, f, doc); await complete(t, f, s.tx);
  const r1 = randomUUID();
  const first = await online.refundTransaction(t.scope, { transaction_id: s.tx.id, amount: '30.00', request_key: r1, reason: 'goodwill' });
  assert.equal(first.amount_cents, 3000);
  let tx = await one('SELECT * FROM crm_pay_transactions WHERE id=?', [s.tx.id]);
  assert.equal(tx.status, 'part_refund'); assert.equal(Number(tx.refunded_cents), 3000);
  let d = await view(t, doc);
  assert.equal(d.status, 'partial'); assert.equal(Number(d.paid_cents), 7000, 'the part kept is what is paid');
  let rows = await manual(doc);
  assert.equal(rows.length, 3, 'original, its reversal, the kept part');
  assert.ok(rows[0].reversed_at, 'the original is marked reversed'); assert.equal(Number(rows[2].amount_cents), 7000);
  assert.equal(Number(tx.manual_payment_id), Number(rows[2].id));
  // the same request again: no second refund at the processor, no second reversal
  const again = await online.refundTransaction(t.scope, { transaction_id: s.tx.id, amount: '30.00', request_key: r1 });
  assert.equal(again.replay, true); assert.equal(f.refunds.length, 1); assert.equal((await manual(doc)).length, 3);
  await must409(online.refundTransaction(t.scope, { transaction_id: s.tx.id, amount: '70.01', request_key: randomUUID() }), /Only \$70\.00 is left/);
  await must409(online.refundTransaction(t.scope, { transaction_id: s.tx.id, amount: '0', request_key: randomUUID() }), /more than zero/);
  await assert.rejects(online.refundTransaction(t.scope, { transaction_id: s.tx.id, amount: '5.00', request_key: 'not-a-key' }), /Missing refund key/);
  await online.refundTransaction(t.scope, { transaction_id: s.tx.id, request_key: randomUUID() }); // the rest
  tx = await one('SELECT * FROM crm_pay_transactions WHERE id=?', [s.tx.id]);
  assert.equal(tx.status, 'refunded'); assert.equal(Number(tx.refunded_cents), 10000); assert.equal(tx.manual_payment_id, null);
  d = await view(t, doc);
  assert.equal(d.status, 'issued'); assert.equal(Number(d.paid_cents), 0);
  assert.equal(f.refunds.reduce((n, r) => n + r.amount_cents, 0), 10000, 'the processor gave back exactly what was paid');
  await must409(online.refundTransaction(t.scope, { transaction_id: s.tx.id, amount: '1.00', request_key: randomUUID() }), /only a succeeded payment/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pay_refunds WHERE project_id=? AND status=?', [t.projectId, 'done'])).n), 2);
});

test('a refund made at the processor (its dashboard) is mirrored once, by the processor total', async () => {
  const t = await tenant('ext@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c, '80.00');
  const s = await startPay(t, f, doc); await complete(t, f, s.tx);
  const ev = { type: 'charge.refunded', paymentRef: s.tx.provider_ref, refunded_total_cents: 2500, metadata: {} };
  await deliver(t, f, ev, { id: 'evt_ref_1' });
  await deliver(t, f, ev, { id: 'evt_ref_1' }); // redelivery
  await deliver(t, f, ev, { id: 'evt_ref_2' }); // a second event with the same total
  const tx = await one('SELECT * FROM crm_pay_transactions WHERE id=?', [s.tx.id]);
  assert.equal(Number(tx.refunded_cents), 2500); assert.equal(tx.status, 'part_refund');
  assert.equal(Number((await view(t, doc)).paid_cents), 5500);
  await deliver(t, f, { ...ev, refunded_total_cents: 8000 }, { id: 'evt_ref_3' });
  assert.equal((await one('SELECT status FROM crm_pay_transactions WHERE id=?', [s.tx.id])).status, 'refunded');
  assert.equal((await view(t, doc)).status, 'issued');
});

test('workspace isolation: another workspace cannot refund, read or settle this one, and a hook address only reaches its own rows', async () => {
  const a = await tenant('iso-a@example.com'); const fa = await enable(a);
  const bT = await tenant('iso-b@example.com'); const fb = await enable(bT);
  const ca = await contact(a, 'Ann', 'ann@example.com'); const doc = await issued(a, ca, '25.00');
  const s = await startPay(a, fa, doc); await complete(a, fa, s.tx);
  await assert.rejects(online.refundTransaction(bT.scope, { transaction_id: s.tx.id, request_key: randomUUID() }), (e) => e.statusCode === 404);
  await assert.rejects(online.readTransaction(bT.scope, s.tx.id), (e) => e.statusCode === 404);
  assert.deepEqual(await online.listTransactions(bT.scope), []);
  const cb = await contact(bT, 'Bob', 'bob@example.com'); const docB = await issued(bT, cb, '25.00');
  const sb = await startPay(bT, fb, docB);
  // B's hook address, carrying A's transaction id in the metadata, touches nothing of A's
  const bogus = await deliver(bT, fb, { type: 'payment.succeeded', ref: 'pi_zzz', amount_cents: 2500, metadata: { rh_tx: String(s.tx.id) } });
  assert.equal(bogus.status, 200);
  assert.equal((await one('SELECT status FROM crm_pay_transactions WHERE id=?', [s.tx.id])).status, 'succeeded');
  assert.equal((await one('SELECT status FROM crm_pay_transactions WHERE id=?', [sb.tx.id])).status, 'pending');
  await assert.rejects(online.startInvoicePayment(bT.scope, { document_id: doc, request_key: randomUUID() }, {}), (e) => e.statusCode === 404);
  const seen = await online.unifiedTransactions(bT.scope);
  assert.ok(seen.length === 1 && seen[0].contact_name === 'Bob', "B sees only B's own payment");
});

// ------------------------------------------------------------------------------------------------------- saved cards and autopay
test('saved cards come from the processor, the first is the default; a charge with no one present posts once; a decline posts nothing', async () => {
  const t = await tenant('card@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com');
  const cust = await online.customerRefFor(f, t.scope, 'stripe', { id: c, name: 'Pat', email: 'pat@example.com' });
  assert.equal(await online.customerRefFor(f, t.scope, 'stripe', { id: c, name: 'Pat' }), cust, 'one processor customer per contact');
  await deliver(t, f, { type: 'method.attached', customerRef: cust, method: { ref: 'pm_fake_visa', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2032 } });
  await deliver(t, f, { type: 'method.attached', customerRef: cust, method: { ref: 'pm_fake_decline', brand: 'visa', last4: '0002', exp_month: 1, exp_year: 2033 } });
  const cards = await online.listMethods(t.scope, c);
  assert.equal(cards.length, 2); assert.equal(cards.find((x) => x.last4 === '4242').is_default, 1); assert.ok(!JSON.stringify(cards).includes('pm_fake'), 'no processor reference leaves the server in the list');
  const doc = await issued(t, c, '60.00');
  const key = randomUUID();
  const r = await online.chargeSavedCard(t.scope, { documentId: doc, requestKey: key });
  assert.equal(r.charged, true);
  assert.equal(f.charges.length, 1); assert.equal(f.charges[0].offSession, true); assert.equal(f.charges[0].amount_cents, 6000);
  assert.equal((await view(t, doc)).status, 'paid');
  const replay = await online.chargeSavedCard(t.scope, { documentId: doc, requestKey: key });
  assert.equal(replay.charged, false, 'the invoice is no longer open'); assert.equal(f.charges.length, 1);
  // a second invoice on the declining card
  const decl = cards.find((x) => x.last4 === '0002');
  const doc2 = await issued(t, c, '15.00');
  const bad = await online.chargeSavedCard(t.scope, { documentId: doc2, requestKey: randomUUID(), methodId: decl.id });
  assert.equal(bad.charged, false); assert.match(bad.reason, /declined/);
  assert.equal(f.charges.length, 1); assert.equal((await view(t, doc2)).status, 'issued'); assert.equal((await manual(doc2)).length, 0);
  assert.equal((await one('SELECT status FROM crm_pay_transactions WHERE id=?', [bad.transaction_id])).status, 'failed');
  // no saved card: nothing happens
  const c2 = await contact(t, 'Lee', 'lee@example.com'); const doc3 = await issued(t, c2, '9.00');
  assert.match((await online.chargeSavedCard(t.scope, { documentId: doc3, requestKey: randomUUID() })).reason, /no saved card/);
  await online.removeMethod(t.scope, { method_id: decl.id });
  assert.equal((await online.listMethods(t.scope, c)).length, 1);
});

// ------------------------------------------------------------------------------------------------------- payment links, order forms, orders
async function storeSetup(t) {
  await q('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_rate_bp) VALUES (?,?,?)', [t.projectId, t.workspaceId, 600]);
  await orders.saveStoreSettings(t.scope, { shipping_enabled: '1', pickup_enabled: '1', pickup_instructions: 'Side door, 9 to 5' });
  await orders.saveZone(t.scope, { name: 'Kentucky', states: 'KY', flat_rate: '8.00', free_over: '100.00' });
  await orders.saveFee(t.scope, { name: 'Handling', kind: 'fixed', amount: '2.00' });
  const mug = await t.must('payments', { action: 'save-product', name: 'Mug', price: '25.00', unit: 'each', taxable: '1' });
  const cap = await t.must('payments', { action: 'save-product', name: 'Cap', price: '10.00', unit: 'each', taxable: '1' });
  return { mug: mug.id, cap: cap.id };
}
const buyer = { name: 'Buyer One', email: 'buyer@rankhub-fixtures.com' };
const kyShip = { name: 'Buyer One', line1: '1 Main St', city: 'Richmond', state: 'KY', zip: '40475' };
const ORIGIN = 'https://app.example';

test('a payment link is priced to the cent, becomes an order and an invoice, and the webhook pays and confirms it', async () => {
  const t = await tenant('link@example.com'); const f = await enable(t); const p = await storeSetup(t);
  const made = await links.saveLink(t.scope, { title: 'Spring kit', form_style: 'one_step', delivery: 'choice', description: 'A mug and a cap', lines: [{ product_id: p.mug, quantity: 2 }, { product_id: p.cap, quantity: 1 }] });
  assert.match(made.token, /^[a-f0-9]{32}$/);
  assert.ok(!JSON.stringify(await one('SELECT * FROM crm_pay_links WHERE id=?', [made.id])).includes(made.token), 'only a hash of the address is stored');
  const page = await links.publicView(made.token);
  assert.equal(page.ready, true); assert.equal(page.kind, 'order'); assert.equal(page.lines.length, 2); assert.equal(page.lines[0].unit_price_cents, 2500);
  const body = { request_key: randomUUID(), customer: buyer, delivery: 'ship', ship: kyShip, unit_price_cents: 1, amount: '0.01', lines: [{ unit_price_cents: 1 }] };
  const quote = await links.publicQuote(made.token, body);
  // items 5000 + 1000, shipping 8.00 (not free: under $100), handling 2.00, tax 6% of items only
  assert.equal(quote.subtotal_cents, 7000); assert.equal(quote.shipping_cents, 800); assert.equal(quote.fees_cents, 200); assert.equal(quote.tax_cents, 360); assert.equal(quote.total_cents, 7360);
  const out = await links.publicSubmit(made.token, body, { origin: ORIGIN });
  assert.ok(out.url.startsWith('https://pay.example.test/'));
  const order = await one('SELECT * FROM crm_orders WHERE project_id=?', [t.projectId]);
  assert.equal(order.number, 'ORD-0001'); assert.equal(order.status, 'pending'); assert.equal(Number(order.total_cents), 7360, 'the order total is the quote, whatever the browser sent');
  const doc = await view(t, order.document_id);
  assert.equal(doc.status, 'issued'); assert.equal(Number(doc.total_cents), 7360); assert.equal(Number(doc.tax_cents), 360); assert.equal(doc.lines.length, 4);
  const tx = await one('SELECT * FROM crm_pay_transactions WHERE order_id=?', [order.id]);
  assert.equal(tx.status, 'pending'); assert.equal(Number(tx.amount_cents), 7360); assert.equal(tx.source, 'order');
  // the same submit again (a double click) is the same order
  const dup = await links.publicSubmit(made.token, body, { origin: ORIGIN });
  assert.equal(dup.url, out.url);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_orders WHERE project_id=?', [t.projectId])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=?', [t.projectId])).n), 1);
  await complete(t, f, tx);
  const paid = await one('SELECT * FROM crm_orders WHERE id=?', [order.id]);
  assert.equal(paid.status, 'paid'); assert.ok(paid.paid_at); assert.ok(paid.confirmed_at);
  assert.equal((await view(t, order.document_id)).status, 'paid');
  assert.equal(Number((await one('SELECT uses FROM crm_pay_links WHERE id=?', [made.id])).uses), 1);
  const msg = await one("SELECT * FROM crm_messages WHERE project_id=? AND channel='email'", [t.projectId]);
  assert.equal(msg.subject, 'Order ORD-0001 confirmed'); assert.equal(msg.status, 'blocked', 'a draft while outbound email is off'); assert.equal(msg.destination, 'buyer@rankhub-fixtures.com');
  assert.equal((await one('SELECT name FROM crm_contacts WHERE project_id=? AND email=?', [t.projectId, 'buyer@rankhub-fixtures.com'])).name, 'Buyer One');
  const unified = (await online.unifiedTransactions(t.scope)).find((x) => x.kind === 'online');
  assert.equal(unified.order_number, 'ORD-0001'); assert.equal(unified.amount_cents, 7360);
});

test('a coupon on an order discounts the invoice by exactly what the page quoted; the use is counted; pickup uses the project tax and no shipping', async () => {
  const t = await tenant('coupon@example.com'); const f = await enable(t); const p = await storeSetup(t);
  await catalog.saveCoupon(t.scope, { name: 'Ten off', code: 'SAVE10', kind: 'percent', percent: '10' });
  const made = await links.saveLink(t.scope, { title: 'Kit', form_style: 'one_step', delivery: 'ship', lines: [{ product_id: p.mug, quantity: 2 }, { product_id: p.cap }] });
  const body = { request_key: randomUUID(), customer: buyer, ship: kyShip, coupon_code: 'save10' };
  const quote = await links.publicQuote(made.token, body);
  // all lines 5000+1000+800+200 = 7000; 10% = 700; taxable items 6000 less its share 600 = 5400; tax 324
  assert.equal(quote.discount_cents, 700); assert.equal(quote.tax_cents, 324); assert.equal(quote.total_cents, 6624);
  await links.publicSubmit(made.token, body, { origin: ORIGIN });
  const order = await one('SELECT * FROM crm_orders WHERE project_id=?', [t.projectId]);
  assert.equal(Number(order.total_cents), 6624); assert.equal(order.coupon_code, 'SAVE10');
  const doc = await view(t, order.document_id);
  assert.equal(Number(doc.total_cents), 6624); assert.equal(Number(doc.coupon_discount_cents), 700);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_coupon_redemptions WHERE project_id=? AND released_at IS NULL', [t.projectId])).n), 1);
  await assert.rejects(links.publicQuote(made.token, { ...body, coupon_code: 'NOPE' }), /No coupon has that code/);
  // pickup: a second link, no shipping line, project tax
  const pick = await links.saveLink(t.scope, { title: 'Pickup', form_style: 'link', delivery: 'pickup', lines: [{ product_id: p.mug }] });
  const q2 = await links.publicQuote(pick.token, { customer: buyer });
  assert.equal(q2.shipping_cents, 0); assert.equal(q2.tax_cents, 150); assert.equal(q2.total_cents, 2500 + 200 + 150);
});

test('public checkout input is validated: email, state, tampering, a paused, expired or used-up link', async () => {
  const t = await tenant('valid@example.com'); await enable(t); const p = await storeSetup(t);
  const made = await links.saveLink(t.scope, { title: 'Mug', form_style: 'one_step', delivery: 'ship', lines: [{ product_id: p.mug }] });
  const submit = (body) => links.publicSubmit(made.token, { request_key: randomUUID(), customer: buyer, ship: kyShip, ...body }, { origin: ORIGIN });
  await assert.rejects(submit({ customer: { name: 'No Email' } }), (e) => e.statusCode === 400 && /email/i.test(e.message));
  await assert.rejects(submit({ customer: { name: '', email: 'a@example.com' } }), (e) => e.statusCode === 400);
  await assert.rejects(submit({ customer: { name: 'A', email: 'not-an-email' } }), (e) => e.statusCode === 400);
  await assert.rejects(submit({ ship: { ...kyShip, state: 'ZZ' } }), /Choose the state/);
  await assert.rejects(submit({ ship: { ...kyShip, state: 'TN' } }), /do not ship to TN/);
  await assert.rejects(submit({ ship: { ...kyShip, line1: '' } }), (e) => e.statusCode === 400);
  await assert.rejects(submit({ request_key: 'nope' }), /Missing order key/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_orders WHERE project_id=?', [t.projectId])).n), 0, 'nothing was made by a refused checkout');
  assert.equal(await links.publicView('0'.repeat(32)), null); assert.equal(await links.publicView('short'), null);
  await links.setLinkStatus(t.scope, { link_id: made.id, status: 'paused' });
  await assert.rejects(submit({}), (e) => e.statusCode === 410 && /paused/.test(e.message));
  await links.setLinkStatus(t.scope, { link_id: made.id, status: 'active' });
  await q('UPDATE crm_pay_links SET expires_on=? WHERE id=?', ['2020-01-01', made.id]);
  await assert.rejects(submit({}), (e) => e.statusCode === 410 && /expired/.test(e.message));
  await q('UPDATE crm_pay_links SET expires_on=NULL, max_uses=1, uses=1 WHERE id=?', [made.id]);
  await assert.rejects(submit({}), (e) => e.statusCode === 410 && /limit/.test(e.message));
  await assert.rejects(links.saveLink(t.scope, { title: 'x', lines: [] }), /at least one product/);
  await assert.rejects(links.saveLink(t.scope, { title: 'x', redirect_url: 'http://insecure.example', lines: [{ product_id: p.mug }] }), /https/);
  await assert.rejects(links.saveLink(t.scope, { title: 'x', lines: [{ product_id: 999999 }] }), /not found/);
});

test('order form styles and the public pages: JSON view, hidden token, two-step review, rotate, other workspaces cannot see a link', async () => {
  const a = await tenant('pages-a@example.com'); await enable(a); const p = await storeSetup(a);
  const bT = await tenant('pages-b@example.com');
  const made = await links.saveLink(a.scope, { title: 'Order form', form_style: 'two_step', delivery: 'pickup', lines: [{ product_id: p.mug, allow_quantity: '1' }] });
  const anon = createBrowser(app);
  const html = await anon.get(`/pay/${made.token}`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /Order form/); assert.match(html.body, /name="step" value="1"/); assert.match(html.body, /name="qty_\d+"/);
  assert.equal((await anon.get(`/pay/${'1'.repeat(32)}`)).statusCode, 404);
  const j = await anon.get(`/pay/${made.token}`, { accept: 'application/json' });
  assert.equal(j.json().kind, 'order'); assert.ok(!j.body.includes(made.token));
  // step 1 of a two-step form shows the review page with the real price and makes no order
  const step1 = await anon.post(`/pay/${made.token}`, { step: '1', request_key: randomUUID(), name: 'Ann', email: 'ann@example.com', delivery: 'pickup' }, { 'content-type': 'application/json' });
  assert.equal(step1.statusCode, 200, step1.body); assert.match(step1.body, /Review your order/); assert.match(step1.body, /\$28\.50/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_orders')).n), 0);
  // rotating the address kills the old one
  const rot = await links.rotateLink(a.scope, { link_id: made.id });
  assert.notEqual(rot.token, made.token);
  assert.equal(await links.publicView(made.token), null); assert.ok(await links.publicView(rot.token));
  // another workspace cannot list, read or change it
  assert.equal((await links.listLinks(bT.scope)).length, 0);
  await assert.rejects(links.readLink(bT.scope, made.id), (e) => e.statusCode === 404);
  await assert.rejects(links.setLinkStatus(bT.scope, { link_id: made.id, status: 'archived' }), (e) => e.statusCode === 404);
  await assert.rejects(links.rotateLink(bT.scope, { link_id: made.id }), (e) => e.statusCode === 404);
});

test('when online payment is off a link says so and takes no order', async () => {
  const t = await tenant('closed@example.com'); const p = await storeSetup(t);
  const made = await links.saveLink(t.scope, { title: 'Mug', form_style: 'link', delivery: 'pickup', lines: [{ product_id: p.mug }] });
  const page = await links.publicView(made.token);
  assert.equal(page.ready, false); assert.match(page.unavailable, /not open yet/);
  await must409(links.publicSubmit(made.token, { request_key: randomUUID(), customer: buyer }, { origin: ORIGIN }), /No Stripe keys/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_orders')).n), 0);
});

test('fulfillment: only a paid order, once, with tracking; a pending order can be canceled and its invoice voided', async () => {
  const t = await tenant('ful@example.com'); const f = await enable(t); const p = await storeSetup(t);
  const made = await links.saveLink(t.scope, { title: 'Mug', form_style: 'link', delivery: 'ship', lines: [{ product_id: p.mug }] });
  const send = async () => { await links.publicSubmit(made.token, { request_key: randomUUID(), customer: buyer, ship: kyShip }, { origin: ORIGIN }); return one('SELECT * FROM crm_orders WHERE project_id=? ORDER BY id DESC', [t.projectId]); };
  const o1 = await send();
  await must409(orders.fulfillOrder(t.scope, { order_id: o1.id }), /not paid yet/);
  await complete(t, f, await one('SELECT * FROM crm_pay_transactions WHERE order_id=?', [o1.id]));
  const full = await orders.fulfillOrder(t.scope, { order_id: o1.id, tracking_number: '1Z999' });
  assert.equal(full.fulfillment, 'fulfilled');
  assert.equal((await orders.fulfillOrder(t.scope, { order_id: o1.id })).replay, true);
  assert.equal((await orders.readOrder(t.scope, o1.id)).tracking_number, '1Z999');
  const ship = await one("SELECT subject FROM crm_messages WHERE project_id=? AND subject LIKE '%shipped%'", [t.projectId]);
  assert.match(ship.subject, /has shipped/);
  const o2 = await send();
  await orders.cancelOrder(t.scope, { order_id: o2.id });
  assert.equal((await view(t, o2.document_id)).status, 'void');
  assert.equal((await one('SELECT status FROM crm_orders WHERE id=?', [o2.id])).status, 'canceled');
  assert.equal((await one('SELECT status FROM crm_pay_transactions WHERE order_id=?', [o2.id])).status, 'canceled');
  await must409(orders.cancelOrder(t.scope, { order_id: o1.id }), /refunded, not canceled/);
  // a full refund of a paid order marks the order refunded
  const tx1 = await one('SELECT * FROM crm_pay_transactions WHERE order_id=?', [o1.id]);
  await online.refundTransaction(t.scope, { transaction_id: tx1.id, request_key: randomUUID() });
  assert.equal((await one('SELECT status FROM crm_orders WHERE id=?', [o1.id])).status, 'refunded');
});

// ------------------------------------------------------------------------------------------------------- text to pay
test('text to pay: a link for one customer and one invoice, a message draft while sending is off, and the invoice page offers the button', async () => {
  const t = await tenant('ttp@example.com'); const f = await enable(t);
  const c = { insertId: (await crm.createContactTx(t.scope, { name: 'Pat', email: 'pat@example.com', phone: '+15025550123' })).id };
  const doc = await issued(t, c.insertId, '75.00');
  const made = await links.createTextToPay(t.scope, { contact_id: c.insertId, document_id: doc, via: 'sms' });
  assert.match(made.token, /^[a-f0-9]{32}$/); assert.equal(made.balance_cents, 7500); assert.equal(made.message.status, 'drafted');
  const msg = await one("SELECT * FROM crm_messages WHERE project_id=? AND channel='sms'", [t.projectId]);
  assert.equal(msg.status, 'blocked'); assert.ok(msg.blocked_reason); assert.ok(msg.body.includes(`/pay/${made.token}`));
  const page = await links.publicView(made.token);
  assert.equal(page.kind, 'invoice'); assert.equal(page.invoice.balance_cents, 7500); assert.equal(page.ready, true);
  const out = await links.publicSubmit(made.token, { request_key: randomUUID() }, { origin: ORIGIN });
  assert.ok(out.url);
  const tx = await one('SELECT * FROM crm_pay_transactions WHERE document_id=?', [doc]);
  assert.equal(tx.source, 'text_to_pay'); assert.equal(Number(tx.amount_cents), 7500);
  await complete(t, f, tx);
  assert.equal((await view(t, doc)).status, 'paid');
  assert.equal((await links.publicView(made.token)).ready, false, 'a paid invoice has nothing left to pay');
  // the customer link of the invoice shows the pay button only while there is a balance and online payment is on
  const other = await issued(t, c.insertId, '10.00');
  const page2 = await createBrowser(app).get(await docPath(other));
  assert.match(page2.body, /Pay \$10\.00 online/);
  // copy mode writes no message; a typed amount makes a one-line invoice; the wrong customer or a paid invoice is refused
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_messages')).n);
  const typed = await links.createTextToPay(t.scope, { contact_id: c.insertId, amount: '12.50', description: 'Trip fee', via: 'copy' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages')).n), before);
  assert.equal(typed.balance_cents, 1250); assert.equal((await view(t, typed.document_id)).status, 'issued');
  const c2 = await contact(t, 'Lee', 'lee@example.com');
  await must409(links.createTextToPay(t.scope, { contact_id: c2, document_id: other, via: 'copy' }), /another customer/);
  await must409(links.createTextToPay(t.scope, { contact_id: c.insertId, document_id: doc, via: 'copy' }), /already paid/);
  await assert.rejects(links.createTextToPay(t.scope, { contact_id: c.insertId, amount: '0.10', via: 'copy' }), /smallest online payment/);
  proc.useProcessorForTests(null);
  await must409(links.createTextToPay(t.scope, { contact_id: c.insertId, document_id: other, via: 'copy' }), /CRM_STRIPE_ENABLED/);
  const page3 = await createBrowser(app).get(await docPath(other));
  assert.doesNotMatch(page3.body, /Pay \$10\.00 online/);
});

// ------------------------------------------------------------------------------------------------------- subscriptions
async function planSetup(t) {
  const prod = await t.must('payments', { action: 'save-product', name: 'Roof care plan', price: '5.00', unit: 'month', taxable: '0' });
  const price = await catalog.savePrice(t.scope, { product_id: prod.id, label: 'Monthly', kind: 'recurring', amount: '25.00', interval_unit: 'month', interval_count: 1 });
  return { product: prod.id, price: price.id };
}
async function cardFor(t, f, contactId) {
  const cust = await online.customerRefFor(f, t.scope, 'stripe', { id: contactId, name: 'Pat', email: 'pat@example.com' });
  await deliver(t, f, { type: 'method.attached', customerRef: cust, method: { ref: 'pm_fake_visa', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2032 } });
}
test('subscriptions: started with a saved card, every paid period is one paid invoice, retries then cancel, and the changes reach the processor', async () => {
  const t = await tenant('subs@example.com'); const f = await enable(t); const plan = await planSetup(t); const c = await contact(t, 'Pat', 'pat@example.com');
  await cardFor(t, f, c);
  const key = randomUUID();
  const s = await subs.createSubscription(t.scope, { contact_id: c, price_id: plan.price, request_key: key, quantity: 2 });
  assert.equal(s.status, 'active');
  assert.equal((await subs.createSubscription(t.scope, { contact_id: c, price_id: plan.price, request_key: key, quantity: 2 })).replay, true);
  assert.equal(f.state.subs.size, 1, 'one subscription at the processor');
  const row = await one('SELECT * FROM crm_pay_subscriptions WHERE id=?', [s.subscription_id]);
  assert.equal(Number(row.amount_cents), 2500); assert.equal(row.quantity, 2); assert.ok(row.provider_ref);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=?', [t.projectId])).n), 0, 'no invoice until the processor reports a paid period');
  const paid = (invoiceRef, extra = {}) => deliver(t, f, { type: 'subscription.invoice_paid', subscriptionRef: row.provider_ref, invoiceRef, paymentRef: `pi_${invoiceRef}`, amount_cents: 5000, periodEnd: '2026-12-01T00:00:00.000Z', metadata: {}, ...extra }, { id: `evt_${invoiceRef}${extra.again || ''}` });
  await paid('in_1'); await paid('in_1', { again: 'b' }); // the same invoice twice under two event ids
  let docs = await q("SELECT * FROM crm_documents WHERE project_id=? AND kind='invoice'", [t.projectId]);
  assert.equal(docs.length, 1, 'one invoice per paid period'); assert.equal(docs[0].status, 'paid'); assert.equal(Number(docs[0].total_cents), 5000); assert.equal(Number(docs[0].paid_cents), 5000);
  assert.match(docs[0].title, /Roof care plan/);
  await paid('in_2');
  assert.equal((await q("SELECT id FROM crm_documents WHERE project_id=? AND kind='invoice'", [t.projectId])).length, 2);
  assert.equal(Number((await one('SELECT periods_paid FROM crm_pay_subscriptions WHERE id=?', [row.id])).periods_paid), 2);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_pay_transactions WHERE subscription_id=? AND status='succeeded'", [row.id])).n), 2);
  // a zero-dollar period (trial) records nothing
  await paid('in_trial', { amount_cents: 0 });
  assert.equal((await q("SELECT id FROM crm_documents WHERE project_id=? AND kind='invoice'", [t.projectId])).length, 2);
  // failed renewals: three retries are allowed by default (3,5,7), the fourth failure cancels
  const fail = (n) => deliver(t, f, { type: 'subscription.invoice_failed', subscriptionRef: row.provider_ref, invoiceRef: `in_f${n}`, attempt: n, failure: 'x', metadata: {} }, { id: `evt_f${n}` });
  await fail(1); assert.equal((await one('SELECT status FROM crm_pay_subscriptions WHERE id=?', [row.id])).status, 'past_due');
  await fail(2); await fail(3);
  assert.equal((await one('SELECT status FROM crm_pay_subscriptions WHERE id=?', [row.id])).status, 'past_due');
  await fail(4);
  assert.equal((await one('SELECT status FROM crm_pay_subscriptions WHERE id=?', [row.id])).status, 'canceled');
  assert.equal(f.state.subs.get(row.provider_ref).status, 'canceled', 'the processor was told');
  // a paid period after trouble brings it back to active (a fresh subscription)
  const s2 = await subs.createSubscription(t.scope, { contact_id: c, price_id: plan.price, request_key: randomUUID() });
  const r2 = await one('SELECT * FROM crm_pay_subscriptions WHERE id=?', [s2.subscription_id]);
  await q("UPDATE crm_pay_subscriptions SET status='past_due', failed_attempts=2 WHERE id=?", [r2.id]);
  await deliver(t, f, { type: 'subscription.invoice_paid', subscriptionRef: r2.provider_ref, invoiceRef: 'in_back', paymentRef: 'pi_back', amount_cents: 2500, metadata: {} }, { id: 'evt_back' });
  const back = await one('SELECT * FROM crm_pay_subscriptions WHERE id=?', [r2.id]);
  assert.equal(back.status, 'active'); assert.equal(back.failed_attempts, 0);
  // changes: pause, resume, quantity, cancel at period end, cancel now; bad input refused
  assert.equal((await subs.modifySubscription(t.scope, { subscription_id: r2.id, change: 'pause' })).status, 'paused');
  assert.equal(f.state.subs.get(r2.provider_ref).status, 'paused');
  assert.equal((await subs.modifySubscription(t.scope, { subscription_id: r2.id, change: 'resume' })).status, 'active');
  assert.equal((await subs.modifySubscription(t.scope, { subscription_id: r2.id, change: 'quantity', quantity: 3 })).quantity, 3);
  assert.equal(f.state.subs.get(r2.provider_ref).quantity, 3);
  await assert.rejects(subs.modifySubscription(t.scope, { subscription_id: r2.id, change: 'quantity', quantity: 0 }), /whole number/);
  await assert.rejects(subs.modifySubscription(t.scope, { subscription_id: r2.id, change: 'explode' }), /Unknown change/);
  await subs.modifySubscription(t.scope, { subscription_id: r2.id, change: 'cancel_at_period_end' });
  assert.equal(Number((await one('SELECT cancel_at_period_end AS c FROM crm_pay_subscriptions WHERE id=?', [r2.id])).c), 1);
  await subs.modifySubscription(t.scope, { subscription_id: r2.id, change: 'cancel' });
  assert.equal((await one('SELECT status FROM crm_pay_subscriptions WHERE id=?', [r2.id])).status, 'canceled');
  await must409(subs.modifySubscription(t.scope, { subscription_id: r2.id, change: 'pause' }), /canceled/);
  assert.equal((await subs.listSubscriptions(t.scope, { status: 'canceled' })).length, 2);
});

test('a subscription link: the customer pays on the hosted page; the first invoice may arrive before checkout-completed; an unknown subscription is retried', async () => {
  const t = await tenant('sublink@example.com'); const f = await enable(t); const plan = await planSetup(t);
  const made = await links.saveLink(t.scope, { title: 'Care plan', form_style: 'link', delivery: 'none', lines: [{ product_id: plan.product, price_id: plan.price }] });
  assert.equal((await one('SELECT channel FROM crm_pay_links WHERE id=?', [made.id])).channel, 'subscription');
  await assert.rejects(links.saveLink(t.scope, { title: 'Mix', lines: [{ product_id: plan.product, price_id: plan.price }, { product_id: plan.product }] }), /one recurring price on its own/);
  await assert.rejects(links.saveLink(t.scope, { title: 'Ship', delivery: 'ship', lines: [{ product_id: plan.product, price_id: plan.price }] }), /no shipping/);
  const page = await links.publicView(made.token);
  assert.equal(page.kind, 'subscription'); assert.equal(page.lines[0].recurring_unit, 'month');
  const out = await links.publicSubmit(made.token, { request_key: randomUUID(), customer: buyer }, { origin: ORIGIN });
  assert.ok(out.url);
  const sub = await one('SELECT * FROM crm_pay_subscriptions WHERE project_id=?', [t.projectId]);
  assert.equal(sub.status, 'pending'); assert.equal(Number(sub.amount_cents), 2500); assert.equal(sub.source, 'link');
  const co = f.calls.find((x) => x.kind === 'checkout');
  assert.equal(co.mode, 'subscription'); assert.deepEqual(co.recurring, { unit: 'month', count: 1 }); assert.equal(co.amount_cents, 2500);
  // a renewal invoice for a subscription we have never heard of: refused so the processor retries
  const unknown = await deliver(t, f, { type: 'subscription.invoice_paid', subscriptionRef: 'sub_unknown', invoiceRef: 'in_u', amount_cents: 2500, metadata: {} }, { id: 'evt_unknown' });
  assert.equal(unknown.status, 500);
  // the first invoice first, naming our row in its metadata
  await deliver(t, f, { type: 'subscription.invoice_paid', subscriptionRef: 'sub_link_1', invoiceRef: 'in_first', paymentRef: 'pi_first', amount_cents: 2500, metadata: { rh_sub: String(sub.id) } }, { id: 'evt_first' });
  assert.equal((await one('SELECT provider_ref FROM crm_pay_subscriptions WHERE id=?', [sub.id])).provider_ref, 'sub_link_1');
  assert.equal((await q("SELECT id FROM crm_documents WHERE project_id=? AND status='paid'", [t.projectId])).length, 1);
  await deliver(t, f, { type: 'checkout.completed', ref: sub.checkout_ref || (await one('SELECT checkout_ref FROM crm_pay_subscriptions WHERE id=?', [sub.id])).checkout_ref, subscriptionRef: 'sub_link_1', paid: true, amount_cents: 2500, customerRef: 'cus_x', metadata: { rh_sub: String(sub.id) } }, { id: 'evt_co' });
  assert.equal((await one('SELECT status FROM crm_pay_subscriptions WHERE id=?', [sub.id])).status, 'active');
  assert.equal((await q("SELECT id FROM crm_documents WHERE project_id=?", [t.projectId])).length, 1, 'no second invoice');
  await deliver(t, f, { type: 'subscription.updated', ref: 'sub_link_1', status: 'active', cancelAtPeriodEnd: true, quantity: 4, currentPeriodEnd: '2027-01-01T00:00:00.000Z', metadata: {} }, { id: 'evt_up' });
  const up = await one('SELECT * FROM crm_pay_subscriptions WHERE id=?', [sub.id]);
  assert.equal(up.quantity, 4); assert.equal(Number(up.cancel_at_period_end), 1);
  await deliver(t, f, { type: 'subscription.canceled', ref: 'sub_link_1', metadata: {} }, { id: 'evt_del' });
  assert.equal((await one('SELECT status FROM crm_pay_subscriptions WHERE id=?', [sub.id])).status, 'canceled');
});

// ------------------------------------------------------------------------------------------------------- store settings
test('store settings reject bad input and an owner can read them back', async () => {
  const t = await tenant('cfg@example.com');
  await assert.rejects(orders.saveZone(t.scope, { name: 'Bad', states: 'KY, Texas', flat_rate: '5' }), /two-letter/);
  await assert.rejects(orders.saveZone(t.scope, { name: '', states: 'KY', flat_rate: '5' }), (e) => e.statusCode === 400);
  await assert.rejects(orders.saveZone(t.scope, { name: 'Neg', states: 'KY', flat_rate: '-5' }), /negative/);
  await assert.rejects(orders.saveTaxRegion(t.scope, { state: 'KY', rate: '31' }), /up to 30/);
  await assert.rejects(orders.saveTaxRegion(t.scope, { state: 'XX', rate: '5' }), /two-letter/);
  await assert.rejects(orders.saveFee(t.scope, { name: 'Pct', kind: 'percent', percent: '0' }), /above 0/);
  await assert.rejects(orders.saveFee(t.scope, { name: 'Fix', kind: 'fixed', amount: '0' }), /more than zero/);
  await assert.rejects(orders.saveStoreSettings(t.scope, { origin_state: 'Kentucky' }), /two-letter/);
  await assert.rejects(orders.saveOptions(t.scope, { sub_retry_days: '3,5,x', sub_after_final: 'cancel' }), /Retry days/);
  await assert.rejects(orders.saveOptions(t.scope, { sub_retry_days: '1,2,3,4,5,6,7', sub_after_final: 'cancel' }), /Retry days/);
  await assert.rejects(orders.saveOptions(t.scope, { sub_retry_days: '3', sub_after_final: 'explode' }), /Choose cancel/);
  await orders.saveZone(t.scope, { name: 'South', states: 'tn, ky', flat_rate: '9.99', free_over: '' });
  await orders.saveTaxRegion(t.scope, { state: 'tn', rate: '9.25', label: 'Tennessee' });
  await orders.saveTaxRegion(t.scope, { state: 'TN', rate: '9.5' }); // updates, not a second row
  await orders.saveFee(t.scope, { name: 'Service', kind: 'percent', percent: '3.5', taxable: '1' });
  await orders.saveOptions(t.scope, { sub_retry_days: '2, 4', sub_after_final: 'pause', link_expiry_days: '30' });
  const cfg = await orders.loadStore(t.scope);
  assert.equal(cfg.zones.length, 1); assert.equal(cfg.zones[0].states, 'KY,TN'); assert.equal(Number(cfg.zones[0].flat_rate_cents), 999); assert.equal(cfg.zones[0].free_over_cents, null);
  assert.equal(cfg.regions.length, 1); assert.equal(cfg.regions[0].rate_bp, 950);
  assert.equal(cfg.fees[0].percent_bp, 350);
  const o = await orders.getOptions(t.scope);
  assert.equal(o.sub_retry_days, '2,4'); assert.equal(o.sub_after_final, 'pause'); assert.equal(o.link_expiry_days, 30);
  // another workspace reads defaults, not these
  const bT = await tenant('cfg-b@example.com');
  assert.equal((await orders.loadStore(bT.scope)).zones.length, 0);
  assert.equal((await orders.getOptions(bT.scope)).sub_retry_days, '3,5,7');
  await assert.rejects(orders.removeZone(bT.scope, { zone_id: cfg.zones[0].id }), (e) => e.statusCode === 404);
  await orders.removeZone(t.scope, { zone_id: cfg.zones[0].id });
  assert.equal((await orders.loadStore(t.scope)).zones.length, 0);
});

// ------------------------------------------------------------------------------------------------------- workflow triggers and steps
test('payment triggers start workflows: order submitted, order fulfilled, refund, subscription canceled, coupon applied, coupon redeemed', async () => {
  const t = await tenant('trig@example.com'); const f = await enable(t); const p = await storeSetup(t);
  await catalog.saveCoupon(t.scope, { name: 'Five', code: 'FIVE', kind: 'fixed', amount: '5.00', max_redemptions: 1 });
  const wfs = {};
  for (const [name, trigger, filters] of [['Submitted', 'order_submitted', {}], ['Fulfilled', 'order_fulfilled', {}], ['Refund', 'refund', {}], ['Applied', 'coupon_code_applied', { code: 'FIVE' }], ['Limit', 'coupon_redemption_limit_reached', {}], ['Redeemed', 'coupon_code_redeemed', {}], ['Canceled', 'subscription', { event: 'canceled' }], ['Created', 'order_form_submission', {}]]) {
    wfs[name] = await build(t, name, { trigger: { type: trigger, filters }, steps: [{ id: 'n', type: 'add_note', config: { body: `fired ${name}` } }] });
  }
  const made = await links.saveLink(t.scope, { title: 'Mug', form_style: 'link', delivery: 'ship', lines: [{ product_id: p.mug }] });
  await links.publicSubmit(made.token, { request_key: randomUUID(), customer: buyer, ship: kyShip, coupon_code: 'five' }, { origin: ORIGIN });
  await drain();
  const fired = async (name) => Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [wfs[name].id])).n);
  assert.equal(await fired('Created'), 1, 'order form submitted'); assert.equal(await fired('Applied'), 1, 'coupon applied'); assert.equal(await fired('Limit'), 1, 'the only use of the coupon was taken');
  assert.equal(await fired('Submitted'), 0, 'not paid yet'); assert.equal(await fired('Redeemed'), 0);
  const order = await one('SELECT * FROM crm_orders WHERE project_id=?', [t.projectId]); const tx = await one('SELECT * FROM crm_pay_transactions WHERE order_id=?', [order.id]);
  await complete(t, f, tx); await drain();
  assert.equal(await fired('Submitted'), 1); assert.equal(await fired('Redeemed'), 1);
  await orders.fulfillOrder(t.scope, { order_id: order.id }); await drain();
  assert.equal(await fired('Fulfilled'), 1);
  await online.refundTransaction(t.scope, { transaction_id: tx.id, amount: '3.00', request_key: randomUUID() }); await drain();
  assert.equal(await fired('Refund'), 1);
  const note = await one("SELECT id FROM crm_notes WHERE workspace_id=? AND body='fired Submitted'", [t.workspaceId]);
  assert.ok(note, 'the workflow step ran');
  // subscription filter: only a cancel starts the workflow
  const plan = await planSetup(t); const c = await contact(t, 'Pat', 'pat@example.com'); await cardFor(t, f, c);
  const s = await subs.createSubscription(t.scope, { contact_id: c, price_id: plan.price, request_key: randomUUID() }); await drain();
  assert.equal(await fired('Canceled'), 0, 'created is not canceled');
  await subs.modifySubscription(t.scope, { subscription_id: s.subscription_id, change: 'cancel' }); await drain();
  assert.equal(await fired('Canceled'), 1);
});

test('workflow steps: the charge step says why it did not charge, queues once, and charges the saved card through an invoice', async () => {
  const t = await tenant('step@example.com'); const c = await contact(t, 'Pat', 'pat@example.com');
  const run = { id: 4242, seq: 3, workspace_id: t.workspaceId, project_id: t.projectId };
  const exec = (type, cfg, dry = false) => crm.tx((db) => payWf.runPayStep(db, t.scope, run, { type }, cfg, { id: c, name: 'Pat' }, { dry, next: 'n2' }));
  assert.match((await exec('stripe_one_time_charge', { amount_cents: '5000' })).detail, /No Stripe keys/);
  assert.equal((await exec('stripe_one_time_charge', { amount_cents: '5000' })).outcome, 'blocked');
  const f = await enable(t);
  assert.equal((await exec('stripe_one_time_charge', { amount_cents: '12' })).outcome, 'failed');
  assert.equal((await exec('stripe_one_time_charge', { amount_cents: '5000' })).outcome, 'skipped', 'no saved card');
  await cardFor(t, f, c);
  assert.equal((await exec('stripe_one_time_charge', { amount_cents: '5000' }, true)).detail, 'Would charge 50.00 to the saved card');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_pay_charge'")).n), 0, 'a dry run queues nothing');
  assert.equal((await exec('stripe_one_time_charge', { amount_cents: '5000', description: 'Inspection deposit' })).outcome, 'ok');
  await exec('stripe_one_time_charge', { amount_cents: '5000', description: 'Inspection deposit' }); // the same step run again
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_pay_charge'")).n), 1, 'one job per run and step');
  await drain();
  assert.equal(f.charges.length, 1); assert.equal(f.charges[0].amount_cents, 5000);
  const inv = await q("SELECT * FROM crm_documents WHERE project_id=? AND kind='invoice'", [t.projectId]);
  assert.equal(inv.length, 1); assert.equal(inv[0].status, 'paid'); assert.equal(inv[0].title, 'Workflow charge r4242s3');
  const { jobTypes } = await import('../src/jobs.js');
  assert.ok(jobTypes().includes('crm_pay_charge'), 'the worker knows the charge job');
});

test('workflow steps: send recurring invoice makes the schedule\'s next invoice; send documents drafts a contract and sends nothing', async () => {
  const t = await tenant('step2@example.com'); const c = await contact(t, 'Pat', 'pat@example.com'); const other = await contact(t, 'Lee', 'lee@example.com');
  const tpl = await issued(t, c, '40.00');
  const today = new Date().toISOString().slice(0, 10);
  const s = await sched.createSchedule(t.scope, { template_document_id: tpl, interval_unit: 'month', interval_count: 1, start_on: today, name: 'Care plan' });
  const run = { id: 77, seq: 1, workspace_id: t.workspaceId, project_id: t.projectId };
  const exec = (type, cfg, who = c, dry = false) => crm.tx((db) => payWf.runPayStep(db, t.scope, run, { type }, cfg, { id: who, name: 'x' }, { dry, next: 'n2' }));
  const before = Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=? AND kind='invoice'", [t.projectId])).n);
  assert.equal((await exec('send_recurring_invoice', { schedule_id: String(s.id) }, c, true)).outcome, 'ok');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=? AND kind='invoice'", [t.projectId])).n), before, 'a dry run makes nothing');
  assert.equal((await exec('send_recurring_invoice', { schedule_id: String(s.id) }, other)).outcome, 'skipped', "another customer's schedule");
  assert.equal((await exec('send_recurring_invoice', { schedule_id: '999999' })).outcome, 'failed');
  const r = await exec('send_recurring_invoice', { schedule_id: String(s.id) });
  assert.equal(r.outcome, 'ok'); assert.match(r.detail, /Invoice made/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=? AND kind='invoice'", [t.projectId])).n), before + 1);
  const tmpl = await contracts.saveTemplate(t.scope, { name: 'Service agreement', body: 'Service agreement text.' });
  assert.equal((await exec('send_documents_and_contracts', { template_id: '999' })).outcome, 'failed');
  const d = await exec('send_documents_and_contracts', { template_id: String(tmpl.id), title: 'Agreement' });
  assert.equal(d.outcome, 'ok'); assert.match(d.detail, /Nothing was sent/);
  const k = await one('SELECT * FROM crm_contracts WHERE project_id=?', [t.projectId]);
  assert.equal(k.status, 'draft'); assert.equal(Number(k.contact_id), c);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE project_id=?", [t.projectId])).n), 0, 'no message of any kind');
});

test('Documents & Contracts trigger: signing a contract starts a workflow', async () => {
  const t = await tenant('docs@example.com'); const c = await contact(t, 'Pat', 'pat@example.com');
  const w = await build(t, 'Signed', { trigger: { type: 'documents_contracts', filters: { status: 'signed', document_type: 'contract' } }, steps: [{ id: 'n', type: 'add_note', config: { body: 'contract signed' } }] });
  const tmpl = await contracts.saveTemplate(t.scope, { name: 'Agreement', body: 'Agreement text.' });
  const k = await contracts.createContract(t.scope, { template_id: tmpl.id, contact_id: c });
  await contracts.signContract(t.scope, { contract_id: k.id, agree: 'on', typed_name: 'Pat Sample', png: PNG });
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n), 1);
  assert.ok(await one("SELECT id FROM crm_notes WHERE workspace_id=? AND body='contract signed'", [t.workspaceId]));
});

test('CSV exports: transactions, orders and subscriptions come out as dollars, formula-safe, for the signed-in project only', async () => {
  const a = await tenant('csv-a@example.com'); const f = await enable(a); const p = await storeSetup(a);
  const bT = await tenant('csv-b@example.com');
  const made = await links.saveLink(a.scope, { title: 'Mug', form_style: 'link', delivery: 'pickup', lines: [{ product_id: p.mug }] });
  await links.publicSubmit(made.token, { request_key: randomUUID(), customer: { name: '=HYPERLINK("http://evil.example")', email: 'csv@rankhub-fixtures.com' } }, { origin: ORIGIN });
  await complete(a, f, await one('SELECT * FROM crm_pay_transactions WHERE project_id=?', [a.projectId]));
  const get = (t, kind) => t.b.get(`/crm/export/payments.csv?project=${t.projectId}&kind=${kind}`);
  const orders = await get(a, 'orders');
  assert.equal(orders.statusCode, 200); assert.match(orders.headers['content-type'], /text\/csv/);
  assert.match(orders.body, /^Number,Date,Customer,Status/); assert.match(orders.body, /ORD-0001/); assert.match(orders.body, /,paid,/); assert.match(orders.body, /28\.50/);
  assert.ok(orders.body.includes("\"'=HYPERLINK"), 'a customer name that starts with = is written as text, not a formula');
  const tx = await get(a, 'transactions');
  assert.match(tx.body, /^Date,Customer,Invoice,Order,Method/); assert.match(tx.body, /ORD-0001/); assert.match(tx.body, /stripe/);
  assert.equal((await get(a, 'subscriptions')).statusCode, 200);
  assert.equal((await get(a, 'secrets')).statusCode, 400);
  assert.doesNotMatch((await get(bT, 'orders')).body, /ORD-0001/, "another workspace's export holds none of it");
  const wrong = await bT.b.get(`/crm/export/payments.csv?project=${a.projectId}&kind=orders`);
  assert.equal(wrong.statusCode, 404, 'a project of another workspace is not found');
  assert.equal((await createBrowser(app).get(`/crm/export/payments.csv?project=${a.projectId}&kind=orders`, { accept: 'application/json' })).statusCode, 401, 'signed-in only');
});

test('a request can never name its own price: a trusted flag or a posted unit price is ignored, and a priceless item is refused', async () => {
  const t = await tenant('price@example.com'); await enable(t); const p = await storeSetup(t);
  const evil = [{ product_id: p.mug, quantity: 1, trusted: true, unit_price_cents: 1, description: 'Free mug', quantity_milli: 1000, taxable: 0 }];
  const out = await orders.placeOrder(t.scope, { request_key: randomUUID(), items: evil, customer: buyer, delivery: 'pickup' }, { channel: 'order_form' });
  assert.equal(out.total_cents, 2850, 'catalog price 25.00 + 2.00 fee + 6% tax, not the posted 1 cent');
  const line = await one("SELECT * FROM crm_order_lines WHERE kind='item' AND project_id=?", [t.projectId]);
  assert.equal(Number(line.unit_price_cents), 2500); assert.notEqual(line.description, 'Free mug');
  await assert.rejects(orders.placeOrder(t.scope, { request_key: randomUUID(), items: [{ trusted: true, description: 'x', unit_price_cents: 1, quantity_milli: 1000 }], customer: buyer, delivery: 'pickup' }, { channel: 'order_form' }), (e) => e.statusCode === 400);
  await assert.rejects(orders.quote(t.scope, { items: [{ trusted: true, description: 'x', unit_price_cents: 1, quantity_milli: 1000 }], delivery: 'pickup' }), (e) => e.statusCode === 400);
  // the public link: posted items and prices are not read at all
  const made = await links.saveLink(t.scope, { title: 'Mug', form_style: 'link', delivery: 'pickup', lines: [{ product_id: p.mug }] });
  const anon = createBrowser(app);
  const r = await anon.post(`/pay/${made.token}`, { request_key: randomUUID(), customer: buyer, delivery: 'pickup', items: evil, unit_price_cents: 1, trusted: true }, { 'content-type': 'application/json' });
  assert.equal(r.statusCode, 200, r.body);
  const orders2 = await q('SELECT total_cents FROM crm_orders WHERE project_id=? ORDER BY id', [t.projectId]);
  assert.equal(Number(orders2[1].total_cents), 2850);
});
