import { q, one } from '../db.js';
import { config } from '../config.js';
import { billingSummary } from '../billing.js';
import { reminderView, changeReminder } from '../billing-lifecycle.js';
import { spendSummary } from '../budgets.js';
import { PLANS, monthSpend, planFor } from '../plans.js';
import { isNative } from '../native.js';
import { configureRebilling, usageCheckout, usageRequests, BillingError, stripeSettings, checkout, expireCheckout, portal, signedEvent, receiveEvent } from '../stripe-billing.js';
import { recordFirstReviewSession, requestRefund, rentalTermsFor, refundStatus } from '../signup-billing.js';
import { referralSummary } from '../referrals.js';

function isOwner(req) {
  const auth = req.auth;
  return auth?.kind === 'session' && auth.user.role === 'owner' && !auth.internal &&
    !auth.impersonator && !auth.support && !req.headers.authorization && !isNative(req);
}
const forbidden = reply => reply.code(403).send('Billing is available to the workspace owner after signing in on the web.');

export default async function billingRoutes(app) {
  configureRebilling();
  app.get('/billing', async (req, reply) => {
    if (!req.auth) return reply.redirect('/login?next=/billing');
    if (!isOwner(req)) return forbidden(reply);
    const auth = req.auth;
    const workspaceId = auth.workspace.id;
    const [billing, spend, spent, projects] = await Promise.all([billingSummary(workspaceId), spendSummary(workspaceId), monthSpend(workspaceId), q('SELECT * FROM projects WHERE workspace_id = ? ORDER BY name', [workspaceId])]);
    if (stripeSettings() && auth.workspace.plan !== 'internal') {
      const ws = await one('SELECT parent_workspace_id, delete_requested_at FROM workspaces WHERE id=?', [workspaceId]);
      if (ws.parent_workspace_id) billing.requests = await usageRequests(workspaceId);
      const portalReady = await one("SELECT 1 FROM billing_accounts WHERE workspace_id=? AND provider='stripe'", [workspaceId]);
      if (!ws.parent_workspace_id && (!billing.subscription || billing.subscription.provider === 'stripe' || billing.subscription.status === 'canceled')) {
        billing.stripe = {
          canStart: auth.workspace.plan === 'free' && !ws.delete_requested_at && (!billing.subscription || billing.subscription.status === 'canceled'),
          portal: !!portalReady,
          pending: await one("SELECT plan, state FROM billing_checkout_sessions WHERE workspace_id=? AND purpose='subscription' AND state IN ('opening','open')", [workspaceId]),
          returned: req.query.checkout === 'returned',
        };
      }
    }
    billing.restartReminder = await reminderView(auth, billing.subscription);
    // Referral pilot (Dec 26, 2026): the panel exists only while REFERRALS is
    // on — with the flag off nothing is attached and the page renders exactly
    // as before (src/referrals.js).
    if (config.referrals) billing.referral = await referralSummary(workspaceId).catch(() => null);
    const rental = await rentalTermsFor(workspaceId);
    if (rental) billing.rental = { ...rental, refund: refundStatus(rental) };
    billing.trials = await q(`SELECT p.name,r.project_id,r.trial_ends_at FROM field_receptionist_settings r
      JOIN projects p ON p.workspace_id=r.workspace_id AND p.id=r.project_id
      WHERE r.workspace_id=? AND r.plan_status='trial' ORDER BY r.trial_ends_at`, [workspaceId]);
    reply.header('Cache-Control','private, no-store');
    const showAiUsage = config.aiWorkspaceCaps && !!auth.user.email_verified_at;
    return reply.page('billing/index.ejs', { privateUsageForm: !!billing.requests, title: 'Billing', showAiUsage, auth, projects, project: null, embed: false, plan: planFor(auth.workspace), PLANS, billing, spend, spent });
  });

  // Paid-signup rental terms (Dec 19, 2026): the owner records the first-review session
  // when it happens -- that date starts the 30-day first-month refund clock -- and can
  // request the refund inside the window. The request is recorded + queued for the
  // operator; the money movement itself happens in Stripe (see src/signup-billing.js).
  app.post('/billing/first-review', async (req, reply) => {
    if (!isOwner(req) || req.auth.workspace.plan === 'internal') return forbidden(reply);
    const when = req.body?.date ? new Date(req.body.date) : new Date();
    if (Number.isNaN(when.getTime())) return reply.code(400).type('text/plain').send('Use a valid date.');
    const terms = await recordFirstReviewSession(req.auth.workspace.id, when);
    if (!terms) return reply.code(404).type('text/plain').send('This workspace has no rental terms.');
    return reply.redirect('/billing', 303);
  });

  app.post('/billing/refund-request', async (req, reply) => {
    if (!isOwner(req) || req.auth.workspace.plan === 'internal') return forbidden(reply);
    const result = await requestRefund(req.auth.workspace.id);
    if (!result.ok) return reply.code(409).type('text/plain').send(result.reason);
    return reply.redirect('/billing', 303);
  });

  app.post('/billing/restart-reminder', async (req, reply) => {
    if (!isOwner(req) || req.auth.workspace.plan === 'internal') return forbidden(reply);
    const status = await changeReminder(req.auth, req.body?.reminder_choice);
    if (status === 303) return reply.redirect('/billing', 303);
    const message = { 400: 'Choose schedule or cancel.', 403: 'A verified workspace owner is required.',
      404: 'Reminders are unavailable.', 409: 'Your billing state changed. Refresh Billing before trying again.' };
    return reply.code(status).type('text/plain').send(message[status]);
  });

  const action = fn => async (req, reply) => {
    if (!isOwner(req) || req.auth.workspace.plan === 'internal') return forbidden(reply);
    const settings = stripeSettings();
    if (!settings) return reply.code(503).send('Online subscription management is unavailable.');
    try {
      const url = await fn(req, settings);
      return reply.redirect(url, 303);
    } catch (e) {
      if (!(e instanceof BillingError)) throw e;
      return reply.code(e.status).type('text/plain').send(e.message);
    }
  };
  app.post('/billing/checkout', action((req, settings) => checkout(req.auth, req.body?.plan, settings)));
  app.post('/billing/checkout/close', action((req, settings) => expireCheckout(req.auth, settings)));
  app.post('/billing/usage', action((req, settings) => usageCheckout(req.auth, req.body?.line, settings)));
  app.post('/billing/portal', action((req, settings) => portal(req.auth, settings)));

  // Scope the raw JSON parser to this one route. Verify the untouched payload
  // before decoding it, and never return owner details or session links here.
  await app.register(async hooks => {
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    hooks.post('/api/stripe/webhook', { bodyLimit: 512 * 1024 }, async (req, reply) => {
      const settings = stripeSettings();
      if (!settings) return reply.code(503).send({ error: 'disabled' });
      try {
        const event = signedEvent(req.body, req.headers['stripe-signature'], settings);
        await receiveEvent(event, settings);
        return { received: true };
      } catch (e) {
        const status = e instanceof BillingError ? e.status : e.code === 'mapping_conflict' ? 409 : 500;
        return reply.code(status).send({ error: 'event_not_applied' });
      }
    });
  });
}
