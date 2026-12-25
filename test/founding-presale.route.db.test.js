// W6 local rehearsal matrix + W9 Founding pre-sell route & Gate G3 analytics DB suite.
// Runs against private MariaDB test DB with mocked Stripe HTTP and a real ephemeral
// TCP SMTP sink (exercising src/integrations/mail.js end to end — AUTH LOGIN -> DATA).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';
import { signPayload } from '../src/crm/processor/signature.js';

const originalFetch = globalThis.fetch;
const secret = 'whsec_' + 'rehearsalfixture'.repeat(2);
const testKey = ['sk', 'test', 'rehearsalfixture'].join('_');
const BASE_ENV = {
  PAID_SIGNUP: '1',
  HOSTED_PRICE_USD: '37',
  BILLING_STRIPE_ENABLED: '1',
  BILLING_STRIPE_LIVE: '0',
  BILLING_STRIPE_WEBHOOK_SECRET: secret,
  BILLING_STRIPE_SECRET_KEY: testKey,
  BILLING_STRIPE_PRO_PRICE: 'price_Pro',
  BILLING_STRIPE_AGENCY_PRICE: 'price_Agency',
  BILLING_STRIPE_HOSTED_PRICE: 'price_Hosted',
  SIGNUP_ENABLED: '0',
  UI_APP_LIBRARY: '1',
  ROS_FULL_SUITE: '1',
};
Object.assign(process.env, BASE_ENV);
delete process.env.FOUNDING_PRESALE;
delete process.env.SMTP_STARTTLS;

const { config } = await import('../src/config.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { signupStripeSettings } = await import('../src/signup-billing.js');

function startSmtpSink() {
  const messages = [];
  const server = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    let authStage = 0;
    let current = { from: '', to: [], raw: '' };
    sock.write('220 localhost ESMTP Sink\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const endIdx = buf.indexOf('\r\n.\r\n');
          if (endIdx < 0) return;
          current.raw = buf.slice(0, endIdx).replace(/^\.\./gm, '.');
          buf = buf.slice(endIdx + 5);
          inData = false;
          messages.push(current);
          current = { from: '', to: [], raw: '' };
          sock.write('250 2.0.0 queued\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (authStage === 1) { authStage = 2; sock.write('334 UGFzc3dvcmQ6\r\n'); continue; }
        if (authStage === 2) { authStage = 0; sock.write('235 2.7.0 ok\r\n'); continue; }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) sock.write('250-localhost\r\n250 AUTH LOGIN\r\n');
        else if (upper.startsWith('AUTH LOGIN')) { authStage = 1; sock.write('334 VXNlcm5hbWU6\r\n'); }
        else if (upper.startsWith('MAIL FROM:')) { current.from = line.slice(10).trim(); sock.write('250 ok\r\n'); }
        else if (upper.startsWith('RCPT TO:')) { current.to.push(line.slice(8).trim()); sock.write('250 ok\r\n'); }
        else if (upper === 'DATA') { inData = true; sock.write('354 end with dot\r\n'); }
        else if (upper === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); return; }
        else sock.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        messages,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

let app;
let sink;
let calls = [];
let customers = new Map();
let sessions = new Map();
let subs = new Map();
let amounts = { price_Pro: 4900, price_Agency: 14900, price_Hosted: 3700 };
const priceObj = (id) => ({ id, active: true, currency: 'usd', unit_amount: amounts[id], recurring: { interval: 'month', interval_count: 1 } });

async function fakeStripe(url, opts = {}) {
  assert.equal(new URL(url).origin, 'https://api.stripe.com');
  const p = new URL(url).pathname.slice(3);
  const form = opts.body ? Object.fromEntries(new URLSearchParams(opts.body)) : {};
  const key = opts.headers?.['Idempotency-Key'];
  calls.push({ path: p, method: opts.method || 'GET', form, key });
  const respond = (data) => Response.json({ livemode: false, ...data });
  if (p === '/customers') {
    if (!customers.has(key)) customers.set(key, { id: 'cus_' + (customers.size + 1) });
    return respond(customers.get(key));
  }
  if (p.startsWith('/prices/')) return respond(priceObj(p.split('/').pop()));
  if (p === '/checkout/sessions') {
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
  if (p.startsWith('/checkout/sessions/')) {
    const id = p.split('/')[3];
    return respond(sessions.get(id));
  }
  if (p.startsWith('/subscriptions/') && opts.method === 'POST') {
    const target = subs.get(p.split('/')[2]);
    for (const [k, value] of Object.entries(form)) {
      const m = k.match(/^metadata\[(\w+)\]$/);
      if (m) target.metadata[m[1]] = value;
    }
    return respond(target);
  }
  if (p.startsWith('/subscriptions/')) return respond(subs.get(p.split('/')[2]));
  throw new Error('Unexpected Stripe path ' + p);
}

const deliver = (event, sig = null) => {
  const payload = JSON.stringify(event, null, 2);
  return app.inject({
    method: 'POST', url: '/api/stripe/webhook', payload,
    headers: { 'content-type': 'application/json', 'stripe-signature': sig ?? signPayload(payload, secret) },
  });
};
const evt = (id, type, object) => ({ id: 'evt_' + id, created: Math.floor(Date.now() / 1000) - 30, livemode: false, type, data: { object } });
const cookieFor = (uid, wid) => 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

before(async () => {
  sink = await startSmtpSink();
  globalThis.fetch = fakeStripe;
  await ensureTestDb();
  app = await buildApp({ logger: false });
  config.appUrl = 'http://localhost:3000';
  Object.assign(config.smtp, {
    host: '127.0.0.1', port: sink.port, user: 'rehearsal@example.com', pass: 'sink-pass', from: 'rehearsal@example.com',
  });
});

after(async () => {
  globalThis.fetch = originalFetch;
  await app?.close();
  await sink?.close();
  await closePool();
});

beforeEach(async () => {
  await resetTables();
  Object.assign(process.env, BASE_ENV);
  config.foundingPresale = false;
  config.paidSignup = true;
  config.appUrl = 'http://localhost:3000';
  sink.messages.length = 0;
  calls = [];
  customers = new Map();
  sessions = new Map();
  subs = new Map();
  amounts = { price_Pro: 4900, price_Agency: 14900, price_Hosted: 3700 };
});

test('W9 flag-off: /founding-presale redirects anonymous visitors and 404s signed-in users', async () => {
  const anon = createBrowser(app);
  const resAnon = await anon.get('/founding-presale');
  assert.equal(resAnon.statusCode, 302);
  assert.equal(resAnon.headers.location, '/login?next=%2Ffounding-presale');

  const owner = await createWorkspaceWithOwner({ email: 'fp-off@example.com', password: 'owner-password-123', workspaceName: 'Off Co', plan: 'hosted' });
  const signedIn = createBrowser(app, { cookie: cookieFor(owner.userId, owner.workspaceId) });
  assert.equal((await signedIn.get('/founding-presale')).statusCode, 404);
  assert.equal((await signedIn.post('/founding-presale/checkout', { email: 'x@example.com' })).statusCode, 404);
});

test('W9 flag-on: renders HarnessBiz noindex with G3 browser/bot tracking and checkout_start gating', async () => {
  config.foundingPresale = true;
  const b = createBrowser(app);

  const page = await app.inject({
    method: 'GET', url: '/founding-presale?utm_source=rehearsal',
    headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
  });
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow');
  assert.ok(page.body.includes('HarnessBiz'));
  assert.ok(page.body.includes('DRAFT'));
  const offerIdx = page.body.indexOf('id="founding-offer"');
  assert.ok(offerIdx > 0);
  assert.ok(!page.body.slice(0, offerIdx).includes('$'), 'no price before #founding-offer');
  assert.ok(page.body.slice(offerIdx).includes('$37/month'));

  await app.inject({ method: 'GET', url: '/founding-presale', headers: { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' } });

  // Dark billing -> 503 and stripe_ready = 0
  process.env.PAID_SIGNUP = '0';
  const darkRes = await b.post('/founding-presale/checkout', {
    name: 'Dark Buyer', workspace: 'Dark Co', email: 'dark@example.com', trade: 'Roofing', area: 'Lexington, KY', tier: 'hosted',
  });
  assert.equal(darkRes.statusCode, 503);
  assert.equal(calls.length, 0, 'dark checkout must not call Stripe');

  // Armed billing -> 303 to Stripe Checkout and stripe_ready = 1
  process.env.PAID_SIGNUP = '1';
  const armedRes = await b.post('/founding-presale/checkout', {
    name: 'Ready Buyer', workspace: 'Ready Co', email: 'ready@example.com', trade: 'Roofing', area: 'Lexington, KY', tier: 'hosted',
  });
  assert.equal(armedRes.statusCode, 303);
  assert.match(armedRes.headers.location, /^https:\/\/checkout\.stripe\.com\//);

  const events = await q('SELECT event, ua_class, utm_source, stripe_ready FROM presale_events ORDER BY id');
  assert.equal(events.length, 4);
  assert.equal(events[0].event, 'page_view');
  assert.equal(events[0].ua_class, 'browser');
  assert.equal(events[0].utm_source, 'rehearsal');
  assert.equal(events[1].event, 'page_view');
  assert.equal(events[1].ua_class, 'bot');
  assert.equal(events[2].event, 'checkout_start');
  assert.equal(Number(events[2].stripe_ready), 0);
  assert.equal(events[3].event, 'checkout_start');
  assert.equal(Number(events[3].stripe_ready), 1);
});

test('W6 happy path: provisions at 3700c with no rate lock (D2), sends SMTP reset email, and signs in to both shells', async () => {
  const b = createBrowser(app);
  const email = 'buyer-rehearsal@example.com';
  const res = await b.post('/signup', { name: 'Rehearsal Buyer', workspace: 'Rehearsal Roofing', email, trade: 'Roofing', area: 'Richmond, KY', tier: 'hosted' });
  assert.equal(res.statusCode, 303);

  const session = [...sessions.values()].at(-1);
  session.status = 'complete';
  const startSec = Math.floor(Date.now() / 1000) - 60;
  const sub = {
    id: 'sub_rehearsal_ok', customer: session.customer, metadata: session.metadata, status: 'active',
    current_period_start: startSec, current_period_end: startSec + 30 * 86400,
    latest_invoice: { id: 'in_rehearsal_1', status: 'paid', paid: true },
    items: { data: [{ price: priceObj('price_Hosted'), quantity: 1 }], has_more: false },
  };
  session.subscription = sub.id;
  subs.set(sub.id, sub);

  const wh = await deliver(evt('rehearsal_ok_1', 'checkout.session.completed', structuredClone(session)));
  assert.equal(wh.statusCode, 200);

  const user = await one('SELECT id, workspace_id FROM users WHERE email = ?', [email]);
  assert.ok(user, 'owner user created');
  const terms = await one('SELECT rate_cents, first_payment_at, rate_lock_until, founding FROM rental_terms WHERE workspace_id = ?', [user.workspace_id]);
  assert.equal(Number(terms.rate_cents), 3700);
  assert.equal(Number(terms.founding), 0);
  assert.equal(new Date(terms.first_payment_at).getTime(), new Date(terms.rate_lock_until).getTime(), 'D2: RATE_LOCK_MONTHS = 0');

  assert.equal(sink.messages.length, 1, 'SMTP sink received exactly one password-set email');
  const tokenMatch = sink.messages[0].raw.match(/\/reset-password\?token=([A-Za-z0-9._~%-]+)/);
  assert.ok(tokenMatch, 'email contains /reset-password?token=... link');
  const token = decodeURIComponent(tokenMatch[1]);

  const browser = createBrowser(app);
  const resetGet = await browser.get(`/reset-password?token=${encodeURIComponent(token)}`);
  assert.equal(resetGet.statusCode, 200);
  const resetPost = await browser.post('/reset-password', { token, password: 'RehearsalPassword123!' });
  assert.equal(resetPost.statusCode, 200);

  const login = await browser.post('/login', { email, password: 'RehearsalPassword123!' });
  assert.equal(login.statusCode, 302);
  const ros = await browser.get('/library');
  assert.equal(ros.statusCode, 200, 'ROS shell (/library) renders 200');
  const prevAppLib = config.ui.appLibrary;
  config.ui.appLibrary = false;
  try {
    const classic = await browser.get('/overview');
    assert.equal(classic.statusCode, 200, 'Classic shell (/overview) renders 200');
  } finally {
    config.ui.appLibrary = prevAppLib;
  }
});

test('W6 failure matrix F3–F8: bad sig 400, mode mismatch 503, wrong price 409, cap waitlist, cancel & past_due non-destructive', async () => {
  // F3: tampered signature -> 400 (never 503)
  const f3 = await deliver(evt('f3', 'checkout.session.completed', {}), 't=1,v1=deadbeef');
  assert.equal(f3.statusCode, 400);

  // F4: mode mismatch -> signupStripeSettings() null, POST /signup 503, zero Stripe calls
  process.env.BILLING_STRIPE_LIVE = '1';
  assert.equal(signupStripeSettings(), null);
  const b = createBrowser(app);
  const f4 = await b.post('/signup', { name: 'Mismatch', workspace: 'M Co', email: 'f4@example.com', trade: 'Roofing', area: 'Lexington, KY', tier: 'hosted' });
  assert.equal(f4.statusCode, 503);
  assert.equal(calls.length, 0);
  process.env.BILLING_STRIPE_LIVE = '0';

  // F5: wrong price ($36 / 3600c) on webhook -> 409 and zero workspace provisioned
  const f5Start = await b.post('/signup', { name: 'Wrong Price', workspace: 'F5 Co', email: 'f5@example.com', trade: 'Roofing', area: 'Berea, KY', tier: 'hosted' });
  assert.equal(f5Start.statusCode, 303);
  const f5Session = [...sessions.values()].at(-1);
  f5Session.status = 'complete';
  amounts.price_Hosted = 3600;
  const f5Sub = {
    id: 'sub_f5', customer: f5Session.customer, metadata: f5Session.metadata, status: 'active',
    current_period_start: Math.floor(Date.now() / 1000) - 60, current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
    latest_invoice: { id: 'in_f5', status: 'paid', paid: true },
    items: { data: [{ price: priceObj('price_Hosted'), quantity: 1 }], has_more: false },
  };
  f5Session.subscription = f5Sub.id;
  subs.set(f5Sub.id, f5Sub);
  const f5Wh = await deliver(evt('f5_wrong_price', 'checkout.session.completed', structuredClone(f5Session)));
  assert.equal(f5Wh.statusCode, 409);
  assert.equal(await one('SELECT id FROM users WHERE email = ?', ['f5@example.com']), null);
  amounts.price_Hosted = 3700;

  // F6: full territory (3 active seats) -> waitlist 200, zero Stripe calls
  for (let i = 1; i <= 3; i++) {
    const w = await createWorkspaceWithOwner({ email: `cap${i}@example.com`, password: 'owner-password-123', workspaceName: `Cap ${i}`, plan: 'hosted' });
    await q("INSERT INTO territory_ledger (workspace_id, trade, area, trade_norm, area_norm, status) VALUES (?, 'Roofing', 'Danville, KY', 'roofing', 'danville, ky', 'active')", [w.workspaceId]);
  }
  const callsBeforeF6 = calls.length;
  const f6 = await b.post('/signup', { name: 'Waitlisted', workspace: 'Cap 4', email: 'f6@example.com', trade: 'Roofing', area: 'Danville, KY', tier: 'hosted' });
  assert.equal(f6.statusCode, 200);
  assert.match(f6.body, /waitlist/i);
  assert.equal(calls.length, callsBeforeF6, 'F6 must not call Stripe');

  // Provision a workspace for F7 (cancel) & F8 (past_due)
  const f7Start = await b.post('/signup', { name: 'Lifecycle', workspace: 'Life Co', email: 'f78@example.com', trade: 'Roofing', area: 'Georgetown, KY', tier: 'hosted' });
  assert.equal(f7Start.statusCode, 303);
  const s7 = [...sessions.values()].at(-1);
  s7.status = 'complete';
  const sub7 = {
    id: 'sub_f78', customer: s7.customer, metadata: s7.metadata, status: 'active',
    current_period_start: Math.floor(Date.now() / 1000) - 60, current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
    latest_invoice: { id: 'in_f78', status: 'paid', paid: true },
    items: { data: [{ price: priceObj('price_Hosted'), quantity: 1 }], has_more: false },
  };
  s7.subscription = sub7.id;
  subs.set(sub7.id, sub7);
  assert.equal((await deliver(evt('f78_prov', 'checkout.session.completed', structuredClone(s7)))).statusCode, 200);
  const u7 = await one('SELECT id, workspace_id FROM users WHERE email = ?', ['f78@example.com']);

  // F8: past_due -> billing subscription past_due, workspace intact (non-destructive)
  sub7.status = 'past_due';
  assert.equal((await deliver(evt('f8_past_due', 'customer.subscription.updated', structuredClone(sub7)))).statusCode, 200);
  const subRowPastDue = await one('SELECT status FROM billing_subscriptions WHERE workspace_id = ?', [u7.workspace_id]);
  assert.equal(subRowPastDue.status, 'past_due');
  assert.ok(await one('SELECT id FROM workspaces WHERE id = ?', [u7.workspace_id]), 'F8 must not delete workspace');

  // F7: canceled -> plan drops to free, territory seat released, data intact
  sub7.status = 'canceled';
  assert.equal((await deliver(evt('f7_deleted', 'customer.subscription.deleted', structuredClone(sub7)))).statusCode, 200);
  const wsAfter = await one('SELECT plan FROM workspaces WHERE id = ?', [u7.workspace_id]);
  assert.equal(wsAfter.plan, 'free');
  const seatAfter = await one('SELECT status FROM territory_ledger WHERE workspace_id = ?', [u7.workspace_id]);
  assert.equal(seatAfter.status, 'released');
  assert.ok(await one('SELECT id FROM users WHERE id = ?', [u7.id]), 'F7 must never delete owner user');
});
