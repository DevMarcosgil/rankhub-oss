// test/crm.pay-w62.db.test.js - GHL parity W6.2 (gift cards, coupon targeting and product tools), database. Run alone:
// TEST_DATABASE_URL=.../rankhub_test_w62 node --test test/crm.pay-w62.db.test.js. Every charge is made by the FAKE processor
// (src/crm/processor/fake.js): no network, no real money, nothing is sent. Names and figures are fixtures.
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
const team = await import('../src/field/team.js');
const online = await import('../src/crm/online-pay.js');
const orders = await import('../src/crm/pay-orders.js');
const links = await import('../src/crm/pay-links.js');
const gifts = await import('../src/crm/gift-cards.js');
const giftW62 = await import('../src/crm/pay-gift-w62.js');
const catalog = await import('../src/crm/catalog.js');
const sweeps = await import('../src/crm/pay-sweeps.js');
const proc = await import('../src/crm/processor/index.js');

const KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_'); // shape-valid fixture built at runtime
const WHSEC = ['whsec', 'fixture', 'secret', 'value1'].join('_');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { proc.useProcessorForTests(null); await app?.close(); await closePool(); });
beforeEach(async () => { proc.useProcessorForTests(null); await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/payments?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url(), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; };
  const page = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  return { b, act, must, page, url, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId } };
}
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return client(userId, workspaceId, p.insertId);
}
async function member(t, email, permissions = null) {
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, 'Morgan Member', hashPassword('longenough123'), 'member']);
  const userId = Number(r.insertId);
  if (permissions) { const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions }); await team.setUserRole(t.scope, { user_id: userId, role_id: role.id }); }
  return client(userId, t.workspaceId, t.projectId);
}
const BASE = ['jobs.view', 'money.view', 'money.edit', 'documents.view'];
async function enable(t) {
  const f = proc.createFake();
  proc.useProcessorForTests(f);
  await online.saveAccount(t.scope, { secret_key: KEY, webhook_secret: WHSEC, online_enabled: '1', methods: ['card'] });
  return f;
}
async function storeSetup(t) {
  await q('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_rate_bp) VALUES (?,?,?)', [t.projectId, t.workspaceId, 600]);
  await orders.saveStoreSettings(t.scope, { shipping_enabled: '1', pickup_enabled: '1', pickup_instructions: 'Side door, 9 to 5' });
  await orders.saveFee(t.scope, { name: 'Handling', kind: 'fixed', amount: '2.00' });
  const mug = await t.must({ action: 'save-product', name: 'Mug', price: '25.00', unit: 'each', taxable: '1' });
  return { mug: mug.id };
}
const buyer = { name: 'Buyer One', email: 'buyer@rankhub-fixtures.com' };
// One mug, picked up: 25.00 + 6% tax + 2.00 handling = 28.50.
const place = (t, extra = {}, p) => orders.placeOrder(t.scope, { request_key: randomUUID(), items: [{ product_id: p.mug, quantity: 1 }], customer: buyer, delivery: 'pickup', ...extra }, { channel: 'order_form', successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no' });
// A store product of kind gift_card: a product first, then the store setting that makes it one.
async function giftProduct(t) {
  const base = await t.must({ action: 'save-product', name: 'Gift card', price: '25.00', unit: 'each', taxable: '0' });
  await t.must({ action: 'save-store-product', product_id: base.id, kind: 'gift_card' });
  return base;
}
const balanceOf = async (id) => Number((await one('SELECT balance_cents FROM crm_gift_cards WHERE id=?', [id])).balance_cents);
const NOPE = /cannot be used/;

// ---------------------------------------------------------------------------------------------- D-A6-038
test('D-A6-038: gift cards are deny by default; the view, issue and void keys are separate and pay.products opens none of them', async () => {
  const t = await tenant();
  const plain = await member(t, 'plain@example.com', BASE);
  const products = await member(t, 'products@example.com', [...BASE, 'pay.products']);
  const viewer = await member(t, 'viewer@example.com', [...BASE, 'pay.giftcards.view']);
  const issuer = await member(t, 'issuer@example.com', [...BASE, 'pay.giftcards.issue']);
  const voider = await member(t, 'voider@example.com', [...BASE, 'pay.giftcards.void']);
  const card = await t.must({ action: 'issue-gift-card', amount: '40.00', note: 'Paid by check' });
  for (const c of [plain, products]) {
    assert.equal((await c.b.get(c.url('&tab=giftcards'))).statusCode, 403, 'the codes are hidden');
    assert.equal((await c.act({ action: 'issue-gift-card', amount: '5' })).statusCode, 403);
    assert.equal((await c.act({ action: 'void-gift-card', card_id: card.id })).statusCode, 403);
  }
  const seen = await viewer.page('&tab=giftcards');
  assert.equal(seen.extra.giftCards.length, 1); assert.equal(seen.extra.giftCards[0].code, card.code);
  assert.deepEqual(seen.extra.giftCan, { view: true, issue: false, void: false });
  assert.equal((await viewer.act({ action: 'issue-gift-card', amount: '5' })).statusCode, 403);
  assert.equal((await viewer.act({ action: 'void-gift-card', card_id: card.id })).statusCode, 403);
  const made = await issuer.must({ action: 'issue-gift-card', amount: '12.00' });
  assert.ok(made.code);
  assert.equal((await issuer.act({ action: 'void-gift-card', card_id: card.id })).statusCode, 403, 'issuing is not voiding');
  assert.equal((await issuer.page('&tab=giftcards')).extra.giftCards.length, 2, 'issuing implies seeing the card');
  await voider.must({ action: 'void-gift-card', card_id: made.id });
  assert.equal((await one('SELECT status FROM crm_gift_cards WHERE id=?', [made.id])).status, 'void');
  // redeeming by card number is a read of stored value: it needs the view key, but typing the code is open to anyone who holds it
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: (await crm.createContactTx(t.scope, { name: 'Ivy', email: 'ivy@example.com' })).id, title: 'Job', due_date: '2026-12-31' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Work', quantity: '1', unit_price: '100.00', taxable: '0' }); await pay.finalize(t.scope, { document_id: inv.id });
  assert.equal((await plain.act({ action: 'redeem-gift-card', document_id: inv.id, card_id: card.id, amount: '5', request_key: randomUUID() })).statusCode, 403, 'card numbers are guessable, codes are not');
  assert.equal((await plain.act({ action: 'redeem-gift-card', document_id: inv.id, code: card.code, amount: '5', request_key: randomUUID() })).statusCode, 200);
  assert.equal(await balanceOf(card.id), 3500);
  // another workspace sees nothing and changes nothing
  const other = await tenant('other@example.com');
  assert.equal((await other.page('&tab=giftcards')).extra.giftCards.length, 0);
  assert.equal((await other.act({ action: 'void-gift-card', card_id: card.id })).statusCode, 404);
});

// ---------------------------------------------------------------------------------------------- D-A6-039
test('D-A6-039: a gift card code at checkout pays first and the processor takes the rest; the balance never goes below zero', async () => {
  const t = await tenant(); await enable(t); const p = await storeSetup(t);
  const card = await gifts.issueGiftCard(t.scope, { amount: '10.00' });
  const out = await place(t, { gift_code: card.code.toLowerCase() }, p);
  assert.equal(out.total_cents, 2850); assert.equal(out.gift_cents, 1000); assert.ok(out.url);
  assert.equal(await balanceOf(card.id), 0);
  const o = await one('SELECT * FROM crm_orders WHERE id=?', [out.order_id]);
  assert.equal(o.status, 'pending'); assert.equal(Number(o.gift_cents), 1000);
  const d = await pay.readDocument(t.scope, o.document_id);
  assert.equal(d.status, 'partial'); assert.equal(Number(d.paid_cents), 1000);
  assert.equal((await one("SELECT method FROM crm_manual_payments WHERE document_id=?", [d.id])).method, 'giftcard');
  assert.equal(Number((await one('SELECT amount_cents FROM crm_pay_transactions WHERE order_id=?', [o.id])).amount_cents), 1850, 'the processor is asked for the rest only');
});
test('D-A6-039: a card that covers the whole order marks it paid with no processor page; a sliver under the minimum is left to the card page', async () => {
  const t = await tenant(); await enable(t); const p = await storeSetup(t);
  const big = await gifts.issueGiftCard(t.scope, { amount: '50.00' });
  const out = await place(t, { gift_code: big.code }, p);
  assert.equal(out.paid, true); assert.equal(out.url, 'https://app.example/ok'); assert.equal(out.gift_cents, 2850);
  assert.equal(await balanceOf(big.id), 2150);
  const o = await one('SELECT * FROM crm_orders WHERE id=?', [out.order_id]);
  assert.equal(o.status, 'paid'); assert.equal((await pay.readDocument(t.scope, o.document_id)).status, 'paid');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_pay_transactions WHERE order_id=?', [o.id])).n), 0, 'no card page was made');
  const near = await gifts.issueGiftCard(t.scope, { amount: '28.30' });
  const out2 = await place(t, { gift_code: near.code }, p);
  assert.equal(out2.gift_cents, 2800, '20 cents left would be under the 50 cent minimum, so the card pays 20 cents less');
  assert.equal(Number((await one('SELECT amount_cents FROM crm_pay_transactions WHERE order_id=?', [out2.order_id])).amount_cents), 50);
  assert.equal(await balanceOf(near.id), 30);
});
test('D-A6-039: every bad code gets the same answer and no order is made; the quote shows the amount, never the code or balance', async () => {
  const t = await tenant(); await enable(t); const p = await storeSetup(t);
  const other = await tenant('other2@example.com');
  const theirs = await gifts.issueGiftCard(other.scope, { amount: '99.00' });
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', 'second.example']);
  const sibling = await gifts.issueGiftCard({ ...t.scope, projectId: p2.insertId }, { amount: '99.00' });
  const voided = await gifts.issueGiftCard(t.scope, { amount: '20.00' }); await gifts.voidGiftCard(t.scope, { card_id: voided.id });
  const old = await gifts.issueGiftCard(t.scope, { amount: '20.00' }); await q('UPDATE crm_gift_cards SET expires_on=? WHERE id=?', ['2020-01-01', old.id]);
  const empty = await gifts.issueGiftCard(t.scope, { amount: '5.00' }); await q('UPDATE crm_gift_cards SET balance_cents=0 WHERE id=?', [empty.id]);
  for (const code of ['AAAA-BBBB-CCCC', 'nonsense', theirs.code, sibling.code, voided.code, old.code, empty.code]) {
    await assert.rejects(place(t, { gift_code: code }, p), (e) => e.statusCode === 400 && NOPE.test(e.message), code);
    await assert.rejects(orders.quote(t.scope, { items: [{ product_id: p.mug, quantity: 1 }], delivery: 'pickup', gift_code: code }), (e) => e.statusCode === 400 && NOPE.test(e.message), code);
  }
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_orders WHERE project_id=?', [t.projectId])).n), 0, 'no order exists after a refused code');
  assert.equal(await balanceOf(theirs.id), 9900); assert.equal(await balanceOf(sibling.id), 9900);
  const good = await gifts.issueGiftCard(t.scope, { amount: '10.00' });
  const quote = await orders.quote(t.scope, { items: [{ product_id: p.mug, quantity: 1 }], delivery: 'pickup', gift_code: good.code });
  assert.equal(quote.gift_cents, 1000); assert.equal(quote.due_cents, 1850);
  assert.ok(!JSON.stringify(quote).includes(good.code), 'the code is never echoed');
  assert.equal(await balanceOf(good.id), 1000, 'a quote spends nothing');
});
test('D-A6-039: two checkouts racing for one card cannot spend more than it holds, and a retry of one checkout spends once', async () => {
  const t = await tenant(); await enable(t); const p = await storeSetup(t);
  const card = await gifts.issueGiftCard(t.scope, { amount: '30.00' });
  const res = await Promise.allSettled([place(t, { gift_code: card.code }, p), place(t, { gift_code: card.code }, p)]);
  assert.ok(res.some((r) => r.status === 'fulfilled'), 'at least one checkout went through');
  const spent = Number((await one("SELECT COALESCE(SUM(amount_cents),0) s FROM crm_gift_card_ledger WHERE card_id=? AND kind='redeem'", [card.id])).s);
  assert.ok(spent <= 3000, `spent ${spent}`);
  assert.equal(await balanceOf(card.id), 3000 - spent, 'the balance is exactly what is left and never negative');
  assert.ok((await balanceOf(card.id)) >= 0);
  const c2 = await gifts.issueGiftCard(t.scope, { amount: '10.00' });
  const key = randomUUID();
  const a = await place(t, { gift_code: c2.code, request_key: key }, p);
  const b = await place(t, { gift_code: c2.code, request_key: key }, p);
  assert.equal(a.order_id, b.order_id);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_gift_card_ledger WHERE card_id=? AND kind='redeem'", [c2.id])).n), 1, 'one redeem for one checkout');
  assert.equal(await balanceOf(c2.id), 0);
});
test('D-A6-039: canceling an unpaid order that a gift card part-paid puts the money back on the card; a gift card cannot buy a gift card', async () => {
  const t = await tenant(); await enable(t); const p = await storeSetup(t);
  const card = await gifts.issueGiftCard(t.scope, { amount: '10.00' });
  const out = await place(t, { gift_code: card.code }, p);
  assert.equal(await balanceOf(card.id), 0);
  await t.must({ action: 'cancel-order', order_id: out.order_id });
  assert.equal(await balanceOf(card.id), 1000);
  assert.equal((await one('SELECT status FROM crm_orders WHERE id=?', [out.order_id])).status, 'canceled');
  const gc = await giftProduct(t);
  await assert.rejects(orders.placeOrder(t.scope, { request_key: randomUUID(), items: [{ product_id: gc.id, quantity: 1 }], customer: buyer, delivery: 'none', gift_code: card.code }, { channel: 'order_form' }), (e) => e.statusCode === 400 && /contains a gift card/.test(e.message));
  assert.equal(await balanceOf(card.id), 1000);
});
test('D-A6-039: the public order form takes the code, slows guessing, and the invoice page takes one too', async () => {
  const t = await tenant(); await enable(t); const p = await storeSetup(t);
  const made = await links.saveLink(t.scope, { title: 'Mug', form_style: 'link', delivery: 'pickup', lines: [{ product_id: p.mug }] });
  const anon = createBrowser(app);
  const bad = await anon.post(`/pay/${made.token}/quote`, { delivery: 'pickup', gift_code: 'AAAA-BBBB-CCCC' }, { 'content-type': 'application/json' });
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error, NOPE);
  const card = await gifts.issueGiftCard(t.scope, { amount: '10.00' });
  const good = await anon.post(`/pay/${made.token}/quote`, { delivery: 'pickup', gift_code: card.code }, { 'content-type': 'application/json' });
  assert.equal(good.statusCode, 200); assert.equal(good.json().gift_cents, 1000);
  assert.ok(!good.body.includes(card.code));
  let limited = 0;
  for (let i = 0; i < 14; i++) { const r = await anon.post(`/pay/${made.token}/quote`, { delivery: 'pickup', gift_code: `ZZZZ-ZZZZ-${String(1000 + i).slice(0, 4).replace(/[01]/g, '2')}` }, { 'content-type': 'application/json' }); if (r.statusCode === 429) limited++; }
  assert.ok(limited > 0, 'ten guesses per fifteen minutes per address, then 429');
  // the invoice page: pay an issued invoice with a card, the processor takes the rest
  const t2 = await tenant('inv@example.com'); await enable(t2);
  const c = await crm.createContactTx(t2.scope, { name: 'Ivy', email: 'ivy2@example.com' });
  const inv = await pay.createDocument(t2.scope, { kind: 'invoice', contact_id: c.id, title: 'Job', due_date: '2026-12-31' });
  await pay.addLine(t2.scope, { document_id: inv.id, description: 'Work', quantity: '1', unit_price: '100.00', taxable: '0' }); await pay.finalize(t2.scope, { document_id: inv.id });
  const c2 = await gifts.issueGiftCard(t2.scope, { amount: '100.00' });
  const applied = await giftW62.applyGiftToInvoice(t2.scope, { documentId: inv.id, code: c2.code, requestKey: randomUUID() });
  assert.equal(applied.applied_cents, 10000); assert.equal(applied.rest_cents, 0);
  assert.equal((await pay.readDocument(t2.scope, inv.id)).status, 'paid');
  await assert.rejects(giftW62.applyGiftToInvoice(t2.scope, { documentId: inv.id, code: c2.code, requestKey: '' }), (e) => e.statusCode === 400, 'an empty key is refused');
});

// ---------------------------------------------------------------------------------------------- D-A6-018
test('D-A6-018: pay later is off until the workspace turns it on; then the order waits unpaid and the team marks it paid once', async () => {
  const t = await tenant(); const p = await storeSetup(t); // no online payments at all
  await assert.rejects(place(t, { pay_later: '1' }, p), (e) => e.statusCode === 400 && /not offered/.test(e.message));
  await t.must({ action: 'save-pay-options', sub_retry_days: '3,5,7', sub_after_final: 'cancel', allow_pay_later: '1' });
  const out = await place(t, { pay_later: '1' }, p);
  assert.equal(out.pay_later, true); assert.equal(out.total_cents, 2850);
  const o = await one('SELECT * FROM crm_orders WHERE id=?', [out.order_id]);
  assert.equal(o.status, 'pending'); assert.equal(o.pay_method, 'manual');
  assert.equal((await pay.readDocument(t.scope, o.document_id)).status, 'issued', 'an issued invoice, unpaid');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_pay_transactions WHERE order_id=?', [o.id])).n), 0);
  await q("UPDATE crm_orders SET created_at=DATE_SUB(NOW(), INTERVAL 3 HOUR) WHERE id=?", [o.id]);
  await sweeps.abandonedCheckouts();
  assert.equal((await one('SELECT abandoned_at FROM crm_orders WHERE id=?', [o.id])).abandoned_at, null, 'a pay later order is not an abandoned checkout');
  const key = randomUUID();
  await t.must({ action: 'mark-order-paid', order_id: o.id, method: 'cash', reference: 'Counter', request_key: key });
  assert.equal((await one('SELECT status FROM crm_orders WHERE id=?', [o.id])).status, 'paid');
  assert.equal((await pay.readDocument(t.scope, o.document_id)).status, 'paid');
  const again = await t.must({ action: 'mark-order-paid', order_id: o.id, method: 'cash', request_key: key });
  assert.equal(again.replay, true);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_manual_payments WHERE document_id=? AND amount_cents>0", [o.document_id])).n), 1, 'recorded once');
  const other = await tenant('other3@example.com');
  assert.equal((await other.act({ action: 'mark-order-paid', order_id: o.id, method: 'cash', request_key: randomUUID() })).statusCode, 404);
  // an order paid through the processor is never marked paid by hand
  await enable(t);
  const online1 = await place(t, {}, p);
  assert.equal((await t.act({ action: 'mark-order-paid', order_id: online1.order_id, method: 'cash', request_key: randomUUID() })).statusCode, 409);
});
test('D-A6-018: a pay later order cannot be combined with a gift card, and the public form shows the choice only when it is on', async () => {
  const t = await tenant(); await enable(t); const p = await storeSetup(t);
  await t.must({ action: 'save-pay-options', sub_retry_days: '3,5,7', sub_after_final: 'cancel', allow_pay_later: '1' });
  const card = await gifts.issueGiftCard(t.scope, { amount: '10.00' });
  await assert.rejects(place(t, { pay_later: '1', gift_code: card.code }, p), (e) => e.statusCode === 400);
  assert.equal(await balanceOf(card.id), 1000);
  const made = await links.saveLink(t.scope, { title: 'Mug', form_style: 'link', delivery: 'pickup', lines: [{ product_id: p.mug }] });
  const html = await createBrowser(app).get(`/pay/${made.token}`);
  assert.match(html.body, /name="pay_later"/);
  await t.must({ action: 'save-pay-options', sub_retry_days: '3,5,7', sub_after_final: 'cancel' });
  assert.doesNotMatch((await createBrowser(app).get(`/pay/${made.token}`)).body, /name="pay_later"/);
});

// ---------------------------------------------------------------------------------------------- GHL-160
test('GHL-160: a coupon limited to one price takes money off that variant only, and another workspace cannot name your price', async () => {
  const t = await tenant();
  const prod = await t.must({ action: 'save-product', name: 'Gutter clean', price: '100.00', unit: 'each', taxable: '0' });
  const small = await t.must({ action: 'save-price', product_id: prod.id, label: 'Small', kind: 'one_time', amount: '100.00' });
  const large = await t.must({ action: 'save-price', product_id: prod.id, label: 'Large', kind: 'one_time', amount: '200.00' });
  const coupon = await t.must({ action: 'save-coupon', name: 'Large only', code: 'LARGE10', kind: 'percent', percent: '10', price_ids: [String(large.id)] });
  const list = await catalog.listCoupons(t.scope);
  assert.deepEqual(list[0].price_ids, [Number(large.id)]);
  const c = await crm.createContactTx(t.scope, { name: 'Ivy', email: 'ivy3@example.com' });
  const mk = async (priceId) => { const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c.id, title: 'Job' }); await pay.addLine(t.scope, { document_id: d.id, product_id: prod.id, price_id: priceId, quantity: '1' }); return d.id; };
  const onSmall = await mk(small.id);
  await assert.rejects(catalog.applyCoupon(t.scope, { document_id: onSmall, code: 'LARGE10' }), (e) => e.statusCode === 409 && /product or price/.test(e.message));
  const onLarge = await mk(large.id);
  const r = await catalog.applyCoupon(t.scope, { document_id: onLarge, code: coupon.code });
  assert.equal(r.coupon_discount_cents, 2000);
  const both = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c.id, title: 'Two' });
  await pay.addLine(t.scope, { document_id: both.id, product_id: prod.id, price_id: small.id, quantity: '1' });
  await pay.addLine(t.scope, { document_id: both.id, product_id: prod.id, price_id: large.id, quantity: '1' });
  assert.equal((await catalog.applyCoupon(t.scope, { document_id: both.id, code: 'LARGE10' })).coupon_discount_cents, 2000, 'ten percent of the large line only');
  await pay.addLine(t.scope, { document_id: both.id, description: 'Extra', quantity: '1', unit_price: '50.00', taxable: '0' });
  assert.equal(Number((await pay.readDocument(t.scope, both.id)).coupon_discount_cents), 2000, 'still the large line only after a later line');
  // another workspace cannot name this workspace's price
  const other = await tenant('other4@example.com');
  assert.equal((await other.act({ action: 'save-coupon', name: 'Steal', code: 'STEAL1', kind: 'percent', percent: '5', price_ids: [String(large.id)] })).statusCode, 404);
});

// ---------------------------------------------------------------------------------------------- D-A6-036
test('D-A6-036: cost and margin on a product and on a price; a role without the products part never sees cost; the export carries the order cost', async () => {
  const t = await tenant();
  const prod = await t.must({ action: 'save-product', name: 'Shingle bundle', price: '40.00', unit: 'each', taxable: '1', cost: '25.00' });
  const row = (await t.page('&tab=products')).extra.products.find((x) => String(x.id) === String(prod.id));
  assert.equal(Number(row.cost_cents), 2500); assert.equal(row.margin_text, '37.50%');
  await t.must({ action: 'save-product', product_id: prod.id, name: 'Shingle bundle', price: '40.00', unit: 'each', taxable: '1' });
  assert.equal(Number((await one('SELECT cost_cents FROM crm_products WHERE id=?', [prod.id])).cost_cents), 2500, 'an edit that does not mention cost keeps it');
  await t.must({ action: 'save-product', product_id: prod.id, name: 'Shingle bundle', price: '40.00', unit: 'each', taxable: '1', cost: '' });
  assert.equal((await one('SELECT cost_cents FROM crm_products WHERE id=?', [prod.id])).cost_cents, null, 'a blank cost clears it');
  assert.equal((await t.act({ action: 'save-product', name: 'Bad', price: '1.00', cost: '-5' })).statusCode, 400);
  await t.must({ action: 'save-product', product_id: prod.id, name: 'Shingle bundle', price: '40.00', unit: 'each', taxable: '1', cost: '25.00' });
  const price = await t.must({ action: 'save-price', product_id: prod.id, label: 'Pallet', kind: 'one_time', amount: '400.00', cost: '300.00' });
  const pr = (await t.page('&tab=products')).extra.prices.find((x) => String(x.id) === String(price.id));
  assert.equal(pr.margin_text, '25.00%');
  const clerk = await member(t, 'clerk@example.com', [...BASE, 'pay.orders']); // a granular role without pay.products
  const seen = await clerk.page('&tab=orders');
  assert.ok((seen.extra.products || []).every((x) => !('cost_cents' in x)), 'no cost in the products it can see');
  assert.equal(JSON.stringify(seen).includes('"cost_cents"'), false);
  // the transactions export: cost of the goods on an order, only for a role that sees products
  await enable(t); const store = await storeSetup(t);
  await q('UPDATE crm_products SET cost_cents=1000 WHERE id=?', [store.mug]);
  const card = await gifts.issueGiftCard(t.scope, { amount: '50.00' });
  const out = await place(t, { gift_code: card.code }, store);
  assert.equal(out.paid, true);
  const csv = await t.b.get(`/crm/export/payments.csv?project=${t.projectId}&kind=orders`);
  assert.equal(csv.statusCode, 200);
  const tx = await t.b.get(`/crm/export/payments.csv?project=${t.projectId}&kind=transactions`);
  assert.match(tx.body.split('\r\n')[0], /Order cost/);
  assert.equal((await clerk.b.get(`/crm/export/payments.csv?project=${t.projectId}&kind=transactions`)).statusCode, 403, 'a role limited to orders gets no transactions export');
  const clerkOrders = await clerk.b.get(`/crm/export/payments.csv?project=${t.projectId}&kind=orders`);
  assert.equal(clerkOrders.statusCode, 200);
});

// ---------------------------------------------------------------------------------------------- D-A6-037
test('D-A6-037: bulk actions on the product list change only your own products, all or nothing, and a delete keeps what was ever used', async () => {
  const t = await tenant();
  const mk = async (name) => (await t.must({ action: 'save-product', name, price: '10.00', unit: 'each', taxable: '1' })).id;
  const [a, b, c] = [await mk('A'), await mk('B'), await mk('C')];
  const act = (payload) => t.act({ action: 'bulk-products', ...payload });
  assert.equal((await act({ bulk: 'archive', product_ids: [a, b] })).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_products WHERE archived_at IS NOT NULL AND id IN (?,?)', [a, b])).n), 2);
  await t.must({ action: 'bulk-products', bulk: 'restore', product_ids: `${a},${b}` });
  await t.must({ action: 'bulk-products', bulk: 'not_taxable', product_ids: [a, b, c] });
  assert.equal(Number((await one('SELECT SUM(taxable) s FROM crm_products WHERE project_id=?', [t.projectId])).s), 0);
  // one id from another workspace refuses the whole request and changes nothing
  const other = await tenant('other5@example.com');
  const foreign = (await other.must({ action: 'save-product', name: 'Theirs', price: '9.00', unit: 'each' })).id;
  const bad = await act({ bulk: 'archive', product_ids: [a, foreign] });
  assert.equal(bad.statusCode, 404);
  assert.equal((await one('SELECT archived_at FROM crm_products WHERE id=?', [a])).archived_at, null, 'nothing changed');
  assert.equal((await one('SELECT archived_at FROM crm_products WHERE id=?', [foreign])).archived_at, null);
  assert.equal((await other.act({ action: 'bulk-products', bulk: 'delete', confirm: '1', product_ids: [a] })).statusCode, 404);
  assert.equal((await act({ bulk: 'explode', product_ids: [a] })).statusCode, 400);
  assert.equal((await act({ bulk: 'archive', product_ids: [] })).statusCode, 400);
  assert.equal((await act({ bulk: 'archive', product_ids: Array.from({ length: 201 }, (_, i) => i + 1) })).statusCode, 400);
  assert.equal((await act({ bulk: 'archive', product_ids: ['1 OR 1=1'] })).statusCode, 400);
  // a collection
  const col = await t.must({ action: 'save-collection', name: 'Summer', kind: 'manual' });
  await t.must({ action: 'bulk-products', bulk: 'collection', collection_id: col.id, product_ids: [a, b] });
  await t.must({ action: 'bulk-products', bulk: 'collection', collection_id: col.id, product_ids: [a, b, c] });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_store_collection_items WHERE collection_id=?', [col.id])).n), 3, 'no repeats');
  const smart = await t.must({ action: 'save-collection', name: 'Cheap', kind: 'smart', max_price: '20.00' });
  assert.equal((await act({ bulk: 'collection', collection_id: smart.id, product_ids: [a] })).statusCode, 409);
  assert.equal((await act({ bulk: 'collection', collection_id: 999999, product_ids: [a] })).statusCode, 404);
  // delete: needs confirm, and a product ever used on a document stays
  assert.equal((await act({ bulk: 'delete', product_ids: [c] })).statusCode, 400);
  const contact = await crm.createContactTx(t.scope, { name: 'Ivy', email: 'ivy4@example.com' });
  const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: contact.id, title: 'Job' });
  await pay.addLine(t.scope, { document_id: d.id, product_id: a, quantity: '1' });
  const del = await t.must({ action: 'bulk-products', bulk: 'delete', confirm: '1', product_ids: [a, c] });
  assert.equal(del.changed, 1); assert.deepEqual(del.skipped, [Number(a)]);
  assert.ok(await one('SELECT id FROM crm_products WHERE id=?', [a])); assert.equal(await one('SELECT id FROM crm_products WHERE id=?', [c]), null);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_store_collection_items WHERE product_id=?', [c])).n), 0);
  // roles: a granular role without pay.products is refused; a legacy role may archive but not delete
  const clerk = await member(t, 'clerk2@example.com', [...BASE, 'pay.orders']);
  assert.equal((await clerk.act({ action: 'bulk-products', bulk: 'archive', product_ids: [b] })).statusCode, 403);
  const legacy = await member(t, 'legacy@example.com', BASE);
  assert.equal((await legacy.act({ action: 'bulk-products', bulk: 'archive', product_ids: [b] })).statusCode, 200);
  assert.equal((await legacy.act({ action: 'bulk-products', bulk: 'delete', confirm: '1', product_ids: [b] })).statusCode, 403);
});

// ---------------------------------------------------------------------------------------------- GHL-191
test('GHL-191: gift card analytics count paid gift card orders, different customers, the average order and the most issued amounts', async () => {
  const t = await tenant(); await enable(t);
  await q('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_rate_bp) VALUES (?,?,?)', [t.projectId, t.workspaceId, 0]);
  await orders.saveStoreSettings(t.scope, { pickup_enabled: '1' });
  const gc = await giftProduct(t);
  const empty = await giftW62.giftCardAnalytics(t.scope);
  assert.deepEqual([empty.orders, empty.unique_customers, empty.average_order_cents, empty.top_denominations.length], [0, 0, 0, 0]);
  const orderOf = async (email, name) => (await orders.placeOrder(t.scope, { request_key: randomUUID(), items: [{ product_id: gc.id, quantity: 1 }], customer: { name, email }, delivery: 'none', gift: { recipient_name: 'Pat', recipient_email: 'pat@example.com' } }, { channel: 'order_form' })).order_id;
  const o1 = await orderOf('one@rankhub-fixtures.com', 'One'); const o2 = await orderOf('one@rankhub-fixtures.com', 'One'); await orderOf('two@rankhub-fixtures.com', 'Two');
  for (const id of [o1, o2]) await q("UPDATE crm_orders SET status='paid' WHERE id=?", [id]);
  const o3 = await one("SELECT id FROM crm_orders WHERE project_id=? ORDER BY id DESC LIMIT 1", [t.projectId]); await q("UPDATE crm_orders SET status='paid' WHERE id=?", [o3.id]);
  await gifts.issueGiftCard(t.scope, { amount: '25.00' }); await gifts.issueGiftCard(t.scope, { amount: '25.00' }); await gifts.issueGiftCard(t.scope, { amount: '100.00' });
  const a = await giftW62.giftCardAnalytics(t.scope);
  assert.equal(a.orders, 3); assert.equal(a.unique_customers, 2); assert.equal(a.average_order_cents, 2500);
  assert.deepEqual(a.top_denominations[0], { amount_cents: 2500, count: 2, share: 100 });
  const page = await t.page('&tab=giftcards');
  assert.equal(page.extra.giftAnalytics.orders, 3);
  const other = await tenant('other6@example.com');
  assert.equal((await giftW62.giftCardAnalytics(other.scope)).orders, 0, 'another workspace sees none of it');
  const sibling = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second2.example']);
  assert.equal((await giftW62.giftCardAnalytics({ ...t.scope, projectId: sibling.insertId })).orders, 0, 'another project sees none of it');
});

// ---------------------------------------------------------------------------------------------- D-A6-029
test('D-A6-029: invoice CSV import previews first, makes drafts only, groups lines, skips repeats and refuses a bad row for its whole invoice', async () => {
  const t = await tenant();
  const csv = [
    'invoice,customer_email,customer_name,description,quantity,unit_price,taxable,tax_rate,due_date',
    'A-100,pat@example.com,Pat Buyer,Tear off,2,150.00,yes,6,2026-12-15',
    'A-100,pat@example.com,Pat Buyer,Dumpster,1,300.00,no,6,2026-12-15',
    'A-101,lee@example.com,Lee Client,=HYPERLINK("http://example.com"),1,50.00,yes,,',
    'A-102,not-an-email,Bad Row,Thing,1,10.00,yes,,',
    'A-102,ok@example.com,Bad Row,Thing two,1,10.00,yes,,',
    'A-103,sam@example.com,Sam,Item,1,abc,yes,,',
  ].join('\n');
  const preview = await t.must({ action: 'import-csv', kind: 'invoices', csv });
  assert.equal(preview.applied, false); assert.equal(preview.created, 2); assert.equal(preview.total_cents, 65000);
  assert.ok(preview.problems.length >= 3);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_documents WHERE project_id=? AND kind='invoice'", [t.projectId])).n), 0, 'a preview writes nothing');
  const done = await t.must({ action: 'import-csv', kind: 'invoices', csv, apply: '1' });
  assert.equal(done.created, 2);
  const docs = await q("SELECT * FROM crm_documents WHERE project_id=? AND kind='invoice' ORDER BY id", [t.projectId]);
  assert.equal(docs.length, 2); assert.ok(docs.every((d) => d.status === 'draft'), 'drafts: nothing issued or posted');
  assert.equal(docs[0].title, 'Imported A-100');
  const full = await pay.readDocument(t.scope, docs[0].id);
  assert.equal(full.lines.length, 2); assert.equal(Number(full.subtotal_cents), 60000);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contacts WHERE project_id=? AND email IN ('pat@example.com','lee@example.com')", [t.projectId])).n), 2);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contacts WHERE project_id=? AND email IN ('ok@example.com','sam@example.com')", [t.projectId])).n), 0, 'a refused invoice makes no contact');
  const again = await t.must({ action: 'import-csv', kind: 'invoices', csv, apply: '1' });
  assert.equal(again.created, 0); assert.equal(again.skipped, 2, 'a reference already imported is skipped');
  // the formula-looking description is stored as typed and leaves any export as text
  const lee = await one("SELECT id FROM crm_documents WHERE project_id=? AND title='Imported A-101'", [t.projectId]);
  assert.equal((await pay.readDocument(t.scope, lee.id)).lines[0].description, '=HYPERLINK("http://example.com")');
  // size caps
  const huge = `invoice,customer_email,description,unit_price\n${Array.from({ length: 1001 }, (_, i) => `X-${i},a${i}@example.com,Item,1.00`).join('\n')}`;
  assert.equal((await t.act({ action: 'import-csv', kind: 'invoices', csv: huge })).statusCode, 400, 'over 1,000 rows');
  assert.equal((await t.act({ action: 'import-csv', kind: 'invoices', csv: `invoice,customer_email,description,unit_price\n${'X'.repeat(600000)}` })).statusCode, 400, 'over the byte cap');
  const manyInvoices = `invoice,customer_email,description,unit_price\n${Array.from({ length: 201 }, (_, i) => `Y-${i},b${i}@example.com,Item,1.00`).join('\n')}`;
  assert.equal((await t.act({ action: 'import-csv', kind: 'invoices', csv: manyInvoices, apply: '1' })).statusCode, 400, 'over 200 invoices');
  // roles and tenants
  const clerk = await member(t, 'clerk3@example.com', [...BASE, 'pay.orders']);
  assert.equal((await clerk.act({ action: 'import-csv', kind: 'invoices', csv })).statusCode, 403, 'a role limited to orders cannot import invoices');
  const other = await tenant('other7@example.com');
  assert.equal((await other.must({ action: 'import-csv', kind: 'invoices', csv })).created, 2, 'another workspace has its own references');
});
