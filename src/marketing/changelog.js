// Public customer-facing changelog renderer (W12.4 / Board #67, Dec 23, 2026;
// finished Dec 24, 2026 [Claude] with the ratified closed $37 launch model —
// the Dec 22 open-source alignment draft never shipped and its terms are
// not stated here).
// Curated, plain-language summary of shipped capabilities — never exposes
// internal commit SHAs, branch tags, feature flags, or dark/unshipped work.
import { PRODUCT_NAME } from './product.js';

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const PUBLIC_CHANGELOG_ENTRIES = Object.freeze([
  {
    date: '2026-12-24',
    title: 'Public FAQ and changelog pages',
    summary: `The straight answers and these release notes are now public pages: a FAQ covering data custody, bring-your-own AI, pricing, and billing in English and Spanish, plus this changelog of shipped ${PRODUCT_NAME} updates.`,
    items: [
      'Published the public FAQ (English and Spanish) — where your files live, how your own AI connects, what the app costs, and what happens if you cancel.',
      'Published this public changelog so shipped changes are readable without a sales call or a support ticket.',
    ],
  },
  {
    date: '2026-12-23',
    title: 'Public chrome unified under HarnessBiz',
    summary: `Public landing, pricing, trust, and FAQ surfaces now present the ${PRODUCT_NAME} name consistently from a single configuration key, while existing mobile bundle IDs and white-label overrides stay untouched.`,
    items: [
      `Published consistent ${PRODUCT_NAME} titles, metadata, and legal/trust page headers across public routes.`,
      'Aligned mobile display configuration checks with the public display name.',
      'Preserved white-label workspace branding overrides whenever a customer sets a custom brand name.',
    ],
  },
  {
    date: '2026-12-22',
    title: 'Starter Brain Report PDF & the $37 launch model',
    summary: 'The public offer is now a single paid app — $37 per month per workspace on the App Store, Google Play, and the hosted web — plus an exportable Starter Brain Report PDF inside Brain settings and the Day-1 Setup Wizard.',
    items: [
      'Set the public offer to one $37-per-month, per-workspace app across the App Store, Google Play, and the hosted web — every tool and the built-in Brain included, no per-seat charges.',
      'Added the Starter Brain Report PDF download in both Classic and ROS shells, summarizing documents, sample questions, and gaps in your workspace Brain.',
      'Added governed Lead Builder Maps and Business Listings discovery with upfront cost quotes, strict spend caps, and duplicate filtering before CRM import.',
    ],
  },
  {
    date: '2026-12-22',
    title: 'Reliability fixes for approvals and ROS navigation',
    summary: 'Resolved workflow dead-ends across approval execution, home approval cards, and stale project selection cookies in both shells.',
    items: [
      'Fixed home "Waiting on you" approval cards in both Classic and ROS so owners jump directly into the right project approval queue.',
      'Removed false expiration failures when owners approve queued actions more than an hour after proposal time.',
      'Healed stale saved project cookies automatically on bare-linked ROS pages while preserving explicit foreign-project access checks.',
    ],
  },
  {
    date: '2026-12-21',
    title: 'Insurance-grade estimating math, price book & delta compare',
    summary: 'Expanded field estimating with remove-and-replace line actions, dimension-variable formulas, a 20-trade Central Kentucky restoration price book, supplement comparison diffs, and CSV/TSV scope imports.',
    items: [
      'Added remove-and-replace actions, recursive-descent dimension formulas where typed quantities always win, and two-check insurance settlement totals.',
      'Shipped a seedable 20-trade, 76-item restoration price book plus one-row quick-entry scope autocomplete and plan-scoped sketch selection.',
      'Added integer-cent supplement delta comparisons in the web view, XLSX export, and branded PDF, alongside preview-first CSV/TSV scope imports.',
    ],
  },
  {
    date: '2026-12-20',
    title: 'Business profile MCP tool, Study-First sites & Books foundation',
    summary: 'Broadened MCP control over workspace onboarding, added study-brief structure guidance for website drafts, and hardened double-entry Books and audit rails.',
    items: [
      'Added a governed business-profile update tool over REST and MCP so connected AI tools can propose profile, service, and hours updates through owner approvals.',
      'Shipped Study-First draft website layout briefs (draft-only by default; human publish gate unchanged).',
      'Added immutable double-entry Books checks, scoped delegated platform roles with step-up MFA, and consistent 438-tool documentation counts across public marketing pages.',
    ],
  },
]);

export function renderPublicChangelog({ origin = 'https://verticalagent.app', signupEnabled = false, member = false, brand = PRODUCT_NAME } = {}) {
  const name = String(brand || PRODUCT_NAME).trim() || PRODUCT_NAME;
  const entry = member ? '/library' : '/signup';
  const cta = member ? 'Open my workspace' : signupEnabled ? 'Create a workspace' : 'Apply for Hosted';
  const canonical = `${String(origin || '').replace(/\/$/, '')}/changelog`;
  const cards = PUBLIC_CHANGELOG_ENTRIES.map((e) => `
    <article class="card" aria-labelledby="chg-${esc(e.date)}-${esc(e.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24))}">
      <p class="eyebrow">${esc(e.date)}</p>
      <h2 id="chg-${esc(e.date)}-${esc(e.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24))}">${esc(e.title)}</h2>
      <p>${esc(e.summary)}</p>
      <ul>
        ${e.items.map((item) => `<li>${esc(item)}</li>`).join('\n        ')}
      </ul>
    </article>`).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#0c2339" />
  <meta name="description" content="Public release notes and shipped product updates for ${esc(name)}." />
  <title>Changelog · ${esc(name)}</title>
  <link rel="canonical" href="${esc(canonical)}" />
  <meta property="og:title" content="Changelog · ${esc(name)}" />
  <meta property="og:description" content="Public release notes and shipped product updates for ${esc(name)}." />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${esc(canonical)}" />
  <link rel="stylesheet" href="/static/marketing.css" />
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="blueprint">
  <header class="wrap">
    <a class="wordmark" href="/" aria-label="${esc(name)} home">
      <svg width="37" height="34" viewBox="0 0 37 34" fill="none" aria-hidden="true"><path d="M2 4l12 25L27 4h-7L14 16 8 4Z" fill="#ffbd4e"/><path d="M20 29l8-16 7 16h-6l-1-3-2 3Z" fill="currentColor"/></svg>
      ${esc(name)}
    </a>
    <nav aria-label="Marketing">
      <a href="/features/ai-harness">AI Harness</a>
      <a href="/features/job-board">Job Board</a>
      <a href="/for/roofers">For Roofers</a>
      <a href="/pricing">Pricing</a>
      <a href="/founding">Why HarnessBiz</a>
    </nav>
    <a class="sign-in" href="${esc(entry)}">${esc(cta)} <span aria-hidden="true">→</span></a>
  </header>
  <main id="main">
    <section class="hero wrap" aria-labelledby="headline">
      <p class="eyebrow">Release notes</p>
      <h1 id="headline">What shipped in ${esc(name)}.</h1>
      <p class="intro">Plain-language notes covering shipped product updates, workflow fixes, and billing model changes. Only features currently in live operation appear here.</p>
    </section>
  </main>
</div>
<main>
  <section class="wrap block" aria-label="Shipped updates">
    <div class="grid">
${cards}
    </div>
  </section>
</main>
<footer class="wrap site-footer">
  <p>Built by a working Kentucky contractor. Run by his own companies first.</p>
  <p><a href="/verticalagent">${esc(name)}</a> · <a href="/founding">Why HarnessBiz</a> · <a href="/trust">Trust &amp; status</a> · <a href="/support">Support</a> · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · <a href="/faq">FAQ</a> · <a href="/changelog">Changelog</a></p>
</footer>
</body>
</html>`;
}
