// Founding pre-sell page ($37 launch, Dec 22, 2026, Lane j) — pure tests.
// The page is STAGED: these tests pin the staging contract (flag off = not
// public, never in catalog/sitemap/llms, noindex), the copy doctrine (price
// only at the decision point, price only from billing config, product name
// only from src/marketing/product.js), the honesty framing (Brain/desktop are
// Founding early access, not shipped claims), and the Gate G3 math.
import test from 'node:test';
import assert from 'node:assert/strict';

import { PRODUCT_NAME } from '../src/marketing/product.js';
import {
  FOUNDING_PRESALE_PATH, FOUNDING_CHECKOUT_PATH,
  renderFoundingPresale, isQualifiedVisit, checkoutStartRate, launchPriceUsd,
} from '../src/marketing/founding-presale.js';
import { ALL_MARKETING_PAGES } from '../src/marketing/catalog.js';
import { renderLlmsTxt } from '../src/marketing/render.js';
import { isPublicPath } from '../src/security.js';
import { config } from '../src/config.js';

const html = renderFoundingPresale({ origin: 'https://verticalagent.app', priceUsd: 37 });
const htmlNoPrice = renderFoundingPresale({ origin: 'https://verticalagent.app', priceUsd: null });

test('product name: HarnessBiz (chosen Dec 23, 2026) renders from the one config place', () => {
  assert.equal(PRODUCT_NAME, 'HarnessBiz', 'PRODUCT_NAME env unset in tests: HarnessBiz default expected');
  assert.ok(html.includes('HarnessBiz'), 'page uses the chosen name');
  assert.ok(!html.includes('[PRODUCT]'), 'no placeholder left');
  assert.ok(!html.includes('RankHub'), 'page never names the old brand');
});

test('staging: flag defaults off and the path is NOT public while off', () => {
  assert.equal(config.foundingPresale, false, 'FOUNDING_PRESALE must default off');
  assert.equal(isPublicPath(FOUNDING_PRESALE_PATH), false);
  assert.equal(isPublicPath(FOUNDING_CHECKOUT_PATH), false);
  assert.equal(isPublicPath('/founding'), true, 'the existing live /founding page is untouched');
});

test('staging: page is absent from the catalog, so it cannot enter sitemap.xml or llms.txt', () => {
  assert.ok(!ALL_MARKETING_PAGES.some((p) => p.path === FOUNDING_PRESALE_PATH));
  assert.ok(!renderLlmsTxt('https://verticalagent.app').includes(FOUNDING_PRESALE_PATH));
});

test('staging: page renders noindex/nofollow', () => {
  assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
});

test('structure: hero -> problem -> how -> inside -> proof -> founding offer -> FAQ, in order', () => {
  const marks = ['Turn your files into your own brain', 'The problem', 'id="how"', 'id="inside"', 'id="proof"', 'id="founding-offer"', 'id="faq"'];
  let last = -1;
  for (const m of marks) {
    const i = html.indexOf(m);
    assert.ok(i > last, `section out of order or missing: ${m}`);
    last = i;
  }
});

test('copy doctrine: no price anywhere before the Founding offer (the decision point)', () => {
  const offerAt = html.indexOf('id="founding-offer"');
  assert.ok(offerAt > 0);
  assert.ok(!html.slice(0, offerAt).includes('$'), 'no $ amount in hero/problem/how/inside/proof');
  assert.ok(html.slice(offerAt).includes('$37/month'), 'configured price appears at the offer');
});

test('copy doctrine: price comes only from config — with no configured price, no $ amount renders at all', () => {
  assert.ok(!/\$\d/.test(htmlNoPrice), 'no hard-coded price may appear when HOSTED_PRICE_USD is unset');
});

test('launch price: read from HOSTED_PRICE_USD only — never from the stale PLANS ladder', () => {
  assert.equal(launchPriceUsd({}), null);
  assert.equal(launchPriceUsd({ HOSTED_PRICE_USD: '37' }), 37);
  assert.equal(launchPriceUsd({ HOSTED_PRICE_USD: 'abc' }), null);
  assert.equal(launchPriceUsd({ HOSTED_PRICE_USD: '0' }), null);
  assert.equal(launchPriceUsd({ HOSTED_PRICE_USD: '37.5' }), null);
});

test('copy doctrine: no stale superseded prices anywhere', () => {
  for (const stale of ['$300', '$500', '$79', '$199', '$349']) {
    assert.ok(!html.includes(stale), `stale price ${stale} on the presale page`);
  }
});

test('honesty: Brain and desktop are framed as Founding early access, never as shipped', () => {
  assert.match(html, /Is the Brain finished\?/);
  assert.match(html, /not yet/i);
  assert.match(html, /being built with the Founding cohort/);
  assert.match(html, /being built with this cohort/);
  assert.ok(!/desktop app is (live|here|available now)/i.test(html));
});

test('proof: only the verified CRR facts (founded 2016, 5.0 stars, 26 Google reviews)', () => {
  assert.ok(html.includes('Acme Roofing'));
  assert.ok(html.includes('2016'));
  assert.ok(html.includes('5.0 stars'));
  assert.ok(html.includes('26 Google reviews'));
  assert.ok(!html.includes('438 tools'), 'no unverified tool counts');
});

test('founding terms: present, marked DRAFT, and matching the billing-code constants', () => {
  assert.match(html, /DRAFT/);
  assert.match(html, /locked for 24 months/);
  assert.match(html, /within 30 days of your first review session/);
  assert.match(html, /20 Founding spots/);
  assert.match(html, /January 31, 2027/);
  assert.match(html, /Maximum 3 businesses per trade per area/);
});

test('checkout: form posts to the presale checkout path with the paid-signup field contract', () => {
  assert.ok(html.includes(`action="${FOUNDING_CHECKOUT_PATH}"`));
  for (const field of ['name="name"', 'name="workspace"', 'name="email"', 'name="trade"', 'name="area"']) {
    assert.ok(html.includes(field), `checkout form missing ${field}`);
  }
  assert.ok(html.includes('<input type="hidden" name="tier" value="hosted">'));
  assert.match(html, /Start checkout/);
});

test('FAQ: covers data-on-device, BYO AI and the hosted-app answer', () => {
  assert.match(html, /Where does my data actually live\?/);
  assert.match(html, /on your own device/);
  assert.match(html, /Bring your own AI|bring my own AI/i);
  assert.match(html, /hosted app/);
  assert.ok(!/AGPL|open[ -]source|self[ -]?host/i.test(html), 'no held open-source offer');
  assert.match(html, /\.md files/);
});

test('G3 helpers: bot user agents are not qualified visits', () => {
  assert.equal(isQualifiedVisit('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'), true);
  assert.equal(isQualifiedVisit('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), false);
  assert.equal(isQualifiedVisit('HeadlessChrome/120.0'), false);
  assert.equal(isQualifiedVisit(''), false);
});

test('G3 helpers: rate is unreadable below 200 qualified visits and passes at exactly 2.5%', () => {
  assert.equal(checkoutStartRate({ qualifiedVisits: 199, checkoutStarts: 50 }).ready, false);
  const at = checkoutStartRate({ qualifiedVisits: 200, checkoutStarts: 5 });
  assert.equal(at.ready, true);
  assert.equal(at.rate, 0.025);
  assert.equal(at.passes, true);
  assert.equal(checkoutStartRate({ qualifiedVisits: 200, checkoutStarts: 4 }).passes, false);
});
