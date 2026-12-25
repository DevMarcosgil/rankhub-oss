// Founding pre-sell page — $37 launch (Dec 22, 2026, Lane j).
//
// STAGED, NOT PUBLISHED. This page is deliberately NOT part of
// src/marketing/catalog.js: catalog pages are public, sitemap-listed and
// llms.txt-listed by construction. This module is served only by
// src/routes/founding-presale.js while the FOUNDING_PRESALE env flag is on,
// is never added to the sitemap/llms.txt, and renders with noindex. See the
// route file for the staging mechanics and the go-live steps.
//
// Copy rules (owner doctrine, enforced by test/founding-presale.pure.test.js):
//   - Benefits lead; the price appears ONLY in the Founding offer / checkout
//     section (the decision point), never in the hero or above it.
//   - The price is never hard-coded here: it comes from the launch billing
//     config (HOSTED_PRICE_USD, read by launchPriceUsd below) — the value the
//     $37 launch plan §1/§3.3 specifies and the open-source branch's
//     signup-billing validates against the configured Stripe price. NOTE:
//     main's src/plans.js still carries the superseded Dec 16 prices
//     (hosted $500) — they must never leak onto this page, so there is
//     deliberately NO fallback to PLANS. Unset/invalid HOSTED_PRICE_USD
//     renders NO price amount at all (checkout itself stays dark until the
//     billing settings validate, per src/signup-billing.js).
//   - The product name comes ONLY from src/marketing/product.js (PRODUCT_NAME).
//   - Honesty: the Brain exists today as a server-side subsystem; the on-device
//     .md vault and the desktop app are being built with the Founding cohort.
//     Copy frames them as Founding early access, never as already shipped.
//   - Proof uses only verified facts: Acme Roofing, founded 2016,
//     rated 5.0 stars from 26 Google reviews (verified Dec 14, 2026).
//
// Founding terms on this page are DRAFT for the owner's approval (marked
// DRAFT in the page itself). They mirror the terms already implemented in
// src/signup-billing.js (FOUNDING_SPOTS = 20, FOUNDING_CLOSE_UTC = Jan 31,
// 2027 America/New_York, RATE_LOCK_MONTHS = 0, REFUND_WINDOW_DAYS = 30 from
// the first review session) so the page never promises what the billing code
// does not already enforce.

import { PRODUCT_NAME } from './product.js';

export const FOUNDING_PRESALE_PATH = '/founding-presale';
export const FOUNDING_CHECKOUT_PATH = '/founding-presale/checkout';

// Gate G3 (pre-registered in the $37 launch plan): checkout-start rate =
// checkout_start events with stripe_ready = 1 divided by qualified page_view
// events, read only at >= 200 qualified visits, threshold >= 2.5%.
export const G3_MIN_QUALIFIED_VISITS = 200;
export const G3_MIN_CHECKOUT_START_RATE = 0.025;

// The launch price, from billing config only (see header). Mirrors the
// open-source branch's hostedPriceUsd() semantics: null when unset/invalid.
export function launchPriceUsd(env = process.env) {
  const raw = String(env.HOSTED_PRICE_USD ?? '').trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const BOT_UA = /bot|crawler|spider|slurp|bingpreview|facebookexternalhit|embedly|quora link preview|pinterest|google-inspectiontool|headlesschrome|lighthouse/i;

// A "qualified visit" for Gate G3: a page_view from a non-bot user agent.
// Pure so the gate math is unit-testable without a database.
export function isQualifiedVisit(userAgent) {
  const ua = String(userAgent || '');
  return ua.length >= 10 && !BOT_UA.test(ua);
}

export function checkoutStartRate({ qualifiedVisits = 0, checkoutStarts = 0 } = {}) {
  if (!Number.isFinite(qualifiedVisits) || qualifiedVisits < G3_MIN_QUALIFIED_VISITS) {
    return { ready: false, rate: null, qualifiedVisits, checkoutStarts };
  }
  const rate = checkoutStarts / qualifiedVisits;
  return { ready: true, rate, passes: rate >= G3_MIN_CHECKOUT_START_RATE, qualifiedVisits, checkoutStarts };
}

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const PRESALE_COPY = {
  eyebrow: 'Founding cohort — early access',
  h1: 'Turn your files into your own brain.',
  intro: `${PRODUCT_NAME} is the harness that runs your jobs, your books and your customers — and learns from every file you already have. The estimates, photos, invoices and hard-won know-how scattered across your phone, your truck and your Drive become one brain you can ask anything, inside the same app that runs the work.`,
  heroCta: 'See how it works',
  problem: {
    heading: 'Your business knowledge lives in six places, and none of them talk',
    body: 'Job photos sit on a phone. Estimates live in email. The price book is a spreadsheet somebody updated last spring. The way you actually do the work — the SOPs, the lessons, the "never bid it that way again" — lives in your head. So every old job means digging, every new hire means re-teaching, and every piece of software you rent keeps your own records behind its login, priced per seat, priced per user, forever. You are paying rent on your own business knowledge.',
  },
  steps: [
    { t: 'Connect your files', b: 'Point the harness at the files you already have — documents, estimates, photos, your Drive. Nothing to re-type, nothing to re-organize first. The mess is the input.' },
    { t: 'It builds your brain', b: 'Founding members get the Brain as it ships: your files are turned into clean, readable .md knowledge files — yours, in an open format — that live on your own device with the desktop build, and are indexed by the harness so the knowledge is searchable, not just stored.' },
    { t: 'Ask it anything — then run the job from it', b: 'What did we charge for this last time? What does the SOP say? The brain answers from your files, and the answer sits one tap from the job board, the estimate and the invoice it came from.' },
  ],
  features: [
    { t: 'Jobs, start to paid', b: 'One board for every job — lead, estimate, proposal, schedule, photos, invoice, paid — with the follow-ups and approval gates that keep work from going cold.' },
    { t: 'CRM that remembers', b: 'Every customer, property and conversation in one place, tied to the jobs and documents they belong to — not a separate contact list you have to keep alive.' },
    { t: 'Books without the shoebox', b: 'Invoices, payments and double-entry books inside the same workspace, so the money picture is the job picture, not a month-end surprise.' },
    { t: 'The Brain', b: 'A built-in brain built from your own files: it drafts SOPs and workbooks from what your business already knows, files them for your approval, and answers questions from your records — not from the internet.' },
    { t: 'Bring your own AI', b: 'Connect the AI you already pay for. It works your board behind approval tiers — it drafts, you tap, it never sends or spends on its own.' },
    { t: 'Web, phone and desktop', b: 'The harness runs on the web and your phone today. The desktop build — the harness and your brain running where your data lives — is being built with the Founding cohort and ships to Founding members first.' },
  ],
  proof: {
    heading: 'Built inside a working roofing company, not a demo account',
    body: 'Acme Roofing — founded in 2016, rated 5.0 stars across 26 Google reviews — runs its jobs, books and customers on this harness every day, alongside sister companies in property repair and facilities work. It is the operator\u2019s own system first: when something survives that board, it ships to yours.',
  },
  offer: {
    heading: 'The Founding offer',
    body: 'We are opening a small Founding cohort before the public launch. Founding members get the hosted harness, the Brain first as each piece ships, a direct line for feature requests, and the Founding price locked under the draft terms below. When the cohort fills, this page closes and the public price is whatever the launch sets — Founding members keep theirs.',
  },
  // DRAFT — for the owner's approval before any public use. Mirrors
  // src/signup-billing.js constants; see the conflict notes in the lane report.
  draftTerms: (priceUsd) => [
    priceUsd
      ? `$${priceUsd}/month, locked for 24 months from your first charge. After the lock, month-to-month at the then-current price, with 60 days\u2019 notice of any change. (DRAFT)`
      : 'The Founding monthly price, locked for 24 months from your first charge. After the lock, month-to-month at the then-current price, with 60 days\u2019 notice of any change. (DRAFT — price is set in billing config and shown at checkout before you pay.)',
    'First-month refund: request a full refund of your first month any time within 30 days of your first review session — the session where we review your configured workspace together. The clock starts at that session, never at checkout. (DRAFT)',
    '20 Founding spots. The cohort closes January 31, 2027, or when the 20th spot is taken, whichever comes first. (DRAFT)',
    'Maximum 3 businesses per trade per area on hosted workspaces — your competitors in your cell cannot buy their way in behind you. (DRAFT)',
    'Cancel any time. Cancelling suspends the workspace — it never deletes your records — and your custody export (your files and your data) is available before, during and after. No hostage clause. (DRAFT)',
  ],
  faqs: [
    { q: 'Where does my data actually live?', a: 'Your hosted workspace — jobs, books, customers — runs on our servers so you can reach it from web and phone. Your Brain\u2019s knowledge files are built to live on your own device with the desktop build: plain .md files, in an open format, that stay yours whether you keep paying us or not. Cloud backup of those files is opt-in, never the default.' },
    { q: 'Is the Brain finished?', a: 'Honestly: not yet, and Founding pricing is the reason this page exists. The harness — jobs, CRM, books — is live and runs a real company today. The Brain exists as a working server-side system, and the on-device .md vault and desktop app are being built now. Founding members get each Brain piece first as it ships, and shape it with their feedback. If you need the finished desktop Brain today, wait for the public launch instead.' },
    { q: 'Do I have to bring my own AI?', a: 'The harness works without any AI connected. If you connect one — the AI subscription you already pay for — it can work your board, draft documents and answer from your Brain, always behind your approval. We charge no AI credit meter and take no cut of your AI usage.' },
    { q: 'Can I run it myself instead?', a: `${PRODUCT_NAME} is a hosted app — we run it for you, on the web, your phone and the desktop build — so there is no server for you to administer and nothing to install or maintain. Your Brain files still live on your own device, in an open format, and your export is yours at any time.` },
    { q: 'What does "hosted" mean if my data is on my device?', a: 'Hosted means we run the business surfaces for you — your account, the web and phone apps, sync between your devices, updates and support — while your Brain files and media originals live on your device and only pass through for sync or viewing. You get the convenience; the knowledge stays in your hands.' },
    { q: 'Can I leave?', a: 'Any time. Cancel and billing stops; the workspace suspends rather than deleting anything, and your export — your files, your records — is available to you. The Brain files on your device are already yours in an open format. We would rather earn the renewal than lock the door.' },
  ],
};

// Renders the complete staged page. `priceUsd` is the ONLY source of any price
// on the page and is rendered exclusively inside the offer/checkout section.
export function renderFoundingPresale({ origin = '', priceUsd = null, error = null, canceled = false, waitlist = false } = {}) {
  const price = Number.isSafeInteger(priceUsd) && priceUsd > 0 ? priceUsd : null;
  const steps = PRESALE_COPY.steps.map((st, i) => `
        <li class="step"><span class="step-n">${i + 1}</span><div><h3>${esc(st.t)}</h3><p>${esc(st.b)}</p></div></li>`).join('');
  const features = PRESALE_COPY.features.map((f) => `
        <div class="card"><h3>${esc(f.t)}</h3><p>${esc(f.b)}</p></div>`).join('');
  const terms = PRESALE_COPY.draftTerms(price).map((t) => `
        <li>${esc(t)}</li>`).join('');
  const faqs = PRESALE_COPY.faqs.map((f) => `
        <details class="faq"><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#0c2339" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="description" content="${esc(PRESALE_COPY.intro)}" />
  <title>Founding cohort — ${esc(PRODUCT_NAME)}</title>
  <link rel="stylesheet" href="/static/marketing.css" />
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="blueprint">
  <header class="wrap">
    <a class="wordmark" href="#main" aria-label="${esc(PRODUCT_NAME)} home">
      <svg width="37" height="34" viewBox="0 0 37 34" fill="none" aria-hidden="true"><path d="M2 4l12 25L27 4h-7L14 16 8 4Z" fill="#ffbd4e"/><path d="M20 29l8-16 7 16h-6l-1-3-2 3Z" fill="currentColor"/></svg>
      ${esc(PRODUCT_NAME)}
    </a>
    <nav aria-label="Page sections">
      <a href="#how">How it works</a>
      <a href="#inside">What's inside</a>
      <a href="#proof">Proof</a>
      <a href="#faq">FAQ</a>
    </nav>
    <a class="sign-in" href="/login">Sign in <span aria-hidden="true">→</span></a>
  </header>
  <main id="main">
    <section class="hero wrap" aria-labelledby="headline">
      <p class="eyebrow">${esc(PRESALE_COPY.eyebrow)}</p>
      <h1 id="headline">${esc(PRESALE_COPY.h1)}</h1>
      <p class="intro">${esc(PRESALE_COPY.intro)}</p>
      <div class="actions">
        <a class="button" href="#how">${esc(PRESALE_COPY.heroCta)} <span aria-hidden="true">↓</span></a>
        <a class="jump" href="#founding-offer">The Founding offer <span aria-hidden="true">↓</span></a>
      </div>
      <p class="invite">Early access, stated plainly: the harness is live today; the on-device Brain is being built with this cohort.</p>
    </section>
  </main>
</div>
<main>
  <section class="wrap block" aria-labelledby="problem-title">
    <p class="eyebrow">The problem</p>
    <h2 id="problem-title">${esc(PRESALE_COPY.problem.heading)}</h2>
    <p class="lede">${esc(PRESALE_COPY.problem.body)}</p>
  </section>
  <section class="wrap block" id="how" aria-labelledby="how-title">
    <p class="eyebrow">How it works</p>
    <h2 id="how-title">Files in. Brain out. Work runs from it.</h2>
    <ol class="steps">${steps}
    </ol>
  </section>
  <section class="wrap block" id="inside" aria-labelledby="inside-title">
    <p class="eyebrow">What's inside</p>
    <h2 id="inside-title">One harness: the work, the money, and the memory</h2>
    <div class="grid">${features}
    </div>
  </section>
  <section class="night" id="proof" aria-labelledby="proof-title">
    <div class="wrap block">
      <p class="eyebrow">Proof</p>
      <h2 id="proof-title">${esc(PRESALE_COPY.proof.heading)}</h2>
      <p class="lede">${esc(PRESALE_COPY.proof.body)}</p>
    </div>
  </section>
  <section class="wrap block" id="founding-offer" aria-labelledby="offer-title">
    <p class="eyebrow">The decision point</p>
    <h2 id="offer-title">${esc(PRESALE_COPY.offer.heading)}</h2>
    <p class="lede">${esc(PRESALE_COPY.offer.body)}</p>
    ${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
    ${canceled ? '<p class="muted">Checkout was canceled — nothing was charged. You can start again below.</p>' : ''}
    ${waitlist ? `<p><strong>That territory is full.</strong> Hosted availability in this trade and area has reached its cap (maximum 3 businesses per trade per area). We did not charge you — your details are on the waitlist, and we will reach out if a spot opens.</p>` : `
    <div class="card">
      ${price ? `<p><strong>Founding hosted: $${price}/month</strong> — flat per workspace. No per-seat fees, no AI credit meter, your whole team included.</p>` : '<p><strong>Founding hosted</strong> — flat per workspace. No per-seat fees, no AI credit meter, your whole team included. The exact monthly price is shown on the Stripe checkout screen before you pay.</p>'}
      <form method="post" action="${FOUNDING_CHECKOUT_PATH}" class="stack">
        <label>Your name<input type="text" name="name" autocomplete="name"></label>
        <label>Business name<input type="text" name="workspace" placeholder="Acme Roofing" autocomplete="organization"></label>
        <label>Email<input type="email" name="email" required autocomplete="username"></label>
        <label>Trade<input type="text" name="trade" required placeholder="Roofing"></label>
        <label>Area<input type="text" name="area" required placeholder="Lexington, KY"></label>
        <input type="hidden" name="tier" value="hosted">
        <button class="btn" type="submit">Start checkout${price ? ` — $${price}/month` : ''}</button>
      </form>
      <p class="muted">Checkout runs through Stripe. Your workspace is created only after Stripe confirms payment — the territory check (max 3 per trade per area) runs before any charge, and a full cell means a waitlist, never a charge. You set your password from the email sent after payment is confirmed.</p>
    </div>`}
    <h3>Founding terms — DRAFT, awaiting owner approval</h3>
    <p class="muted">These draft terms are published here for review only and are not final until the owner approves them.</p>
    <ul>${terms}
    </ul>
  </section>
  <section class="wrap block" id="faq" aria-labelledby="faq-title">
    <p class="eyebrow">Questions</p>
    <h2 id="faq-title">Frequently asked questions</h2>
    ${faqs}
  </section>
</main>
<footer class="wrap site-footer">
  <p>Built by a working Kentucky contractor. Run by his own companies first.</p>
  <p><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/support">Support</a></p>
  ${origin ? `<p class="muted">${esc(origin)}${FOUNDING_PRESALE_PATH}</p>` : ''}
</footer>
</body>
</html>`;
}
