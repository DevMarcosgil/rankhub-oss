// Ad-matched landing pages (Dec 15, 2026): one public page per competitor ad
// theme cluster, built from the features-pages blueprint + DataForSEO ads
// addendum. Pure tests: catalog completeness, renderer output, public-path
// registration, and the honesty lint (the blueprint's do-not-claim list and
// the addendum's copy bans, enforced as string checks over every page).
import test from 'node:test';
import assert from 'node:assert/strict';

import { MARKETING_PAGES, MARKETING_PAGES_ES, pageByPath } from '../src/marketing/catalog.js';
import { renderMarketingPage, renderLlmsTxt, buildAdManifest, AD_CLUSTERS } from '../src/marketing/render.js';
import { isPublicPath } from '../src/security.js';

const OPTS = { origin: 'https://ops.example.com', signupEnabled: false, member: false };
const ALL = [...MARKETING_PAGES, ...MARKETING_PAGES_ES];

test('catalog: every ad theme cluster maps to at least one page', () => {
  const covered = new Set(ALL.flatMap((p) => [p.cluster, ...(p.alsoCovers || [])]));
  for (const cluster of AD_CLUSTERS) {
    assert.ok(covered.has(cluster.id), `no page for ad cluster ${cluster.id}`);
  }
});

test('catalog: paths are unique and well-formed', () => {
  const seen = new Set();
  for (const p of ALL) {
    assert.match(p.path, /^\/[a-z0-9\-/]+$/, `bad path ${p.path}`);
    assert.ok(!seen.has(p.path), `duplicate path ${p.path}`);
    seen.add(p.path);
  }
});

test('catalog: every page carries its ad-handoff data', () => {
  for (const p of ALL) {
    assert.ok(Array.isArray(p.keywords) && p.keywords.length >= 3, `${p.path}: needs >=3 target keywords`);
    assert.ok(Array.isArray(p.adAngles) && p.adAngles.length >= 1, `${p.path}: needs the ad angles it matches`);
    assert.ok(p.cluster && typeof p.cluster === 'string', `${p.path}: needs a cluster id`);
  }
});

test('catalog: every page has complete copy (no placeholders)', () => {
  for (const p of ALL) {
    assert.ok(typeof p.eyebrow === 'string' && p.eyebrow.length >= 3, `${p.path}: eyebrow missing`);
    for (const field of ['title', 'metaDescription', 'h1', 'intro', 'ctaHeading', 'ctaBody']) {
      assert.ok(typeof p[field] === 'string' && p[field].length > 10, `${p.path}: ${field} missing/thin`);
    }
    assert.equal(p.steps.length, 3, `${p.path}: how-it-works must be 3 steps`);
    assert.ok(p.features.length >= 3, `${p.path}: needs >=3 feature blocks`);
    assert.ok(p.faqs.length >= 4, `${p.path}: needs >=4 FAQs`);
    for (const f of p.faqs) {
      assert.ok(f.q.length > 8 && f.a.length > 40, `${p.path}: FAQ too thin: ${f.q}`);
    }
    assert.ok(p.proof && p.proof.body.length > 40, `${p.path}: proof block missing/thin`);
  }
});

test('render: every page is a complete HTML doc with schema and canonical', () => {
  for (const p of ALL) {
    const html = renderMarketingPage(p, OPTS);
    assert.match(html, /^<!doctype html>/i, `${p.path}: no doctype`);
    assert.ok(html.includes(`<h1`), `${p.path}: no h1`);
    assert.ok(html.includes(`href="${OPTS.origin}${p.path}"`), `${p.path}: canonical missing`);
    assert.ok(html.includes('application/ld+json'), `${p.path}: no JSON-LD`);
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
    const types = blocks.flatMap((b) => (Array.isArray(b['@graph']) ? b['@graph'].map((g) => g['@type']) : [b['@type']]));
    assert.ok(types.includes('FAQPage'), `${p.path}: FAQPage schema missing`);
    assert.ok(types.includes('SoftwareApplication'), `${p.path}: SoftwareApplication schema missing`);
    const faq = blocks.flatMap((b) => (Array.isArray(b['@graph']) ? b['@graph'] : [b])).find((b) => b['@type'] === 'FAQPage');
    assert.equal(faq.mainEntity.length, p.faqs.length, `${p.path}: FAQ schema must carry every FAQ`);
  }
});

test('render: internal mesh links resolve to real catalog pages', () => {
  const paths = new Set(ALL.map((p) => p.path));
  for (const p of ALL) {
    for (const target of p.connects || []) {
      assert.ok(paths.has(target), `${p.path}: connects to unknown page ${target}`);
    }
    assert.ok((p.connects || []).length >= 3, `${p.path}: needs >=3 mesh links`);
  }
});

test('render: mirrored pages carry hreflang pairs both ways', () => {
  for (const es of MARKETING_PAGES_ES) {
    const enPath = es.path.replace(/^\/es/, '');
    const en = pageByPath(enPath);
    assert.ok(en, `${es.path}: English twin ${enPath} missing`);
    const esHtml = renderMarketingPage(es, OPTS);
    const enHtml = renderMarketingPage(en, OPTS);
    assert.ok(esHtml.includes('<html lang="es">'), `${es.path}: lang must be es`);
    assert.ok(esHtml.includes(`hreflang="en"`), `${es.path}: missing en alternate`);
    assert.ok(enHtml.includes(`hreflang="es"`), `${enPath}: missing es alternate`);
    assert.ok(enHtml.includes(`href="${OPTS.origin}${es.path}"`), `${enPath}: es alternate must point at the ES page`);
  }
});

test('public: every page path is reachable without a session', () => {
  for (const p of ALL) assert.ok(isPublicPath(p.path), `${p.path} is not in the PUBLIC set`);
  assert.ok(isPublicPath('/llms.txt'), '/llms.txt is not public');
});

test('honesty lint: no banned claims on any page', () => {
  const banned = [
    '#1', 'best-in-class', 'best in class', 'free trial', 'no credit card',
    'quickbooks sync', 'QuickBooks Online sync', 'aerial measurement',
    'satellite measurement', '10x faster', '27 million', '250,000',
    '$79', '$199', '$349', // the decided-but-undeployed prices must not appear as live
    'tamper-evident', // (the hash-chained work log IS shipped — Dec 20, 2026 teardown verified it against the live product; the old Wave-2 ban on claiming it is retired)
    'lorem', 'placeholder',
  ];
  for (const p of ALL) {
    const raw = renderMarketingPage(p, OPTS);
    const html = raw.toLowerCase();
    for (const b of banned) {
      assert.ok(!html.includes(b.toLowerCase()), `${p.path}: banned string present: ${b}`);
    }
    // Case-sensitive on purpose: Spanish "todo" (everything) is real copy;
    // an English TODO marker is not.
    assert.ok(!raw.includes('TODO'), `${p.path}: TODO marker present`);
  }
});

test('copy doctrine: dead prices nowhere; the price is stated only where the offer is the page', () => {
  // Marcos, Dec 15 2026: benefits lead, price late. SUPERSEDED IN PART by the
  // Dec 23, 2026 app-only model: the price IS the offer, so /pricing, the
  // Spanish pricing page and the decision-core pages (/founding, /territory,
  // /sell, /self-hosted-vs-hosted, /how-it-works) state the model in full
  // (the paid app, hosted $37). Feature/ad pages stay
  // price-free; any other page may state the hosted price only inside its FAQ
  // block (late, after the value case). The dead ladders ($49/$149/$299,
  // $79/$199/$349) and the dead Dec 16 rents ($300/$500 as OUR prices) must
  // not appear anywhere. (The one legitimate $500 left in the catalog is
  // ServiceTitan's reported "$245-$500 per tech" competitor range on
  // /pricing — it is stripped before the dead-price check.)
  const OFFER_PAGES = new Set(['/pricing', '/es/pricing', '/founding', '/territory', '/sell', '/self-hosted-vs-hosted', '/how-it-works']);
  for (const p of ALL) {
    const html = renderMarketingPage(p, OPTS).replaceAll('$245-$500', '');
    for (const dead of ['$49', '$149', '$299', '$300', '$500']) {
      assert.ok(!html.includes(dead), `${p.path}: dead price ${dead} must not appear`);
    }
    if (OFFER_PAGES.has(p.path)) continue;
    const faqAt = html.indexOf('Frequently asked questions');
    const at = html.indexOf('$37');
    assert.ok(at === -1 || (faqAt !== -1 && at > faqAt), `${p.path}: hosted $37 may only appear in/after the FAQ block`);
  }
  const pricing = renderMarketingPage(pageByPath('/pricing'), OPTS);
  assert.ok(pricing.includes('$37') && !/open source|AGPL|self[ -]?host/i.test(pricing), 'pricing page states the app-only model upfront (the price is the offer)');
});

test('pricing page shows the live prices and the flat shape', () => {
  // Dec 23, 2026: the live model is the paid app — hosted $37/mo.
  const pricing = pageByPath('/pricing');
  const html = renderMarketingPage(pricing, OPTS);
  assert.ok(html.includes('$37'), 'live hosted $37 missing');
  assert.ok(!/open source|AGPL|self[ -]?host/i.test(html), 'no held open-source offer');
  assert.match(html, /per workspace/i);
  assert.match(html, /no per-seat/i);
});

test('status-honest pages carry their status lines', () => {
  const callTracking = renderMarketingPage(pageByPath('/features/call-tracking'), OPTS);
  assert.match(callTracking, /rolling out/i);
  const gates = renderMarketingPage(pageByPath('/features/approval-gates'), OPTS);
  assert.match(gates, /in development/i);
});

test('manifest: one entry per page, clusters fully covered', () => {
  const manifest = buildAdManifest();
  assert.equal(manifest.pages.length, ALL.length);
  for (const entry of manifest.pages) {
    assert.ok(entry.path && entry.cluster && entry.keywords.length >= 3 && entry.adAngles.length >= 1);
  }
  const clusters = new Set(manifest.pages.flatMap((e) => [e.cluster, ...(e.alsoCovers || [])]));
  for (const c of AD_CLUSTERS) assert.ok(clusters.has(c.id), `manifest missing cluster ${c.id}`);
});

test('llms.txt lists every English page with its path', () => {
  const txt = renderLlmsTxt(OPTS.origin);
  for (const p of MARKETING_PAGES) assert.ok(txt.includes(`${OPTS.origin}${p.path}`), `llms.txt missing ${p.path}`);
});
