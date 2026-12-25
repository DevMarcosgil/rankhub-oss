// test/ghl-w2-pay.pure.test.js - no database, no network. GHL parity wave 2, lane 17: the payment processor layer and the order
// pricing rules. The Stripe implementation is exercised against a stub fetch (the exact requests it would send), the fake processor
// against its own idempotency rules, webhook signatures against tampering and replay, and order-math against the invoice engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const sig = await import('../src/crm/processor/signature.js');
const stripe = await import('../src/crm/processor/stripe.js');
const proc = await import('../src/crm/processor/index.js');
const om = await import('../src/crm/order-math.js');

const KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_'); // built at runtime: a shape-valid fixture, not a credential
const SECRET = ['whsec', 'fixture', 'secret', 'value1'].join('_');

// ------------------------------------------------------------------------------------------------- signatures
test('webhook signature: a good one passes, a tampered body, wrong secret, stale or missing header fail', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'payment_intent.succeeded' });
  const t = 1760000000;
  const header = sig.signPayload(body, SECRET, t);
  assert.equal(sig.verifySignature(body, header, SECRET, { now: t * 1000 + 1000 }), true);
  assert.throws(() => sig.verifySignature(body + ' ', header, SECRET, { now: t * 1000 }), /does not match/);
  assert.throws(() => sig.verifySignature(body, header, `${SECRET}x`, { now: t * 1000 }), /does not match/);
  assert.throws(() => sig.verifySignature(body, header, SECRET, { now: (t + 301) * 1000 }), /outside the allowed window/, 'a captured request cannot be replayed later');
  assert.throws(() => sig.verifySignature(body, header, SECRET, { now: (t - 301) * 1000 }), /outside the allowed window/);
  assert.equal(sig.verifySignature(body, header, SECRET, { now: (t + 300) * 1000 }), true, 'the edge of the window is allowed');
  assert.throws(() => sig.verifySignature(body, '', SECRET, { now: t * 1000 }), /missing or malformed/);
  assert.throws(() => sig.verifySignature(body, 't=abc,v1=00', SECRET, { now: t * 1000 }), /missing or malformed/);
  assert.throws(() => sig.verifySignature(body, `t=${t},v1=zz`, SECRET, { now: t * 1000 }), /does not match/);
  assert.throws(() => sig.verifySignature(body, header, '', { now: t * 1000 }), /No webhook secret/);
});
test('webhook signature: a header with several v1 values passes when any one matches, and a Buffer body is the same bytes', () => {
  const body = '{"id":"evt_2"}'; const t = 1760000100;
  const good = sig.signPayload(body, SECRET, t).split(',v1=')[1];
  const header = `t=${t},v1=${'0'.repeat(64)},v1=${good}`;
  assert.equal(sig.verifySignature(Buffer.from(body), header, SECRET, { now: t * 1000 }), true);
});

// ------------------------------------------------------------------------------------------------- stripe requests
const fakeFetch = (answers) => {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, ...init }); const a = typeof answers === 'function' ? answers(url, init, calls.length) : answers; return { ok: a.status < 400, status: a.status, json: async () => a.body }; };
  f.calls = calls;
  return f;
};
test('stripe form encoding: nested objects and arrays use bracket syntax, empty values are left out', () => {
  assert.equal(stripe.formBody({ a: { b: 1, c: [2, 3] }, d: null, e: undefined, f: 'x y&z' }), 'a%5Bb%5D=1&a%5Bc%5D%5B0%5D=2&a%5Bc%5D%5B1%5D=3&f=x%20y%26z');
  assert.equal(stripe.formBody({ items: [{ id: 'i', quantity: 2 }] }), 'items%5B0%5D%5Bid%5D=i&items%5B0%5D%5Bquantity%5D=2');
  assert.equal(stripe.formBody({ pause_collection: '' }), 'pause_collection=');
});
test('stripe checkout session: integer cents, price data, metadata, key header and the pinned API version', async () => {
  const f = fakeFetch({ status: 200, body: { id: 'cs_1', url: 'https://checkout.example/cs_1', payment_intent: 'pi_1' } });
  const s = stripe.createStripe({ secretKey: KEY, webhookSecret: SECRET, fetchImpl: f });
  assert.equal(s.mode, 'test');
  const r = await s.createCheckoutSession({ name: 'Invoice INV-0001', amount_cents: 12345, currency: 'USD', successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no', metadata: { rh_tx: 7, empty: '' }, idempotencyKey: 'inv:1:12345:abc', methods: ['card', 'bitcoin'], clientReference: 'tx7' });
  assert.deepEqual(r, { ref: 'cs_1', url: 'https://checkout.example/cs_1', paymentRef: 'pi_1' });
  const c = f.calls[0];
  assert.equal(c.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(c.method, 'POST');
  assert.equal(c.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(c.headers['Idempotency-Key'], 'inv:1:12345:abc');
  assert.equal(c.headers['Stripe-Version'], stripe.API_VERSION);
  const body = new URLSearchParams(c.body);
  assert.equal(body.get('mode'), 'payment');
  assert.equal(body.get('line_items[0][price_data][unit_amount]'), '12345');
  assert.equal(body.get('line_items[0][price_data][currency]'), 'usd');
  assert.equal(body.get('line_items[0][price_data][product_data][name]'), 'Invoice INV-0001');
  assert.equal(body.get('metadata[rh_tx]'), '7');
  assert.equal(body.has('metadata[empty]'), false);
  assert.equal(body.get('payment_intent_data[metadata][rh_tx]'), '7');
  assert.deepEqual([...body.entries()].filter(([k]) => k.startsWith('payment_method_types')), [['payment_method_types[0]', 'card']], 'a method Stripe does not take here is dropped');
});
test('stripe amounts must be whole cents: a float, a negative or a string of dollars is refused before any request', async () => {
  const f = fakeFetch({ status: 200, body: {} });
  const s = stripe.createStripe({ secretKey: KEY, fetchImpl: f });
  for (const bad of [12.5, -1, '12.50', NaN, 1e20]) await assert.rejects(() => s.createPaymentIntent({ amount_cents: bad }), /whole cents/);
  assert.equal(f.calls.length, 0);
});
test('stripe subscription checkout carries the recurring interval; refunds name the payment and amount', async () => {
  const f = fakeFetch((url) => ({ status: 200, body: url.endsWith('/refunds') ? { id: 're_1', status: 'succeeded', amount: 500 } : { id: 'cs_2', url: 'https://c/2' } }));
  const s = stripe.createStripe({ secretKey: KEY, fetchImpl: f });
  await s.createCheckoutSession({ mode: 'subscription', name: 'Plan', amount_cents: 2500, quantity: 2, recurring: { unit: 'month', count: 3 }, successUrl: 'https://a/ok', cancelUrl: 'https://a/no', idempotencyKey: 'k' });
  const b = new URLSearchParams(f.calls[0].body);
  assert.equal(b.get('mode'), 'subscription');
  assert.equal(b.get('line_items[0][price_data][recurring][interval]'), 'month');
  assert.equal(b.get('line_items[0][price_data][recurring][interval_count]'), '3');
  assert.equal(b.get('line_items[0][quantity]'), '2');
  assert.equal(b.has('payment_intent_data[metadata][x]'), false);
  const r = await s.refund({ paymentRef: 'pi_9', amount_cents: 500, reason: 'duplicate', idempotencyKey: 'refund:abc' });
  assert.deepEqual(r, { ref: 're_1', status: 'succeeded', amount_cents: 500 });
  const rb = new URLSearchParams(f.calls[1].body);
  assert.equal(rb.get('payment_intent'), 'pi_9'); assert.equal(rb.get('amount'), '500');
  assert.equal(f.calls[1].headers['Idempotency-Key'], 'refund:abc');
});
test('stripe errors: a decline keeps its code and a 402, a server error and a network failure are retryable', async () => {
  const declined = stripe.createStripe({ secretKey: KEY, fetchImpl: fakeFetch({ status: 402, body: { error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.', decline_code: 'insufficient_funds' } } }) });
  await assert.rejects(() => declined.createPaymentIntent({ amount_cents: 100 }), (e) => e.code === 'card_declined' && e.statusCode === 402 && e.declineCode === 'insufficient_funds' && e.retryable === false);
  const down = stripe.createStripe({ secretKey: KEY, fetchImpl: fakeFetch({ status: 503, body: {} }) });
  await assert.rejects(() => down.createPaymentIntent({ amount_cents: 100 }), (e) => e.statusCode === 502 && e.retryable === true);
  const offline = stripe.createStripe({ secretKey: KEY, fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  await assert.rejects(() => offline.createPaymentIntent({ amount_cents: 100 }), (e) => e.code === 'network' && e.retryable === true);
});
test('stripe keys: only the documented shapes are accepted, and a bad key never reaches the network', () => {
  for (const bad of ['', 'sk_test_', 'pk_test_abcdefghijkl', 'sk_prod_abcdefghijkl', 'hello', null]) assert.throws(() => stripe.createStripe({ secretKey: bad }), /not in the expected format/);
  assert.equal(stripe.createStripe({ secretKey: ['sk', 'live', 'abcdefghijkl12345'].join('_'), fetchImpl: fakeFetch({ status: 200, body: {} }) }).mode, 'live');
  assert.deepEqual(proc.stripeKeyShape(` ${KEY} `), { secretKey: KEY, mode: 'test', hint: '1234' });
  assert.throws(() => proc.stripeKeyShape('nope'), /does not look like a Stripe secret key/);
  assert.equal(proc.webhookSecretShape(SECRET), SECRET);
  assert.throws(() => proc.webhookSecretShape('sk_test_x'), /webhook signing secret/);
});
test('stripe webhook: verifyWebhook checks the signature on the raw bytes, then the event maps to a neutral one', () => {
  const s = stripe.createStripe({ secretKey: KEY, webhookSecret: SECRET, fetchImpl: fakeFetch({ status: 200, body: {} }) });
  const evt = { id: 'evt_1', type: 'checkout.session.completed', data: { object: { id: 'cs_1', payment_intent: 'pi_1', payment_status: 'paid', amount_total: 5000, metadata: { rh_tx: '12' } } } };
  const raw = Buffer.from(JSON.stringify(evt)); const now = Date.now();
  const parsed = s.verifyWebhook(raw, sig.signPayload(raw, SECRET, Math.floor(now / 1000)), { now });
  assert.deepEqual(s.parseEvent(parsed), { id: 'evt_1', type: 'checkout.completed', ref: 'cs_1', paymentRef: 'pi_1', subscriptionRef: null, paid: true, amount_cents: 5000, customerRef: null, metadata: { rh_tx: '12' } });
  assert.throws(() => s.verifyWebhook(raw, 't=1,v1=00', { now }), (e) => e instanceof sig.ProcessorError);
});
test('stripe event mapping covers payments, refunds, subscriptions, invoices and cards, and ignores the rest', () => {
  const P = stripe.parseStripeEvent;
  assert.equal(P({ id: 'e', type: 'payment_intent.succeeded', data: { object: { id: 'pi', amount_received: 700, customer: 'cus_1', payment_method: 'pm_1', metadata: { a: '1' } } } }).amount_cents, 700);
  assert.equal(P({ id: 'e', type: 'payment_intent.payment_failed', data: { object: { id: 'pi', last_payment_error: { message: 'Nope' } } } }).failure, 'Nope');
  assert.deepEqual(P({ id: 'e', type: 'charge.refunded', data: { object: { payment_intent: 'pi_5', amount_refunded: 300 } } }), { id: 'e', type: 'charge.refunded', paymentRef: 'pi_5', refunded_total_cents: 300, metadata: {} });
  const upd = P({ id: 'e', type: 'customer.subscription.updated', data: { object: { id: 'sub_1', status: 'active', pause_collection: { behavior: 'void' }, current_period_end: 1760000000, cancel_at_period_end: true, items: { data: [{ quantity: 3 }] } } } });
  assert.equal(upd.status, 'paused'); assert.equal(upd.cancelAtPeriodEnd, true); assert.equal(upd.quantity, 3); assert.match(upd.currentPeriodEnd, /^2025-/);
  assert.equal(P({ id: 'e', type: 'customer.subscription.deleted', data: { object: { id: 'sub_1' } } }).type, 'subscription.canceled');
  const paid = P({ id: 'e', type: 'invoice.paid', data: { object: { id: 'in_1', subscription: 'sub_1', amount_paid: 2500, payment_intent: 'pi_2', lines: { data: [{ period: { end: 1762600000 } }] } } } });
  assert.equal(paid.type, 'subscription.invoice_paid'); assert.equal(paid.amount_cents, 2500); assert.equal(paid.subscriptionRef, 'sub_1'); assert.equal(paid.invoiceRef, 'in_1');
  assert.equal(P({ id: 'e', type: 'invoice.paid', data: { object: { id: 'in_2', amount_paid: 100 } } }).type, 'ignored', 'an invoice that is not a subscription renewal is not ours to record');
  assert.equal(P({ id: 'e', type: 'invoice.payment_failed', data: { object: { id: 'in_3', subscription: 'sub_1', attempt_count: 2 } } }).attempt, 2);
  const m = P({ id: 'e', type: 'payment_method.attached', data: { object: { id: 'pm_1', customer: 'cus_1', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 } } } });
  assert.deepEqual(m.method, { ref: 'pm_1', brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 });
  assert.equal(P({ id: 'e', type: 'balance.available', data: { object: {} } }).type, 'ignored');
  assert.equal(P({ id: 'e', type: 'checkout.session.completed', data: { object: { id: 'cs', payment_status: 'unpaid' } } }).paid, false, 'an unpaid session is not money');
});

// ------------------------------------------------------------------------------------------------- the fake
test('fake processor: the same idempotency key is one charge; a decline and a customer step never record money', async () => {
  const f = proc.createFake();
  const a = await f.createPaymentIntent({ amount_cents: 5000, confirm: true, paymentMethodRef: 'pm_ok', idempotencyKey: 'k1' });
  const b = await f.createPaymentIntent({ amount_cents: 5000, confirm: true, paymentMethodRef: 'pm_ok', idempotencyKey: 'k1' });
  assert.equal(a.ref, b.ref); assert.equal(f.charges.length, 1);
  await f.createPaymentIntent({ amount_cents: 5000, confirm: true, paymentMethodRef: 'pm_ok', idempotencyKey: 'k2' });
  assert.equal(f.charges.length, 2);
  const d = await f.createPaymentIntent({ amount_cents: 100, confirm: true, paymentMethodRef: 'pm_fake_decline', idempotencyKey: 'k3' });
  assert.equal(d.status, 'failed'); assert.match(d.failure, /declined/);
  const act = await f.createPaymentIntent({ amount_cents: 100, confirm: true, paymentMethodRef: 'pm_fake_action', idempotencyKey: 'k4' });
  assert.equal(act.status, 'requires_action'); assert.equal(f.charges.length, 2);
});
test('fake processor: a refund cannot pass the charge, the same key refunds once, a network fault happens once', async () => {
  const f = proc.createFake();
  const pi = await f.createPaymentIntent({ amount_cents: 1000, confirm: true, paymentMethodRef: 'pm_ok', idempotencyKey: 'c' });
  const r1 = await f.refund({ paymentRef: pi.ref, amount_cents: 400, idempotencyKey: 'r1' });
  assert.equal((await f.refund({ paymentRef: pi.ref, amount_cents: 400, idempotencyKey: 'r1' })).ref, r1.ref); assert.equal(f.refunds.length, 1);
  await assert.rejects(() => f.refund({ paymentRef: pi.ref, amount_cents: 700, idempotencyKey: 'r2' }), /already been refunded/);
  f.state.failNext = 'network';
  await assert.rejects(() => f.createPaymentIntent({ amount_cents: 100, idempotencyKey: 'n' }), (e) => e.retryable === true);
  assert.equal((await f.createPaymentIntent({ amount_cents: 100, idempotencyKey: 'n' })).status, 'requires_payment_method');
});
test('fake processor: its signed deliveries verify with the real signature code and parse to neutral events', () => {
  const f = proc.createFake();
  const d = f.webhook({ type: 'payment.succeeded', ref: 'pi_1', amount_cents: 900, metadata: { rh_tx: '3' } }, { id: 'evt_x' });
  const raw = f.verifyWebhook(d.body, d.signature);
  assert.deepEqual(f.parseEvent(raw), { id: 'evt_x', type: 'payment.succeeded', ref: 'pi_1', amount_cents: 900, metadata: { rh_tx: '3' } });
  assert.throws(() => f.verifyWebhook(d.body.replace('900', '9000'), d.signature), /does not match/);
  const old = f.webhook({ type: 'x' }, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
  assert.throws(() => f.verifyWebhook(old.body, old.signature), /outside the allowed window/);
});
test('providers: Stripe and PayPal are built; a not-built provider cannot be created; keys derive a stable UUID-shaped id', () => {
  assert.deepEqual(proc.PROVIDERS.filter((p) => p.implemented).map((p) => p.key), ['stripe', 'paypal']);
  for (const k of ['square', 'nmi', 'authorizenet']) { assert.equal(proc.providerInfo(k).covers.length, 0); assert.throws(() => proc.createProcessor(k, {}), /not built yet/); }
  assert.deepEqual(proc.providerInfo('stripe').covers, proc.SALE_CHANNELS);
  const u = proc.uuidFrom('settle:42');
  assert.match(u, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(u, proc.uuidFrom('settle:42')); assert.notEqual(u, proc.uuidFrom('settle:43'));
});

// ------------------------------------------------------------------------------------------------- order math
const item = (description, cents, qty = 1, taxable = 1, product_id = null) => ({ description, unit_price_cents: cents, quantity_milli: qty * 1000, taxable, product_id });
const KY = { id: 1, name: 'Kentucky', states: 'KY', flat_rate_cents: 800, free_over_cents: 10000, active: 1, position: 0 };
const REST = { id: 2, name: 'Everywhere else', states: '*', flat_rate_cents: 1500, free_over_cents: null, active: 1, position: 9 };
const store = { shipping_enabled: 1, pickup_enabled: 1, tax_on_shipping: 0 };

test('order math: shipping zones go by state in order, free over an amount of ITEMS, and no zone means no shipping', () => {
  assert.equal(om.zoneFor([REST, KY], 'KY').name, 'Kentucky', 'position decides, not list order');
  assert.equal(om.zoneFor([KY, REST], 'TN').name, 'Everywhere else');
  assert.equal(om.zoneFor([KY], 'TN'), null);
  assert.equal(om.shippingCents(KY, 9999n), 800n); assert.equal(om.shippingCents(KY, 10000n), 0n, 'free at exactly the threshold');
  const o = om.priceOrder({ items: [item('Mug', 2500, 2)], delivery: 'ship', state: 'ky', store, zones: [KY, REST], defaultRateBp: 600 });
  assert.equal(o.shipping, 800n); assert.equal(o.total, 5000n + 800n + 300n, '6% of the $50 items only: shipping is not taxed by default');
  assert.throws(() => om.priceOrder({ items: [item('Mug', 2500)], delivery: 'ship', state: 'TN', store, zones: [KY] }), /do not ship to TN/);
  assert.throws(() => om.priceOrder({ items: [item('Mug', 2500)], delivery: 'ship', state: 'KY', store: { ...store, shipping_enabled: 0 }, zones: [KY] }), /does not ship/);
  assert.throws(() => om.priceOrder({ items: [item('Mug', 2500)], delivery: 'ship', state: '', store, zones: [KY] }), /Choose the state/);
  assert.throws(() => om.priceOrder({ items: [item('Mug', 2500)], delivery: 'pickup', store: { ...store, pickup_enabled: 0 } }), /does not offer pickup/);
  assert.throws(() => om.priceOrder({ items: [], delivery: 'none', store }), /nothing in it/);
});
test('order math: tax rate by ship-to state, the project rate for pickup, tax on shipping when switched on; the total is exact cents', () => {
  const regions = [{ state: 'TN', rate_bp: 925, active: 1 }];
  const ship = om.priceOrder({ items: [item('Chair', 12999)], delivery: 'ship', state: 'TN', store: { ...store, tax_on_shipping: 1 }, zones: [REST], regions, defaultRateBp: 600 });
  assert.equal(ship.rate_bp, 925);
  // taxable = 12999 + 1500 shipping; 9.25% of 14499 = 1341.2 -> 1341
  assert.equal(ship.tax, 1341n); assert.equal(ship.total, 12999n + 1500n + 1341n);
  assert.equal(om.priceOrder({ items: [item('Chair', 12999)], delivery: 'pickup', store, regions, defaultRateBp: 600 }).rate_bp, 600, 'pickup uses the project rate');
  assert.equal(om.priceOrder({ items: [item('Chair', 12999)], delivery: 'ship', state: 'KY', store, zones: [REST], regions, defaultRateBp: 600 }).rate_bp, 600, 'a state with no rate row uses the project rate');
  // half-up on the tax: 7% of $0.07 = 0.0049 -> 0; 7% of $0.08 = 0.0056 -> 1 cent... rounds from the cent amounts
  assert.equal(om.priceOrder({ items: [item('x', 50)], delivery: 'none', store, defaultRateBp: 1000 }).tax, 5n);
  assert.equal(om.priceOrder({ items: [item('x', 5)], delivery: 'none', store, defaultRateBp: 1000 }).tax, 1n, '0.5 cents rounds half up');
  const t = om.priceOrder({ items: [item('x', 3333, 3)], delivery: 'none', store, defaultRateBp: 725 });
  assert.equal(t.total, t.subtotal - t.discount + t.tax);
});
test('order math: fees are fixed or a percent of items, taxed or not; inactive ones and zero ones add no line', () => {
  const fees = [{ name: 'Handling', kind: 'fixed', fee_cents: 250, percent_bp: 0, taxable: 1, active: 1 }, { name: 'Service', kind: 'percent', fee_cents: 0, percent_bp: 333, taxable: 0, active: 1 }, { name: 'Old', kind: 'fixed', fee_cents: 900, taxable: 0, active: 0 }, { name: 'Zero', kind: 'percent', percent_bp: 0, taxable: 0, active: 1 }];
  const o = om.priceOrder({ items: [item('Kit', 10050)], delivery: 'none', store, fees, defaultRateBp: 600 });
  assert.deepEqual(o.lines.map((l) => [l.kind, l.description]), [['item', 'Kit'], ['fee', 'Handling'], ['fee', 'Service']]);
  assert.equal(o.fees, 250n + 335n, '3.33% of $100.50 = 334.6 -> 335');
  // tax: (10050 + 250) * 6% = 618
  assert.equal(o.tax, 618n); assert.equal(o.total, 10050n + 250n + 335n + 618n);
});
test('order math: a coupon takes its share before tax; one limited to products never touches shipping or fees', () => {
  const lines = [item('Mug', 2000, 1, 1, 7), item('Poster', 3000, 1, 1, 8)];
  const pct = { id: 1, kind: 'percent', percent_bp: 1000, amount_cents: 0, product_ids: [7] };
  const o = om.priceOrder({ items: lines, delivery: 'ship', state: 'KY', store: { ...store, tax_on_shipping: 1 }, zones: [KY], coupon: pct, defaultRateBp: 600 });
  assert.equal(o.discount, 200n, '10% of the mug only');
  assert.equal(o.shipping, 800n);
  // subtotal 5000 + 800 = 5800; minus 200 = 5600; tax 6% of 5600 = 336
  assert.equal(o.tax, 336n); assert.equal(o.total, 5800n - 200n + 336n);
  const fixed = om.priceOrder({ items: lines, delivery: 'none', store, coupon: { kind: 'fixed', amount_cents: 99999, percent_bp: 0, product_ids: null }, defaultRateBp: 0 });
  assert.equal(fixed.discount, 5000n, 'never more than the lines it covers');
  assert.equal(fixed.total, 0n);
});
test('order math: states, text forms for the invoice engine, and bad input', () => {
  assert.deepEqual(om.parseStates(' tn, KY;oh '), ['KY', 'OH', 'TN']);
  assert.deepEqual(om.parseStates('*'), ['*']);
  assert.throws(() => om.parseStates('KY, Texas'), /not a two-letter state/);
  assert.throws(() => om.parseStates(''), /List at least one state/);
  assert.equal(om.stateCode('ky'), 'KY'); assert.equal(om.stateCode('XX'), '');
  assert.equal(om.dollarsText(5), '0.05'); assert.equal(om.dollarsText(123456), '1234.56'); assert.equal(om.dollarsText(100), '1.00');
  assert.equal(om.quantityText(1000), '1'); assert.equal(om.quantityText(1500), '1.5'); assert.equal(om.quantityText(2250), '2.25'); assert.equal(om.quantityText(12000), '12');
});

// ------------------------------------------------------------------------------------------------- workflow wiring
test('workflow catalog: the payment triggers and steps this lane builds are live, the abandoned-cart and fulfilled Shopify ones are not claimed (W4.1 made Order Placed live behind CRM_SHOPIFY_ENABLED)', async () => {
  const wf = await import('../src/crm/workflows.js');
  const cat = wf.catalogue();
  const trig = Object.fromEntries(cat.triggers.map((t) => [t.key, t.status])); const act = Object.fromEntries(cat.actions.map((a) => [a.key, a.status]));
  for (const k of ['order_form_submission', 'order_submitted', 'subscription', 'refund', 'coupon_code_applied', 'coupon_redemption_limit_reached', 'coupon_code_redeemed', 'order_fulfilled', 'documents_contracts']) assert.equal(trig[k], 'live', k);
  assert.equal(trig.shopify_order_placed, 'live', 'W4.1: the signed webhook receiver exists (off unless CRM_SHOPIFY_ENABLED=1)');
  for (const k of ['shopify_abandoned_cart_deprecating', 'shopify_order_fulfilled_deprecating']) assert.equal(trig[k], 'planned', `${k} needs a Shopify connection that does not exist`);
  for (const k of ['stripe_one_time_charge', 'send_recurring_invoice', 'send_documents_and_contracts']) assert.equal(act[k], 'live', k);
  for (const k of ['stripe_one_time_charge', 'send_recurring_invoice', 'send_documents_and_contracts']) assert.ok(wf.STEP_FIELDS[k]?.length, `${k} has fields`);
  assert.deepEqual(wf.TRIGGER_FILTERS.subscription, ['event', 'status']);
  assert.ok(wf.matches({ event: 'canceled' }, { event: 'canceled', subscription_id: 1 }));
  assert.equal(wf.matches({ event: 'canceled' }, { event: 'paused' }), false);
});
test('public form fields map to the nested order shape, and quantities come only from qty_<line id>', async () => {
  const { bodyOf } = await import('../src/routes/pay-public.js');
  const b = bodyOf({ request_key: 'k', name: 'Ann', email: 'a@example.com', ship_line1: '1 Main', ship_state: 'KY', qty_12: '3', qty_x: '9', coupon_code: 'SAVE', unknown: 'drop' });
  assert.deepEqual(b.qty, { 12: '3' });
  assert.equal(b.customer.name, 'Ann'); assert.equal(b.ship.name, 'Ann'); assert.equal(b.ship.state, 'KY'); assert.equal(b.coupon_code, 'SAVE');
  assert.equal('unknown' in b, false);
});
