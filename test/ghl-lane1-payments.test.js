// GHL parity build plan, Lane 1 (migration 330), Payments and store on Stripe, against a real database. Every charge is made by the
// FAKE processor (src/crm/processor/fake.js): no network, no Stripe, no real money; the keys used are shape-valid fixtures.
// Covers: per-event customer notifications and receipts, team notifications, tax wording, tax zones and country shipping (priced to the
// cent and equal to the invoice), the abandoned checkouts page, CSV import of products / orders / transactions (preview changes nothing),
// the list filters, the Integrate Payment Gateway banner, and that every changed tab renders.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const catalog = await import('../src/crm/catalog.js');
const online = await import('../src/crm/online-pay.js');
const orders = await import('../src/crm/pay-orders.js');
const links = await import('../src/crm/pay-links.js');
const subs = await import('../src/crm/pay-subscriptions.js');
const store = await import('../src/crm/pay-store.js');
const sweeps = await import('../src/crm/pay-sweeps.js');
const prefs = await import('../src/crm/pay-prefs.js');
const proc = await import('../src/crm/processor/index.js');

const KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_'); // shape-valid fixture built at runtime, not a credential
const WHSEC = ['whsec', 'fixture', 'secret', 'value1'].join('_');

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
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const html = async (extra = '') => { const r = await b.get(`/crm/payments?project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.body; };
  return { workspaceId, userId, projectId, b, read, must, html, scope: { workspaceId, projectId, userId } };
}
async function enable(t) {
  const f = proc.createFake(); proc.useProcessorForTests(f);
  await online.saveAccount(t.scope, { secret_key: KEY, webhook_secret: WHSEC, online_enabled: '1', methods: ['card'] });
  return f;
}
const hookToken = async (t) => (await one('SELECT hook_token FROM crm_pay_accounts WHERE project_id=?', [t.projectId])).hook_token;
async function deliver(t, f, neutral, opts) { const d = f.webhook(neutral, opts); return online.handleWebhook(await hookToken(t), d.body, d.signature); }
async function complete(t, f, tx) {
  f.completeCharge(tx.provider_ref, Number(tx.amount_cents));
  return deliver(t, f, { type: 'checkout.completed', ref: tx.checkout_ref, paymentRef: tx.provider_ref, paid: true, amount_cents: Number(tx.amount_cents), metadata: { rh_tx: String(tx.id) } });
}
const contact = async (t, name, email) => (await crm.createContactTx(t.scope, { name, email })).id;
const product = async (t, name, price, taxable = '0') => (await t.must('payments', { action: 'save-product', name, price, unit: 'each', taxable })).id;
const buyer = { name: 'Buyer One', email: 'buyer@rankhub-fixtures.com' };
const place = (t, items, extra = {}) => orders.placeOrder(t.scope, { request_key: randomUUID(), items, customer: buyer, delivery: 'pickup', ...extra }, { channel: 'order_form' });
const txOf = (orderId) => one('SELECT * FROM crm_pay_transactions WHERE order_id=?', [orderId]);
async function paidOrder(t, f, items, extra) { const o = await place(t, items, extra); await complete(t, f, await txOf(o.order_id)); return o; }
const lastMessage = (t) => one('SELECT * FROM crm_messages WHERE project_id=? ORDER BY id DESC LIMIT 1', [t.projectId]);
const messageCount = async (t) => Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE project_id=?', [t.projectId])).n);
const addUser = async (t, email, role) => Number((await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), `${role} person`, role])).insertId);
const bad = (p, re) => assert.rejects(p, (e) => e.crm && /^4/.test(String(e.statusCode)) && re.test(e.message));
async function invoiceWithTax(t, contactId, price, rate) {
  const doc = await t.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: contactId, title: 'Job', tax_rate: rate });
  await t.must('payments', { action: 'add-line', document_id: doc.id, description: 'Work', quantity: '1', unit_price: price, taxable: '1' });
  await t.must('payments', { action: 'finalize', document_id: doc.id });
  return doc.id;
}
async function payInvoiceOnline(t, f, docId) {
  const out = await online.startInvoicePayment(t.scope, { document_id: docId, request_key: randomUUID() }, { successUrl: 'https://a/ok', cancelUrl: 'https://a/no' });
  await complete(t, f, await one('SELECT * FROM crm_pay_transactions WHERE id=?', [out.transaction_id]));
}

// ------------------------------------------------------------------------------------------------------- notifications and receipts
test('customer notifications: custom text replaces the built-in message, an off one sends nothing, receipts follow the master switch and add the footer', async () => {
  const t = await tenant('notify@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const w = await product(t, 'Widget', '10.00');
  // the built-in wording when nothing is saved
  const o1 = await paidOrder(t, f, [{ product_id: w }]);
  assert.equal((await lastMessage(t)).subject, `Order ${o1.number} confirmed`);
  // custom wording, with markers
  await t.must('payments', { action: 'save-notify-template', event: 'order_confirmed', enabled: '1', subject: 'Thanks {first_name}: {order_number}', body: 'We got {amount} for {order_number}.' });
  const o2 = await paidOrder(t, f, [{ product_id: w }]);
  const m2 = await lastMessage(t);
  assert.equal(m2.subject, `Thanks Buyer: ${o2.number}`); assert.match(m2.body, /We got \$10\.00 for ORD-0002\./); assert.equal(m2.status, 'blocked', 'a draft while outbound email is off');
  // the receipt footer
  await t.must('payments', { action: 'save-pay-prefs', receipts_enabled: '1', receipt_footer: 'Questions? Call the shop.', tax_display: 'separate' });
  await paidOrder(t, f, [{ product_id: w }]);
  assert.match((await lastMessage(t)).body, /Questions\? Call the shop\.$/);
  // receipts off: no confirmation at all, and no confirmed_at on the order
  await t.must('payments', { action: 'save-pay-prefs', receipt_footer: '', tax_display: 'separate' });
  const before = await messageCount(t);
  const o4 = await paidOrder(t, f, [{ product_id: w }]);
  assert.equal(await messageCount(t), before, 'receipts are off');
  assert.equal((await one('SELECT confirmed_at FROM crm_orders WHERE id=?', [o4.order_id])).confirmed_at, null);
  // "order shipped" is not a receipt: it still goes out, until its own switch is off
  await orders.fulfillOrder(t.scope, { order_id: o4.order_id });
  assert.equal((await lastMessage(t)).subject, `Order ${o4.number} is ready for pickup`);
  await t.must('payments', { action: 'save-notify-template', event: 'order_fulfilled', subject: '', body: '' }); // enabled left out = off
  const o5 = await paidOrder(t, f, [{ product_id: w }]);
  const n = await messageCount(t);
  await orders.fulfillOrder(t.scope, { order_id: o5.order_id });
  assert.equal(await messageCount(t), n, 'the shipped message is switched off');
  // bad input
  const r = await t.b.post(`/crm/payments?format=json&project=${t.projectId}`, { action: 'save-notify-template', event: 'nope', enabled: '1' });
  assert.equal(r.statusCode, 400);
  const r2 = await t.b.post(`/crm/payments?format=json&project=${t.projectId}`, { action: 'save-pay-prefs', tax_display: 'sideways' });
  assert.equal(r2.statusCode, 400);
});

test('an invoice paid online gets a receipt draft that words the tax as the owner chose, and tells the team who was picked', async () => {
  const t = await tenant('receipt@example.com'); const f = await enable(t);
  const c = await contact(t, 'Pat Lee', 'pat@example.com');
  await t.must('payments', { action: 'save-pay-prefs', receipts_enabled: '1', tax_display: 'separate' });
  const d1 = await invoiceWithTax(t, c, '100.00', '6');
  await payInvoiceOnline(t, f, d1);
  const m1 = await lastMessage(t);
  assert.match(m1.subject, /^Receipt for invoice INV-/); assert.equal(m1.status, 'blocked'); assert.equal(m1.destination, 'pat@example.com');
  assert.match(m1.body, /We received your payment of \$106\.00/); assert.match(m1.body, /Tax: \$6\.00\./);
  await t.must('payments', { action: 'save-pay-prefs', receipts_enabled: '1', tax_display: 'included' });
  const d2 = await invoiceWithTax(t, c, '100.00', '6');
  await payInvoiceOnline(t, f, d2);
  assert.match((await lastMessage(t)).body, /Includes tax of \$6\.00\./);
  // the invoice's own totals never move with the wording
  assert.equal(Number((await pay.readDocument(t.scope, d2)).total_cents), 10600);
  // receipts off: a paid invoice leaves no message
  await t.must('payments', { action: 'save-pay-prefs', tax_display: 'separate' });
  const n = await messageCount(t);
  await payInvoiceOnline(t, f, await invoiceWithTax(t, c, '20.00', '0'));
  assert.equal(await messageCount(t), n);
  // team: nobody told about invoices by default; pick the event and a person
  const alerts = () => q("SELECT * FROM crm_notifications WHERE workspace_id=? AND title LIKE 'Invoice%paid online'", [t.workspaceId]);
  assert.equal((await alerts()).length, 0, 'invoice_paid is not in the default events');
  const ids = [t.userId, await addUser(t, 'tech@example.com', 'member')];
  const saved = await t.must('payments', { action: 'save-team-notify', events: 'invoice_paid,refund', user_ids: ids.join(',') });
  assert.deepEqual(saved.events, ['invoice_paid', 'refund']); assert.deepEqual(saved.user_ids, ids);
  await payInvoiceOnline(t, f, await invoiceWithTax(t, c, '30.00', '0'));
  const rows = await alerts();
  assert.equal(rows.length, ids.length); assert.ok(rows.every((r) => r.kind === 'workflow_notification'));
  // someone outside this workspace cannot be picked
  const r = await t.b.post(`/crm/payments?format=json&project=${t.projectId}`, { action: 'save-team-notify', events: 'refund', user_ids: '999999' });
  assert.equal(r.statusCode, 400);
});

test('an order paid tells the owners and admins when nobody is picked, and not when the event is switched off', async () => {
  const t = await tenant('team@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const w = await product(t, 'Widget', '10.00');
  const o = await paidOrder(t, f, [{ product_id: w }]);
  const mine = () => q("SELECT * FROM crm_notifications WHERE workspace_id=? AND user_id=? AND title LIKE 'Order %paid'", [t.workspaceId, t.userId]);
  assert.equal((await mine()).length, 1); assert.equal((await mine())[0].title, `Order ${o.number} paid`);
  await t.must('payments', { action: 'save-team-notify', events: 'refund' });
  await paidOrder(t, f, [{ product_id: w }]);
  assert.equal((await mine()).length, 1, 'order_paid is off now');
});

// ------------------------------------------------------------------------------------------------------- tax zones and countries
test('tax zones: a per-state rate wins, then the first zone covering the place, then the project rate; another country ships and taxes with its own zone and the invoice agrees', async () => {
  const t = await tenant('zones@example.com'); const f = await enable(t);
  await t.must('payments', { action: 'save-settings', tax_rate: '4' });
  await orders.saveStoreSettings(t.scope, { shipping_enabled: '1' });
  const w = await product(t, 'Gadget', '100.00', '1');
  await bad(orders.saveZone(t.scope, { name: 'x', country: 'CA', states: 'Ontario Canada!', flat_rate: '1' }), /region code/);
  await bad(orders.saveZone(t.scope, { name: 'x', country: 'USA', states: 'KY', flat_rate: '1' }), /two-letter country/);
  await orders.saveZone(t.scope, { name: 'US', country: 'US', states: '*', flat_rate: '8.00', position: 1 });
  await orders.saveZone(t.scope, { name: 'Canada', country: 'CA', states: 'ON, QC', flat_rate: '15.00', position: 2 });
  await orders.saveTaxRegion(t.scope, { state: 'KY', rate: '6' });
  await orders.saveTaxZone(t.scope, { name: 'Southeast', country: 'US', regions: 'TN, GA', rate: '7', position: 1 });
  await orders.saveTaxZone(t.scope, { name: 'Canada', country: 'CA', regions: '*', rate: '5' });
  await bad(orders.saveTaxZone(t.scope, { name: 'Bad', country: 'US', regions: 'ZZ', rate: '5' }), /two-letter state/);
  await bad(orders.saveTaxZone(t.scope, { name: 'Bad', country: 'US', regions: 'KY', rate: '31' }), /up to 30/);
  const quote = (ship) => orders.quote(t.scope, { items: [{ product_id: w, quantity: 1 }], delivery: 'ship', ship });
  const ky = await quote({ state: 'KY' }); assert.equal(ky.tax_cents, 600); assert.equal(ky.total_cents, 10000 + 800 + 600);
  const tn = await quote({ state: 'TN', country: 'US' }); assert.equal(tn.tax_cents, 700, 'the zone covers TN');
  const oh = await quote({ state: 'OH' }); assert.equal(oh.tax_cents, 400, 'no region and no zone: the project rate');
  const on = await quote({ state: 'ON', country: 'CA' }); assert.equal(on.tax_cents, 500); assert.equal(on.shipping_cents, 1500); assert.equal(on.total_cents, 10000 + 1500 + 500);
  await bad(quote({ state: 'BC', country: 'CA' }), /do not ship to BC, CA/);
  await bad(quote({ state: 'X', country: 'FR' }), /do not ship to/);
  // a real order to Ontario: the invoice is taxed with the same rate the quote used, so the totals agree to the cent
  const out = await orders.placeOrder(t.scope, { request_key: randomUUID(), items: [{ product_id: w, quantity: 1 }], customer: buyer, delivery: 'ship',
    ship: { name: 'Buyer One', line1: '1 King St', city: 'Toronto', state: 'on', zip: 'M5V 2T6', country: 'ca' } }, { channel: 'order_form' });
  const row = await one('SELECT * FROM crm_orders WHERE id=?', [out.order_id]);
  assert.equal(row.ship_country, 'CA'); assert.equal(row.ship_state, 'ON'); assert.equal(Number(row.tax_cents), 500);
  const doc = await pay.readDocument(t.scope, row.document_id);
  assert.equal(Number(doc.total_cents), Number(row.total_cents)); assert.equal(Number(doc.tax_cents), 500);
  // a US order is unchanged and keeps US as its country
  const us = await orders.placeOrder(t.scope, { request_key: randomUUID(), items: [{ product_id: w, quantity: 1 }], customer: buyer, delivery: 'ship',
    ship: { name: 'Buyer One', line1: '1 Main St', city: 'Nashville', state: 'TN', zip: '37201' } }, { channel: 'order_form' });
  assert.equal((await one('SELECT ship_country FROM crm_orders WHERE id=?', [us.order_id])).ship_country, 'US');
  // a link page offers the countries that have a shipping zone
  const made = await links.saveLink(t.scope, { title: 'Gadget', form_style: 'one_step', delivery: 'ship', lines: [{ product_id: w, quantity: 1 }] });
  assert.deepEqual((await links.publicView(made.token)).store.ship_countries, ['CA', 'US']);
  // editing and removing zones; another workspace's zone is not found
  const z = await one("SELECT id FROM crm_tax_zones WHERE project_id=? AND name='Canada'", [t.projectId]);
  await orders.saveTaxZone(t.scope, { zone_id: z.id, name: 'Canada', country: 'CA', regions: '*', rate: '13' });
  assert.equal((await quote({ state: 'ON', country: 'CA' })).tax_cents, 1300);
  const other = await tenant('zones-other@example.com');
  await bad(orders.removeTaxZone(other.scope, { zone_id: z.id }), /not found/);
  await t.must('payments', { action: 'remove-tax-zone', zone_id: z.id });
  assert.equal((await quote({ state: 'ON', country: 'CA' })).tax_cents, 400, 'with the zone gone, the project rate applies');
});

// ------------------------------------------------------------------------------------------------------- abandoned checkouts
test('abandoned checkouts: the page lists what the sweep marked, follows the order to "paid later", filters, and alerts the team once', async () => {
  const t = await tenant('abandon@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const w = await product(t, 'Widget', '10.00');
  const o = await place(t, [{ product_id: w }]);
  assert.equal((await t.read('payments', '&tab=abandoned')).extra.abandoned.length, 0, 'nothing is marked yet');
  assert.match(await t.html('&tab=abandoned'), /No abandoned checkouts yet/);
  await q('UPDATE crm_orders SET created_at=DATE_SUB(NOW(), INTERVAL 2 HOUR) WHERE id=?', [o.order_id]);
  assert.equal(await sweeps.abandonedCheckouts(), 1);
  assert.equal(await sweeps.abandonedCheckouts(), 0);
  const page = await t.html('&tab=abandoned');
  assert.match(page, /Abandoned checkouts/); assert.match(page, new RegExp(o.number)); assert.match(page, /still unpaid/); assert.match(page, /buyer@rankhub-fixtures\.com/);
  const j = (await t.read('payments', '&tab=abandoned')).extra;
  assert.equal(j.abandoned.length, 1); assert.equal(j.abandonedTotals.unpaid.n, 1); assert.equal(j.abandonedTotals.unpaid.cents, 1000);
  assert.equal((await t.read('payments', '&tab=abandoned&view=recovered')).extra.abandoned.length, 0);
  assert.equal((await t.read('payments', '&tab=abandoned&view=unpaid')).extra.abandoned.length, 1);
  assert.equal((await t.read('payments', '&tab=abandoned&view=bogus')).extra.abandoned.length, 1, 'an unknown view shows everything');
  const alerts = await q("SELECT * FROM crm_notifications WHERE workspace_id=? AND title LIKE 'Checkout %'", [t.workspaceId]);
  assert.equal(alerts.length, 1); assert.equal(alerts[0].title, `Checkout ${o.number} was left unpaid`);
  // the customer comes back and pays: the order stays on the list as paid later
  await complete(t, f, await txOf(o.order_id));
  const after2 = (await t.read('payments', '&tab=abandoned')).extra;
  assert.equal(after2.abandonedTotals.unpaid.n, 0); assert.equal(after2.abandonedTotals.recovered.n, 1);
  assert.equal((await t.read('payments', '&tab=abandoned&view=recovered')).extra.abandoned.length, 1);
  assert.match(await t.html('&tab=abandoned&view=recovered'), /paid later/);
  // another workspace sees none of it
  const other = await tenant('abandon-other@example.com');
  assert.equal((await other.read('payments', '&tab=abandoned')).extra.abandoned.length, 0);
});

// ------------------------------------------------------------------------------------------------------- CSV import
test('product import: the preview saves nothing, Import adds new names, a name already here or repeated is skipped, and a bad row is listed', async () => {
  const t = await tenant('imp-products@example.com');
  const csv = 'name,price,unit,taxable,description\nBlue Mug,$12.50,each,yes,A mug\nBad Row,abc\nBlue Mug,3,each,yes,again\n=Evil,5,hour,no,starts with an equals sign\n';
  const count = async () => Number((await one('SELECT COUNT(*) AS n FROM crm_products WHERE project_id=?', [t.projectId])).n);
  const pre = await t.must('payments', { action: 'import-csv', kind: 'products', csv });
  assert.equal(pre.applied, false); assert.equal(pre.created, 2); assert.equal(pre.skipped, 1); assert.equal(pre.problems.length, 1);
  assert.equal(pre.problems[0].line, 3); assert.match(pre.problems[0].error, /dollar amount/);
  assert.equal(await count(), 0, 'a preview changes nothing');
  const done = await t.must('payments', { action: 'import-csv', kind: 'products', csv, apply: '1' });
  assert.equal(done.applied, true); assert.equal(done.created, 2); assert.equal(await count(), 2);
  const mug = await one("SELECT * FROM crm_products WHERE project_id=? AND name='Blue Mug'", [t.projectId]);
  assert.equal(Number(mug.price_cents), 1250); assert.equal(Number(mug.taxable), 1);
  const evil = await one("SELECT * FROM crm_products WHERE project_id=? AND unit='hour'", [t.projectId]);
  assert.equal(evil.name, '=Evil', 'the name is kept as typed; exports guard it'); assert.equal(Number(evil.taxable), 0);
  const again = await t.must('payments', { action: 'import-csv', kind: 'products', csv, apply: '1' });
  assert.equal(again.created, 0); assert.equal(again.skipped, 3); assert.equal(await count(), 2);
  // the page shows the import box and the result
  const page = await t.html('&tab=products');
  assert.match(page, /Import products as CSV/); assert.match(page, /Import from Stripe/);
  // input checks
  const post = (payload) => t.b.post(`/crm/payments?format=json&project=${t.projectId}`, payload);
  assert.equal((await post({ action: 'import-csv', kind: 'products', csv: 'name,price' })).statusCode, 400);
  assert.equal((await post({ action: 'import-csv', kind: 'nothing', csv })).statusCode, 400);
  assert.equal((await post({ action: 'import-csv', kind: 'products', csv: 'name,name\na,b' })).statusCode, 400);
  const tooMany = `name,price\n${Array.from({ length: 1001 }, (_, i) => `P${i},1`).join('\n')}`;
  assert.equal((await post({ action: 'import-csv', kind: 'products', csv: tooMany })).statusCode, 400);
  // another workspace's catalog is separate
  const other = await tenant('imp-products-other@example.com');
  assert.equal((await other.must('payments', { action: 'import-csv', kind: 'products', csv, apply: '1' })).created, 2);
});

test('order and transaction import: history only, never an invoice, a journal entry or a live order; shown marked Imported', async () => {
  const t = await tenant('imp-history@example.com');
  const ordersCsv = ['reference,total,customer_name,customer_email,status,date,note',
    'S-1001,$120.00,Pat,pat@example.com,paid,10/05/2025,Old shop',
    'S-1002,45,Lee,,refunded,2025-10-06,',
    'S-1001,5,Dup,,paid,,',
    'S-1003,xx,Bad,,paid,,',
    'S-1004,10,Q,not-an-email,paid,,',
    'S-1005,10,R,,weird,,',
    'S-1006,10,R,,paid,13/45/2025,'].join('\n');
  const pre = await t.must('payments', { action: 'import-csv', kind: 'orders', csv: ordersCsv });
  assert.equal(pre.created, 2); assert.equal(pre.skipped, 1); assert.equal(pre.problems.length, 4); assert.equal(pre.total_cents, 16500);
  assert.deepEqual(pre.problems.map((p) => p.line), [5, 6, 7, 8]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pay_import_orders WHERE project_id=?', [t.projectId])).n), 0);
  const done = await t.must('payments', { action: 'import-csv', kind: 'orders', csv: ordersCsv, apply: '1' });
  assert.equal(done.created, 2);
  const first = await one("SELECT * FROM crm_pay_import_orders WHERE project_id=? AND ref='S-1001'", [t.projectId]);
  assert.equal(Number(first.total_cents), 12000); assert.equal(String(first.placed_on instanceof Date ? first.placed_on.toISOString() : first.placed_on).slice(0, 10), '2025-10-05');
  assert.equal((await t.must('payments', { action: 'import-csv', kind: 'orders', csv: ordersCsv, apply: '1' })).created, 0, 'a second Import adds nothing');
  for (const table of ['crm_orders', 'crm_documents', 'crm_pay_transactions', 'crm_manual_payments']) {
    assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id=?`, [t.projectId]).catch(() => ({ n: 0 }))).n), 0, `${table} is untouched`);
  }
  const page = await t.html('&tab=orders');
  assert.match(page, /Imported orders \(history\)/); assert.match(page, /S-1001/); assert.match(page, /Imported/); assert.match(page, /Import orders as CSV/);
  const txCsv = 'reference,amount,customer_name,customer_email,status,method,date\nch_1,$99.99,Pat,pat@example.com,succeeded,card,2025-09-01\nch_2,10,Lee,,failed,check,9/2/25\nch_3,oops,X,,succeeded,,\n';
  const tpre = await t.must('payments', { action: 'import-csv', kind: 'transactions', csv: txCsv });
  assert.equal(tpre.created, 2); assert.equal(tpre.problems.length, 1);
  await t.must('payments', { action: 'import-csv', kind: 'transactions', csv: txCsv, apply: '1' });
  const second = await one("SELECT * FROM crm_pay_import_txns WHERE project_id=? AND ref='ch_2'", [t.projectId]);
  assert.equal(String(second.paid_on instanceof Date ? second.paid_on.toISOString() : second.paid_on).slice(0, 10), '2025-09-02');
  const tpage = await t.html('&tab=transactions');
  assert.match(tpage, /Imported transactions \(history\)/); assert.match(tpage, /ch_1/); assert.match(tpage, /Import transactions as CSV/);
  // workspace isolation
  const other = await tenant('imp-history-other@example.com');
  assert.equal((await other.read('payments', '&tab=orders')).extra.importedOrders.length, 0);
});

// ------------------------------------------------------------------------------------------------------- filters
test('filters: invoices, products, payment links, subscriptions, recurring invoices and reviews narrow their lists and say so when nothing matches', async () => {
  const t = await tenant('filters@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const pat = await contact(t, 'Pat Lee', 'pat@example.com'); const sam = await contact(t, 'Sam Ray', 'sam@example.com');
  const mk = async (c, title) => (await t.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c, title })).id;
  const d1 = await mk(pat, 'Roof repair'); const d2 = await mk(sam, 'Gutter job');
  await t.must('payments', { action: 'add-line', document_id: d2, description: 'Work', quantity: '1', unit_price: '10.00', taxable: '0' });
  await t.must('payments', { action: 'finalize', document_id: d2 });
  const inv = async (extra) => (await t.read('payments', `&tab=invoices${extra}`)).extra;
  assert.equal((await inv('')).documents.length, 2); assert.deepEqual((await inv('')).docStatuses, ['draft', 'issued']);
  assert.deepEqual((await inv('&status=draft')).documents.map((d) => Number(d.id)), [d1]);
  assert.deepEqual((await inv('&q=sam')).documents.map((d) => Number(d.id)), [d2]);
  assert.deepEqual((await inv('&q=roof')).documents.map((d) => Number(d.id)), [d1]);
  assert.equal((await inv('&status=draft&q=sam')).documents.length, 0);
  assert.equal((await inv('&status=bogus')).documents.length, 2, 'an unknown status filters nothing');
  assert.match(await t.html('&tab=invoices&invs=draft&invq=sam'), /Nothing matches these filters/);
  assert.match(await t.html('&tab=invoices'), /Find an invoice/);
  assert.doesNotMatch(await t.html('&tab=invoices'), /placeholder="name, tag, title"|name="status"/);
  // products
  const mug = await product(t, 'Blue Mug', '12.00', '1'); await product(t, 'Labor hour', '60.00', '0');
  const prod = async (extra) => (await t.read('payments', `&tab=products${extra}`)).extra;
  assert.equal((await prod('')).products.length, 2);
  assert.deepEqual((await prod('&q=mug')).products.map((p) => Number(p.id)), [mug]);
  assert.equal((await prod('&taxable=no')).products.length, 1);
  assert.equal((await prod('&taxable=yes&q=labor')).products.length, 0); assert.equal((await prod('&q=zzz')).productTotal, 2);
  assert.match(await t.html('&tab=products&q=zzz'), /No product matches these filters/);
  // payment links
  const l1 = await links.saveLink(t.scope, { title: 'Spring kit', form_style: 'one_step', delivery: 'pickup', lines: [{ product_id: mug, quantity: 1 }] });
  await links.saveLink(t.scope, { title: 'Winter kit', form_style: 'one_step', delivery: 'pickup', lines: [{ product_id: mug, quantity: 1 }] });
  await t.must('payments', { action: 'set-link-status', link_id: l1.id, status: 'paused' });
  const lk = async (extra) => (await t.read('payments', `&tab=links${extra}`)).extra;
  assert.equal((await lk('')).payLinks.length, 2); assert.deepEqual((await lk('')).linkStatuses, ['active', 'paused', 'archived']); assert.equal((await lk('&status=archived')).payLinks.length, 0);
  assert.deepEqual((await lk('&status=paused')).payLinks.map((x) => x.title), ['Spring kit']);
  assert.deepEqual((await lk('&q=winter')).payLinks.map((x) => x.title), ['Winter kit']);
  // subscriptions
  const prodP = await t.must('payments', { action: 'save-product', name: 'Roof care plan', price: '5.00', unit: 'month', taxable: '0' });
  const price = await catalog.savePrice(t.scope, { product_id: prodP.id, label: 'Monthly', kind: 'recurring', amount: '25.00', interval_unit: 'month', interval_count: 1 });
  const cust = await online.customerRefFor(f, t.scope, 'stripe', { id: pat, name: 'Pat Lee', email: 'pat@example.com' });
  await deliver(t, f, { type: 'method.attached', customerRef: cust, method: { ref: 'pm_fake_visa', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2032 } });
  await subs.createSubscription(t.scope, { contact_id: pat, price_id: price.id, request_key: randomUUID() });
  const sb = async (extra) => (await t.read('payments', `&tab=subscriptions${extra}`)).extra;
  assert.equal((await sb('')).subscriptions.length, 1); assert.equal((await sb('&status=active')).subscriptions.length, 1);
  assert.equal((await sb('&status=canceled')).subscriptions.length, 0); assert.equal((await sb('&q=pat')).subscriptions.length, 1); assert.equal((await sb('&q=nobody')).subscriptions.length, 0);
  assert.ok((await sb('')).subscriptionStatuses.includes('past_due'));
  // recurring invoices
  const today = new Date().toISOString().slice(0, 10);
  const sc = await t.must('payments', { action: 'create-schedule', template_document_id: d2, interval_unit: 'month', interval_count: 1, start_on: today, name: 'Gutter care' });
  await t.must('payments', { action: 'set-schedule-status', schedule_id: sc.id, status: 'paused' });
  const rc = async (extra) => (await t.read('payments', `&tab=recurring${extra}`)).extra;
  assert.equal((await rc('')).schedules.length, 1); assert.equal((await rc('&status=paused')).schedules.length, 1); assert.equal((await rc('&status=active')).schedules.length, 0);
  assert.equal((await rc('&q=gutter')).schedules.length, 1); assert.equal((await rc('&q=zzz')).schedules.length, 0); assert.equal((await rc('&q=zzz')).scheduleTotal, 1);
  assert.match(await t.html('&tab=recurring&q=zzz'), /No schedule matches these filters/);
  // reviews (Store tab)
  const o = await place(t, [{ product_id: mug }]); await complete(t, f, await txOf(o.order_id));
  const rv = await store.submitReview(t.scope, { order_number: o.number, email: 'buyer@rankhub-fixtures.com', product_id: mug, rating: 5, title: 'Great mug', body: 'Holds coffee' });
  const rev = async (extra) => (await t.read('payments', `&tab=store${extra}`)).extra.reviews;
  assert.equal((await rev('')).length, 1); assert.equal((await rev('&review_status=pending')).length, 1); assert.equal((await rev('&review_status=published')).length, 0);
  assert.equal((await rev('&review_q=coffee')).length, 1); assert.equal((await rev('&review_q=tea')).length, 0);
  await store.moderateReview(t.scope, { review_id: rv.id, status: 'published' });
  assert.equal((await rev('&review_status=published')).length, 1);
  assert.match(await t.html('&tab=store&review_status=hidden'), /No review matches these filters/);
  // orders / transactions get a search box
  assert.equal((await t.read('payments', '&tab=orders&q=ORD-0001')).extra.orders.length, 1); assert.equal((await t.read('payments', '&tab=orders&q=zzz')).extra.orders.length, 0);
  assert.equal((await t.read('payments', '&tab=transactions&q=zzz')).extra.unified.length, 0);
});

// ------------------------------------------------------------------------------------------------------- pages
test('the Integrate Payment Gateway banner shows while card payments are off and goes away when they are on', async () => {
  const t = await tenant('banner@example.com');
  for (const tab of ['invoices', 'templates', 'recurring', 'products']) {
    const page = await t.html(`&tab=${tab}`);
    assert.match(page, /Integrate Payment Gateway/, tab); assert.match(page, new RegExp(`tab=online`), tab);
  }
  assert.doesNotMatch(await t.html('&tab=estimates'), /Integrate Payment Gateway/);
  await enable(t);
  for (const tab of ['invoices', 'templates', 'recurring', 'products']) assert.doesNotMatch(await t.html(`&tab=${tab}`), /Integrate Payment Gateway/, tab);
});

test('Settings shows receipts, per-event notifications, team notifications, tax wording and the automatic tax note; Store shows tax zones and shipping countries', async () => {
  const t = await tenant('settings@example.com'); await enable(t);
  const page = await t.html('&tab=settings');
  for (const text of ['Receipts and tax wording', 'Customer notifications', 'Team notifications', 'Automatic tax is not offered', 'Payment received on an invoice', 'Order confirmed', 'Order shipped or ready for pickup', 'Gift card sent', 'Pay link sent', 'An order is paid', 'A checkout is abandoned']) assert.match(page, new RegExp(text), text);
  assert.doesNotMatch(page, /needs Marcos's decision/, 'the old "needs a decision" sentence is gone');
  assert.match(page, /runs on Stripe/);
  const j = (await t.read('payments', '&tab=settings')).extra;
  assert.equal(j.prefs.receipts_enabled, 1); assert.equal(j.prefs.tax_display, 'separate'); assert.equal(j.notifyTemplates.length, prefs.CUSTOMER_EVENTS.length); assert.ok(j.teamChoices.length >= 1);
  await t.must('payments', { action: 'save-pay-prefs', receipts_enabled: '1', receipt_footer: 'Hello', tax_display: 'included' });
  assert.match(await t.html('&tab=settings'), /value="Hello"/);
  assert.equal((await t.read('payments', '&tab=settings')).extra.prefs.tax_display, 'included');
  const store2 = await t.html('&tab=store');
  assert.match(store2, /Tax zones \(country and region groups\)/); assert.match(store2, /Country \(2 letters\)/);
  // the Stripe connection screen is on the Online payments tab and never prints a key
  const online2 = await t.html('&tab=online');
  assert.match(online2, /Stripe secret key/); assert.match(online2, /Webhook signing secret/); assert.ok(!online2.includes(KEY) && !online2.includes(WHSEC));
  assert.ok(!JSON.stringify((await t.read('payments', '&tab=online')).extra).includes(KEY));
  // every tab renders
  for (const tab of ['invoices', 'estimates', 'credits', 'recurring', 'templates', 'products', 'coupons', 'giftcards', 'transactions', 'online', 'links', 'orders', 'abandoned', 'subscriptions', 'store', 'settings']) {
    const html = await t.html(`&tab=${tab}`);
    assert.match(html, /Payments/, tab);
  }
  assert.match(await t.html('&tab=invoices'), /Abandoned checkouts/, 'the tab strip lists the new tab');
});

test('who may change what: a member without owner or admin rights cannot change payment settings, notifications or tax zones', async () => {
  const t = await tenant('perm@example.com');
  const member = await addUser(t, 'member@example.com', 'member');
  const b = createBrowser(app, { cookie: `rh_session=${session(member, t.workspaceId)}` });
  for (const payload of [{ action: 'save-pay-prefs', receipts_enabled: '1', receipt_footer: 'Nope', tax_display: 'included' }, { action: 'save-notify-template', event: 'gift_card', enabled: '1', subject: 'Nope' },
    { action: 'save-team-notify', events: 'refund', user_ids: String(member) }, { action: 'save-tax-zone', name: 'Nope', country: 'US', regions: '*', rate: '5' }]) {
    const r = await b.post(`/crm/payments?format=json&project=${t.projectId}`, payload);
    assert.notEqual(r.statusCode, 200, `${payload.action} was refused`);
  }
  const p = await prefs.getPrefs(t.scope);
  assert.equal(p.receipt_footer, ''); assert.equal(p.tax_display, 'separate'); assert.equal(p.team_user_ids, '');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pay_notify_templates WHERE project_id=?', [t.projectId])).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tax_zones WHERE project_id=?', [t.projectId])).n), 0);
});
