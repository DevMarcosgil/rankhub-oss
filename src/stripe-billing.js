// Platform billing has its own credentials and signed endpoint. CRM customer payments
// use project credentials and can never change a workspace subscription.
import { randomBytes, createHash } from 'node:crypto';
import { config } from './config.js';
import { chargeProvider, registerChargeProvider, NEEDS_KEY } from './agency/providers.js';
import { one, q, withAdvisoryLock } from './db.js';
import { applyBillingEvent } from './billing.js';
import { PLANS } from './plans.js';
import { API_BASE, API_VERSION, formBody } from './crm/processor/stripe.js';
import { verifySignature } from './crm/processor/signature.js';

export class BillingError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new BillingError(status, message); };
const unavailable = () => fail(502, 'Stripe could not confirm the request. Check Billing before trying again.');
const conflict = () => fail(409, 'The payment does not match this workspace. Contact support.');
const checked = (value, regex) => typeof value === 'string' && regex.test(value);
const validPrice = (p, plan) => p?.currency === 'usd' && p?.unit_amount === PLANS[plan].priceUsd * 100 &&
  p.recurring?.interval === 'month' && p.recurring.interval_count === 1;
const first = async (conn, sql, params) => (await conn.query(sql, params))[0][0];

export function stripeSettings(env = process.env) {
  const key = env.BILLING_STRIPE_SECRET_KEY;
  const secret = env.BILLING_STRIPE_WEBHOOK_SECRET;
  const live = env.BILLING_STRIPE_LIVE === '1';
  const prices = { pro: env.BILLING_STRIPE_PRO_PRICE, agency: env.BILLING_STRIPE_AGENCY_PRICE };
  // Paid public signup (Dec 19, 2026): the rental price ids join the map when configured, so
  // receiveEvent can resolve a rental subscription's plan on renewals/cancels. They are not
  // required here -- the signup lane has its own fail-closed settings (signupStripeSettings).
  for (const tier of ['selfhosted', 'hosted']) {
    const id = env['BILLING_STRIPE_' + tier.toUpperCase() + '_PRICE'];
    if (id) {
      if (!checked(id, /^price_[A-Za-z0-9]+$/) || Object.values(prices).includes(id)) return null;
      prices[tier] = id;
    }
  }
  if (env.BILLING_STRIPE_ENABLED !== '1' || !checked(key, /^(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{8,}$/) ||
      live !== key.includes('_live_') || (!live && config.isProd()) ||
      !checked(secret, /^whsec_[A-Za-z0-9]{12,}$/) ||
      !Object.values(prices).every(id => checked(id, /^price_[A-Za-z0-9]+$/)) || prices.pro === prices.agency) return null;
  let origin;
  try { origin = new URL(config.appUrl); } catch { return null; }
  if (origin.username || origin.password || origin.origin !== config.appUrl ||
      (origin.protocol !== 'https:' && (live || origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname)))) return null;
  return { key, secret, live, prices, returnUrl: origin.origin + '/billing' };
}

async function request(settings, path, params, idempotencyKey) {
  const headers = { Authorization: 'Bearer ' + settings.key, 'Stripe-Version': API_VERSION };
  if (params) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    headers['Idempotency-Key'] = idempotencyKey;
  }
  try {
    const res = await fetch(API_BASE + path, {
      method: params ? 'POST' : 'GET', headers, redirect: 'error',
      body: params ? formBody(params) : undefined, signal: AbortSignal.timeout(8500),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && (data.livemode === undefined || data.livemode === settings.live)) return data;
    }
  } catch { /* Never include Stripe responses, headers or network exceptions in the UI or logs. */ }
  unavailable();
}

function hostedUrl(value, host) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://' + host && !url.username && !url.password) return url.href;
  } catch { /* fail closed */ }
  unavailable();
}

// Keep provider I/O outside SQL transactions. Serialize per workspace, including
// webhook reads, using the same connection throughout so a burst cannot starve the pool.
async function serialized(workspaceId, fn) {
  const result = await withAdvisoryLock('billing-stripe:' + workspaceId, fn, { waitSeconds: 3 });
  if (!result.acquired) fail(503, 'Another payment update is in progress. Retry shortly.');
  return result.value;
}

async function customerFor(conn, auth, settings) {
  const workspaceId = auth.workspace.id;
  const account = await first(conn, "SELECT customer_id FROM billing_accounts WHERE provider='stripe' AND workspace_id=?", [workspaceId]);
  if (account) return account.customer_id;
  const customer = await request(settings, '/customers', { email: auth.user.email, metadata: { workspace_id: workspaceId } },
    'rh:customer:' + workspaceId);
  if (!checked(customer.id, /^cus_[A-Za-z0-9]+$/)) unavailable();
  await conn.query("INSERT INTO billing_accounts(provider, workspace_id, customer_id) VALUES ('stripe',?,?)", [workspaceId, customer.id]);
  return customer.id;
}

export async function portal(auth, settings) {
  const customer = await one("SELECT customer_id FROM billing_accounts WHERE provider='stripe' AND workspace_id=?", [auth.workspace.id]);
  if (!customer) fail(409, 'This workspace has no Stripe account yet.');
  const session = await request(settings, '/billing_portal/sessions', {
    customer: customer.customer_id, return_url: settings.returnUrl,
  }, 'rh:portal:' + randomBytes(16).toString('hex'));
  return hostedUrl(session.url, 'billing.stripe.com');
}

export async function checkout(auth, plan, settings) {
  if (!['pro','agency'].includes(plan)) fail(400, 'Choose Pro or Agency.');
  const workspaceId = auth.workspace.id;
  return serialized(workspaceId, async conn => {
    const ws = await first(conn, 'SELECT plan, parent_workspace_id, delete_requested_at FROM workspaces WHERE id=?', [workspaceId]);
    if (!ws || ws.plan === 'internal' || ws.parent_workspace_id || ws.delete_requested_at) fail(403, 'This workspace cannot start a subscription.');
    if (ws.plan !== 'free' || await first(conn, "SELECT provider FROM billing_subscriptions WHERE workspace_id=? AND status IN ('active','past_due') LIMIT 1", [workspaceId])) {
      fail(409, 'Manage your existing subscription from Billing.');
    }
    const customer = await customerFor(conn, auth, settings);
    let attempt = await first(conn, "SELECT * FROM billing_checkout_sessions WHERE workspace_id=? AND purpose='subscription' AND state IN ('opening','open') LIMIT 1", [workspaceId]);
    if (attempt?.session_id) {
      const existing = await request(settings, '/checkout/sessions/' + encodeURIComponent(attempt.session_id));
      if (existing.customer !== customer || existing.id !== attempt.session_id) conflict();
      if (existing.status === 'complete') fail(409, 'Payment is being verified. Check Billing again shortly.');
      if (existing.status === 'open' && attempt.plan === plan) return hostedUrl(existing.url, 'checkout.stripe.com');
      if (existing.status !== 'expired') fail(409, 'Finish or close the open checkout before choosing another plan.');
      await conn.query("UPDATE billing_checkout_sessions SET state='expired' WHERE workspace_id=? AND nonce=?", [workspaceId, attempt.nonce]);
      attempt = null;
    }
    if (attempt && (attempt.plan !== plan || attempt.price_id !== settings.prices[plan] || Date.now() - attempt.created_at.getTime() > 23 * 3600000)) {
      fail(409, 'An earlier payment request needs review. Contact support before opening a new checkout.');
    }
    const price = await request(settings, '/prices/' + settings.prices[plan]);
    if (price.id !== settings.prices[plan] || !price.active || !validPrice(price, plan)) fail(503, 'The configured price needs review.');
    const nonce = attempt?.nonce || randomBytes(16).toString('hex');
    if (!attempt) {
      await conn.query("INSERT INTO billing_checkout_sessions(workspace_id,nonce,purpose,plan,price_id) VALUES (?,?,'subscription',?,?)", [workspaceId, nonce, plan, price.id]);
    }
    const metadata = { purpose: 'workspace_plan', workspace_id: workspaceId, nonce };
    const session = await request(settings, '/checkout/sessions', {
      mode: 'subscription', customer, client_reference_id: workspaceId,
      payment_method_types: ['card'], line_items: [{ price: price.id, quantity: 1 }],
      metadata, subscription_data: { metadata },
      success_url: settings.returnUrl + '?checkout=returned', cancel_url: settings.returnUrl,
    }, 'rh:checkout:' + nonce);
    if (!checked(session.id, /^cs_[A-Za-z0-9_]+$/) || session.customer !== customer || session.status !== 'open') unavailable();
    await conn.query("UPDATE billing_checkout_sessions SET state='open',session_id=? WHERE workspace_id=? AND nonce=?", [session.id,workspaceId,nonce]);
    return hostedUrl(session.url, 'checkout.stripe.com');
  });
}

export async function expireCheckout(auth, settings) {
  const workspaceId = auth.workspace.id;
  return serialized(workspaceId, async conn => {
    const open = await first(conn, "SELECT * FROM billing_checkout_sessions WHERE workspace_id=? AND purpose='subscription' AND state='open'", [workspaceId]);
    if (!open) fail(409, 'There is no open checkout.');
    const path = '/checkout/sessions/' + encodeURIComponent(open.session_id);
    let session = await request(settings, path);
    if (session.status === 'open') session = await request(settings, path + '/expire', {}, 'rh:expire:' + open.nonce);
    if (session.status !== 'expired' || session.id !== open.session_id) fail(409, 'Checkout has completed. Wait for confirmation.');
    await conn.query("UPDATE billing_checkout_sessions SET state='expired' WHERE workspace_id=? AND nonce=?", [workspaceId, open.nonce]);
    return '/billing';
  });
}

const subscriptionTypes = new Set(['customer.subscription.created','customer.subscription.updated','customer.subscription.deleted',
  'customer.subscription.paused','customer.subscription.resumed','invoice.paid','invoice.payment_succeeded','invoice.payment_failed',
  'invoice.payment_action_required','checkout.session.completed','checkout.session.async_payment_succeeded']);

export function signedEvent(raw, signature, settings) {
  try {
    if (!Buffer.isBuffer(raw)) throw new Error();
    verifySignature(raw, signature, settings.secret);
    const e = JSON.parse(raw.toString('utf8'));
    if (!checked(e.id, /^evt_[A-Za-z0-9_]{1,180}$/) || e.livemode !== settings.live || e.account ||
        !Number.isSafeInteger(e.created) || e.created <= 0 || !e.data?.object || typeof e.type !== 'string') throw new Error();
    return e;
  } catch { fail(400, 'Invalid Stripe event.'); }
}

export async function receiveEvent(e, settings) {
  if (!subscriptionTypes.has(e.type)) return;
  const obj = e.data.object;
  if (e.type.startsWith('checkout.session.') && obj.metadata?.purpose === 'agency_usage') return settleUsage(obj);
  // Paid public signup (Dec 19, 2026): rental_signup events are claimed by the handler
  // src/signup-billing.js registers at import. It returns false once the workspace is
  // provisioned and bound, and the standard reconciliation below then owns the lifecycle.
  if (signupEventHandler && await signupEventHandler(e, settings)) return;
  const customer = obj.customer;
  const subId = e.type.startsWith('customer.subscription.') ? obj.id : obj.subscription ?? obj.parent?.subscription_details?.subscription;
  if (!checked(customer, /^cus_[A-Za-z0-9]+$/) || !checked(subId, /^sub_[A-Za-z0-9_]+$/)) return;
  const account = await one(`SELECT a.workspace_id FROM billing_accounts a JOIN workspaces w ON w.id=a.workspace_id
    WHERE a.provider='stripe' AND a.customer_id=? AND w.plan<>'internal' AND w.parent_workspace_id IS NULL`, [customer]);
  if (!account) return; // no email-based provisioning or matching
  const workspaceId = account.workspace_id;
  const hash = createHash('sha256').update(JSON.stringify(e)).digest('hex');
  return serialized(workspaceId, async conn => {
    const prior = await first(conn, "SELECT payload_hash FROM billing_events WHERE provider='stripe' AND event_id=? AND workspace_id=?", [e.id,workspaceId]);
    if (prior) {
      if (hash !== prior.payload_hash) conflict();
      return;
    }
    // Webhooks can be delivered out of order or with identical second timestamps.
    // Fetch the current subscription under the workspace lock, never trust an old snapshot.
    const sub = await request(settings, '/subscriptions/' + subId + '?expand[]=latest_invoice');
    if (sub.customer !== customer || sub.id !== subId) conflict();
    if (!['workspace_plan', 'rental_signup'].includes(sub.metadata?.purpose)) return; // rental_signup: a paid-signup subscription (src/signup-billing.js) -- the nonce-bound attempt row below still verifies it
    if (sub.metadata.workspace_id !== String(workspaceId) || !checked(sub.metadata.nonce, /^[a-f0-9]{32}$/)) conflict();
    const attempt = await first(conn, "SELECT * FROM billing_checkout_sessions WHERE workspace_id=? AND nonce=? AND purpose='subscription'", [workspaceId, sub.metadata.nonce]);
    if (!attempt || attempt.state === 'expired' || (attempt.subscription_id && attempt.subscription_id !== subId)) conflict();
    if (!attempt.subscription_id) {
      if (['incomplete','incomplete_expired'].includes(sub.status)) return;
      if (!attempt.session_id) unavailable();
      const session = await request(settings, '/checkout/sessions/' + encodeURIComponent(attempt.session_id));
      if (session.status !== 'complete' || session.customer !== customer || session.subscription !== sub.id) unavailable();
    }
    const item = sub.items?.data?.[0];
    const plan = Object.keys(settings.prices).find(k => settings.prices[k] === item?.price?.id);
    const canceled = ['canceled','incomplete_expired'].includes(sub.status);
    if (!canceled && (!plan || sub.items.data.length !== 1 || sub.items.has_more || item.quantity !== 1 || !validPrice(item.price, plan))) conflict();
    let action;
    if (canceled) action = 'cancel';
    else if (['past_due','unpaid','paused'].includes(sub.status) || sub.pause_collection) action = 'payment_failed';
    else if (sub.status === 'active' && sub.latest_invoice?.status === 'paid') action = 'purchase';
    else if (['invoice.payment_failed','invoice.payment_action_required'].includes(e.type) && sub.latest_invoice?.id === obj.id) action = 'payment_failed';
    else return; // pending, trial or incomplete payment cannot grant access
    await applyBillingEvent({
      eventId: e.id, customerId: customer, subscriptionId: subId, action, plan,
      occurredAt: new Date(e.created * 1000), currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000) : null,
    }, { stripe: { workspaceId, hash, nonce: attempt.nonce, conn } });
  });
}

// Agency usage requires two decisions. The agency requests a recorded line, then
// its client's owner approves the exact amount at a separate hosted checkout.
// A subscription card is never reused to authorize an agency payment.
function destinations() {
  try {
    const map = JSON.parse(process.env.BILLING_STRIPE_CONNECT_ACCOUNTS || '{}');
    if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
    return Object.fromEntries(Object.entries(map).filter(([id, acct]) =>
      /^[1-9]\d*$/.test(id) && checked(acct, /^acct_[A-Za-z0-9]{1,95}$/)));
  } catch { return {}; }
}

export function configureRebilling() {
  if (!stripeSettings() || !Object.keys(destinations()).length || chargeProvider()) return;
  registerChargeProvider({
    name: 'stripe-approval',
    enabledFor: id => !!stripeSettings() && !!destinations()[id],
    async charge({ agencyWorkspaceId, subWorkspaceId, amountCents, ref }) {
      const destination = destinations()[agencyWorkspaceId];
      if (!stripeSettings() || !destination) return NEEDS_KEY;
      if (!checked(ref, /^rebill:[1-9]\d*$/)) return { ok: false, error: 'Only recorded usage lines can be requested.' };
      if (!Number.isSafeInteger(amountCents) || amountCents < 50 || amountCents > 99999999) return { ok: false, error: 'Amount outside Stripe limits.' };
      const changed = await q(`UPDATE rebill_ledger l JOIN workspaces c ON c.id=l.sub_workspace_id AND c.parent_workspace_id=l.workspace_id
        JOIN workspaces a ON a.id=l.workspace_id SET l.status='requested',l.provider_ref=?
        WHERE l.workspace_id=? AND l.sub_workspace_id=? AND l.id=? AND l.charge_cents=? AND l.status='recorded'
        AND a.is_agency=1 AND a.plan IN ('agency','internal')`,
        [destination,agencyWorkspaceId,subWorkspaceId,ref.slice(7),amountCents]);
      return changed.affectedRows ? { requested: true } : { ok: false, error: 'Line unavailable.' };
    },
  });
}

// Paid public signup (Dec 19, 2026): src/signup-billing.js registers its webhook handler
// here at import (a registry, not an import, so the two billing modules never cycle).
let signupEventHandler = null;
export function registerSignupEventHandler(fn) { signupEventHandler = fn; }
// The signed Stripe API caller, shared with src/signup-billing.js.
export { request as stripeApiRequest };

const usageLines = `SELECT l.id,l.workspace_id,l.sub_workspace_id,l.period,l.category,l.units,l.charge_cents,l.provider_ref,l.source_ref,l.note,a.name
  FROM rebill_ledger l JOIN workspaces c ON c.id=l.sub_workspace_id AND c.parent_workspace_id=l.workspace_id
  JOIN workspaces a ON a.id=l.workspace_id AND a.is_agency=1 AND a.plan IN ('agency','internal')
  WHERE l.sub_workspace_id=? AND l.status='requested'`;
// Never show an agency's arbitrary notes, provider IDs, costs or margins.
// Only reconstruct the fixed, machine-generated overage formula after cross-checking it.
function customerLine(row) {
  const {id, name, period, category, units, charge_cents: amount} = row;
  if (!Number.isSafeInteger(amount) || amount < 50 || amount > 99999999) return null;
  const digits = String(amount).padStart(3,'0');
  const line = {id, name, period, category, units, charge_cents:amount, dollars:digits.slice(0,-2)+'.'+digits.slice(-2)};
  if (!row.source_ref.startsWith('overage:')) return line;
  const label = {sms:'SMS segments',voice:'Voice minutes',ai:'Successful AI calls'}[category];
  if (!label || row.source_ref !== ['overage',row.sub_workspace_id,period,category].join(':')) return null;
  const parts = /^(\d{1,12}) measured, (\d{1,9}) included, (\d{1,12}) extra at (\d{1,9}) cents each$/.exec(row.note);
  if (!parts) return null;
  const [measured,included,extra,price] = parts.slice(1).map(BigInt);
  if (measured-included !== extra || extra*price !== BigInt(amount) || Number(units) !== Number(extra)) return null;
  line.formula = label+' · '+measured+' measured, '+included+' included, '+extra+' extra at '+price+' cents each';
  return line;
}

export async function usageRequests(workspaceId) {
  return (await q(usageLines + ' ORDER BY l.period,l.id LIMIT 500', [workspaceId]))
    .filter(row => row.provider_ref && row.provider_ref === destinations()[row.workspace_id])
    .map(row => customerLine(row) || {id:row.id, name:row.name, period:row.period, disputed:true});
}

function matchUsage(session, row, nonce, sessionId) {
  const m = session?.metadata;
  if (!session || (sessionId && session.id !== sessionId) || session.mode !== 'payment' ||
      session.currency !== 'usd' || session.amount_total !== row.charge_cents || m?.nonce !== nonce ||
      m.purpose !== 'agency_usage' || m.agency_id !== String(row.workspace_id) ||
      m.workspace_id !== String(row.sub_workspace_id) || m.line_id !== String(row.id)) conflict();
}

export async function usageCheckout(auth, line, settings) {
  const workspaceId = auth.workspace.id;
  if (!checked(String(line), /^[1-9]\d{0,17}$/)) fail(400, 'Choose a usage line.');
  return serialized(workspaceId, async conn => {
    const row = await first(conn, usageLines + ' AND l.id=?', [workspaceId,String(line)]);
    if (!row || !row.provider_ref || row.provider_ref !== destinations()[row.workspace_id]) fail(404, 'Usage request unavailable.');
    if (!customerLine(row)) conflict();
    const purpose = 'rebill:' + row.id;
    let attempt = await first(conn, "SELECT * FROM billing_checkout_sessions WHERE workspace_id=? AND purpose=? AND state IN ('opening','open')", [workspaceId,purpose]);
    if (attempt?.session_id) {
      const session = await request(settings, '/checkout/sessions/' + encodeURIComponent(attempt.session_id));
      matchUsage(session, row, attempt.nonce, attempt.session_id);
      if (session.status === 'open') return hostedUrl(session.url, 'checkout.stripe.com');
      if (session.status !== 'expired') fail(409, 'Payment is being verified.');
      await conn.query("UPDATE billing_checkout_sessions SET state='expired' WHERE workspace_id=? AND nonce=?", [workspaceId,attempt.nonce]);
      attempt = null;
    }
    if (attempt && Date.now() - attempt.created_at.getTime() > 23 * 3600000) conflict();
    const nonce = attempt?.nonce || randomBytes(16).toString('hex');
    if (!attempt) await conn.query('INSERT INTO billing_checkout_sessions(workspace_id,nonce,purpose) VALUES (?,?,?)', [workspaceId,nonce,purpose]);
    const metadata = { purpose: 'agency_usage', line_id: row.id, agency_id: row.workspace_id, workspace_id: workspaceId, nonce };
    const session = await request(settings, '/checkout/sessions', {
      mode: 'payment', payment_method_types: ['card'], customer_email: auth.user.email, metadata,
      payment_intent_data: { transfer_data: { destination: row.provider_ref }, metadata },
      line_items: [{ price_data: { currency: 'usd', unit_amount: row.charge_cents,
        product_data: { name: row.name + ' · ' + row.category + ' usage · ' + row.period } }, quantity: 1 }],
      success_url: settings.returnUrl, cancel_url: settings.returnUrl,
    }, 'rh:usage:' + nonce);
    if (!checked(session.id, /^cs_[A-Za-z0-9_]+$/) || session.status !== 'open') unavailable();
    matchUsage(session, row, nonce);
    await conn.query("UPDATE billing_checkout_sessions SET state='open',session_id=? WHERE workspace_id=? AND nonce=? AND purpose=? AND state='opening'", [session.id,workspaceId,nonce,purpose]);
    const saved = await first(conn, "SELECT session_id FROM billing_checkout_sessions WHERE workspace_id=? AND nonce=? AND purpose=? AND state='open'", [workspaceId,nonce,purpose]);
    if (saved?.session_id !== session.id) conflict();
    return hostedUrl(session.url, 'checkout.stripe.com');
  });
}

async function settleUsage(session) {
  const m = session.metadata;
  if (session.payment_status !== 'paid') return;
  if (session.mode !== 'payment' || session.status !== 'complete' || session.currency !== 'usd' ||
    !checked(session.payment_intent, /^pi_[A-Za-z0-9]{1,110}$/) || !checked(m.nonce, /^[a-f0-9]{32}$/) ||
    ![m.agency_id,m.workspace_id,m.line_id].every(v => checked(v, /^[1-9]\d{0,17}$/))) conflict();
  return serialized(m.workspace_id, async conn => {
    // The signed checkout id matches an intent created by this server. Updating
    // both rows together makes repeated webhook deliveries harmless.
    await conn.query(`UPDATE billing_checkout_sessions s JOIN rebill_ledger l ON s.workspace_id=l.sub_workspace_id
      SET l.status='charged',l.provider_ref=?,s.state='complete'
      WHERE s.workspace_id=? AND s.nonce=? AND s.session_id=? AND s.purpose=? AND s.state='open'
      AND l.workspace_id=? AND l.id=? AND l.status='requested' AND l.charge_cents=?`,
      [session.payment_intent,m.workspace_id,m.nonce,session.id,'rebill:' + m.line_id,m.agency_id,m.line_id,session.amount_total]);
    const stored = await first(conn, `SELECT l.id FROM rebill_ledger l JOIN billing_checkout_sessions s
      ON s.workspace_id=l.sub_workspace_id AND s.purpose=? AND s.session_id=? AND s.nonce=? AND s.state='complete'
      WHERE l.workspace_id=? AND l.sub_workspace_id=? AND l.id=? AND l.status='charged' AND l.provider_ref=? AND l.charge_cents=?`,
      ['rebill:' + m.line_id,session.id,m.nonce,m.agency_id,m.workspace_id,m.line_id,session.payment_intent,session.amount_total]);
    if (!stored) conflict();
  });
}
