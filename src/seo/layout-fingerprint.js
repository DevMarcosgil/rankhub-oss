// Layout fingerprint + redesign proposer (2026-11-30): learn how the best sites in a market
// are BUILT, then say exactly what the project's site is missing. Pure functions over fetched
// HTML — no DB, no network.
//
//   fingerprintPage({ url, html })  one page -> structured layout fingerprint: hero, ordered
//                                   sections (heading-anchored), CTAs by zone, trust signals,
//                                   services, feature flags, schema types.
//   mergeFingerprints(pages)        a site's pages -> one fingerprint (homepage leads, the
//                                   rest union in: a FAQ on a subpage still counts as having one).
//   diffFingerprints(own, comps)    consensus patterns vs the project's own fingerprint ->
//                                   gaps with competitor evidence for every claim.
//   buildProposal({...})            gaps -> prioritized moves with draft snippets, plus a full
//                                   landing-page template (HTML + CSS) implementing the
//                                   consensus layout with the project's content slots marked.
//
// Everything produced is a PROPOSAL. Nothing here is ever applied to a live site.
import * as cheerio from 'cheerio';
import { extractJsonLd } from '../engines/crawler.js';

const CTA_WORDS = /free\s+(estimate|inspection|quote|consultation)|get\s+(a\s+)?(quote|estimate)|request\s+(a\s+)?(quote|estimate|callback)|schedule|book\s+(now|online|a\b)|call\s+now|contact\s+us|get\s+started/i;
const rootOf = (host) => String(host || '').toLowerCase().replace(/^www\./, '').split('.').slice(-2).join('.');
const txt = ($, el) => $(el).text().replace(/\s+/g, ' ').trim();

// Section kinds, in the order a strong local-service page usually runs them. The classifier
// works off the segment's heading + first text; class/id hints break ties.
const SECTION_RULES = [
  ['services', /services|what we do|our work includes|roofing services|repairs we/i],
  ['testimonials', /testimonial|reviews|what (our )?(customers|clients|homeowners) say|rated/i],
  ['gallery', /gallery|our work|recent (projects|jobs)|before\s*(and|&|\/)\s*after|project photos/i],
  ['process', /how it works|our process|what to expect|step \d|the process/i],
  ['faq', /faq|frequently asked|questions/i],
  ['service-area', /areas? (we )?serve|service areas?|serving|proudly serves/i],
  ['financing', /financ|payment (plans|options)|pay over time/i],
  ['about', /about|why (choose|us)|who we are|meet the/i],
  ['cta-band', /get (a |your )?(free )?(quote|estimate)|ready to|schedule (your|a)|call today/i],
  ['contact', /contact|get in touch|request/i],
];
export const SECTION_LABELS = {
  hero: 'Hero (headline + offer + CTA)', services: 'Services grid', testimonials: 'Reviews / testimonials',
  gallery: 'Work gallery / before-after', process: 'How it works / process', faq: 'FAQ',
  'service-area': 'Service area', financing: 'Financing', about: 'About / why choose us',
  'cta-band': 'CTA band', contact: 'Contact / quote form', other: 'Other content',
};

function classifySegment(heading, text, cls) {
  const hay = `${heading} ${text.slice(0, 300)}`;
  for (const [kind, re] of SECTION_RULES) if (re.test(hay)) return kind;
  if (/hero|banner|masthead/i.test(cls)) return 'hero';
  return 'other';
}

export function fingerprintPage({ url, html } = {}) {
  const fp = {
    url: url || '', domain: '', title: null,
    hero: { h1: null, subhead: null, ctaTexts: [], hasPhone: false, hasForm: false, media: 'none' },
    sections: [], sectionKinds: [],
    ctas: [], trust: { rating: null, reviewCount: null, badges: [], heroTrust: false, testimonialCount: 0 },
    services: { count: 0, names: [] },
    features: { faq: false, gallery: false, beforeAfter: false, financing: false, emergency: false, serviceArea: false, map: false, chat: false, heroForm: false, headerPhone: false, heroCta: false, stickyBar: false },
    schemaTypes: [], wordCount: 0, imageCount: 0, videoCount: 0, formCount: 0,
  };
  if (!html) return fp;
  try { fp.domain = rootOf(new URL(url).hostname); } catch { fp.domain = ''; }
  const $ = cheerio.load(html);
  fp.title = ($('title').first().text() || '').replace(/\s+/g, ' ').trim() || null;
  fp.schemaTypes = [...new Set(extractJsonLd($).types)];
  fp.imageCount = $('img').length;
  fp.videoCount = $('video').length + $('iframe[src*="youtube"], iframe[src*="vimeo"]').length;
  fp.formCount = $('form').length;
  const bodyText = $('body').text().replace(/\s+/g, ' ').trim();
  fp.wordCount = bodyText ? bodyText.split(' ').length : 0;

  // --- trust signals (whole page, then hero separately) ---
  const ratingM = bodyText.match(/(\d(?:\.\d)?)\s*(?:★|\/\s*5\b|stars?\b)/i);
  if (ratingM) fp.trust.rating = Number(ratingM[1]);
  const revM = bodyText.match(/(\d[\d,]*)\+?\s*(?:google\s+)?reviews/i);
  if (revM) fp.trust.reviewCount = Number(revM[1].replace(/,/g, ''));
  for (const [key, re] of [['licensed', /licensed/i], ['insured', /insured/i], ['bonded', /bonded/i], ['bbb', /better business|\bBBB\b/], ['guarantee', /guarantee|warrant/i], ['since', /since\s+\d{4}/i], ['years', /\d+\s*years?\s+(of\s+)?(experience|in business)/i]]) {
    if (re.test(bodyText)) fp.trust.badges.push(key);
  }

  // --- CTAs by zone ---
  const zoneOf = (el) => {
    if ($(el).closest('header, nav').length) return 'header';
    if ($(el).closest('footer').length) return 'footer';
    return 'body';
  };
  $('a[href], button').each((_, el) => {
    const text = txt($, el);
    const href = $(el).attr('href') || '';
    let kind = 'other';
    if (/^tel:/i.test(href)) kind = 'call';
    else if (CTA_WORDS.test(text)) kind = 'quote';
    else if (el.tagName === 'BUTTON' || /contact|estimate|quote/i.test(href)) kind = 'form';
    if (kind !== 'other' || text) fp.ctas.push({ text: text.slice(0, 60), href: href.slice(0, 120), kind, zone: zoneOf(el) });
  });
  fp.features.headerPhone = fp.ctas.some((c) => c.kind === 'call' && c.zone === 'header');

  // --- heading-anchored segments inside the content scope ---
  const scope = $('main').length ? $('main') : $('body');
  const heroSeg = { kind: 'hero', heading: null, text: '', hasForm: false, hasVideo: false, hasImg: false };
  const segments = [heroSeg];
  let current = heroSeg;
  const walk = scope.find('h1, h2, p, a, form, img, video, iframe, li').toArray();
  // Simpler and sturdier than a DOM walk: iterate the scope's headings and slice text between them.
  const headings = scope.find('h1, h2').toArray();
  const h1 = scope.find('h1').first();
  fp.hero.h1 = h1.length ? txt($, h1) : null;
  heroSeg.heading = fp.hero.h1;
  // hero text = text of the block containing the h1, capped
  if (h1.length) {
    const block = h1.closest('section, div, article, header');
    const bt = block.length ? txt($, block) : '';
    heroSeg.text = bt.slice(0, 500);
    fp.hero.subhead = block.find('p').first().length ? txt($, block.find('p').first()).slice(0, 200) : null;
    fp.hero.hasForm = block.find('form').length > 0;
    fp.hero.hasPhone = block.find('a[href^="tel:"]').length > 0;
    fp.hero.media = block.find('video, iframe[src*="youtube"], iframe[src*="vimeo"]').length ? 'video' : (block.find('img').length ? 'image' : 'none');
    fp.trust.heroTrust = fp.trust.badges.length > 0 || fp.trust.rating != null;
    const heroCtas = block.find('a[href], button').toArray().map((el) => txt($, el)).filter((t) => CTA_WORDS.test(t) || /^tel:/i.test(''));
    fp.hero.ctaTexts = block.find('a[href], button').toArray().filter((el) => CTA_WORDS.test(txt($, el)) || /^tel:/i.test($(el).attr('href') || '')).map((el) => txt($, el).slice(0, 60));
    void heroCtas;
  }
  fp.features.heroCta = fp.hero.ctaTexts.length > 0;
  fp.features.heroForm = fp.hero.hasForm;
  const seenH2 = [];
  scope.find('h2').each((_, el) => {
    const heading = txt($, el);
    const block = $(el).closest('section, article, div');
    const text = block.length ? txt($, block).slice(0, 600) : heading;
    const cls = `${block.attr('class') || ''} ${block.attr('id') || ''}`;
    const kind = classifySegment(heading, text, cls);
    segments.push({ kind, heading, text: text.slice(0, 300), hasForm: block.find('form').length > 0 });
    seenH2.push(kind);
    if (kind === 'services') {
      const names = block.find('h3, li a, .card h3, .service h3').toArray().map((n) => txt($, n)).filter((t) => t && t.length < 60);
      const uniq = [...new Set(names)];
      if (uniq.length > fp.services.count) { fp.services = { count: uniq.length, names: uniq.slice(0, 24) }; }
    }
    if (kind === 'testimonials') fp.trust.testimonialCount += block.find('blockquote, .review, .testimonial').length || 1;
  });
  void walk; void headings;
  fp.sections = segments.filter((s) => s.kind !== 'hero' || s.heading || s.text);
  fp.sectionKinds = [...new Set(fp.sections.map((s) => s.kind))];

  // --- feature flags ---
  const kinds = new Set(fp.sectionKinds);
  fp.features.faq = kinds.has('faq') || fp.schemaTypes.includes('FAQPage');
  fp.features.gallery = kinds.has('gallery');
  fp.features.beforeAfter = /before\s*(and|&|\/|-)\s*after/i.test(bodyText) || fp.features.gallery && /before/i.test(bodyText);
  fp.features.financing = kinds.has('financing') || /\bfinancing available\b|payment plans/i.test(bodyText);
  fp.features.emergency = /24\s*\/\s*7|emergency (roof|repair|service)/i.test(bodyText);
  fp.features.serviceArea = kinds.has('service-area');
  fp.features.map = $('iframe[src*="google.com/maps"], iframe[src*="maps.google"]').length > 0;
  fp.features.chat = /(tawk\.to|intercom|drift|hubspot.*chat|fb-customerchat|livechat|crisp)/i.test(html);
  fp.features.stickyBar = $('[class*="sticky"], [class*="fixed-cta"], [id*="sticky"]').filter((_, el) => $(el).find('a[href^="tel:"]').length > 0).length > 0;
  return fp;
}

// Merge a site's pages: homepage leads for hero/sections; other pages union their features,
// services and schema in (a FAQ page still means the site HAS a FAQ).
export function mergeFingerprints(pages) {
  const list = (pages || []).filter(Boolean);
  if (!list.length) return fingerprintPage({});
  const base = structuredClone(list[0]);
  for (const p of list.slice(1)) {
    for (const [k, v] of Object.entries(p.features || {})) base.features[k] = base.features[k] || v;
    for (const kind of p.sectionKinds || []) if (!base.sectionKinds.includes(kind)) { base.sectionKinds.push(kind); base.sections.push(...(p.sections || []).filter((s) => s.kind === kind)); }
    base.schemaTypes = [...new Set([...base.schemaTypes, ...(p.schemaTypes || [])])];
    if ((p.services?.count || 0) > (base.services?.count || 0)) base.services = p.services;
    base.trust.badges = [...new Set([...base.trust.badges, ...(p.trust?.badges || [])])];
    if (base.trust.rating == null) base.trust.rating = p.trust?.rating ?? null;
    if (base.trust.reviewCount == null) base.trust.reviewCount = p.trust?.reviewCount ?? null;
  }
  return base;
}

const FEATURE_CHECKS = [
  ['faq', 'FAQ section (with FAQPage schema)', 'Answers the exact questions AI Overviews and voice search quote — and the objections that stall a quote request.'],
  ['gallery', 'Work gallery / project photos', 'Homeowners buy proof. A gallery of local jobs is the page furniture every strong competitor carries.'],
  ['beforeAfter', 'Before/after proof', 'The single most persuasive visual format in home services: the same roof, before and after.'],
  ['financing', 'Financing / payment plans', 'A roof is an unplanned $10k+ decision; naming the payment path in the layout removes the silent objection.'],
  ['emergency', 'Emergency / 24-7 service callout', 'Storm and leak traffic is urgent; sites that say so in the layout capture it.'],
  ['serviceArea', 'Service-area section', 'Names the towns served — the content local search and AI answers match against "near me" intent.'],
  ['map', 'Embedded map', 'A map embed anchors the business to its territory visually and reinforces the service area.'],
  ['chat', 'Chat widget', 'Captures the visitors who will not call or fill a form — a third contact channel.'],
  ['heroForm', 'Quote form in the hero', 'The shortest possible path from landing to lead: the form is on the first screen.'],
  ['headerPhone', 'Click-to-call in the header', 'The number is where a hurried visitor looks first — top of every page, tappable.'],
  ['heroCta', 'Estimate CTA in the hero', 'One clear next step on the first screen, in the offer\'s own words.'],
  ['stickyBar', 'Sticky mobile call bar', 'The call button follows the scroll on phones, where most local traffic lives.'],
];

export function consensusLayout(competitors) {
  const comps = competitors || [];
  const n = comps.length;
  const featureStats = {};
  for (const [key] of FEATURE_CHECKS) featureStats[key] = { have: comps.filter((c) => c.features?.[key]).length, of: n, domains: comps.filter((c) => c.features?.[key]).map((c) => c.domain) };
  const kindStats = {};
  for (const c of comps) (c.sectionKinds || []).forEach((k, i) => { const s = kindStats[k] || (kindStats[k] = { have: 0, positions: [] }); s.have++; s.positions.push(i); });
  const sections = Object.entries(kindStats)
    .map(([kind, s]) => ({ kind, have: s.have, of: n, medianPos: s.positions.sort((a, b) => a - b)[Math.floor(s.positions.length / 2)] }))
    .sort((a, b) => a.medianPos - b.medianPos);
  const schemaStats = {};
  for (const c of comps) for (const t of c.schemaTypes || []) schemaStats[t] = (schemaStats[t] || 0) + 1;
  return { featureStats, sections, schemaStats, count: n };
}

export function diffFingerprints(own, competitors) {
  const comps = competitors || [];
  const cons = consensusLayout(comps);
  const gaps = [];
  const share = (have) => (cons.count ? have / cons.count : 0);
  const prio = (s, conversion) => (s >= 2 / 3 ? (conversion ? 1 : 1) : s >= 1 / 2 ? 2 : 3);

  // A feature that is also a section kind (FAQ, gallery, service area, financing) is reported
  // once — as the missing section, which is the more actionable form — never twice.
  const FEATURE_SECTION_KIND = { faq: 'faq', gallery: 'gallery', serviceArea: 'service-area', financing: 'financing' };
  const missingSectionKinds = new Set(
    cons.sections.filter((s) => share(s.have) >= 1 / 2 && !own.sectionKinds?.includes(s.kind)).map((s) => s.kind));

  for (const [key, label, why] of FEATURE_CHECKS) {
    const st = cons.featureStats[key];
    if (!st || st.have === 0) continue;
    if (FEATURE_SECTION_KIND[key] && missingSectionKinds.has(FEATURE_SECTION_KIND[key])) continue;
    if (!own.features?.[key] && share(st.have) >= 1 / 2) {
      gaps.push({ type: 'missing-feature', key, priority: prio(share(st.have), ['heroCta', 'headerPhone', 'heroForm', 'stickyBar'].includes(key)), title: `Add: ${label}`, evidence: `${st.have} of ${cons.count} top competitors have it (${st.domains.join(', ')}); your site does not`, why });
    }
  }
  for (const s of cons.sections) {
    if (s.kind === 'hero' || s.kind === 'other') continue;
    if (share(s.have) >= 1 / 2 && !own.sectionKinds?.includes(s.kind)) {
      gaps.push({ type: 'missing-section', key: s.kind, priority: prio(share(s.have), s.kind === 'services' || s.kind === 'contact'), title: `Add the missing section: ${SECTION_LABELS[s.kind] || s.kind}`, evidence: `${s.have} of ${cons.count} competitors run a ${SECTION_LABELS[s.kind] || s.kind} section (typical position ${s.medianPos + 1} on the page); yours has none`, why: 'Section patterns repeat across top sites because they answer the visitor\'s questions in the order they ask them.' });
    }
  }
  // ordering: kinds both have, but the project's sits far from the consensus position
  const ownOrder = own.sectionKinds || [];
  for (const s of cons.sections) {
    const ownPos = ownOrder.indexOf(s.kind);
    if (ownPos >= 0 && Math.abs(ownPos - s.medianPos) >= 2 && share(s.have) >= 1 / 2) {
      gaps.push({ type: 'ordering', key: s.kind, priority: 3, title: `Move ${SECTION_LABELS[s.kind] || s.kind} ${ownPos > s.medianPos ? 'up' : 'down'} the page`, evidence: `Competitors place it at position ${s.medianPos + 1}; yours sits at ${ownPos + 1}`, why: 'Visitors decide in the first screens; the consensus order front-loads proof and the offer.' });
    }
  }
  // trust depth
  const compReviews = comps.map((c) => c.trust?.reviewCount || 0).filter(Boolean).sort((a, b) => a - b);
  const medianReviews = compReviews.length ? compReviews[Math.floor(compReviews.length / 2)] : null;
  if (medianReviews && (own.trust?.reviewCount || 0) < medianReviews) {
    gaps.push({ type: 'trust-gap', key: 'review-count', priority: 2, title: 'Surface your review proof like the competitors do', evidence: `Median visible review count: ${medianReviews} (from ${compReviews.length} of ${cons.count} competitors showing one); your site shows ${own.trust?.reviewCount ?? 'none found'}`, why: 'Review count is the fastest trust read a homeowner makes; if the proof exists on Google but not on the page, the page undersells the business.' });
  }
  if (cons.count > 0 && !own.trust?.heroTrust && comps.filter((c) => c.trust?.heroTrust).length >= Math.ceil(cons.count / 2)) {
    gaps.push({ type: 'trust-gap', key: 'hero-trust', priority: 1, title: 'Put trust proof in the hero, next to the offer', evidence: `${comps.filter((c) => c.trust?.heroTrust).length} of ${cons.count} competitors show rating/badges in the hero; yours shows none there`, why: 'The credibility check happens before the scroll; proof buried lower only reaches visitors already convinced.' });
  }
  // schema
  for (const [type, have] of Object.entries(cons.schemaStats)) {
    if (share(have) >= 1 / 2 && !(own.schemaTypes || []).includes(type) && /LocalBusiness|RoofingContractor|FAQPage|Review|AggregateRating|Organization/i.test(type)) {
      gaps.push({ type: 'schema-gap', key: type, priority: 2, title: `Add ${type} structured data`, evidence: `${have} of ${cons.count} competitors declare ${type}; your pages declare: ${(own.schemaTypes || []).join(', ') || 'none'}`, why: 'Structured data is how search and AI engines confirm what the business is, where it works and how it is rated.' });
    }
  }
  // services depth
  const compSvc = comps.map((c) => c.services?.count || 0).filter(Boolean).sort((a, b) => a - b);
  const medianSvc = compSvc.length ? compSvc[Math.floor(compSvc.length / 2)] : 0;
  if (medianSvc >= 4 && (own.services?.count || 0) < medianSvc) {
    gaps.push({ type: 'services-gap', key: 'services', priority: 2, title: `List more services (${own.services?.count || 0} found vs competitor median ${medianSvc})`, evidence: `Median homepage service count: ${medianSvc} (from ${compSvc.length} of ${cons.count} competitors listing services); yours names ${own.services?.count || 0}: ${(own.services?.names || []).join(', ') || '—'}`, why: 'Each named service is a searchable promise; an unnamed service is invisible to searchers and AI answers alike.' });
  }
  return gaps.sort((a, b) => a.priority - b.priority);
}

// ---------- proposal + template ----------
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');

function snippetFor(gap, brand) {
  const phone = brand.phone || '[PHONE]';
  const tel = brand.phoneTel || 'tel:[PHONE-TEL]';
  switch (gap.key) {
    case 'headerPhone': return `<a class="header-call" href="${tel}">Call ${esc(phone)}</a>`;
    case 'heroCta': return `<a class="btn btn-primary" href="/free-estimate">Get a Free Estimate</a>`;
    case 'stickyBar': return `<div class="sticky-callbar"><a href="${tel}">Call ${esc(phone)}</a><a href="/free-estimate">Free Estimate</a></div>\n/* CSS: .sticky-callbar { position: fixed; inset: auto 0 0 0; display: none; } @media (max-width: 768px) { .sticky-callbar { display: flex; } .sticky-callbar a { flex: 1; min-height: 52px; display: flex; align-items: center; justify-content: center; } } */`;
    case 'heroForm': return `<form class="hero-form" method="post" action="/free-estimate">\n  <label>Phone <input name="phone" type="tel" autocomplete="tel" required></label>\n  <label>What happened? <textarea name="details" rows="2"></textarea></label>\n  <button type="submit">Request my free estimate</button>\n</form>`;
    case 'faq': case 'FAQPage': return `<section class="faq">\n  <h2>Frequently asked questions</h2>\n  <!-- SLOT: 5-6 real questions customers ask, each answered in 40-60 plain words -->\n</section>\n<script type="application/ld+json">{ "@context": "https://schema.org", "@type": "FAQPage", "mainEntity": [ /* mirror the visible Q&A exactly */ ] }</script>`;
    case 'hero-trust': case 'review-count': return `<p class="trust-bar">★ <span data-slot="rating">[RATING]</span> from <span data-slot="review-count">[REVIEW COUNT]</span> reviews · Licensed &amp; insured · <span data-slot="guarantee">[GUARANTEE]</span></p>\n<!-- Pull the rating/count from the live Google profile at publish time; never hard-code a stale number. -->`;
    case 'LocalBusiness': case 'RoofingContractor': return `<script type="application/ld+json">\n{ "@context": "https://schema.org", "@type": "RoofingContractor", "name": "${esc(brand.name || '[BUSINESS NAME]')}", "telephone": "${esc(phone)}", "url": "https://${esc(brand.domain || '[DOMAIN]')}/", "areaServed": "[CITIES SERVED]" }\n</script>`;
    default: return '';
  }
}

export function buildTemplate({ own, competitors, brand }) {
  const cons = consensusLayout(competitors);
  const order = cons.sections.filter((s) => s.have >= Math.max(1, Math.floor(cons.count / 2))).map((s) => s.kind);
  const seq = ['hero', ...order.filter((k) => k !== 'hero' && k !== 'other')];
  if (!seq.includes('contact')) seq.push('contact');
  const name = esc(brand.name || '[BUSINESS NAME]');
  const phone = esc(brand.phone || '[PHONE]');
  const sectionHtml = (kind) => {
    switch (kind) {
      case 'hero': return `  <section class="hero">\n    <h1><!-- SLOT: hero-headline — the offer in one line, e.g. "Roof Repair in [City], Fixed Right the First Time" -->[HEADLINE]</h1>\n    <p class="hero-sub"><!-- SLOT: hero-subhead — who it is for + the promise --></p>\n    <p class="trust-bar">★ [RATING] from [REVIEW COUNT] reviews · Licensed &amp; insured</p>\n    <div class="hero-actions"><a class="btn btn-primary" href="/free-estimate">Get a Free Estimate</a><a class="btn" href="tel:${esc(brand.phoneTel || '[PHONE-TEL]')}">Call ${phone}</a></div>\n    <!-- SLOT: hero-media — a real crew/job photo or short video, width+height set -->\n  </section>`;
      case 'services': return `  <section class="services"><h2>Our services</h2><div class="grid"><!-- SLOT: one card per service actually offered — name, one-line promise, link to its page --></div></section>`;
      case 'process': return `  <section class="process"><h2>How it works</h2><ol><!-- SLOT: 3-4 steps from first call to finished job --></ol></section>`;
      case 'gallery': return `  <section class="gallery"><h2>Recent work</h2><!-- SLOT: before/after pairs of real local jobs, town named in each caption --></section>`;
      case 'testimonials': return `  <section class="reviews"><h2>What homeowners say</h2><!-- SLOT: 3-6 real reviews with first name + town; mirror the Google profile --></section>`;
      case 'service-area': return `  <section class="area"><h2>Areas we serve</h2><!-- SLOT: the towns actually served, as a list + map embed --></section>`;
      case 'financing': return `  <section class="financing"><h2>Financing &amp; payment options</h2><!-- SLOT: the real options offered --></section>`;
      case 'faq': return `  <section class="faq"><h2>Frequently asked questions</h2><!-- SLOT: real Q&A; mirror it in FAQPage schema --></section>`;
      case 'about': return `  <section class="about"><h2>Why homeowners choose ${name}</h2><!-- SLOT: the true differentiators — crew, warranty, local roots --></section>`;
      case 'cta-band': return `  <section class="cta-band"><h2>Ready when you are</h2><a class="btn btn-primary" href="/free-estimate">Get a Free Estimate</a></section>`;
      case 'contact': return `  <section class="contact"><h2>Get your free estimate</h2><form method="post" action="/free-estimate"><label>Name <input name="name" autocomplete="name" required></label><label>Phone <input name="phone" type="tel" autocomplete="tel" required></label><label>What happened? <textarea name="details" rows="3"></textarea></label><button type="submit">Request my free estimate</button></form></section>`;
      default: return `  <section class="${kind}"><h2>[${kind.toUpperCase()}]</h2><!-- SLOT: ${kind} content --></section>`;
    }
  };
  const css = `:root { --brand: #0b1f3a; --accent: #f0a840; --ink: #1a2433; --paper: #ffffff; }
* { box-sizing: border-box; } body { margin: 0; font: 16px/1.55 system-ui, sans-serif; color: var(--ink); background: var(--paper); }
header.site { display: flex; align-items: center; gap: 1rem; padding: .75rem 1rem; } header.site .header-call { margin-left: auto; font-weight: 700; }
.btn { display: inline-flex; align-items: center; min-height: 48px; padding: .6rem 1.2rem; border-radius: .5rem; border: 2px solid var(--brand); color: var(--brand); text-decoration: none; font-weight: 600; }
.btn-primary { background: var(--accent); border-color: var(--accent); color: #141414; }
.hero { padding: 3rem 1rem; background: var(--brand); color: #fff; } .hero h1 { font-size: clamp(1.8rem, 5vw, 3rem); margin: 0 0 .5rem; }
.trust-bar { font-weight: 600; } .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1rem; }
section { padding: 2rem 1rem; max-width: 1100px; margin: 0 auto; } input, textarea, select { font-size: 16px; min-height: 48px; width: 100%; }
.sticky-callbar { position: fixed; inset: auto 0 0 0; display: none; background: var(--brand); } .sticky-callbar a { flex: 1; min-height: 52px; display: flex; align-items: center; justify-content: center; color: #fff; text-decoration: none; font-weight: 700; }
@media (max-width: 768px) { .sticky-callbar { display: flex; } body { padding-bottom: 52px; } }`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name} — [PRIMARY SERVICE] in [PRIMARY CITY]</title>
<meta name="description" content="[META DESCRIPTION — the offer + city + proof, ~155 characters]">
<style>\n${css}\n</style>
</head>
<body>
<header class="site">
  <strong>${name}</strong>
  <nav aria-label="Main"><!-- SLOT: nav — Services, Reviews, Areas, FAQ, Contact --></nav>
  <a class="header-call" href="tel:${esc(brand.phoneTel || '[PHONE-TEL]')}">Call ${phone}</a>
</header>
<main>
${seq.map(sectionHtml).join('\n')}
</main>
<footer>
  <p>${name} · ${phone} · <!-- SLOT: service-area line + license number --></p>
</footer>
<div class="sticky-callbar"><a href="tel:${esc(brand.phoneTel || '[PHONE-TEL]')}">Call now</a><a href="/free-estimate">Free estimate</a></div>
</body>
</html>`;
  return { html, sectionOrder: seq };
}

export function buildProposal({ own, competitors, brand = {} }) {
  const gaps = diffFingerprints(own, competitors);
  const moves = gaps.map((g, i) => ({ rank: i + 1, ...g, snippet: snippetFor(g, brand) }));
  const template = buildTemplate({ own, competitors, brand });
  const pageFixes = moves.filter((m) => m.snippet).map((m) => ({ page: own.url || '', title: m.title, snippet: m.snippet, note: 'Draft — apply by hand in the site theme/template. Nothing is changed from RankHub.' }));
  return { moves, templateHtml: template.html, sectionOrder: template.sectionOrder, pageFixes, gapCount: gaps.length };
}
