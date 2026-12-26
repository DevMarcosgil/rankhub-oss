// Referral pilot (Dec 26, 2026): Phase A activation events + Phase B two-sided
// free-month referral. Covers:
//   1. the funnel walk — one workspace stamps signup -> first_file -> first_run
//      -> paid, in order, and re-stamping never moves a first occurrence;
//   2. the scoreboard read shapes (counts + per-workspace events);
//   3. conversion — a paid signup carrying a referral code credits BOTH Stripe
//      customers -3700 via balance transactions, exactly once across webhook
//      redeliveries, with the terms recorded on the conversion row;
//   4. no code -> no conversion; unknown code -> no conversion;
//   5. self-referral is blocked and credits nothing.
// All Stripe traffic is the in-process fake (same shape as paid-signup.db.test.js);
// no live or test-mode Stripe object is touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';
import { signPayload } from '../src/crm/processor/signature.js';

const originalFetch = globalThis.fetch;
const secret = 'whsec_' + 'fixture'.repeat(5);
Object.assign(process.env, {
  PAID_SIGNUP: '1', REFERRALS: '1',
  BILLING_STRIPE_ENABLED: '1', BILLING_STRIPE_WEBHOOK_SECRET: secret,
  BILLING_STRIPE_SECRET_KEY: ['sk', 'test', 'localfixture'].join('_'),
  BILLING_STRIPE_PRO_PRICE: 'price_Pro', BILLING_STRIPE_AGENCY_PRICE: 'price_Agency',
  BILLING_STRIPE_HOSTED_PRICE: 'price_Hosted',
  SMTP_HOST: '',
});
const { buildApp } = await import('../src/app.js');
const { q, one, getPool, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { createDocument } = await import('../src/harness/brain/documents.js');
const { createFlowStore } = await import('../src/flows/flow-store.js');
const { applyBillingEvent } = await import('../src/billing.js');
const activation = await import('../src/activation-events.js');
const referrals = await import('../src/referrals.js');

let app;
const calls = [];
const balanceCalls = [];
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
  const bal = path.match(/^\/customers\/(cus_[A-Za-z0-9]+)\/balance_transactions$/);
  if (bal && opts.method === 'POST') {
    const txn = { id: 'cbtxn_' + (balanceCalls.length + 1), customer: bal[1], amount: Number(form.amount), currency: form.currency };
    balanceCalls.push({ ...txn, key, description: form.description });
    return respond(txn);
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
function deliver(e) {
  const payload = JSON.stringify(e, null, 2);
  return app.inject({ method: 'POST', url: '/api/stripe/webhook', payload,
    headers: { 'content-type': 'application/json', 'stripe-signature': signPayload(payload, secret) } });
}
const evt = (id, type, object) => ({ id: 'evt_' + id, created: Math.floor(Date.now() / 1000) - 30, livemode: false, type, data: { object } });

let referrerWs;
const REFERRER_EMAIL = 'referrer@example.com';

test('Phase A: the funnel walk stamps signup -> first_file -> first_run -> paid in order', async () => {
  const { workspaceId } = await createWorkspaceWithOwner({ workspaceName: 'Referrer Roofing', email: REFERRER_EMAIL, password: 'localtestonly', name: 'Rae Referrer', plan: 'free' });
  referrerWs = workspaceId;
  // A project for the project-scoped choke points (Brain doc + flow run).
  const proj = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [workspaceId, 'Main', 'referrer.example.com']);
  const projectId = proj.insertId;

  const afterSignup = await activation.activationFunnelFor(workspaceId);
  assert.deepEqual(afterSignup.reached, ['signup']);
  assert.ok(afterSignup.events[0].occurred_at, 'signup carries a timestamp');

  await createDocument(workspaceId, { projectId, title: 'First file', bodyMd: 'hello brain' });
  const docStamp = await activation.activationEventRow(workspaceId, 'first_file');
  assert.ok(docStamp?.occurred_at, 'first_file stamped by Brain createDocument');

  const store = createFlowStore({ pool: getPool() });
  const scope = { workspaceId, projectId, userId: null };
  const { workflow: wf } = await store.createWorkflow(scope, { name: 'First flow' });
  await store.recordExecution(scope, { workflow_id: wf.id, status: 'succeeded', mode: 'live' });
  const runStamp = await activation.activationEventRow(workspaceId, 'first_run');
  assert.ok(runStamp?.occurred_at, 'first_run stamped by Flows recordExecution');

  const paid = await applyBillingEvent({
    eventId: 'evt_referral_paid_1', customerId: 'cus_ghl_referrer', subscriptionId: 'sub_ghl_referrer',
    email: REFERRER_EMAIL, action: 'purchase', plan: 'hosted', occurredAt: new Date(),
    currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
  });
  assert.equal(paid.ok, true);
  const funnel = await activation.activationFunnelFor(workspaceId);
  assert.deepEqual(funnel.reached, ['signup', 'first_file', 'first_run', 'paid'], 'all four steps reached');
  const stamps = funnel.events.map((e) => new Date(e.occurred_at).getTime());
  assert.ok(stamps.every((t) => t > 0), 'every step has a timestamp');
  assert.ok(stamps[0] <= stamps[1] && stamps[1] <= stamps[2] && stamps[2] <= stamps[3], 'timestamps are in funnel order');

  // First occurrence stands: a second file and a second run move nothing.
  await createDocument(workspaceId, { projectId, title: 'Second file', bodyMd: 'again' });
  await store.recordExecution(scope, { workflow_id: wf.id, status: 'succeeded', mode: 'live' });
  assert.equal(new Date((await activation.activationEventRow(workspaceId, 'first_file')).occurred_at).getTime(), stamps[1]);
  assert.equal(new Date((await activation.activationEventRow(workspaceId, 'first_run')).occurred_at).getTime(), stamps[2]);

  const board = await activation.activationScoreboard({ limit: 10 });
  assert.equal(board.counts.signup, 1);
  assert.equal(board.counts.paid, 1);
  const row = board.workspaces.find((w) => w.workspace_id === workspaceId);
  assert.ok(row && row.events.every((e) => e.occurred_at), 'scoreboard row carries all four stamps');
});

test('Phase B: a paid signup with a code credits both sides exactly once', async () => {
  // The referrer is a hosted customer of the platform: bind its Stripe customer.
  await q("INSERT INTO billing_accounts (provider, customer_id, workspace_id) VALUES ('stripe', 'cus_referrer', ?)", [referrerWs]);
  const summary = await referrals.referralSummary(referrerWs);
  assert.ok(summary.code, 'a referral code is minted');
  assert.match(summary.link, new RegExp('/signup\\?ref=' + summary.code + '$'));
  assert.equal(summary.credit_cents_each, 3700);

  const EMAIL = 'referred@example.com';
  const res = await pub().post('/signup', { name: 'New Customer', workspace: 'Referred Roofing', email: EMAIL, trade: 'Roofing', area: 'Winchester, KY', tier: 'hosted', ref: summary.code });
  assert.equal(res.statusCode, 303);
  const intent = await one('SELECT * FROM signup_intents WHERE email = ?', [EMAIL]);
  assert.equal(intent.ref_code, summary.code, 'attribution stored on the intent');

  const session = [...sessions.values()].at(-1);
  session.status = 'complete';
  const sub = { id: 'sub_referred_1', customer: session.customer, metadata: session.metadata, status: 'active',
    current_period_start: Math.floor(Date.now() / 1000) - 60, current_period_end: 1850000000,
    latest_invoice: { id: 'in_ref_1', status: 'paid', paid: true },
    items: { data: [{ price: price('price_Hosted'), quantity: 1 }], has_more: false } };
  session.subscription = sub.id;
  subs.set(sub.id, sub);
  const completed = evt('refcompleted1', 'checkout.session.completed', structuredClone(session));
  assert.equal((await deliver(completed)).statusCode, 200);

  const referred = await one('SELECT w.* FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [EMAIL]);
  assert.ok(referred, 'referred workspace provisioned');
  const conversion = await one('SELECT * FROM referral_conversions WHERE referred_workspace_id = ?', [referred.id]);
  assert.ok(conversion, 'conversion row exists');
  assert.equal(conversion.status, 'converted');
  assert.equal(Number(conversion.referrer_workspace_id), referrerWs);
  assert.equal(conversion.credit_cents, 3700);
  assert.ok(conversion.referrer_balance_txn_id && conversion.referred_balance_txn_id, 'both Stripe transaction ids recorded');
  assert.equal(balanceCalls.length, 2, 'exactly two balance transactions');
  assert.deepEqual(balanceCalls.map((c) => c.amount), [-3700, -3700], 'each side credited one free month');
  assert.equal(balanceCalls[0].customer, 'cus_referrer', 'referrer credited on the referrer customer');
  const referredCustomer = await one("SELECT customer_id FROM billing_accounts WHERE provider = 'stripe' AND workspace_id = ?", [referred.id]);
  assert.equal(balanceCalls[1].customer, referredCustomer.customer_id, 'referred credited on its own customer');
  assert.equal(balanceCalls[0].key, 'rh:referral:' + conversion.id + ':referrer');
  assert.equal(balanceCalls[1].key, 'rh:referral:' + conversion.id + ':referred');

  // The panel data reflects the conversion.
  const after = await referrals.referralSummary(referrerWs);
  assert.equal(after.converted_count, 1);
  assert.equal(after.earned_cents, 3700);
  const referredSummary = await referrals.referralSummary(referred.id);
  assert.equal(referredSummary.received?.status, 'converted');

  // Webhook redelivery: no second conversion, no further credits.
  assert.equal((await deliver(completed)).statusCode, 200);
  assert.equal(balanceCalls.length, 2, 'redelivery credits nothing more');
  const rows = await q('SELECT id FROM referral_conversions WHERE referred_workspace_id = ?', [referred.id]);
  assert.equal(rows.length, 1, 'still exactly one conversion row');
});

test('Phase B: a paid signup without a code converts nothing', async () => {
  const EMAIL = 'plain@example.com';
  const res = await pub().post('/signup', { name: 'Plain', workspace: 'Plain Roofing', email: EMAIL, trade: 'Gutters', area: 'Irvine, KY', tier: 'hosted' });
  assert.equal(res.statusCode, 303);
  const session = [...sessions.values()].at(-1);
  session.status = 'complete';
  const sub = { id: 'sub_plain_1', customer: session.customer, metadata: session.metadata, status: 'active',
    current_period_start: Math.floor(Date.now() / 1000) - 60, current_period_end: 1850000000,
    latest_invoice: { id: 'in_plain_1', status: 'paid', paid: true },
    items: { data: [{ price: price('price_Hosted'), quantity: 1 }], has_more: false } };
  session.subscription = sub.id;
  subs.set(sub.id, sub);
  assert.equal((await deliver(evt('plaincompleted1', 'checkout.session.completed', structuredClone(session)))).statusCode, 200);
  const ws = await one('SELECT w.* FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [EMAIL]);
  assert.ok(ws, 'plain signup still provisions normally');
  assert.equal(await one('SELECT id FROM referral_conversions WHERE referred_workspace_id = ?', [ws.id]), null);
  assert.equal(balanceCalls.length, 2, 'no new balance transactions');
});

test('Phase B: self-referral is blocked and unknown codes convert nothing', async () => {
  const code = await referrals.referralCodeFor(referrerWs);
  const settings = { key: process.env.BILLING_STRIPE_SECRET_KEY, live: false };
  const self = await referrals.convertReferralForWorkspace({
    referredWorkspaceId: referrerWs, signupIntent: { id: null, ref_code: code }, settings });
  assert.equal(self.status, 'blocked_self');
  const row = await one('SELECT * FROM referral_conversions WHERE referred_workspace_id = ?', [referrerWs]);
  assert.equal(row.status, 'blocked_self');
  assert.equal(balanceCalls.length, 2, 'self-referral credited nothing');

  const unknown = await referrals.convertReferralForWorkspace({
    referredWorkspaceId: 999999, signupIntent: { id: null, ref_code: 'NOSUCHCODE' }, settings });
  assert.equal(unknown.status, 'unknown_code');
  assert.equal(balanceCalls.length, 2, 'unknown code credited nothing');
});
