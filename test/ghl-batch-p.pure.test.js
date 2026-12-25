// test/ghl-batch-p.pure.test.js - GHL Batch P (43 portal + courses rows). No database, no network: the pure rules only -
// certificate layouts, caption tracks, portal wording, per-product commission math, tiers and the outside-site script.
// Run: node scripts/quiet.mjs -- node --test test/ghl-batch-p.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { parseLayout, fillBox, frameOf, PAGE_W, PAGE_H } = await import('../src/memberships/cert-layout.js');
const { validVtt, captionLang } = await import('../src/memberships/util.js');
const { stringsFor, stringPacks } = await import('../src/memberships/strings.js');
const { certStarters } = await import('../src/memberships/courses.js');
const A = await import('../src/crm/affiliate-rules.js');

const throwsStatus = (fn, status = 400) => assert.throws(fn, (e) => e.crm === true && e.statusCode === status);

// ---------- D-A4-112: certificate layouts ----------
test('layout: a layout parses, defaults land, bad shapes are refused', () => {
  const l = parseLayout(JSON.stringify({ boxes: [{ key: 'member', text: '{{member}}', x: 396, y: 365, size: 40, bold: true }], badge_shape: 'circle' }));
  assert.equal(l.boxes.length, 1);
  assert.equal(l.boxes[0].align, 'center');
  assert.equal(l.boxes[0].color, 'accent');
  assert.equal(l.badge_shape, 'circle');
  assert.equal(parseLayout(null), null);
  assert.equal(parseLayout(''), null);
  throwsStatus(() => parseLayout('{nope'));
  throwsStatus(() => parseLayout(JSON.stringify({ boxes: [{ key: 'a', text: 'x', x: PAGE_W + 5, y: 10 }] })));
  throwsStatus(() => parseLayout(JSON.stringify({ boxes: [{ key: 'a', text: 'x' }, { key: 'a', text: 'y' }] })));
  throwsStatus(() => parseLayout(JSON.stringify({ boxes: Array.from({ length: 13 }, (_, i) => ({ key: `b${i}`, text: 'x' })) })));
  throwsStatus(() => parseLayout(JSON.stringify({ logo_url: 'http://example.com/x.png' }))); // https only
});

test('layout: fillBox fills only the certificate words', () => {
  const t = { heading: 'Certificate of Completion', member: 'Jo Lee', course: 'Roofing 101', date: '2026-11-30', code: 'ABCD2345', title: 'Roofing 101', signer_name: 'Sam', signer_title: '' };
  assert.equal(fillBox('{{member}} finished {{course}} on {{date}}', t), 'Jo Lee finished Roofing 101 on 2026-11-30');
  assert.equal(fillBox('keep {{other}} as typed', t), 'keep {{other}} as typed');
  assert.equal(frameOf('double'), 'double');
  assert.equal(frameOf('wavy'), null);
});

// ---------- D-A4-102: caption tracks ----------
test('captions: WebVTT must start with the header and carry a timing line', () => {
  const good = 'WEBVTT\n\n00:00.000 --> 00:05.000\nHello there.\n';
  assert.equal(validVtt(good), good);
  throwsStatus(() => validVtt('Hello there.'));
  throwsStatus(() => validVtt('WEBVTT\n\nno timings here'));
  assert.equal(captionLang('es'), 'es');
  throwsStatus(() => captionLang('english please'));
});

// ---------- S-093: portal wording ----------
test('strings: Spanish pack wins, missing keys and languages fall back to English', () => {
  const packs = stringPacks();
  assert.ok(packs.en && packs.es, 'English and Spanish packs ship');
  assert.ok(Object.keys(packs.es).length >= 20);
  const es = stringsFor('es-MX');
  assert.equal(es.sign_in, packs.es.sign_in);
  assert.notEqual(es.sign_in, packs.en.sign_in);
  assert.equal(stringsFor('fr').sign_in, packs.en.sign_in);
  assert.equal(stringsFor('').home, packs.en.home);
});

// ---------- S-204: certificate starters ----------
test('starters: four designs, each with heading, body words and an accent', () => {
  const s = certStarters();
  assert.equal(s.length, 4);
  assert.deepEqual(s.map((x) => x.key).sort(), ['completion', 'event', 'milestone', 'training']);
  for (const x of s) {
    assert.match(x.heading, /\S/);
    assert.match(x.body_text, /\{\{member\}\}/);
    assert.match(x.accent, /^#[0-9a-f]{6}$/i);
  }
});

// ---------- D-A5-070/073: per-product commission math ----------
const lines = [
  { product_id: 1, price_id: 11, quantity_milli: 1000, line_total_cents: 10000 },
  { product_id: 2, price_id: null, quantity_milli: 2000, line_total_cents: 5000 },
  { product_id: 3, price_id: null, quantity_milli: 1000, line_total_cents: 4000 },
];
test('product rates: price beats product, override beats campaign, fallback pays the rest', () => {
  const productRates = [
    { product_id: 1, price_id: null, rate_kind: 'percent', percent_bp: 1000, flat_cents: null }, // 10% of product 1
    { product_id: 1, price_id: 11, rate_kind: 'percent', percent_bp: 2000, flat_cents: null }, // 20% of price 11
    { product_id: 2, price_id: null, rate_kind: 'flat', percent_bp: null, flat_cents: 300 }, // $3 per unit of product 2
  ];
  const overrides = [{ product_id: 1, price_id: 11, rate_kind: 'percent', percent_bp: 5000, flat_cents: null }]; // 50%
  const fallback = () => ({ commission_kind: 'percent', percent_bp: 1000, flat_cents: null }); // 10%
  // line 1: override 50% of 10000 = 5000; line 2: flat 300 x 2 units = 600; line 3: fallback 10% of 4000 = 400
  assert.equal(A.commissionForLines(lines, { productRates, overrides, fallback }), 6000);
  // without the override the price rate pays 20% of 10000 = 2000
  assert.equal(A.commissionForLines(lines, { productRates, fallback }), 3000);
  // no rates at all: every line at the fallback
  assert.equal(A.commissionForLines(lines, { fallback }), 1900);
});

test('product rates: part payment pro-rates once, half-up percent per line', () => {
  assert.equal(A.prorate(6000, 5000, 10000), 3000);
  assert.equal(A.prorate(6000, 10000, 10000), 6000);
  assert.equal(A.prorate(6000, 0, 10000), 0);
  assert.equal(A.lineCommission({ commission_kind: 'percent', percent_bp: 1250, flat_cents: null }, { line_total_cents: 9999, quantity_milli: 1000 }), 1250); // 12.5% of 9999 = 1249.875 -> 1250
});

// ---------- D-A5-071: the second tier ----------
test('tiers: the parent earns a percent of the sub commission, half-up', () => {
  assert.equal(A.tierCents(1000, 5000), 500); // 10% of $50.00
  assert.equal(A.tierCents(333, 9999), 333); // 3.33% of 9999 = 332.96 -> 333
  assert.equal(A.tierCents(0, 5000), 0);
  assert.equal(A.tierCents(1000, 0), 0);
  assert.equal(A.tierCents(null, 5000), 0);
});

// ---------- D-A5-077: the outside-site script ----------
test('outside script: names the campaign, the cookie days and the lead endpoint', () => {
  const js = A.outsideSiteScript({ appUrl: 'https://ops.example.com/', campaignId: 7, cookieDays: 45 });
  assert.match(js, /CAMPAIGN = 7/);
  assert.match(js, /DAYS = 45/);
  assert.match(js, /https:\/\/centraltree\.pro\/affiliate\/lead/);
  assert.match(js, /rh_aff_/);
  assert.match(js, /utm_medium/);
  assert.doesNotMatch(js, /undefined/);
});
