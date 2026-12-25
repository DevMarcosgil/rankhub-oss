// Harness Stage 8 — Market Transactability (flag HARNESS_MARKET_TXN,
// migration 913) — pure suite: the Stripe Connect wiring over mocked Stripe
// responses (NO live call is possible from this suite: the client is built
// on an injected fetch, the store on an injected client), the not-configured
// refusal (with MARKET_STRIPE_* keys absent every money surface refuses with
// market_stripe_not_configured — never a faked collection), the sale
// collection state machine off pending_collection (checkout open → collected
// / expired / payment_failed, driven by signature-verified webhooks), and
// the exclusivity ledger (Marcos, Dec 16 2026: at most 3 businesses per
// trade per area — the 4th grant is refused by name, grants are idempotent
// per workspace, a release frees the seat).
// No database:
//   node --test test/agent-market-txn.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  marketTxnEnabled, marketStripeSettings, createStripeConnectClient, createMarketTxnStore,
} from '../src/agents/market-txn.js';
import {
  EXCLUSIVITY_CAP, normalizePair, createExclusivityLedger,
} from '../src/agents/exclusivity-ledger.js';
import { signPayload } from '../src/crm/processor/signature.js';
import { formBody } from '../src/crm/processor/stripe.js';

const TEST_KEY = 'sk_test_' + '4eC39HqLyjWDarjtT1zdp7dc';
const TEST_WHSEC = 'whsec_testsecret0123456789abcdef';

// ------------------------------------------------------------ settings gate
test('settings: no key, a malformed key, or a missing webhook secret shape reads as not configured', () => {
  assert.equal(marketStripeSettings({}), null);
  assert.equal(marketStripeSettings({ MARKET_STRIPE_SECRET_KEY: 'not-a-key' }), null);
  const s = marketStripeSettings({ MARKET_STRIPE_SECRET_KEY: TEST_KEY, MARKET_STRIPE_WEBHOOK_SECRET: TEST_WHSEC });
  assert.equal(s.secretKey, TEST_KEY);
  assert.equal(s.webhookSecret, TEST_WHSEC);
  // A key without a usable webhook secret still configures charges; webhook
  // handling refuses separately (tested below).
  const keyOnly = marketStripeSettings({ MARKET_STRIPE_SECRET_KEY: TEST_KEY });
  assert.equal(keyOnly.secretKey, TEST_KEY);
  assert.equal(keyOnly.webhookSecret, '');
});

// ------------------------------------------------- the Connect client shape
function fakeFetch(canned) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => canned };
  };
  return { calls, fetchImpl };
}

test('client: account creation posts an Express account form with an idempotency key', async () => {
  const { calls, fetchImpl } = fakeFetch({ id: 'acct_123' });
  const client = createStripeConnectClient({ secretKey: TEST_KEY, fetchImpl });
  const acct = await client.createAccount({ email: 'seller@example.com', metadata: { workspace_id: '7' }, idempotencyKey: 'market-connect-7' });
  assert.equal(acct.id, 'acct_123');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.stripe.com/v1/accounts');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['Idempotency-Key'], 'market-connect-7');
  assert.match(calls[0].opts.headers.Authorization, /^Bearer sk_test_/);
  const body = new URLSearchParams(calls[0].opts.body);
  assert.equal(body.get('type'), 'express');
  assert.equal(body.get('email'), 'seller@example.com');
  assert.equal(body.get('metadata[workspace_id]'), '7');
});

test('client: a checkout session carries the 5% application fee and the seller destination', async () => {
  const { calls, fetchImpl } = fakeFetch({ id: 'cs_123', url: 'https://checkout.stripe.com/pay/cs_123' });
  const client = createStripeConnectClient({ secretKey: TEST_KEY, fetchImpl });
  const session = await client.createCheckoutSession({
    title: 'Acme Co', grossCents: 2500, feeCents: 125, destinationAccountId: 'acct_seller',
    saleId: 42, successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no',
    idempotencyKey: 'market-sale-42-checkout',
  });
  assert.equal(session.id, 'cs_123');
  const body = new URLSearchParams(calls[0].opts.body);
  assert.equal(body.get('mode'), 'payment');
  assert.equal(body.get('line_items[0][price_data][unit_amount]'), '2500');
  assert.equal(body.get('payment_intent_data[application_fee_amount]'), '125');
  assert.equal(body.get('payment_intent_data[transfer_data][destination]'), 'acct_seller');
  assert.equal(body.get('metadata[sale_id]'), '42');
  // The form encoder is the processor module's own — the body round-trips.
  assert.equal(typeof formBody, 'function');
});

// ------------------------------------------------------------- store fakes
function fakeStripeClient() {
  const calls = [];
  return {
    calls,
    async createAccount(params) { calls.push(['createAccount', params]); return { id: 'acct_seller1', charges_enabled: false, payouts_enabled: false, details_submitted: false }; },
    async createAccountLink(params) { calls.push(['createAccountLink', params]); return { url: 'https://connect.stripe.com/link/xyz' }; },
    async retrieveAccount(id) { calls.push(['retrieveAccount', id]); return { id, charges_enabled: true, payouts_enabled: true, details_submitted: true }; },
    async createCheckoutSession(params) { calls.push(['createCheckoutSession', params]); return { id: 'cs_test_1', url: 'https://checkout.stripe.com/pay/cs_test_1', payment_intent: null }; },
  };
}

function memSales(rows = []) {
  const map = new Map(rows.map((r) => [Number(r.id), { ...r }]));
  return {
    map,
    async getSale(id) { const r = map.get(Number(id)); return r ? { ...r } : null; },
    async updateSale(id, patch) { const r = map.get(Number(id)); if (!r) return null; Object.assign(r, patch); return { ...r }; },
  };
}

const SELLER = { workspaceId: 1, userId: 10 };
const BUYER = { workspaceId: 2, userId: 20 };
const CONFIGURED_ENV = { MARKET_STRIPE_SECRET_KEY: TEST_KEY, MARKET_STRIPE_WEBHOOK_SECRET: TEST_WHSEC };

function pendingSale(over = {}) {
  return {
    id: 42, listing_id: 9, seller_workspace_id: 1, buyer_workspace_id: 2, buyer_user_id: 20, buyer_project_id: 22,
    gross_cents: 2500, platform_fee_cents: 125, seller_net_cents: 2375,
    payment_status: 'pending_collection', collection_status: null,
    stripe_checkout_session_id: null, stripe_payment_intent_id: null, collected_at: null,
    ...over,
  };
}

// ------------------------------------------------------- not-configured law
test('refusal: with no Stripe keys configured, onboarding, checkout and webhooks all refuse — nothing is faked', async () => {
  const store = createMarketTxnStore({ inMemory: true, sales: memSales([pendingSale()]), env: {} });
  await assert.rejects(() => store.beginOnboarding(SELLER, { email: 's@example.com' }), (e) => e.code === 'market_stripe_not_configured');
  await assert.rejects(() => store.startCheckout({ buyerScope: BUYER, saleId: 42 }), (e) => e.code === 'market_stripe_not_configured');
  await assert.rejects(() => store.handleWebhook('{}', 't=1,v1=abc'), (e) => e.code === 'market_stripe_not_configured');
  const connect = await store.getConnect(SELLER);
  assert.equal(connect.status, 'not_started');
  assert.equal(connect.stripe_account_id, null);
});

// -------------------------------------------------------------- onboarding
test('onboarding: creates the connected account once, returns the hosted link, refresh syncs Stripe truth', async () => {
  const stripe = fakeStripeClient();
  const store = createMarketTxnStore({ inMemory: true, sales: memSales(), stripe, env: CONFIGURED_ENV });
  const first = await store.beginOnboarding(SELLER, { email: 'seller@example.com', returnUrl: 'https://app/back', refreshUrl: 'https://app/again' });
  assert.equal(first.account_id, 'acct_seller1');
  assert.equal(first.url, 'https://connect.stripe.com/link/xyz');
  assert.equal(first.status, 'onboarding');
  // A second begin reuses the account — no second Stripe account is created.
  const second = await store.beginOnboarding(SELLER, { email: 'seller@example.com', returnUrl: 'https://app/back', refreshUrl: 'https://app/again' });
  assert.equal(second.account_id, 'acct_seller1');
  assert.equal(stripe.calls.filter((c) => c[0] === 'createAccount').length, 1);
  const refreshed = await store.refreshConnect(SELLER);
  assert.equal(refreshed.status, 'active');
  assert.equal(refreshed.charges_enabled, true);
  assert.equal(refreshed.payouts_enabled, true);
  // Another workspace sees none of it.
  const other = await store.getConnect(BUYER);
  assert.equal(other.status, 'not_started');
  assert.equal(other.stripe_account_id, null);
});

// ---------------------------------------------------------------- checkout
async function storeWithActiveSeller(sales) {
  const stripe = fakeStripeClient();
  const store = createMarketTxnStore({ inMemory: true, sales, stripe, env: CONFIGURED_ENV });
  await store.beginOnboarding(SELLER, { email: 'seller@example.com', returnUrl: 'https://app/back', refreshUrl: 'https://app/again' });
  await store.refreshConnect(SELLER);
  return { store, stripe };
}

test('checkout: opens a session for the buyer\u2019s pending sale, fee and destination taken from the sale record', async () => {
  const sales = memSales([pendingSale()]);
  const { store, stripe } = await storeWithActiveSeller(sales);
  const out = await store.startCheckout({ buyerScope: BUYER, saleId: 42, successUrl: 'https://app/ok', cancelUrl: 'https://app/no' });
  assert.equal(out.url, 'https://checkout.stripe.com/pay/cs_test_1');
  const call = stripe.calls.find((c) => c[0] === 'createCheckoutSession');
  assert.equal(call[1].grossCents, 2500);
  assert.equal(call[1].feeCents, 125);
  assert.equal(call[1].destinationAccountId, 'acct_seller1');
  assert.equal(call[1].saleId, 42);
  const sale = await sales.getSale(42);
  assert.equal(sale.collection_status, 'checkout_open');
  assert.equal(sale.stripe_checkout_session_id, 'cs_test_1');
  assert.equal(sale.payment_status, 'pending_collection', 'the sale is not collected until Stripe says so');
});

test('checkout: refused for another workspace\u2019s sale, a free sale, an already-collected sale, and an unready seller', async () => {
  const sales = memSales([
    pendingSale(),
    pendingSale({ id: 43, payment_status: 'free' }),
    pendingSale({ id: 44, payment_status: 'collected', collection_status: 'collected' }),
  ]);
  const { store } = await storeWithActiveSeller(sales);
  await assert.rejects(() => store.startCheckout({ buyerScope: { workspaceId: 3, userId: 30 }, saleId: 42 }), (e) => e.code === 'sale_not_found' && e.statusCode === 404);
  await assert.rejects(() => store.startCheckout({ buyerScope: BUYER, saleId: 43 }), (e) => e.code === 'sale_not_collectible');
  await assert.rejects(() => store.startCheckout({ buyerScope: BUYER, saleId: 44 }), (e) => e.code === 'sale_not_collectible');
  await assert.rejects(() => store.startCheckout({ buyerScope: BUYER, saleId: 999 }), (e) => e.code === 'sale_not_found');

  const coldStripe = fakeStripeClient();
  const cold = createMarketTxnStore({ inMemory: true, sales: memSales([pendingSale()]), stripe: coldStripe, env: CONFIGURED_ENV });
  await assert.rejects(() => cold.startCheckout({ buyerScope: BUYER, saleId: 42 }), (e) => e.code === 'seller_payouts_not_ready');
});

// ---------------------------------------------------------------- webhooks
function signedEvent(store, evt) {
  const raw = JSON.stringify(evt);
  return { raw, header: signPayload(raw, TEST_WHSEC) };
}

test('webhook: a signed checkout.session.completed collects the sale exactly once; a replay is a no-op', async () => {
  const sales = memSales([pendingSale({ collection_status: 'checkout_open', stripe_checkout_session_id: 'cs_test_1' })]);
  const { store } = await storeWithActiveSeller(sales);
  const evt = {
    id: 'evt_1', type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_1', payment_status: 'paid', payment_intent: 'pi_777', metadata: { sale_id: '42' } } },
  };
  const { raw, header } = signedEvent(store, evt);
  const first = await store.handleWebhook(raw, header);
  assert.equal(first.applied, true);
  const sale = await sales.getSale(42);
  assert.equal(sale.payment_status, 'collected');
  assert.equal(sale.collection_status, 'collected');
  assert.equal(sale.stripe_payment_intent_id, 'pi_777');
  assert.ok(sale.collected_at);
  const replay = await store.handleWebhook(raw, header);
  assert.equal(replay.applied, false);
  assert.equal(replay.reason, 'already_collected');
});

test('webhook: a bad signature is refused and changes nothing; expiry and failure keep the debt open', async () => {
  const sales = memSales([pendingSale({ collection_status: 'checkout_open', stripe_checkout_session_id: 'cs_test_1' })]);
  const { store } = await storeWithActiveSeller(sales);
  const evt = { id: 'evt_2', type: 'checkout.session.completed', data: { object: { id: 'cs_test_1', payment_status: 'paid', payment_intent: 'pi_777', metadata: { sale_id: '42' } } } };
  const raw = JSON.stringify(evt);
  await assert.rejects(() => store.handleWebhook(raw, 't=1,v1=deadbeef'), (e) => /signature/i.test(e.code + e.message));
  assert.equal((await sales.getSale(42)).payment_status, 'pending_collection');

  const expired = { id: 'evt_3', type: 'checkout.session.expired', data: { object: { id: 'cs_test_1', metadata: { sale_id: '42' } } } };
  const s1 = signedEvent(store, expired);
  const out = await store.handleWebhook(s1.raw, s1.header);
  assert.equal(out.applied, true);
  const sale = await sales.getSale(42);
  assert.equal(sale.collection_status, 'expired');
  assert.equal(sale.payment_status, 'pending_collection', 'an expired session is not a payment — the sale is still owed');
});

test('webhook: account.updated syncs the seller\u2019s connect status from Stripe', async () => {
  const { store } = await storeWithActiveSeller(memSales());
  const evt = { id: 'evt_4', type: 'account.updated', data: { object: { id: 'acct_seller1', charges_enabled: false, payouts_enabled: false, details_submitted: true } } };
  const { raw, header } = signedEvent(store, evt);
  const out = await store.handleWebhook(raw, header);
  assert.equal(out.applied, true);
  const connect = await store.getConnect(SELLER);
  assert.equal(connect.status, 'pending_review');
  assert.equal(connect.charges_enabled, false);
});

// --------------------------------------------------------- exclusivity law
test('pair: normalization folds case and whitespace so the same trade+area always keys the same', () => {
  assert.deepEqual(normalizePair('  Roofing ', 'Richmond,  KY'), { trade: 'Roofing', area: 'Richmond, KY', trade_key: 'roofing', area_key: 'richmond, ky' });
  assert.equal(normalizePair('', 'x'), null);
  assert.equal(normalizePair('x', '  '), null);
});

test('ledger: three businesses may hold a trade+area; the fourth is refused by name; a release frees the seat', async () => {
  const pairs = new Map([[1, { trade: 'roofing', area: 'Richmond KY' }], [2, { trade: 'Roofing', area: 'Richmond KY' }], [3, { trade: 'roofing', area: 'richmond ky' }], [4, { trade: 'roofing', area: 'Richmond KY' }], [5, { trade: 'plumbing', area: 'Richmond KY' }]]);
  const ledger = createExclusivityLedger({ inMemory: true, resolvePair: async (ws) => pairs.get(ws) || null });
  assert.equal(EXCLUSIVITY_CAP, 3);
  for (const ws of [1, 2, 3]) {
    const g = await ledger.grant({ workspaceId: ws, kind: 'market_sale', refId: ws * 10 });
    assert.equal(g.granted, true);
  }
  await assert.rejects(() => ledger.grant({ workspaceId: 4, kind: 'market_sale', refId: 40 }),
    (e) => e.code === 'exclusivity_cap_reached' && e.statusCode === 409);
  // A different trade in the same area is a different ledger entirely.
  assert.equal((await ledger.grant({ workspaceId: 5, kind: 'market_sale', refId: 50 })).granted, true);
  // Status counts businesses, never names them.
  const st = await ledger.status(4);
  assert.equal(st.taken, 3);
  assert.equal(st.mine, false);
  assert.ok(!('workspaces' in st) && !('workspace_ids' in st));
  // Release frees the seat; the fourth grant then lands.
  await ledger.release({ workspaceId: 2 });
  assert.equal((await ledger.status(4)).taken, 2);
  assert.equal((await ledger.grant({ workspaceId: 4, kind: 'market_sale', refId: 40 })).granted, true);
});

test('ledger: a grant is idempotent per workspace, and an undeclared pair is refused by name', async () => {
  const ledger = createExclusivityLedger({ inMemory: true, resolvePair: async (ws) => (ws === 1 ? { trade: 'roofing', area: 'Lexington KY' } : null) });
  const first = await ledger.grant({ workspaceId: 1, kind: 'market_sale', refId: 10 });
  const again = await ledger.grant({ workspaceId: 1, kind: 'market_sale', refId: 11 });
  assert.equal(first.granted, true);
  assert.equal(again.granted, false);
  assert.equal(again.existing, true);
  assert.equal((await ledger.status(1)).taken, 1);
  await assert.rejects(() => ledger.grant({ workspaceId: 2, kind: 'market_sale', refId: 20 }),
    (e) => e.code === 'exclusivity_pair_undeclared');
  const st = await ledger.status(2);
  assert.equal(st.pair, null);
  assert.equal(st.taken, 0);
});

test('flag: marketTxnEnabled reads the harness config flag', async () => {
  const { config } = await import('../src/config.js');
  const before = config.harness.marketTxn;
  config.harness.marketTxn = false;
  assert.equal(marketTxnEnabled(), false);
  config.harness.marketTxn = true;
  assert.equal(marketTxnEnabled(), true);
  config.harness.marketTxn = before;
});
