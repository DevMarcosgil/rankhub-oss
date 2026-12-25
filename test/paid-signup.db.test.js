// Paid public signup (Dec 19, 2026; model updated Dec 22, 2026): the public creates a
// HOSTED workspace ONLY by paying first ($37/mo; self-hosting is free/open source and
// never enters this flow).
// Covers the five guarantees of the lane:
//   1. no provisioning without the signed webhook (the browser success page is inert);
//   2. duplicate webhook deliveries provision exactly once;
//   3. a full territory cell (3 per trade+area) blocks the charge and captures a waitlist;
//   4. the refund clock runs from the recorded first-review session, 30 days;
//   5. cancel suspends (free plan, territory seat released) and never deletes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';
import { signPayload } from '../src/crm/processor/signature.js';

const originalFetch = globalThis.fetch;
const secret = 'whsec_' + 'fixture'.repeat(5);
Object.assign(process.env, {
  PAID_SIGNUP: '1',
  BILLING_STRIPE_ENABLED: '1', BILLING_STRIPE_WEBHOOK_SECRET: secret,
  BILLING_STRIPE_SECRET_KEY: ['sk', 'test', 'localfixture'].join('_'),
  BILLING_STRIPE_PRO_PRICE: 'price_Pro', BILLING_STRIPE_AGENCY_PRICE: 'price_Agency',
  BILLING_STRIPE_HOSTED_PRICE: 'price_Hosted',
  SMTP_HOST: '',
});
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const signupBilling = await import('../src/signup-billing.js');

let app;
const calls = [];
const customers = new Map();
const sessions = new Map();
const subs = new Map();
const AMOUNTS = { price_Pro: 4900, price_Agency: 14900, price_Hosted: 3700 };
const price = (id) => ({ id, active: true, currency: 'usd', unit_amount: AMOUNTS[id], recurring: { interval: 'month', interval_count: 1 } });

async function fakeStripe(url, opts = {}) {
  assert.equal(new URL(url).origin, 'https://api.stripe.com');
  const path = new URL(url).pathname.slice(3);
  const form = opts.body ? Object.fromEntries(new URLSearchParams(opts.body)) : {};
  const key = opts.headers?.['Idempotency-Key'];
  if (opts.method === 'POST') assert.ok(key, 'every Stripe POST carries an idempotency key');
  calls.push({ path, form, key });
  const respond = (data) => Response.json({ livemode: false, ...data });
  if (path === '/customers') {
    if (!customers.has(key)) customers.set(key, { id: 'cus_' + (customers.size + 1) });
    return respond(customers.get(key));
  }
  if (path.startsWith('/prices/')) return respond(price(path.split('/').pop()));
  if (path === '/checkout/sessions') {
    const id = 'cs_test_' + (sessions.size + 1);
    const metadata = {};
    for (const [k, value] of Object.entries(form)) {
      const sub = k.match(/^subscription_data\[metadata\]\[(\w+)\]$/);
      if (sub) metadata[sub[1]] = value;
      if (k.startsWith('metadata[')) metadata[k.slice(9, -1)] = value;
    }
    sessions.set(id, { id, mode: form.mode, customer: form.customer, metadata, status: 'open', url: 'https://checkout.stripe.com/c/pay/' + id });
    return respond(sessions.get(id));
  }
  if (path.startsWith('/subscriptions/') && opts.method === 'POST') {
    const target = subs.get(path.split('/')[2]);
    for (const [k, value] of Object.entries(form)) { const m = k.match(/^metadata\[(\w+)\]$/); if (m) target.metadata[m[1]] = value; }
    return respond(target);
  }
  if (path.startsWith('/subscriptions/')) return respond(subs.get(path.split('/')[2]));
  throw new Error('Unexpected path ' + path);
}

before(async () => {
  globalThis.fetch = fakeStripe;
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
});
after(async () => { globalThis.fetch = originalFetch; await app?.close(); await closePool(); });

const pub = () => createBrowser(app);
const EMAIL = 'newrenter@example.com';
let intentId;
let sub;

function deliver(e) {
  const payload = JSON.stringify(e, null, 2);
  return app.inject({ method: 'POST', url: '/api/stripe/webhook', payload,
    headers: { 'content-type': 'application/json', 'stripe-signature': signPayload(payload, secret) } });
}
const evt = (id, type, object) => ({ id: 'evt_' + id, created: Math.floor(Date.now() / 1000) - 30, livemode: false, type, data: { object } });

test('the paid signup page sells hosted at $37 and checkout creates no account', async () => {
  const b = pub();
  const page = await b.get('/signup');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Hosted -- \$37\/month/);
  assert.doesNotMatch(page.body, /\$300|\$500/);
  const res = await b.post('/signup', { name: 'New Renter', workspace: 'Renter Roofing Co', email: EMAIL, trade: 'Roofing', area: 'Richmond, KY', tier: 'hosted' });
  assert.equal(res.statusCode, 303);
  assert.match(res.headers.location, /^https:\/\/checkout\.stripe\.com\//);
  const intent = await one('SELECT * FROM signup_intents WHERE email = ?', [EMAIL]);
  assert.ok(intent, 'an intent row exists');
  assert.equal(intent.state, 'checkout_open');
  intentId = intent.id;
  // No provisioning without the webhook: no user, no workspace, and the success page is inert.
  assert.equal(await one('SELECT id FROM users WHERE email = ?', [EMAIL]), null);
  const complete = await b.get('/signup/complete');
  assert.equal(complete.statusCode, 200);
  assert.equal(await one('SELECT id FROM users WHERE email = ?', [EMAIL]), null);
});

test('the signed webhook provisions exactly once, however many times it is delivered', async () => {
  const session = [...sessions.values()].at(-1);
  session.status = 'complete';
  sub = { id: 'sub_rental_1', customer: session.customer, metadata: session.metadata, status: 'active',
    current_period_start: Math.floor(Date.now() / 1000) - 60, current_period_end: 1850000000,
    latest_invoice: { id: 'in_1', status: 'paid', paid: true },
    items: { data: [{ price: price('price_Hosted'), quantity: 1 }], has_more: false } };
  session.subscription = sub.id;
  subs.set(sub.id, sub);
  const completed = evt('completed1', 'checkout.session.completed', structuredClone(session));
  assert.equal((await deliver(completed)).statusCode, 200);
  const ws = await one('SELECT w.* FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [EMAIL]);
  assert.ok(ws, 'workspace provisioned by the webhook');
  assert.equal(ws.plan, 'hosted');
  const intent = await one('SELECT * FROM signup_intents WHERE id = ?', [intentId]);
  assert.equal(intent.state, 'provisioned');
  assert.equal(Number(intent.workspace_id), ws.id);
  const ledger = await one("SELECT * FROM territory_ledger WHERE workspace_id = ? AND status = 'active'", [ws.id]);
  assert.ok(ledger, 'territory ledger row written');
  assert.equal(ledger.trade_norm, 'roofing');
  assert.equal(ledger.area_norm, 'richmond, ky');
  const terms = await one('SELECT * FROM rental_terms WHERE workspace_id = ?', [ws.id]);
  assert.ok(terms, 'rental terms recorded');
  assert.equal(terms.rate_cents, 3700);
  const lockMonths = (new Date(terms.rate_lock_until) - new Date(terms.first_payment_at)) / (30.44 * 86400000);
  assert.ok(Math.abs(lockMonths) < 0.1, 'no rate lock under the open-source model (Dec 22, 2026)');
  assert.equal(Number(terms.founding), 0, 'no Founding cohort under the open-source model');
  assert.ok(await one("SELECT customer_id FROM billing_accounts WHERE provider = 'stripe' AND workspace_id = ?", [ws.id]), 'stripe customer bound');
  // Duplicate delivery of the same event, then a second event type for the same payment.
  assert.equal((await deliver(completed)).statusCode, 200);
  assert.equal((await deliver(evt('invoicepaid1', 'invoice.paid', { id: 'in_1', customer: sub.customer, subscription: sub.id }))).statusCode, 200);
  const count = await one('SELECT COUNT(*) AS n FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [EMAIL]);
  assert.equal(Number(count.n), 1, 'still exactly one workspace');
});

test('a full territory cell blocks the charge and captures a waitlist intent instead', async () => {
  for (const name of ['cell-a', 'cell-b', 'cell-c']) {
    const { workspaceId } = await createWorkspaceWithOwner({ plan: 'free', email: name + '@example.com', password: 'localtestonly', workspaceName: name });
    await q("INSERT INTO territory_ledger (workspace_id, trade, area, trade_norm, area_norm, status) VALUES (?, 'Roofing', 'Lexington, KY', 'roofing', 'lexington, ky', 'active')", [workspaceId]);
  }
  const sessionsBefore = sessions.size;
  const res = await pub().post('/signup', { name: 'Fourth', workspace: 'Fourth Roofing', email: 'fourth@example.com', trade: ' Roofing ', area: 'Lexington,  KY', tier: 'hosted' });
  assert.equal(res.statusCode, 200, 'no redirect to Stripe');
  assert.match(res.body, /territory is full/i);
  assert.equal(sessions.size, sessionsBefore, 'Stripe was never asked for a checkout');
  const intent = await one('SELECT * FROM signup_intents WHERE email = ?', ['fourth@example.com']);
  assert.equal(intent.state, 'waitlist');
  assert.equal(await one('SELECT id FROM users WHERE email = ?', ['fourth@example.com']), null);
});

test('the refund clock runs 30 days from the recorded first-review session', async () => {
  const terms0 = await one('SELECT * FROM rental_terms WHERE tier = ?', ['hosted']);
  const wsId = terms0.workspace_id;
  const sessionDay = new Date('2026-12-20T15:00:00Z');
  const terms = await signupBilling.recordFirstReviewSession(wsId, sessionDay);
  assert.equal(new Date(terms.first_review_session_at).getTime(), sessionDay.getTime());
  assert.equal(new Date(terms.refund_deadline_at).getTime(), sessionDay.getTime() + 30 * 86400000);
  // Recording again never restarts the clock.
  const again = await signupBilling.recordFirstReviewSession(wsId, new Date('2027-01-05T15:00:00Z'));
  assert.equal(new Date(again.first_review_session_at).getTime(), sessionDay.getTime());
  assert.equal(signupBilling.refundStatus(again, new Date('2027-01-10T00:00:00Z')).eligible, true);
  assert.equal(signupBilling.refundStatus(again, new Date('2027-02-01T00:00:00Z')).eligible, false);
  const req = await signupBilling.requestRefund(wsId);
  assert.equal(req.ok, true, 'a request inside the window is recorded');
  assert.ok(await one("SELECT id FROM jobs WHERE workspace_id = ? AND type = 'billing_notice'", [wsId]), 'operator notice queued');
});

test('cancel suspends the workspace (free plan, seat released) and never deletes it', async () => {
  const canceled = { ...structuredClone(sub), status: 'canceled' };
  subs.set(sub.id, canceled);
  const res = await deliver(evt('deleted1', 'customer.subscription.deleted', structuredClone(canceled)));
  assert.equal(res.statusCode, 200);
  const ws = await one('SELECT w.* FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [EMAIL]);
  assert.ok(ws, 'the workspace row still exists after cancel');
  assert.equal(ws.plan, 'free', 'suspended to the free plan, data kept');
  const ledger = await one('SELECT * FROM territory_ledger WHERE workspace_id = ?', [ws.id]);
  assert.equal(ledger.status, 'released', 'the territory seat is freed');
});
