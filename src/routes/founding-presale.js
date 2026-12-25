// Founding pre-sell page — STAGED routes ($37 launch, Dec 22, 2026, Lane j).
//
// STAGING MECHANICS (the point of this file):
//   - The page exists ONLY while env FOUNDING_PRESALE=1 (config.foundingPresale,
//     default OFF — the same default-off env-flag pattern as PAID_SIGNUP).
//   - Flag OFF (production today): GET answers 404 to signed-in users, and the
//     path is absent from the security PUBLIC set, so anonymous visitors are
//     redirected to /login by the auth gate before the handler ever runs.
//     Either way the page is not publicly reachable.
//   - Flag ON (staging / rehearsal / go-live): src/security.js isPublicPath()
//     admits the two paths below ONLY while the flag is on. The page still
//     renders with <meta name="robots" content="noindex, nofollow"> and an
//     X-Robots-Tag: noindex header, and it is NOT in src/marketing/catalog.js,
//     so it never enters /sitemap.xml or /llms.txt (both are built from the
//     catalog). Flipping the flag on does not index it.
//   - Checkout is NOT a parallel rail: POST /founding-presale/checkout records
//     the Gate G3 checkout-start event, then delegates to the exact same
//     createSignupCheckout() the /signup paid lane uses (territory check
//     before any charge, Stripe Checkout, provisioning only from the signed
//     billing webhook). When the billing settings are dark (PAID_SIGNUP off,
//     HOSTED_PRICE_USD unset, key/webhook missing or mismatched — see
//     signupStripeSettings() in src/signup-billing.js, all fail-closed), the
//     POST answers 503 "not available yet" and creates nothing in Stripe.
//
// GATE G3 ANALYTICS (migration 918, table presale_events):
//   - GET records one page_view event (ip stored only as a SHA-256 hash).
//     A "qualified visit" is a page_view whose user agent is not a bot
//     (isQualifiedVisit in src/marketing/founding-presale.js).
//   - POST checkout records one checkout_start event with stripe_ready = 1
//     only when the billing settings were live and Stripe was actually
//     engaged; dark-mode attempts record stripe_ready = 0 and never count.
//   - Read: checkoutStartRate() in src/marketing/founding-presale.js —
//     rate = checkout_start(stripe_ready=1) / qualified page_view, valid only
//     at >= 200 qualified visits; G3 passes at >= 2.5%.
//     SQL: SELECT event, stripe_ready, COUNT(*) FROM presale_events
//          WHERE event IN ('page_view','checkout_start') GROUP BY 1, 2;
//     (filter page_view rows through isQualifiedVisit's bot rule on ua_class:
//     rows are stored with ua_class 'bot' | 'browser' at insert time.)
//
// GO-LIVE (coordinator/owner steps, in order — do not skip):
//   1. Owner approves the page copy and the DRAFT Founding terms.
//   2. Stripe TEST rehearsal per the launch plan §1 (test $37 price, test
//      webhook, 4242… checkout, failure paths) on a test instance with
//      FOUNDING_PRESALE=1, PAID_SIGNUP=1, BILLING_STRIPE_LIVE=0.
//   3. Live: create the live $37 price, set HOSTED_PRICE_USD=37,
//      BILLING_STRIPE_HOSTED_PRICE=<live price id>, BILLING_STRIPE_SECRET_KEY,
//      BILLING_STRIPE_WEBHOOK_SECRET, BILLING_STRIPE_LIVE=1, PAID_SIGNUP=1 —
//      and fix SMTP first (paid signup charges before the password email).
//   4. Set FOUNDING_PRESALE=1 in production and redeploy.
//   5. ONLY when traffic is wanted: remove the noindex meta/header here and in
//      the renderer, and add the page to src/marketing/catalog.js (which puts
//      it in the sitemap + llms.txt). Until this step the page can sell but
//      cannot be indexed or discovered from the site's own surfaces.

import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { q } from '../db.js';
import { consumeRateLimit } from '../security.js';
import {
  FOUNDING_PRESALE_PATH, FOUNDING_CHECKOUT_PATH,
  renderFoundingPresale, isQualifiedVisit, launchPriceUsd,
} from '../marketing/founding-presale.js';

const ipHash = (ip) => createHash('sha256').update(String(ip || '')).digest('hex');

async function recordEvent(req, event, stripeReady) {
  const ua = String(req.headers['user-agent'] || '').slice(0, 400);
  let referrerHost = null;
  try { referrerHost = req.headers.referer ? new URL(req.headers.referer).host.slice(0, 191) : null; } catch { referrerHost = null; }
  await q(
    'INSERT INTO presale_events (event, ip_hash, ua, ua_class, referrer_host, utm_source, stripe_ready) VALUES (?,?,?,?,?,?,?)',
    [event, ipHash(req.ip), ua, isQualifiedVisit(ua) ? 'browser' : 'bot', referrerHost,
     String(req.query?.utm_source || '').slice(0, 120) || null, stripeReady ? 1 : 0],
  ).catch(() => null); // analytics must never break the page (e.g. migration not yet applied)
}

function render(reply, code, model) {
  reply.code(code);
  reply.header('X-Robots-Tag', 'noindex, nofollow');
  return reply.type('text/html; charset=utf-8').send(renderFoundingPresale({
    origin: config.appUrl,
    priceUsd: launchPriceUsd(),
    ...model,
  }));
}

export default async function foundingPresaleRoutes(app) {
  app.get(FOUNDING_PRESALE_PATH, async (req, reply) => {
    if (!config.foundingPresale) return reply.code(404).send({ error: 'not_found' });
    await recordEvent(req, 'page_view', false);
    return render(reply, 200, {
      error: null,
      canceled: req.query.checkout === 'canceled',
    });
  });

  app.post(FOUNDING_CHECKOUT_PATH, async (req, reply) => {
    if (!config.foundingPresale) return reply.code(404).send({ error: 'not_found' });
    if (!(await consumeRateLimit(`founding-presale-checkout:${req.ip}`, { limit: 10, seconds: 3600 }))) {
      return render(reply, 429, { error: 'Too many checkout attempts from this connection. Try again in an hour.' });
    }
    const { signupStripeSettings, createSignupCheckout } = await import('../signup-billing.js');
    const { BillingError } = await import('../stripe-billing.js');
    const settings = signupStripeSettings();
    if (!settings) {
      await recordEvent(req, 'checkout_start', false);
      return render(reply, 503, { error: 'Founding checkout is not open yet. Nothing was charged and no account was created.' });
    }
    await recordEvent(req, 'checkout_start', true);
    try {
      const result = await createSignupCheckout(req.body || {}, settings);
      if (result.waitlist) return render(reply, 200, { error: null, waitlist: true });
      return reply.redirect(result.url, 303);
    } catch (e) {
      if (!(e instanceof BillingError)) throw e;
      return render(reply, e.status || 400, { error: e.message });
    }
  });
}
