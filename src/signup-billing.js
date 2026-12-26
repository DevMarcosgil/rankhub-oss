// Paid public signup (owner order, Dec 19, 2026: "open to sign up if they pay stripe";
// model updated Dec 22, 2026 for the open-source pivot). The public can create a
// HOSTED RankHub workspace ONLY by paying first:
//
//   POST /signup (hosted tier + trade + area) -> Stripe Checkout (subscription, monthly)
//   -> Stripe webhook (signed, /api/stripe/webhook) is the ONLY provisioning trigger
//   -> workspace + owner are created from the signup intent, the territory ledger row is
//      written, and the hosted terms are recorded.
//
// Self-hosting is FREE and open source (AGPL-3.0, src/plans.js) -- it never enters this
// flow; there is nothing to charge for it. A voluntary monthly donation is asked of
// self-hosters elsewhere, never charged here.
//
// The browser success page (/signup/complete) provisions NOTHING. A failed or abandoned
// checkout leaves only the intent row -- no user, no workspace, no activation.
//
// Current terms implemented here (Dec 22, 2026, superseding the Dec 16 rental terms --
// $300/$500 rents, the Founding 20 cohort, the 24-month rent lock and Founding standing
// are all DEAD and must not be reintroduced):
//   - price: hosted $37/mo (src/plans.js), monthly by Stripe, first month collected
//     BEFORE provisioning. No rate lock: billing continues month-to-month at the
//     then-current public price after the first month;
//   - refund: full first-month refund if requested within 30 days of the FIRST-REVIEW
//     SESSION. The clock starts when the session is recorded (recordFirstReviewSession,
//     owner action on /billing) -- never at payment, never faked;
//   - exclusivity (hosted only): max 3 businesses per trade per area (territory_ledger).
//     Matching is on the DECLARED area string, normalised -- the geographic definition
//     of "area" is still the owner's open call, so this is the interim rule, not a
//     geofence. A full cell stops the signup BEFORE any charge and captures a waitlist
//     intent instead. Self-hosting is never capped;
//   - cancel / past_due: the workspace is SUSPENDED, never deleted -- the standard billing
//     reconciliation (src/stripe-billing.js receiveEvent -> applyBillingEvent) drops it to
//     the free plan and locks the paid apps; every row of data stays. Reactivation through
//     Stripe billing restores the paid plan. This module additionally releases the
//     territory seat when a hosted subscription is canceled.
//
// Keys: everything is dark unless PAID_SIGNUP=1 AND the platform Stripe env is complete
// (signupStripeSettings). The webhook shares the platform endpoint and signing secret with
// src/stripe-billing.js; this module registers its event handler there at import.
import { randomBytes, createHash } from 'node:crypto';
import { config } from './config.js';
import { getPool, one, q, withAdvisoryLock } from './db.js';
import { PLANS, RENTAL_TIERS } from './plans.js';
import { applyBillingEvent } from './billing.js';
import { createWorkspaceWithOwner, findUserByEmail, randomPassword } from './auth.js';
import { emailAccountToken } from './accounts.js';
import { validEmail } from './accounts.js';
import { BillingError, registerSignupEventHandler, stripeApiRequest } from './stripe-billing.js';
import { convertReferralForWorkspace, sanitiseRefCode } from './referrals.js';

export const TERRITORY_CAP = 3; // hosted term: max 3 hosted businesses per trade per area
export const REFUND_WINDOW_DAYS = 30; // hosted term: first-month refund within 30 days of the first-review session
export const RATE_LOCK_MONTHS = 0; // Dec 22, 2026: no rate lock under the open-source model (kept as a named constant because rental_terms.rate_lock_until is still written; 0 = lock ends at first payment)

const fail = (status, message) => { throw new BillingError(status, message); };
const conflict = () => fail(409, 'The payment does not match this signup. Contact support.');
const checked = (value, regex) => typeof value === 'string' && regex.test(value);
const clean = (value) => String(value || '').trim().slice(0, 191);

// Interim territory matching (see header): the declared string, normalised. Two signups that
// declare the same trade + area in different cases/spacing land in the same cell; different
// spellings of the same place do NOT merge until the owner sets the "area" definition.
export function normalisePlace(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function validRentalPrice(price, tier) {
  return price?.currency === 'usd' && price?.unit_amount === PLANS[tier].priceUsd * 100 &&
    price?.recurring?.interval === 'month' && price.recurring.interval_count === 1;
}

// Same fail-closed shape as stripeSettings(): test keys are refused in production, the key's
// mode must match BILLING_STRIPE_LIVE, and the hosted price id must be configured (the
// $37/mo price; self-hosting is free and has no Stripe price). Returns null (feature
// dark) on any problem -- never a half-configured checkout.
export function signupStripeSettings(env = process.env) {
  if (env.PAID_SIGNUP !== '1') return null;
  const key = env.BILLING_STRIPE_SECRET_KEY;
  const secret = env.BILLING_STRIPE_WEBHOOK_SECRET;
  const live = env.BILLING_STRIPE_LIVE === '1';
  const prices = { hosted: env.BILLING_STRIPE_HOSTED_PRICE };
  if (!checked(key, /^(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{8,}$/) ||
      live !== key.includes('_live_') || (!live && config.isProd()) ||
      !checked(secret, /^whsec_[A-Za-z0-9]{12,}$/) ||
      !Object.values(prices).every((id) => checked(id, /^price_[A-Za-z0-9]+$/))) return null;
  let origin;
  try { origin = new URL(config.appUrl); } catch { return null; }
  if (origin.username || origin.password || origin.origin !== config.appUrl ||
      (origin.protocol !== 'https:' && (live || origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname)))) return null;
  return { key, secret, live, prices, signupUrl: origin.origin + '/signup', completeUrl: origin.origin + '/signup/complete' };
}

async function locked(name, fn) {
  const result = await withAdvisoryLock(name, fn, { waitSeconds: 10 });
  if (!result.acquired) fail(503, 'Another signup update is in progress. Retry shortly.');
  return result.value;
}

// Seats taken in a cell: live ledger rows plus signups already in flight (checkout open or
// paid-but-not-yet-provisioned), so parallel checkouts cannot all pass for the last seat.
// The provisioning path re-checks the ledger alone, under the cell lock, before creating
// anything -- if the cell filled after payment, the intent is flagged for a refund instead
// of provisioning (territory_full_after_payment).
export async function territorySeatsTaken(tradeNorm, areaNorm) {
  const ledger = await one("SELECT COUNT(*) AS n FROM territory_ledger WHERE trade_norm = ? AND area_norm = ? AND status = 'active'", [tradeNorm, areaNorm]);
  const inFlight = await one("SELECT COUNT(*) AS n FROM signup_intents WHERE trade_norm = ? AND area_norm = ? AND state IN ('checkout_open','paid_pending')", [tradeNorm, areaNorm]);
  return Number(ledger?.n || 0) + Number(inFlight?.n || 0);
}

export async function createSignupCheckout(input, settings) {
  const email = String(input.email || '').trim().toLowerCase();
  if (!validEmail(email)) fail(400, 'Use a valid email.');
  const tier = String(input.tier || '');
  if (!RENTAL_TIERS.includes(tier)) fail(400, 'Paid signup is Hosted ($37/mo) -- self-hosting is free and needs no signup.');
  const trade = clean(input.trade);
  const area = clean(input.area);
  if (!trade || !area) fail(400, 'Tell us your trade and your area -- your territory is recorded from day one.');
  const name = clean(input.name) || null;
  const workspaceName = clean(input.workspace) || null;
  if (await findUserByEmail(email)) fail(409, 'An account with that email already exists. Sign in instead.');
  // A fresh attempt supersedes this email's unfinished ones (never a provisioned intent).
  await q("UPDATE signup_intents SET state = 'expired' WHERE email = ? AND state IN ('started','checkout_open','paid_pending','payment_failed')", [email]);
  const tradeNorm = normalisePlace(trade);
  const areaNorm = normalisePlace(area);
  const nonce = randomBytes(16).toString('hex');
  // Referral attribution (Phase B, migration 943): the code presented with the
  // signup (?ref=CODE on /signup), stored verbatim-sanitised on the intent.
  // Attribution is data only — it changes nothing about price or terms, and
  // the conversion itself is flag-gated at provisioning (src/referrals.js).
  const refCode = sanitiseRefCode(input.ref);
  const inserted = await q('INSERT INTO signup_intents (email, name, workspace_name, tier, trade, area, trade_norm, area_norm, nonce, state, ref_code) VALUES (?,?,?,?,?,?,?,?,?,\'started\',?)',
    [email, name, workspaceName, tier, trade, area, tradeNorm, areaNorm, nonce, refCode]);
  const intentId = inserted.insertId;
  // Territory gate runs BEFORE any Stripe object exists: a full cell is a waitlist
  // capture, never a charge.
  if (await territorySeatsTaken(tradeNorm, areaNorm) >= TERRITORY_CAP) {
    await q("UPDATE signup_intents SET state = 'waitlist' WHERE id = ?", [intentId]);
    return { waitlist: true, intentId };
  }
  const customer = await stripeApiRequest(settings, '/customers',
    { email, ...(name ? { name } : {}), metadata: { purpose: 'rental_signup', signup_intent_id: String(intentId) } },
    'rh:signup-customer:' + intentId);
  if (!checked(customer.id, /^cus_[A-Za-z0-9]+$/)) fail(502, 'Stripe could not confirm the request. Try again.');
  await q('UPDATE signup_intents SET stripe_customer_id = ? WHERE id = ?', [customer.id, intentId]);
  const price = await stripeApiRequest(settings, '/prices/' + settings.prices[tier]);
  if (price.id !== settings.prices[tier] || !price.active || !validRentalPrice(price, tier)) fail(503, 'The configured price needs review.');
  const metadata = { purpose: 'rental_signup', signup_intent_id: String(intentId), nonce };
  const session = await stripeApiRequest(settings, '/checkout/sessions', {
    mode: 'subscription', customer: customer.id, payment_method_types: ['card'],
    line_items: [{ price: price.id, quantity: 1 }],
    metadata, subscription_data: { metadata: { ...metadata, tier } },
    success_url: settings.completeUrl, cancel_url: settings.signupUrl + '?checkout=canceled',
  }, 'rh:signup-checkout:' + nonce);
  if (!checked(session.id, /^cs_[A-Za-z0-9_]+$/) || session.customer !== customer.id || session.status !== 'open') fail(502, 'Stripe could not confirm the request. Try again.');
  let url;
  try {
    const parsed = new URL(session.url);
    if (parsed.origin !== 'https://checkout.stripe.com' || parsed.username || parsed.password) throw new Error();
    url = parsed.href;
  } catch { fail(502, 'Stripe could not confirm the request. Try again.'); }
  await q("UPDATE signup_intents SET state = 'checkout_open', stripe_session_id = ? WHERE id = ?", [session.id, intentId]);
  return { url, intentId };
}

async function releaseTerritory(workspaceId) {
  if (!workspaceId) return;
  await q("UPDATE territory_ledger SET status = 'released', released_at = NOW() WHERE workspace_id = ? AND status = 'active'", [workspaceId]);
}

// Provisioning: the one place a paid signup becomes a workspace. Runs only from the signed
// webhook, under the per-intent and per-cell locks, and is idempotent -- a second delivery
// (or a second event type for the same payment) finds the intent already provisioned and
// changes nothing.
async function provisionFromSubscription(intent, sub, event, settings) {
  return locked('territory:' + intent.trade_norm + ':' + intent.area_norm, () =>
    locked('paid-signup:' + intent.id, async () => {
      const fresh = await one('SELECT * FROM signup_intents WHERE id = ?', [intent.id]);
      if (!fresh || fresh.state === 'provisioned' || fresh.workspace_id) return;
      const tier = fresh.tier;
      const item = sub.items?.data?.[0];
      if (!item || sub.items.data.length !== 1 || sub.items.has_more || item.quantity !== 1 ||
          item.price?.id !== settings.prices[tier] || !validRentalPrice(item.price, tier)) conflict();
      const taken = await one("SELECT COUNT(*) AS n FROM territory_ledger WHERE trade_norm = ? AND area_norm = ? AND status = 'active'", [fresh.trade_norm, fresh.area_norm]);
      if (Number(taken?.n || 0) >= TERRITORY_CAP) {
        // The cell filled between payment and provisioning. Do NOT provision and do NOT
        // keep the money silently: flag the intent and queue an operator notice -- the
        // refund itself is executed in Stripe by the operator (money action, owner lane).
        await q("UPDATE signup_intents SET state = 'territory_full_after_payment', stripe_subscription_id = ? WHERE id = ?", [sub.id, fresh.id]);
        await q("INSERT INTO jobs (workspace_id, type, payload, run_after) VALUES (1, 'billing_notice', ?, NOW())",
          [JSON.stringify({ kind: 'territory_refund', signupIntentId: fresh.id, email: fresh.email, subscriptionId: sub.id })]);
        return;
      }
      // Random password: the owner sets their own from the emailed account token after
      // provisioning (the same reset flow as /reset-password). No password ever travels
      // through the signup form, the intent row, or Stripe.
      const { workspaceId, userId } = await createWorkspaceWithOwner({
        workspaceName: fresh.workspace_name, email: fresh.email,
        password: randomPassword(40), name: fresh.name, plan: 'free',
      });
      // Stamp the workspace onto the Stripe subscription: from here on the rental
      // subscription is indistinguishable from any other platform subscription, and the
      // standard reconciliation (which requires metadata.workspace_id) owns its lifecycle.
      await stripeApiRequest(settings, '/subscriptions/' + encodeURIComponent(sub.id),
        { metadata: { purpose: 'rental_signup', signup_intent_id: String(fresh.id), nonce: fresh.nonce, tier, workspace_id: String(workspaceId) } },
        'rh:signup-bind-workspace:' + fresh.id);
      await q("INSERT INTO billing_accounts (provider, customer_id, workspace_id) VALUES ('stripe', ?, ?)", [sub.customer, workspaceId]);
      await q("INSERT INTO billing_checkout_sessions (workspace_id, nonce, purpose, plan, price_id, session_id, state) VALUES (?, ?, 'subscription', ?, ?, ?, 'open')",
        [workspaceId, fresh.nonce, tier, item.price.id, fresh.stripe_session_id]);
      await q('INSERT INTO territory_ledger (workspace_id, trade, area, trade_norm, area_norm, status) VALUES (?, ?, ?, ?, ?, \'active\')',
        [workspaceId, fresh.trade, fresh.area, fresh.trade_norm, fresh.area_norm]);
      const firstPaymentAt = sub.current_period_start ? new Date(sub.current_period_start * 1000) : new Date(event.created * 1000);
      const lockUntil = new Date(firstPaymentAt);
      lockUntil.setMonth(lockUntil.getMonth() + RATE_LOCK_MONTHS);
      // Dec 22, 2026: there is no Founding cohort under the open-source model. The
      // rental_terms.founding / signup_intents.founding columns stay (live schema) and
      // are written 0 for every new signup.
      const founding = 0;
      await q('INSERT INTO rental_terms (workspace_id, tier, rate_cents, first_payment_at, rate_lock_until, founding) VALUES (?, ?, ?, ?, ?, ?)',
        [workspaceId, tier, PLANS[tier].priceUsd * 100, firstPaymentAt, lockUntil, founding]);
      await q("UPDATE signup_intents SET state = 'provisioned', workspace_id = ?, stripe_subscription_id = ?, founding = ?, paid_at = NOW() WHERE id = ?",
        [workspaceId, sub.id, founding, fresh.id]);
      // Plan + apps + subscription bookkeeping go through the one billing core, in its
      // Stripe mode, so a rental workspace is indistinguishable from any other paid
      // workspace afterwards (renewals, past_due, cancel all reconcile the standard way).
      const conn = await getPool().getConnection();
      try {
        await applyBillingEvent({
          eventId: event.id, customerId: sub.customer, subscriptionId: sub.id, action: 'purchase', plan: tier,
          occurredAt: new Date(event.created * 1000),
          currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000) : null,
        }, { stripe: { workspaceId, hash: createHash('sha256').update(JSON.stringify(event)).digest('hex'), nonce: fresh.nonce, conn } });
      } finally { conn.release(); }
      // Referral conversion (Phase B): this workspace has now paid its first
      // invoice — the one conversion trigger. Runs after provisioning is fully
      // committed, is flag-gated inside src/referrals.js (dark unless
      // REFERRALS=1), records every outcome on its own row, and can never roll
      // back a paid signup.
      await convertReferralForWorkspace({ referredWorkspaceId: workspaceId, signupIntent: fresh, settings }).catch(() => {});
      // Best effort: RankHub's server SMTP is unconfigured in production today, so this
      // email may not deliver until that is fixed -- the account exists either way and the
      // owner can use /reset-password. Never let a mail failure roll back a paid signup.
      await emailAccountToken({ id: userId, email: fresh.email, workspace_id: workspaceId }, 'reset').catch(() => {});
    }));
}

// The webhook handler registered into src/stripe-billing.js. Returns true when the event is
// a rental-signup event fully handled here; false when the standard reconciliation owns it
// (anything for an already-provisioned workspace, and every non-rental event).
export async function handleSignupEvent(event) {
  const obj = event.data?.object || {};
  let intent = null;
  const intentId = Number(obj.metadata?.signup_intent_id);
  if (Number.isSafeInteger(intentId) && intentId > 0) intent = await one('SELECT * FROM signup_intents WHERE id = ?', [intentId]);
  if (!intent && event.type.startsWith('customer.subscription.') && checked(obj.id, /^sub_[A-Za-z0-9_]+$/)) {
    intent = await one('SELECT * FROM signup_intents WHERE stripe_subscription_id = ?', [obj.id]);
  }
  if (!intent && checked(obj.subscription, /^sub_[A-Za-z0-9_]+$/)) {
    intent = await one('SELECT * FROM signup_intents WHERE stripe_subscription_id = ?', [obj.subscription]);
  }
  if (!intent) return false;
  if (intent.state === 'provisioned') {
    // Lifecycle is the standard path's job (cancel -> free plan, data kept). Ours is only
    // the territory seat: a canceled rental frees its cell.
    if (event.type === 'customer.subscription.deleted') await releaseTerritory(intent.workspace_id);
    return false;
  }
  if (['waitlist', 'expired', 'territory_full_after_payment', 'failed'].includes(intent.state)) return true;
  const settings = signupStripeSettings();
  if (!settings) return true; // dark: swallow rental events rather than mis-provision
  const subId = event.type.startsWith('checkout.session.') ? obj.subscription
    : event.type.startsWith('customer.subscription.') ? obj.id : obj.subscription;
  if (!checked(subId, /^sub_[A-Za-z0-9_]+$/)) return true;
  if (event.type.startsWith('checkout.session.') &&
      (obj.id !== intent.stripe_session_id || obj.customer !== intent.stripe_customer_id)) conflict();
  // Never trust the event snapshot for money state: read the subscription back from Stripe.
  const sub = await stripeApiRequest(settings, '/subscriptions/' + encodeURIComponent(subId) + '?expand[]=latest_invoice');
  if (sub.id !== subId || sub.customer !== intent.stripe_customer_id ||
      sub.metadata?.purpose !== 'rental_signup' || String(sub.metadata?.signup_intent_id) !== String(intent.id) ||
      sub.metadata?.nonce !== intent.nonce) conflict();
  if (['canceled', 'incomplete_expired'].includes(sub.status)) {
    await q("UPDATE signup_intents SET state = 'failed', stripe_subscription_id = ? WHERE id = ?", [subId, intent.id]);
    return true;
  }
  if (sub.status === 'active' && sub.latest_invoice?.status === 'paid') {
    await provisionFromSubscription(intent, sub, event, settings);
    return true;
  }
  const failed = ['invoice.payment_failed', 'invoice.payment_action_required'].includes(event.type);
  await q('UPDATE signup_intents SET state = ?, stripe_subscription_id = ? WHERE id = ?',
    [failed ? 'payment_failed' : 'paid_pending', subId, intent.id]);
  return true;
}

registerSignupEventHandler(handleSignupEvent);

// ---- First-review session + refund window (locked refund term) ----

export async function rentalTermsFor(workspaceId) {
  return one('SELECT * FROM rental_terms WHERE workspace_id = ?', [workspaceId]);
}

// Records the first-review session on the day it actually happens (owner action). The
// refund deadline is that date + 30 days. Idempotent: the first recorded date stands --
// the clock is never restarted by recording it again.
export async function recordFirstReviewSession(workspaceId, when = new Date()) {
  const terms = await rentalTermsFor(workspaceId);
  if (!terms) return null;
  if (terms.first_review_session_at) return terms;
  const at = when instanceof Date && !Number.isNaN(when.getTime()) ? when : new Date();
  const deadline = new Date(at);
  deadline.setDate(deadline.getDate() + REFUND_WINDOW_DAYS);
  await q('UPDATE rental_terms SET first_review_session_at = ?, refund_deadline_at = ? WHERE workspace_id = ? AND first_review_session_at IS NULL',
    [at, deadline, workspaceId]);
  return rentalTermsFor(workspaceId);
}

export function refundStatus(terms, now = new Date()) {
  if (!terms) return { hasTerms: false, eligible: false };
  const deadline = terms.refund_deadline_at ? new Date(terms.refund_deadline_at) : null;
  return {
    hasTerms: true,
    firstReviewSessionAt: terms.first_review_session_at || null,
    refundDeadlineAt: terms.refund_deadline_at || null,
    requestedAt: terms.refund_requested_at || null,
    completedAt: terms.refund_completed_at || null,
    eligible: !!terms.first_review_session_at && !!deadline && now <= deadline && !terms.refund_completed_at,
  };
}

// A refund request inside the window is recorded and queued as an operator notice: the
// money movement itself (Stripe refund + subscription cancel) is executed by the operator
// in Stripe, and the resulting subscription.deleted webhook then suspends the workspace
// and releases the territory seat through the standard path.
export async function requestRefund(workspaceId) {
  const terms = await rentalTermsFor(workspaceId);
  const status = refundStatus(terms);
  if (!status.hasTerms) return { ok: false, reason: 'This workspace has no rental terms.' };
  if (terms.refund_requested_at) return { ok: true, already: true, status };
  if (!status.eligible) return { ok: false, reason: 'The refund window is not open (it runs 30 days from the first-review session).', status };
  await q('UPDATE rental_terms SET refund_requested_at = NOW() WHERE workspace_id = ?', [workspaceId]);
  await q("INSERT INTO jobs (workspace_id, type, payload, run_after) VALUES (?, 'billing_notice', ?, NOW())",
    [workspaceId, JSON.stringify({ kind: 'refund_requested', workspaceId })]);
  return { ok: true, status: refundStatus(await rentalTermsFor(workspaceId)) };
}
