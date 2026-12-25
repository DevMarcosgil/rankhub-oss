// W12.4 launch assets, finished Dec 24, 2026 [Claude] (ported from
// gemini/launch-assets-faq-changelog-2026-12-23, copy rewritten):
// launch descriptions (10/50/200 words), public /faq (EN) + /es/faq (ES),
// and public /changelog.
//
// COPY MODEL (Marcos, ratified Dec 23, 2026; open-source launch Dec 25,
// 2026): ONE paid app — HarnessBiz, $37/mo per workspace, sold through the
// hosted web today with iOS via TestFlight and the Google Play listing in
// setup; "Turn your files into your own brain"; the Brain lives locally
// on the user's device in open .md files; Polymath + Zettle built in.
// The Dec 25 open-source launch (free self-hosting under AGPL-3.0) is
// live on the designated FAQ surface — the "Is RankHub open source?"
// entry is stripped before the STALE_GUARD check below, which still
// enforces the closed model on the launch descriptions, the ES FAQ and
// the changelog: any other AGPL / self-host / open-source / donation /
// dead-price token on those surfaces fails this suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { PRODUCT_NAME } from '../src/marketing/product.js';
import { ALL_MARKETING_PAGES, MARKETING_PAGES_ES, pageByPath } from '../src/marketing/catalog.js';
import { renderMarketingPage } from '../src/marketing/render.js';
import { isPublicPath } from '../src/security.js';
import { publicUrls } from '../src/engines/research-loop.js';

const OPTS = { origin: 'https://verticalagent.app', signupEnabled: false, member: false };
const DEAD_RE = /\$300|\$500|\$79|\$199|\$349|\$49|\$149|\$299/;
const STALE_GUARD = /\bAGPL\b|self[ -]?host|autohosped|open[ -]source|código abierto|donat|donaci|github/i;
const TERRITORY_CAP_RE = /\b3 (?:hosted )?(?:businesses|companies|shops)\b|\bthree (?:hosted )?(?:businesses|spots)\b|\bterritory cap\b/i;
const DARK_CLAIMS_RE = /BRAIN_VAULT_SYNC|FOUNDING_PRESALE|desktop installer(?:s)? (?:are|is) (?:now )?live|download the (?:mac|windows|desktop) app today/i;
const wordCount = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

test('buildLaunchDescriptions produces exact 10/50/200 words with dynamic brand and the closed $37 model', async () => {
  const { buildLaunchDescriptions } = await import('../src/marketing/descriptions.js');

  for (const brand of [PRODUCT_NAME, 'AcmeHarness']) {
    const d = buildLaunchDescriptions(brand);
    assert.equal(d.brand, brand);
    assert.equal(wordCount(d.short10), 10, `short10 must be 10 words, got ${wordCount(d.short10)}: ${d.short10}`);
    assert.equal(wordCount(d.medium50), 50, `medium50 must be 50 words, got ${wordCount(d.medium50)}: ${d.medium50}`);
    assert.equal(wordCount(d.long200), 200, `long200 must be 200 words, got ${wordCount(d.long200)}: ${d.long200}`);

    for (const [label, text] of [['short10', d.short10], ['medium50', d.medium50], ['long200', d.long200]]) {
      assert.ok(text.includes(brand), `${label} must include dynamic brand ${brand}`);
      if (brand !== 'HarnessBiz') {
        assert.ok(!text.includes('HarnessBiz'), `${label} must not hardcode HarnessBiz when custom brand passed`);
      }
      assert.ok(!/RankHub|Vertical Agent/i.test(text), `${label} must not leak RankHub or Vertical Agent`);
      assert.doesNotMatch(text, DEAD_RE, `${label} must not include dead prices`);
      assert.doesNotMatch(text, STALE_GUARD, `${label} must not carry the held open-source model`);
      assert.doesNotMatch(text, TERRITORY_CAP_RE, `${label} must not mention territory cap`);
      assert.doesNotMatch(text, DARK_CLAIMS_RE, `${label} must not claim dark-flagged features are live`);
    }

    assert.ok(!d.short10.includes('$'), 'short10 must not contain $ price');
    assert.ok(!d.medium50.includes('$'), 'medium50 must not contain $ price');
    assert.ok(d.long200.includes('$37'), 'long200 must state $37 pricing');
    assert.match(d.long200, /turns your files into your own brain/i, 'long200 must carry the pitch');
    assert.match(d.long200, /App Store/, 'long200 must name the App Store channel');
    assert.match(d.long200, /Google Play/, 'long200 must name the Google Play channel');
    assert.match(d.long200, /\.md/, 'long200 must mention open .md files honestly');
    assert.match(d.long200, /Polymath/, 'long200 must name Polymath built in');
    assert.match(d.long200, /Zettle/, 'long200 must name Zettle built in');
  }
});

test('/faq exists in catalog, is public, keeps the price inside #faq, and answers custody/BYO-AI/billing plus the launched open-source entry', () => {
  const page = pageByPath('/faq');
  assert.ok(page, '/faq missing from ALL_MARKETING_PAGES');
  assert.ok(isPublicPath('/faq'), '/faq must be in PUBLIC set');
  assert.ok(!pageByPath('/open-source'), 'no /open-source page may be imported with the launch assets');

  const html = renderMarketingPage(page, OPTS);
  assert.ok(html.includes(PRODUCT_NAME), '/faq must render PRODUCT_NAME');
  assert.ok(!/Vertical Agent/i.test(html), '/faq must not leak Vertical Agent');
  const OSS_ANSWER = 'Yes — AGPL-3.0, free to self-host from github.com/DevMarcosgil/rankhub-oss. Hosted at $37/mo is the same product, run for you. Forks must rename under the trademark policy.';
  assert.ok(html.includes('Is RankHub open source?'), '/faq must carry the open-source question');
  assert.ok(html.includes(OSS_ANSWER), '/faq must carry the launched open-source answer');
  const closedHtml = html.replaceAll(OSS_ANSWER, '').replaceAll('Is RankHub open source?', '');
  assert.doesNotMatch(html, DEAD_RE, '/faq must not contain dead prices');
  assert.doesNotMatch(closedHtml, STALE_GUARD, '/faq must not carry the open-source model outside the launched entry');
  assert.doesNotMatch(html, TERRITORY_CAP_RE, '/faq must not mention territory cap');
  assert.doesNotMatch(html, DARK_CLAIMS_RE, '/faq must not claim dark-flagged features are live');

  const faqAt = html.indexOf('id="faq"');
  const faqTitleAt = html.indexOf('Frequently asked questions', faqAt);
  assert.ok(faqAt > 0 && faqTitleAt > faqAt, '/faq must render #faq section with heading');
  assert.ok(!html.slice(0, faqAt).includes('$'), '/faq must have zero $ before id="faq"');
  assert.ok(!html.slice(0, faqTitleAt).includes('$'), '/faq must have zero $ before FAQ heading');

  const faqBody = html.slice(faqAt);
  assert.ok(faqBody.includes('$37'), '/faq must state $37 inside #faq');
  assert.match(faqBody, /\.md/, 'answers data custody (.md files)');
  assert.match(faqBody, /export/i, 'answers data export');
  assert.match(faqBody, /suspend/i, 'cancel suspends rather than deletes');
  assert.match(faqBody, /never delete|does not delete|without deleting/i, 'cancel never deletes');
  assert.match(faqBody, /MCP/, 'BYO-AI over MCP');
  assert.match(faqBody, /scoped/i, 'scoped keys');
  assert.match(faqBody, /approval/i, 'human approvals');
  assert.match(faqBody, /no AI credit meter|without an AI credit meter|no credit meter/i, 'no AI credit meter');
  assert.match(faqBody, /Polymath/, 'Polymath built in');
  assert.match(faqBody, /Zettle/, 'Zettle built in');
  assert.match(faqBody, /TestFlight/, 'iOS is via TestFlight today');
  assert.match(faqBody, /Google Play listing as setup completes/, 'Google Play listing is in setup, not live');
  assert.match(faqBody, /per workspace/i, 'per-workspace pricing');
  assert.match(faqBody, /no per-seat/i, 'no per-seat charges');

  // Footer links to /faq and /changelog on marketing pages.
  assert.ok(html.includes('href="/faq"'), 'footer links /faq');
  assert.ok(html.includes('href="/changelog"'), 'footer links /changelog');
});

test('/es/faq mirrors /faq in Spanish under the same closed model (price lives on /es/pricing)', () => {
  const page = pageByPath('/es/faq');
  assert.ok(page, '/es/faq missing from catalog');
  assert.ok(MARKETING_PAGES_ES.some((p) => p.path === '/es/faq'), '/es/faq must live in MARKETING_PAGES_ES');
  assert.ok(isPublicPath('/es/faq'), '/es/faq must be in PUBLIC set');

  const html = renderMarketingPage(page, OPTS);
  assert.ok(html.includes('<html lang="es">'), '/es/faq must render lang="es"');
  assert.ok(html.includes('hreflang="en"'), '/es/faq must carry the en alternate');
  const enHtml = renderMarketingPage(pageByPath('/faq'), OPTS);
  assert.ok(enHtml.includes('hreflang="es"'), '/faq must carry the es alternate');
  assert.ok(enHtml.includes(`href="${OPTS.origin}/es/faq"`), '/faq es alternate must point at /es/faq');

  assert.ok(!/RankHub|Vertical Agent/i.test(html), '/es/faq must not leak RankHub or Vertical Agent');
  assert.doesNotMatch(html, DEAD_RE, '/es/faq must not contain dead prices');
  assert.doesNotMatch(html, STALE_GUARD, '/es/faq must not carry the held open-source model');
  assert.doesNotMatch(html, TERRITORY_CAP_RE, '/es/faq must not mention territory cap');
  assert.doesNotMatch(html, DARK_CLAIMS_RE, '/es/faq must not claim dark-flagged features are live');
  assert.ok(!html.includes('$'), '/es/faq stays price-free; the figure lives on /es/pricing');

  const faqAt = html.indexOf('id="faq"');
  assert.ok(faqAt > 0, '/es/faq must render #faq section');
  assert.ok(html.indexOf('Preguntas frecuentes', faqAt) > faqAt, '/es/faq must render the Spanish FAQ heading');
  const faqBody = html.slice(faqAt);
  assert.match(faqBody, /\.md/, 'ES answers data custody (.md files)');
  assert.match(faqBody, /export/i, 'ES answers data export');
  assert.match(faqBody, /suspend/i, 'ES cancel suspends rather than deletes');
  assert.match(faqBody, /MCP/, 'ES BYO-AI over MCP');
  assert.match(faqBody, /Polymath/, 'ES Polymath built in');
  assert.match(faqBody, /Zettle/, 'ES Zettle built in');
  assert.match(faqBody, /App Store/, 'ES sold through the App Store');
  assert.match(faqBody, /Google Play/, 'ES sold through Google Play');
});

test('/changelog renders cleanly, is public, links /faq & /changelog, and is added to sitemap.xml route', async () => {
  const { renderPublicChangelog, PUBLIC_CHANGELOG_ENTRIES } = await import('../src/marketing/changelog.js');
  assert.ok(isPublicPath('/changelog'), '/changelog must be in PUBLIC set');
  assert.ok(Array.isArray(PUBLIC_CHANGELOG_ENTRIES) && PUBLIC_CHANGELOG_ENTRIES.length >= 4);

  const html = renderPublicChangelog(OPTS);
  assert.match(html, /^<!doctype html>/i);
  assert.ok(html.includes('/static/marketing.css'), 'uses shared /static/marketing.css');
  assert.ok(html.includes(PRODUCT_NAME), 'renders PRODUCT_NAME');
  assert.ok(!/RankHub|Vertical Agent/i.test(html), 'no RankHub or Vertical Agent leakage');
  assert.doesNotMatch(html, DEAD_RE, 'no dead prices');
  assert.doesNotMatch(html, STALE_GUARD, 'no held open-source model on the changelog');
  assert.doesNotMatch(html, TERRITORY_CAP_RE, 'no territory cap');
  assert.doesNotMatch(html, DARK_CLAIMS_RE, 'no dark-flagged claims as live');
  assert.ok(!html.includes('>Open Source<'), 'changelog carries no "Open Source" link label');
  assert.ok(html.includes('href="/faq"'), 'changelog footer links /faq');
  assert.ok(html.includes('href="/changelog"'), 'changelog footer links /changelog');

  const routeSrc = readFileSync(new URL('../src/routes/marketing-pages.js', import.meta.url), 'utf8');
  assert.match(routeSrc, /\/changelog/, 'marketing-pages.js mounts /changelog');

  const seoSrc = readFileSync(new URL('../src/routes/seo-research.js', import.meta.url), 'utf8');
  assert.match(seoSrc, /\/changelog/, 'seo-research.js adds /changelog to sitemap.xml');

  // publicUrls() itself must remain untouched (do not inject /changelog into research-loop.js).
  const urls = publicUrls('https://verticalagent.app');
  assert.ok(!urls.includes('https://verticalagent.app/changelog'), 'publicUrls() untouched');
});
