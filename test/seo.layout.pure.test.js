// Layout fingerprint + redesign proposer (2026-11-30): pure fixture tests. A thin own-site
// page diffed against two rich competitor pages must produce the expected gaps with evidence,
// and the proposal template must implement the consensus section order with marked slots.
// No DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { fingerprintPage, mergeFingerprints, diffFingerprints, consensusLayout, buildProposal, buildTemplate } = await import('../src/seo/layout-fingerprint.js');

const competitor = (domain, reviews) => `<!doctype html><html lang="en"><head><title>${domain}</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"RoofingContractor","name":"${domain}"}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[]}</script>
</head><body>
<header><nav><a href="/services">Services</a></nav><a href="tel:+18595550100">Call (859) 555-0100</a></header>
<main>
<section class="hero">
  <h1>Roofing done right in Lexington</h1>
  <p>Licensed &amp; insured · 4.9 stars from ${reviews} reviews · lifetime workmanship guarantee</p>
  <a class="btn" href="/estimate">Get a Free Estimate</a>
  <form method="post"><label>Phone <input type="tel" name="phone"></label><button type="submit">Request my estimate</button></form>
  <img src="crew.jpg" alt="Crew at work" width="1200" height="800">
</section>
<section><h2>Our roofing services</h2>
  <div class="card"><h3>Roof repair</h3></div><div class="card"><h3>Roof replacement</h3></div>
  <div class="card"><h3>Storm damage</h3></div><div class="card"><h3>Gutters</h3></div>
  <div class="card"><h3>Metal roofing</h3></div><div class="card"><h3>Inspections</h3></div>
</section>
<section><h2>Recent work — before and after</h2><p>Before and after photos from local jobs.</p></section>
<section><h2>What homeowners say</h2><blockquote>Great crew.</blockquote><blockquote>Fast and clean.</blockquote></section>
<section><h2>Areas we serve</h2><p>Lexington, Richmond, Georgetown. 24/7 emergency roof repair.</p>
<iframe src="https://www.google.com/maps/embed"></iframe></section>
<section><h2>Financing available</h2><p>Payment plans for every budget.</p></section>
<section><h2>Frequently asked questions</h2><p>How long does a replacement take?</p></section>
</main>
<footer><p>Financing available · chat with us</p></footer>
<script src="https://embed.tawk.to/abc"></script>
</body></html>`;

const OWN = `<!doctype html><html><head><title>Thin Roofing Co</title></head><body>
<div class="wrap">
  <div><a href="/">Home</a> <a href="/about">About</a></div>
  <h1>Thin Roofing Co</h1>
  <p>We fix roofs. Call 555-010-0100 for details about our company history and the work we did last year in various places.</p>
  <img src="roof.jpg">
  <h2>About our company</h2>
  <p>Family owned. We have done roofing for a long time and take pride in our work.</p>
  <h2>Contact</h2>
  <p>Use the phone number above.</p>
</div>
</body></html>`;

test('fingerprint: the rich competitor page reads fully', () => {
  const fp = fingerprintPage({ url: 'https://barrierroofs.com/', html: competitor('barrierroofs.com', 210) });
  assert.equal(fp.domain, 'barrierroofs.com');
  assert.equal(fp.hero.h1, 'Roofing done right in Lexington');
  assert.ok(fp.features.headerPhone, 'header tel link');
  assert.ok(fp.features.heroCta, 'hero CTA');
  assert.ok(fp.features.heroForm, 'hero form');
  assert.ok(fp.features.faq, 'faq');
  assert.ok(fp.features.gallery, 'gallery via before/after section');
  assert.ok(fp.features.beforeAfter, 'beforeAfter');
  assert.ok(fp.features.financing, 'financing');
  assert.ok(fp.features.emergency, 'emergency');
  assert.ok(fp.features.serviceArea, 'service area');
  assert.ok(fp.features.map, 'map embed');
  assert.ok(fp.features.chat, 'chat widget');
  assert.equal(fp.trust.reviewCount, 210);
  assert.equal(fp.trust.rating, 4.9);
  assert.ok(fp.trust.heroTrust, 'badges in hero');
  assert.ok(fp.services.count >= 6, `services ${fp.services.count}`);
  assert.ok(fp.schemaTypes.includes('RoofingContractor') && fp.schemaTypes.includes('FAQPage'));
  assert.ok(fp.sectionKinds.includes('services') && fp.sectionKinds.includes('testimonials'));
});

test('fingerprint: the thin own page reads as thin', () => {
  const fp = fingerprintPage({ url: 'https://thin.example/', html: OWN });
  assert.equal(fp.features.headerPhone, false);
  assert.equal(fp.features.heroCta, false);
  assert.equal(fp.features.faq, false);
  assert.equal(fp.trust.reviewCount, null);
  assert.equal(fp.trust.heroTrust, false);
  assert.deepEqual(fp.schemaTypes, []);
});

test('diff: consensus gaps fire with competitor evidence, ordered by priority', () => {
  const own = fingerprintPage({ url: 'https://thin.example/', html: OWN });
  const comps = [fingerprintPage({ url: 'https://barrierroofs.com/', html: competitor('barrierroofs.com', 210) }),
    fingerprintPage({ url: 'https://roofcat.com/', html: competitor('roofcat.com', 180) })];
  const gaps = diffFingerprints(own, comps);
  const keys = gaps.map((g) => `${g.type}:${g.key}`);
  for (const want of ['missing-section:faq', 'missing-feature:headerPhone', 'missing-feature:heroCta', 'missing-section:financing', 'trust-gap:hero-trust', 'schema-gap:RoofingContractor', 'schema-gap:FAQPage', 'services-gap:services', 'trust-gap:review-count']) {
    assert.ok(keys.includes(want), `expected ${want}; got ${keys.join(', ')}`);
  }
  // a pattern that is both a feature and a section (FAQ, service area) is reported once, not twice
  assert.equal(gaps.filter((g) => g.key === 'faq').length, 1, 'faq reported once');
  assert.equal(gaps.filter((g) => g.key === 'serviceArea' || g.key === 'service-area').length, 1, 'service area reported once');
  for (const g of gaps) {
    assert.match(g.evidence, /of 2/, `${g.key} evidence names the competitor count`);
    assert.ok(g.why.length > 20, `${g.key} why`);
  }
  const prios = gaps.map((g) => g.priority);
  assert.deepEqual(prios, [...prios].sort((a, b) => a - b), 'gaps sorted by priority');
  const cons = consensusLayout(comps);
  assert.equal(cons.count, 2);
  assert.equal(cons.featureStats.faq.have, 2);
});

test('merge: a FAQ on a subpage still counts as having one', () => {
  const home = fingerprintPage({ url: 'https://thin.example/', html: OWN });
  const faqPage = fingerprintPage({ url: 'https://thin.example/faq', html: '<html><body><main><h1>Questions</h1><h2>Frequently asked questions</h2><p>Answers.</p></main></body></html>' });
  const merged = mergeFingerprints([home, faqPage]);
  assert.equal(merged.features.faq, true);
  assert.equal(merged.url, home.url, 'homepage still leads');
});

test('proposal: moves carry snippets; template implements consensus order with slots', () => {
  const own = fingerprintPage({ url: 'https://thin.example/', html: OWN });
  const comps = [fingerprintPage({ url: 'https://barrierroofs.com/', html: competitor('barrierroofs.com', 210) }),
    fingerprintPage({ url: 'https://roofcat.com/', html: competitor('roofcat.com', 180) })];
  const p = buildProposal({ own, competitors: comps, brand: { name: 'Acme Roofing', phone: '(555) 010-0100', phoneTel: 'tel:+15550100100', domain: 'acmeroofing.example' } });
  assert.ok(p.moves.length >= 8, `moves ${p.moves.length}`);
  assert.equal(p.moves[0].rank, 1);
  assert.ok(p.pageFixes.length >= 3, 'snippet-bearing moves become page fixes');
  assert.ok(p.pageFixes.every((f) => f.snippet.includes('859') || f.snippet.length > 30), 'fixes are concrete');
  const t = p.templateHtml;
  assert.match(t, /<meta name="viewport"/);
  assert.match(t, /SLOT: hero-headline/);
  assert.match(t, /\(555) 010-0100/);
  assert.ok(t.indexOf('class="hero"') < t.indexOf('class="services"'), 'hero before services');
  assert.ok(t.indexOf('class="services"') < t.indexOf('class="faq"'), 'services before faq in consensus order');
  assert.match(t, /sticky-callbar/);
  assert.match(t, /min-height: 48px/);
  assert.ok(p.sectionOrder[0] === 'hero');
  const bare = buildTemplate({ own, competitors: [], brand: {} });
  assert.ok(bare.sectionOrder.includes('contact'), 'template always lands on a contact/quote section');
});

test('empty inputs stay honest: no competitors, no gaps invented', () => {
  const own = fingerprintPage({ url: 'https://thin.example/', html: OWN });
  assert.deepEqual(diffFingerprints(own, []), []);
  const noHtml = fingerprintPage({ url: 'https://down.example/', html: null });
  assert.equal(noHtml.hero.h1, null);
  assert.deepEqual(noHtml.sectionKinds, []);
});
