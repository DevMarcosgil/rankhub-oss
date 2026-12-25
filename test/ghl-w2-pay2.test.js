// GHL parity wave 2, lane 17, part 2 (migrations 314-315), against a real database. Every charge is made by the FAKE processor.
// Covers: stock, gift card sales, collections, reviews, affiliates and payouts, importing a catalog, payment at booking and its hold,
// setup fees and auto-pay on recurring invoices, late fees, recurring products in invoices, the hourly sweep triggers, and workspace isolation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick, jobTypes } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const online = await import('../src/crm/online-pay.js');
const orders = await import('../src/crm/pay-orders.js');
const links = await import('../src/crm/pay-links.js');
const store = await import('../src/crm/pay-store.js');
const booking = await import('../src/crm/booking-pay.js');
const sweeps = await import('../src/crm/pay-sweeps.js');
const gifts = await import('../src/crm/gift-cards.js');
const sched = await import('../src/crm/recurring-invoices.js');
const catalog = await import('../src/crm/catalog.js');
const cal = await import('../src/crm/calendar.js');
const proc = await import('../src/crm/processor/index.js');

const KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_');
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
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, b, must, read, scope: { workspaceId, projectId, userId } };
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
async function issued(t, contactId, price = '100.00', extra = {}) {
  const doc = await t.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: contactId, title: 'Job', ...extra });
  await t.must('payments', { action: 'add-line', document_id: doc.id, description: 'Work', quantity: '1', unit_price: price, taxable: '0' });
  await t.must('payments', { action: 'finalize', document_id: doc.id });
  return doc.id;
}
const view = (t, id) => pay.readDocument(t.scope, id);
const buyer = { name: 'Buyer One', email: 'buyer@rankhub-fixtures.com' };
const place = (t, items, extra = {}) => orders.placeOrder(t.scope, { request_key: randomUUID(), items, customer: buyer, delivery: 'pickup', ...extra }, { channel: 'order_form' });
const txOf = (orderId) => one('SELECT * FROM crm_pay_transactions WHERE order_id=?', [orderId]);
async function paidOrder(t, f, items, extra) { const o = await place(t, items, extra); await complete(t, f, await txOf(o.order_id)); return o; }
const stock = async (id) => Number((await one('SELECT stock_qty FROM crm_products WHERE id=?', [id])).stock_qty);
async function parkOutbound() { await q("UPDATE jobs SET state='done', active_dedupe_key=NULL WHERE type IN ('crm_webhook_deliver','crm_doc_email') AND state='queued'"); }
async function drain(rounds = 6) { for (let i = 0; i < rounds; i++) { await parkOutbound(); const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } await parkOutbound(); }
async function build(a, name, definition) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify(definition) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  return w;
}
async function cardFor(t, f, contactId) {
  const cust = await online.customerRefFor(f, t.scope, 'stripe', { id: contactId, name: 'Pat', email: 'pat@example.com' });
  await deliver(t, f, { type: 'method.attached', customerRef: cust, method: { ref: 'pm_fake_visa', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2032 } }, { id: `evt_m_${randomUUID()}` });
}
const bad = (p, re) => assert.rejects(p, (e) => e.crm && /^4/.test(String(e.statusCode)) && re.test(e.message));
const at = (days, hour) => { const d = new Date(Date.now() + days * 86400000); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, 0)).toISOString(); };

// ------------------------------------------------------------------------------------------------------- stock
test('stock: tracked products refuse more than is on hand, take stock once when the order is paid, and allow backorders when told', async () => {
  const t = await tenant('stock@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const w = await product(t, 'Widget', '10.00');
  await bad(store.adjustStock(t.scope, { product_id: w, delta: 3 }), /Turn on stock tracking/);
  await store.saveStoreProduct(t.scope, { product_id: w, track_inventory: '1', store_visible: '1' });
  assert.equal((await store.adjustStock(t.scope, { product_id: w, delta: 3, request_key: 'k1', note: 'first count' })).stock_qty, 3);
  assert.equal((await store.adjustStock(t.scope, { product_id: w, delta: 3, request_key: 'k1' })).replay, true, 'the same key is one change');
  assert.equal(await stock(w), 3);
  await assert.rejects(store.adjustStock(t.scope, { product_id: w, delta: 0 }), /whole number other than zero/);
  await bad(place(t, [{ product_id: w, quantity: 4 }]), /Only 3 of Widget left/);
  const o = await place(t, [{ product_id: w, quantity: 2 }]);
  assert.equal(await stock(w), 3, 'not taken until paid');
  const tx = await txOf(o.order_id);
  await complete(t, f, tx);
  assert.equal(await stock(w), 1);
  await complete(t, f, tx); await complete(t, f, tx);
  assert.equal(await stock(w), 1, 'a redelivered payment takes stock once');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_inventory_moves WHERE product_id=? AND reason='order'", [w])).n), 1);
  await bad(place(t, [{ product_id: w, quantity: 2 }]), /Only 1 of Widget left/);
  await store.adjustStock(t.scope, { product_id: w, set_to: 0 });
  await bad(place(t, [{ product_id: w, quantity: 1 }]), /Widget is sold out/);
  await store.saveStoreProduct(t.scope, { product_id: w, track_inventory: '1', allow_backorder: '1', store_visible: '1' });
  const back = await place(t, [{ product_id: w, quantity: 5 }]);
  await complete(t, f, await txOf(back.order_id));
  assert.equal(await stock(w), -5, 'backorders may go below zero');
  assert.equal((await store.storeProducts(t.scope))[0].in_stock, true);
  // another workspace cannot touch this stock
  const bT = await tenant('stock-b@example.com');
  await assert.rejects(store.adjustStock(bT.scope, { product_id: w, delta: 1 }), (e) => e.statusCode === 404);
  await assert.rejects(store.saveStoreProduct(bT.scope, { product_id: w, track_inventory: '1' }), (e) => e.statusCode === 404);
  assert.deepEqual(await store.listInventory(bT.scope), []);
});

// ------------------------------------------------------------------------------------------------------- gift cards
test('gift card sales: paying for a gift card product makes the card once and drafts the code to the recipient; stats add up', async () => {
  const t = await tenant('gift@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const g = await product(t, 'Gift card $50', '50.00');
  await store.saveStoreProduct(t.scope, { product_id: g, kind: 'gift_card', store_visible: '1' });
  await bad(place(t, [{ product_id: g, quantity: 2 }]), /one at a time/);
  const o = await place(t, [{ product_id: g }], { delivery: 'none', gift: { recipient_name: 'Fran Friend', recipient_email: 'friend@example.com', message: 'Happy birthday' } });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_gift_cards')).n), 0, 'no card before payment');
  const tx = await txOf(o.order_id);
  await complete(t, f, tx); await complete(t, f, tx);
  const cards = await q('SELECT * FROM crm_gift_cards');
  assert.equal(cards.length, 1, 'one card, however many deliveries'); assert.equal(Number(cards[0].balance_cents), 5000);
  const sale = await one('SELECT * FROM crm_gift_card_sales');
  assert.equal(Number(sale.card_id), Number(cards[0].id)); assert.ok(sale.sent_at);
  const msg = await one("SELECT * FROM crm_messages WHERE destination='friend@example.com'");
  assert.equal(msg.status, 'blocked', 'a draft while outbound email is off'); assert.ok(msg.body.includes(cards[0].code)); assert.ok(msg.body.includes('Happy birthday'));
  assert.equal((await one("SELECT name FROM crm_contacts WHERE email='friend@example.com'")).name, 'Fran Friend');
  let st = await store.giftCardStats(t.scope);
  assert.deepEqual([st.cards, st.issued_cents, st.outstanding_cents, st.sold_count, st.sold_cents, st.redeemed_cents], [1, 5000, 5000, 1, 5000, 0]);
  const c = await contact(t, 'Pat', 'pat@example.com'); const doc = await issued(t, c, '30.00');
  await gifts.redeemGiftCard(t.scope, { code: cards[0].code, document_id: doc, amount: '20.00', request_key: randomUUID() });
  st = await store.giftCardStats(t.scope);
  assert.deepEqual([st.outstanding_cents, st.redeemed_cents, st.redeemed_count], [3000, 2000, 1]);
  // a second paid order for the same buyer makes a second card for its own line
  const o2 = await paidOrder(t, f, [{ product_id: g }], { delivery: 'none' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_gift_cards')).n), 2); void o2;
});

// ------------------------------------------------------------------------------------------------------- collections
test('collections: manual lists, smart rules over price and name, hidden products stay out of the store', async () => {
  const t = await tenant('coll@example.com'); await enable(t);
  const a = await product(t, 'Basic mug', '10.00'); const b = await product(t, 'Fancy mug', '30.00'); const c = await product(t, 'Fancy poster', '60.00'); const hidden = await product(t, 'Secret', '35.00');
  for (const id of [a, b, c]) await store.saveStoreProduct(t.scope, { product_id: id, store_visible: '1' });
  const man = await store.saveCollection(t.scope, { name: 'Gifts', kind: 'manual' });
  await store.setCollectionProducts(t.scope, { collection_id: man.id, product_ids: [a, b] });
  assert.deepEqual((await store.collectionProducts(t.scope, man.id)).map((p) => p.name).sort(), ['Basic mug', 'Fancy mug']);
  const smart = await store.saveCollection(t.scope, { name: 'Over $25', kind: 'smart', min_price: '25.00' });
  assert.deepEqual((await store.collectionProducts(t.scope, smart.id)).map((p) => p.name).sort(), ['Fancy mug', 'Fancy poster'], 'the hidden $35 product is not listed');
  const word = await store.saveCollection(t.scope, { name: 'Posters', kind: 'smart', name_contains: 'POSTER', max_price: '100' });
  assert.deepEqual((await store.collectionProducts(t.scope, word.id)).map((p) => p.name), ['Fancy poster']);
  await bad(store.setCollectionProducts(t.scope, { collection_id: smart.id, product_ids: [a] }), /fills itself/);
  await assert.rejects(store.saveCollection(t.scope, { name: 'Empty', kind: 'smart' }), /at least one rule/);
  await assert.rejects(store.saveCollection(t.scope, { name: 'Odd', kind: 'smart', min_price: '50', max_price: '10' }), /above the highest/);
  await assert.rejects(store.setCollectionProducts(t.scope, { collection_id: man.id, product_ids: [999999] }), /not found/);
  assert.equal((await store.storeProducts(t.scope)).length, 3); assert.ok(!(await store.storeProducts(t.scope)).some((p) => p.id === hidden));
  assert.deepEqual((await store.storeProducts(t.scope, { collectionId: man.id })).map((p) => p.name).sort(), ['Basic mug', 'Fancy mug']);
  assert.equal((await store.listCollections(t.scope)).find((x) => Number(x.id) === Number(smart.id)).product_count, 2);
  const bT = await tenant('coll-b@example.com');
  assert.deepEqual(await store.listCollections(bT.scope), []);
  await assert.rejects(store.collectionProducts(bT.scope, man.id), (e) => e.statusCode === 404);
  await assert.rejects(store.removeCollection(bT.scope, { collection_id: man.id }), (e) => e.statusCode === 404);
  await store.removeCollection(t.scope, { collection_id: man.id });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_store_collection_items')).n), 0);
});

// ------------------------------------------------------------------------------------------------------- reviews
test('product reviews: proof is a paid order and its email; one per product per order; they wait for a person; the trigger fires', async () => {
  const t = await tenant('rev@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const w = await product(t, 'Widget', '10.00'); const other = await product(t, 'Gadget', '12.00');
  const wf = await build(t, 'Reviewed', { trigger: { type: 'product_review_submitted', filters: { rating: '5' } }, steps: [{ id: 'n', type: 'add_note', config: { body: 'got a review' } }] });
  const o = await place(t, [{ product_id: w }]);
  const base = { order_number: o.number, email: 'buyer@rankhub-fixtures.com', product_id: w, rating: 5, title: 'Great', body: 'Works well' };
  await assert.rejects(store.submitReview(t.scope, base), /could not find that paid order/, 'not paid yet');
  await complete(t, f, await txOf(o.order_id));
  await assert.rejects(store.submitReview(t.scope, { ...base, email: 'someone@example.com' }), /could not find that paid order/);
  await assert.rejects(store.submitReview(t.scope, { ...base, product_id: other }), /not on this order/);
  await assert.rejects(store.submitReview(t.scope, { ...base, rating: 6 }), /1 to 5/);
  await assert.rejects(store.submitReview(t.scope, { ...base, email: 'nope' }), (e) => e.statusCode === 400);
  const r = await store.submitReview(t.scope, base);
  assert.equal(r.status, 'pending');
  await assert.rejects(store.submitReview(t.scope, base), /already reviewed/);
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [wf.id])).n), 1);
  assert.equal((await store.listReviews(t.scope, { status: 'published' })).length, 0);
  await store.moderateReview(t.scope, { review_id: r.id, status: 'published' });
  assert.equal((await store.listReviews(t.scope, { status: 'published', productId: w })).length, 1);
  await assert.rejects(store.moderateReview(t.scope, { review_id: r.id, status: 'deleted' }), /Choose pending/);
  const bT = await tenant('rev-b@example.com');
  assert.deepEqual(await store.listReviews(bT.scope), []);
  await assert.rejects(store.moderateReview(bT.scope, { review_id: r.id, status: 'hidden' }), (e) => e.statusCode === 404);
  // the public route takes it through a pay link's address
  const link = await links.saveLink(t.scope, { title: 'Widget', form_style: 'link', delivery: 'pickup', lines: [{ product_id: w }] });
  const o2 = await place(t, [{ product_id: w }]); await complete(t, f, await txOf(o2.order_id));
  const anon = createBrowser(app);
  const res = await anon.post(`/pay/${link.token}/review`, { order_number: o2.number, email: 'buyer@rankhub-fixtures.com', product_id: w, rating: 4, title: 'Fine' }, { 'content-type': 'application/json' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await anon.post(`/pay/${'1'.repeat(32)}/review`, { order_number: o2.number }, { 'content-type': 'application/json' })).statusCode, 404);
});

// ------------------------------------------------------------------------------------------------------- affiliates
test('affiliates: a paid invoice with the coupon earns commission on net sales, a payout is exactly the approved commissions chosen, a reversal voids it', async () => {
  const t = await tenant('aff@example.com'); await enable(t);
  const coupon = await catalog.saveCoupon(t.scope, { name: 'Friend', code: 'AFF10', kind: 'percent', percent: '10' });
  await assert.rejects(store.saveAffiliate(t.scope, { name: 'Alex', coupon_id: coupon.id, commission: '101' }), /above 0 and at most 100/);
  const aff = await store.saveAffiliate(t.scope, { name: 'Alex Affiliate', email: 'alex@example.com', coupon_id: coupon.id, commission: '20' });
  await bad(store.saveAffiliate(t.scope, { name: 'Dup', coupon_id: coupon.id, commission: '5' }), /already belongs to an affiliate/);
  const c = await contact(t, 'Pat', 'pat@example.com');
  const paidInvoice = async () => {
    const doc = await t.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c, title: 'Job' });
    await t.must('payments', { action: 'add-line', document_id: doc.id, description: 'Work', quantity: '1', unit_price: '100.00', taxable: '0' });
    await t.must('payments', { action: 'apply-coupon', document_id: doc.id, code: 'AFF10' });
    await t.must('payments', { action: 'finalize', document_id: doc.id });
    const pr = await t.must('payments', { action: 'record-payment', document_id: doc.id, amount: '90.00', method: 'check', request_key: randomUUID() });
    return { doc: doc.id, pr };
  };
  const one1 = await paidInvoice();
  let list = await store.listAffiliates(t.scope);
  assert.equal(list[0].pending_cents, 1800, '20% of the $90.00 net');
  const commissions = await store.listCommissions(t.scope, aff.id);
  assert.equal(commissions.length, 1); assert.equal(Number(commissions[0].base_cents), 9000);
  const two = await paidInvoice();
  assert.equal(Number((await store.listAffiliates(t.scope))[0].pending_cents), 3600);
  await bad(store.payCommissions(t.scope, { commission_ids: [commissions[0].id] }), /Only approved/);
  await store.approveCommissions(t.scope, { commission_ids: [commissions[0].id] });
  const payout = await store.payCommissions(t.scope, { commission_ids: [commissions[0].id], method: 'check', reference: '1042', paid_on: '2026-10-19' });
  assert.equal(payout.amount_cents, 1800);
  await bad(store.payCommissions(t.scope, { commission_ids: [commissions[0].id] }), /Only approved/);
  list = await store.listAffiliates(t.scope);
  assert.deepEqual([list[0].pending_cents, list[0].approved_cents, list[0].paid_cents], [1800, 0, 1800].map(Number));
  assert.equal((await store.listPayouts(t.scope))[0].amount_cents, 1800);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_manual_payments WHERE amount_cents<0')).n), 0, 'a payout books nothing');
  // reversing the second invoice's payment voids its commission
  const pid = (await q('SELECT id FROM crm_manual_payments WHERE document_id=? ORDER BY id LIMIT 1', [two.doc]))[0].id;
  await t.must('payments', { action: 'reverse-payment', payment_id: pid });
  assert.equal((await store.listCommissions(t.scope, aff.id)).find((x) => Number(x.document_id) === two.doc).status, 'void');
  void one1;
  // another workspace sees none of it
  const bT = await tenant('aff-b@example.com');
  assert.deepEqual(await store.listAffiliates(bT.scope), []); assert.deepEqual(await store.listPayouts(bT.scope), []);
  assert.deepEqual(await store.listCommissions(bT.scope, aff.id), []);
  await assert.rejects(store.payCommissions(bT.scope, { commission_ids: [commissions[0].id] }), (e) => e.statusCode === 404);
  await assert.rejects(store.saveAffiliate(bT.scope, { name: 'X', coupon_id: coupon.id, commission: '5' }), (e) => e.statusCode === 404);
});

// ------------------------------------------------------------------------------------------------------- import
test('import from the processor: products and prices appear once, a second import adds nothing, and it needs keys', async () => {
  const t = await tenant('imp@example.com');
  await bad(store.importFromProcessor(t.scope), /No Stripe keys/);
  const f = await enable(t);
  f.state.catalog = [
    { productRef: 'prod_1', name: 'Gutter cleaning', description: 'Whole house', priceRef: 'price_1', label: '', amount_cents: 15000, currency: 'USD', recurring: null },
    { productRef: 'prod_2', name: 'Care plan', description: '', priceRef: 'price_2', label: 'Monthly', amount_cents: 2500, currency: 'USD', recurring: { unit: 'month', count: 1 } },
    { productRef: 'prod_3', name: 'Too small', description: '', priceRef: 'price_3', label: '', amount_cents: 20, currency: 'USD', recurring: null },
    { productRef: 'prod_4', name: 'Euro thing', description: '', priceRef: 'price_4', label: '', amount_cents: 9000, currency: 'EUR', recurring: null },
  ];
  const first = await store.importFromProcessor(t.scope);
  assert.deepEqual([first.products, first.prices, first.skipped], [2, 2, 2]);
  const prods = await q('SELECT name, price_cents FROM crm_products ORDER BY name');
  assert.deepEqual(prods.map((p) => [p.name, Number(p.price_cents)]), [['Care plan', 0], ['Gutter cleaning', 15000]], 'a recurring price does not set the product price');
  const prices = await q('SELECT kind, amount_cents, interval_unit FROM crm_prices ORDER BY amount_cents');
  assert.deepEqual(prices.map((p) => [p.kind, Number(p.amount_cents), p.interval_unit]), [['recurring', 2500, 'month'], ['one_time', 15000, null]]);
  const second = await store.importFromProcessor(t.scope);
  assert.deepEqual([second.products, second.prices], [0, 0]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_products')).n), 2);
  assert.equal(f.calls.length, 0, 'an import writes nothing to the processor');
});

// ------------------------------------------------------------------------------------------------------- booking
async function bookingSetup(t) {
  const week = Array.from({ length: 7 }, (_, d) => ({ day: d, start: 0, end: 1440 }));
  const c = await cal.createCalendar(t.scope, { name: 'Roof inspection', timezone: 'UTC', availability: JSON.stringify(week), lead_minutes: 60, duration_minutes: 30 });
  const anon = createBrowser(app);
  const book = (start, email = 'cust@example.com') => anon.post(`/b/${c.token}`, { name: 'Cust Omer', email, phone: '', start_at: start, request_key: randomUUID() }, { 'content-type': 'application/json' });
  return { c, book };
}
test('payment at booking: a rule charges a deposit or the full price, the slot is held, the payment confirms it, and an unpaid hold is released', async () => {
  const t = await tenant('book@example.com'); const f = await enable(t); const { c, book } = await bookingSetup(t);
  await bad(booking.saveRule(t.scope, { calendar_id: c.id, mode: 'full' }), /price per seat/);
  await bad(booking.saveRule(t.scope, { calendar_id: c.id, mode: 'deposit_percent', price_seat: '40.00' }), /percent/);
  await assert.rejects(booking.saveRule(t.scope, { calendar_id: c.id, mode: 'free' }), /Choose off/);
  await assert.rejects(booking.saveRule(t.scope, { calendar_id: 999999, mode: 'off' }), (e) => e.statusCode === 404);
  // no rule: a booking works as before and owes nothing
  const plain = await book(at(3, 9));
  assert.equal(plain.statusCode, 200, plain.body); assert.equal(plain.json().pay, undefined);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_booking_payments')).n), 0);
  await booking.saveRule(t.scope, { calendar_id: c.id, mode: 'full', price_seat: '40.00', hold_minutes: '30' });
  const r = await book(at(3, 10));
  assert.equal(r.statusCode, 200, r.body);
  const receipt = r.json();
  assert.equal(receipt.pay.amount_cents, 4000); assert.ok(receipt.pay.url.startsWith('https://pay.example.test/')); assert.equal(receipt.pay.hold_minutes, 30);
  const bp = await one('SELECT * FROM crm_booking_payments WHERE appointment_id=?', [receipt.id]);
  assert.equal(bp.status, 'pending'); assert.equal(Number(bp.amount_cents), 4000);
  const doc = await view(t, bp.document_id);
  assert.equal(doc.status, 'issued'); assert.equal(Number(doc.total_cents), 4000); assert.match(doc.title, /Roof inspection booking/);
  const tx = await one('SELECT * FROM crm_pay_transactions WHERE document_id=?', [bp.document_id]);
  assert.equal(tx.source, 'booking');
  await complete(t, f, tx);
  assert.equal((await one('SELECT status FROM crm_booking_payments WHERE id=?', [bp.id])).status, 'paid');
  assert.equal((await view(t, bp.document_id)).status, 'paid');
  assert.equal((await one('SELECT status FROM crm_appointments WHERE id=?', [receipt.id])).status, 'confirmed');
  // a paid hold is never released
  await q("UPDATE crm_booking_payments SET expires_at=DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id=?", [bp.id]);
  assert.equal(await booking.expireUnpaid(), 0);
  // an unpaid one is: appointment cancelled, invoice void, attempt closed
  await booking.saveRule(t.scope, { calendar_id: c.id, mode: 'deposit_percent', price_seat: '40.00', percent: '25', hold_minutes: '30' });
  const r2 = (await book(at(3, 11), 'two@example.com')).json();
  assert.equal(r2.pay.amount_cents, 1000, '25% of $40');
  const bp2 = await one('SELECT * FROM crm_booking_payments WHERE appointment_id=?', [r2.id]);
  assert.equal(await booking.expireUnpaid(), 0, 'still inside the hold');
  await q('UPDATE crm_booking_payments SET expires_at=DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id=?', [bp2.id]);
  assert.equal(await booking.expireUnpaid(), 1);
  assert.equal((await one('SELECT status FROM crm_appointments WHERE id=?', [r2.id])).status, 'cancelled');
  assert.equal((await view(t, bp2.document_id)).status, 'void');
  assert.equal((await one('SELECT status FROM crm_booking_payments WHERE id=?', [bp2.id])).status, 'expired');
  assert.equal((await one('SELECT status FROM crm_pay_transactions WHERE document_id=?', [bp2.document_id])).status, 'canceled');
  assert.equal(await booking.expireUnpaid(), 0, 'once');
  // processor off: the booking still works and no hold or invoice is made
  proc.useProcessorForTests(null);
  const off = (await book(at(4, 9), 'three@example.com')).json();
  assert.equal(off.pay, undefined);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_booking_payments WHERE appointment_id=?', [off.id])).n), 0);
  assert.equal((await booking.listRules(t.scope))[0].mode, 'deposit_percent');
  const bT = await tenant('book-b@example.com');
  assert.deepEqual(await booking.listRules(bT.scope), []); assert.deepEqual(await booking.listBookingPayments(bT.scope), []);
  await assert.rejects(booking.saveRule(bT.scope, { calendar_id: c.id, mode: 'off' }), (e) => e.statusCode === 404);
});

// ------------------------------------------------------------------------------------------------------- recurring invoices
test('recurring invoices: the setup fee rides on the first invoice only; auto-pay charges the saved card on issue and leaves the invoice open when it cannot', async () => {
  const t = await tenant('sched@example.com'); const f = await enable(t); const c = await contact(t, 'Pat', 'pat@example.com');
  const tpl = await issued(t, c, '100.00');
  const today = new Date().toISOString().slice(0, 10);
  const s = await sched.createSchedule(t.scope, { template_document_id: tpl, interval_unit: 'month', interval_count: 1, start_on: today, name: 'Plan', setup_fee: '25.00', setup_fee_text: 'Onboarding', autopay: '1' });
  const row = await one('SELECT * FROM crm_invoice_schedules WHERE id=?', [s.id]);
  assert.equal(Number(row.setup_fee_cents), 2500); assert.equal(Number(row.autopay), 1); assert.equal(Number(row.auto_issue), 1, 'auto-pay turns on issuing');
  await assert.rejects(sched.createSchedule(t.scope, { template_document_id: tpl, interval_unit: 'month', start_on: today, setup_fee: 'abc' }), /dollar amount/);
  const first = await sched.runScheduleNow(t.scope, { schedule_id: s.id });
  assert.equal(first.made.length, 1); assert.equal(first.issued.length, 1);
  const d1 = await view(t, first.made[0]);
  assert.equal(Number(d1.total_cents), 12500); assert.ok(d1.lines.some((l) => l.description === 'Onboarding'));
  assert.equal(d1.status, 'issued', 'no saved card: auto-pay leaves it open');
  assert.equal(f.charges.length, 0);
  await cardFor(t, f, c);
  const second = await sched.runScheduleNow(t.scope, { schedule_id: s.id });
  const d2 = await view(t, second.made[0]);
  assert.equal(Number(d2.total_cents), 10000, 'no setup fee on the second'); assert.ok(!d2.lines.some((l) => l.description === 'Onboarding'));
  assert.equal(d2.status, 'paid', 'the saved card was charged'); assert.equal(f.charges.length, 1); assert.equal(f.charges[0].amount_cents, 10000);
  // a schedule without auto-pay never charges
  const s2 = await sched.createSchedule(t.scope, { template_document_id: tpl, interval_unit: 'month', start_on: today, name: 'Manual' });
  const m = await sched.runScheduleNow(t.scope, { schedule_id: s2.id });
  assert.equal((await view(t, m.made[0])).status, 'draft'); assert.equal(f.charges.length, 1);
});

// ------------------------------------------------------------------------------------------------------- late fees
test('late fees: a separate fee invoice after the grace days, once per rule, repeated on schedule up to the maximum; the original is untouched', async () => {
  const t = await tenant('late@example.com'); await enable(t); const c = await contact(t, 'Pat', 'pat@example.com');
  await assert.rejects(orders.saveLateFees(t.scope, { late_fee_kind: 'fixed' }), /late fee must/);
  await assert.rejects(orders.saveLateFees(t.scope, { late_fee_kind: 'percent', late_fee_percent: '60' }), /at most 50/);
  await assert.rejects(orders.saveLateFees(t.scope, { late_fee_kind: 'fixed', late_fee: '5', late_fee_max: '40' }), /1 to 12/);
  const doc = await issued(t, c, '200.00');
  await q('UPDATE crm_documents SET due_date=DATE_SUB(CURDATE(), INTERVAL 20 DAY) WHERE id=?', [doc]);
  assert.equal(await sweeps.lateFees(), 0, 'off by default');
  await orders.saveLateFees(t.scope, { late_fee_kind: 'fixed', late_fee: '25.00', late_fee_grace_days: '7', late_fee_repeat_days: '14', late_fee_max: '2' });
  assert.equal(await sweeps.lateFees(), 1);
  const fee1 = (await q("SELECT * FROM crm_documents WHERE kind='invoice' AND title LIKE 'Late fee for %'"));
  assert.equal(fee1.length, 1); assert.equal(Number(fee1[0].total_cents), 2500); assert.equal(fee1[0].status, 'issued'); assert.equal(Number(fee1[0].contact_id), c);
  const orig = await view(t, doc);
  assert.equal(Number(orig.total_cents), 20000); assert.equal(orig.lines.length, 1);
  assert.equal(await sweeps.lateFees(), 0, 'a second run the same day adds nothing');
  await q('UPDATE crm_late_fee_log SET applied_on=DATE_SUB(CURDATE(), INTERVAL 15 DAY) WHERE document_id=? AND seq=1', [doc]);
  assert.equal(await sweeps.lateFees(), 1, 'the repeat after 14 days');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE title LIKE 'Late fee for %'")).n), 2);
  await q('UPDATE crm_late_fee_log SET applied_on=DATE_SUB(CURDATE(), INTERVAL 30 DAY) WHERE document_id=?', [doc]);
  assert.equal(await sweeps.lateFees(), 0, 'the maximum of two');
  // fee invoices are not late-fee'd themselves, and a paid invoice is left alone
  await q("UPDATE crm_documents SET due_date=DATE_SUB(CURDATE(), INTERVAL 90 DAY) WHERE title LIKE 'Late fee for %'");
  assert.equal(await sweeps.lateFees(), 0);
  const paidDoc = await issued(t, c, '50.00'); await q('UPDATE crm_documents SET due_date=DATE_SUB(CURDATE(), INTERVAL 40 DAY) WHERE id=?', [paidDoc]);
  await t.must('payments', { action: 'record-payment', document_id: paidDoc, amount: '50.00', method: 'cash', request_key: randomUUID() });
  assert.equal(await sweeps.lateFees(), 0);
  // percent kind rounds half up on the balance
  await orders.saveLateFees(t.scope, { late_fee_kind: 'percent', late_fee_percent: '1.5', late_fee_grace_days: '0' });
  const d3 = await issued(t, c, '333.33'); await q('UPDATE crm_documents SET due_date=DATE_SUB(CURDATE(), INTERVAL 3 DAY) WHERE id=?', [d3]);
  assert.equal(await sweeps.lateFees(), 1);
  assert.equal(Number((await one("SELECT total_cents FROM crm_documents WHERE title=(SELECT CONCAT('Late fee for ', number) FROM crm_documents WHERE id=?)", [d3])).total_cents), 500);
  // isolation: another workspace's invoice is not touched by this project's rule
  const bT = await tenant('late-b@example.com'); const cb = await contact(bT, 'Bob', 'bob@example.com'); const db1 = await issued(bT, cb, '80.00');
  await q('UPDATE crm_documents SET due_date=DATE_SUB(CURDATE(), INTERVAL 60 DAY) WHERE id=?', [db1]);
  await sweeps.lateFees();
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE workspace_id=? AND title LIKE 'Late fee for %'", [bT.workspaceId])).n), 0);
});

// ------------------------------------------------------------------------------------------------------- recurring products in invoices
test('recurring products in invoices: paying the invoice starts a subscription for the next period; with no card the line says why and can be retried', async () => {
  const t = await tenant('docrec@example.com'); const f = await enable(t);
  const prod = await product(t, 'Roof care plan', '5.00');
  const price = await catalog.savePrice(t.scope, { product_id: prod, label: 'Monthly', kind: 'recurring', amount: '25.00', interval_unit: 'month', interval_count: 1 });
  const c = await contact(t, 'Pat', 'pat@example.com');
  const invoice = async (contactId) => {
    const d = await t.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: contactId, title: 'First month' });
    await t.must('payments', { action: 'add-line', document_id: d.id, price_id: price.id, quantity: '1', taxable: '0' });
    await t.must('payments', { action: 'finalize', document_id: d.id });
    return d.id;
  };
  const d1 = await invoice(c);
  await t.must('payments', { action: 'record-payment', document_id: d1, amount: '25.00', method: 'check', request_key: randomUUID() });
  const row = await one('SELECT * FROM crm_doc_recurring WHERE document_id=?', [d1]);
  assert.equal(row.status, 'failed'); assert.match(row.note, /no saved card/);
  assert.equal(f.state.subs.size, 0);
  await cardFor(t, f, c);
  await t.must('payments', { action: 'retry-doc-recurring', document_id: d1 });
  const after = await one('SELECT * FROM crm_doc_recurring WHERE document_id=?', [d1]);
  assert.equal(after.status, 'started'); assert.ok(after.subscription_id);
  assert.equal(f.state.subs.size, 1);
  const call = f.calls.find((x) => x.kind === 'subscription');
  assert.ok(call.trialDays >= 28 && call.trialDays <= 31, 'the first period is the invoice, so billing starts next period');
  await t.must('payments', { action: 'retry-doc-recurring', document_id: d1 });
  assert.equal(f.state.subs.size, 1, 'a second try starts nothing');
  // an invoice with no recurring line starts nothing
  const plain = await issued(t, c, '10.00'); await t.must('payments', { action: 'record-payment', document_id: plain, amount: '10.00', method: 'cash', request_key: randomUUID() });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_doc_recurring WHERE document_id=?', [plain])).n), 0);
});

// ------------------------------------------------------------------------------------------------------- sweeps
test('the hourly sweep: abandoned checkouts and expired coupons start workflows once; the job is registered and queued', async () => {
  const t = await tenant('sweep@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  assert.ok(jobTypes().includes(sweeps.SWEEP_JOB));
  const w = await product(t, 'Widget', '10.00');
  const abandoned = await build(t, 'Abandoned', { trigger: { type: 'abandoned_checkout', filters: {} }, steps: [{ id: 'n', type: 'add_note', config: { body: 'come back' } }] });
  const expired = await build(t, 'Expired', { trigger: { type: 'coupon_code_expired', filters: { code: 'OLD' } }, steps: [{ id: 'n', type: 'add_note', config: { body: 'coupon ended' } }] });
  const o = await place(t, [{ product_id: w }]);
  assert.ok(await one("SELECT id FROM jobs WHERE type=? AND state='queued'", [sweeps.SWEEP_JOB]), 'placing an order queues the sweep');
  assert.equal(await sweeps.abandonedCheckouts(), 0, 'too new');
  await q('UPDATE crm_orders SET created_at=DATE_SUB(NOW(), INTERVAL 2 HOUR) WHERE id=?', [o.order_id]);
  assert.equal(await sweeps.abandonedCheckouts(), 1);
  assert.equal(await sweeps.abandonedCheckouts(), 0, 'once');
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [abandoned.id])).n), 1);
  // a paid order is never abandoned
  const o2 = await place(t, [{ product_id: w }]); await complete(t, f, await txOf(o2.order_id));
  await q('UPDATE crm_orders SET created_at=DATE_SUB(NOW(), INTERVAL 2 HOUR) WHERE id=?', [o2.order_id]);
  assert.equal(await sweeps.abandonedCheckouts(), 0);
  const c = await contact(t, 'Pat', 'pat@example.com');
  await catalog.saveCoupon(t.scope, { name: 'Old', code: 'OLD', kind: 'percent', percent: '10', ends_on: new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10) });
  const d = await t.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c, title: 'J' });
  await t.must('payments', { action: 'add-line', document_id: d.id, description: 'W', quantity: '1', unit_price: '10.00', taxable: '0' });
  await t.must('payments', { action: 'apply-coupon', document_id: d.id, code: 'OLD' });
  assert.equal(await sweeps.expiredCoupons(), 0, 'not over yet');
  await q("UPDATE crm_coupons SET ends_on=DATE_SUB(CURDATE(), INTERVAL 3 DAY) WHERE code='OLD'");
  assert.equal(await sweeps.expiredCoupons(), 1);
  assert.equal(await sweeps.expiredCoupons(), 0, 'once');
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [expired.id])).n), 1);
  const res = await sweeps.runSweeps();
  assert.deepEqual(Object.keys(res), ['abandoned', 'coupons', 'late_fees', 'bookings', 'gift_cards', 'reminders', 'contract_expiry']);
});

test('a gift card order cannot be discounted or paid with another gift card, so cards are never issued for more than was paid', async () => {
  const t = await tenant('giftcap@example.com'); const f = await enable(t);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const g = await product(t, 'Gift card $50', '50.00'); const m = await product(t, 'Mug', '10.00');
  await store.saveStoreProduct(t.scope, { product_id: g, kind: 'gift_card' });
  await catalog.saveCoupon(t.scope, { name: 'Half', code: 'HALF', kind: 'percent', percent: '50' });
  await bad(place(t, [{ product_id: g }], { delivery: 'none', coupon_code: 'HALF' }), /gift card/);
  await bad(place(t, [{ product_id: g }, { product_id: m }], { delivery: 'none', coupon_code: 'HALF' }), /gift card/);
  const plain = await place(t, [{ product_id: m }], { coupon_code: 'HALF' });
  assert.equal(plain.total_cents, 500, 'a coupon still works on an order without a gift card');
  const o = await place(t, [{ product_id: g }], { delivery: 'none' });
  const seed = await issuedCard(t);
  const doc = (await one('SELECT document_id FROM crm_orders WHERE id=?', [o.order_id])).document_id;
  await bad(gifts.redeemGiftCard(t.scope, { code: seed, document_id: doc, amount: '10.00', request_key: randomUUID() }), /cannot pay for an order that contains a gift card/);
  assert.equal(Number((await one('SELECT paid_cents FROM crm_documents WHERE id=?', [doc])).paid_cents), 0);
  await complete(t, f, await txOf(o.order_id));
  assert.equal(Number((await one('SELECT balance_cents FROM crm_gift_cards WHERE code<>?', [seed])).balance_cents), 5000, 'issued for exactly the price paid');
});
async function issuedCard(t) { return (await gifts.issueGiftCard(t.scope, { amount: '20.00' })).code; }
