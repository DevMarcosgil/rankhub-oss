// GBP audit scoring: Paige blocks + bible rules from a recorded-shape profile (DataForSEO google_business_info).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreGbpAudit, siteFacts, ESTIMATED_TOTAL } from '../src/harvest/gbp-audit.js';

const NOW = Date.parse('2026-09-29T12:00:00Z');
const info = {
  title: 'Workspace Owner Realtor- KW Commonwealth', category: 'Real estate agent', additional_categories: null, is_claimed: true, phone: '+1 555-010-0100', url: 'https://acmeproperty.example/', domain: 'acmeproperty.example',
  address: '100 Main St, Sampletown, KY 40001', address_info: { city: 'Beattyville' }, total_photos: 6, questions_and_answers_count: null, book_online_url: null,
  description: 'Workspace Owner is a REALTOR with Keller Williams Commonwealth, based in Beattyville and serving Lee, Powell, Wolfe, Estill and Owsley counties. Call 555-010-0100.',
  rating: { value: 5, votes_count: 5 }, attributes: { available_attributes: { accessibility: ['has_wheelchair_accessible_parking'] } },
  work_time: { work_hours: { timetable: { sunday: null, monday: [{ open: 1 }], tuesday: [{ open: 1 }], wednesday: [{ open: 1 }], thursday: [{ open: 1 }], friday: [{ open: 1 }], saturday: null } } },
  services: Array.from({ length: 12 }, (_, i) => ({ title: `Service ${i}`, snippet: null })),
};

test('a thin profile scores low, unmeasured checks earn 0 and are listed', () => {
  const r = scoreGbpAudit({ info, updates: [], reviews: { items: [] }, site: null, now: NOW });
  assert.equal(r.outOf, 100);
  assert.equal(r.blocks.length, 9);
  assert.equal(r.blocks.reduce((n, b) => n + b.points, 0), 100);
  assert.ok(r.score > 5 && r.score < 60, `score ${r.score}`);
  assert.ok(r.unmeasured.length > 10);
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by['P-A1'].status, 'pass');
  assert.equal(by['P-A4'].status, 'fail');
  assert.equal(by['P-C1'].status, 'fail');
  assert.equal(by['P-D1'].earned, 1.2, '6 of 20 photos earns 30% of 4 points');
  assert.equal(by['P-B3'].status, 'fail');
  assert.equal(by['P-A2'].measured, false);
  assert.ok(r.failing.every((c) => c.measured && c.status !== 'pass'));
  assert.ok(r.failing[0].fix, 'failing checks carry fix text');
});

test('bible rules: name tagline and description limit are judged, post rules are gated at publish', () => {
  const r = scoreGbpAudit({ info, updates: [], reviews: { items: [] }, site: null, now: NOW });
  const b = Object.fromEntries(r.bible.map((x) => [x.id, x]));
  assert.equal(b['BIBLE:B4.3'].status, 'fail', 'dash-suffix name');
  assert.equal(b['BIBLE:B4.1'].status, 'pass');
  assert.equal(b['BIBLE:B1.1'].status, 'gate');
  assert.equal(b['BIBLE:B6.1'].status, 'manual');
  assert.ok(r.bibleFailing.some((x) => x.id === 'BIBLE:B4.3' && x.fix));
});

test('reviews, posts and the website move the score', () => {
  const day = (n) => new Date(NOW - n * 86400000).toISOString().replace('T', ' ').replace('Z', ' +00:00');
  const reviews = { items: Array.from({ length: 9 }, (_, i) => ({ timestamp: day(i * 5 + 1), review_text: 'Great realtor in Beattyville', owner_answer: 'Thank you' })) };
  const updates = Array.from({ length: 6 }, (_, i) => ({ timestamp: day(i * 4 + 1) }));
  const page = { status: 200, error: null, finalUrl: 'https://acmeproperty.example/', html: '<html><head><script type="application/ld+json">{"@type":["RealEstateAgent","Organization"],"sameAs":["https://x.test"]}</script></head><body>Acme Property Group Beattyville call (555) 010-0100</body></html>' };
  const site = siteFacts(page, info);
  const r = scoreGbpAudit({ info: { ...info, total_photos: 25, additional_categories: ['Real estate consultant'] }, updates, reviews, site, now: NOW });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by['P-C1'].status, 'pass');
  assert.equal(by['P-E1'].status, 'pass');
  assert.equal(by['P-E3'].status, 'pass');
  assert.equal(by['P-E5'].status, 'pass');
  assert.equal(by['P-F1'].status, 'pass');
  assert.equal(by['P-H2'].status, 'pass');
  assert.equal(by['P-D1'].status, 'pass');
  assert.ok(r.score > 45, `score ${r.score}`);
});

test('a review burst fails E5 and a dead website fails NAP', () => {
  const ts = '2026-09-20 10:00:00 +00:00';
  const reviews = { items: Array.from({ length: 6 }, () => ({ timestamp: ts, review_text: 'ok' })) };
  const r = scoreGbpAudit({ info, updates: [], reviews, site: siteFacts({ status: 500, error: null, html: '' }, info), now: NOW });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by['P-E5'].status, 'fail');
  assert.equal(by['P-F1'].status, 'fail');
  assert.equal(r.bible.find((b) => b.id === 'BIBLE:B5.1').status, 'fail');
});

test('cost estimate is stated', () => assert.equal(ESTIMATED_TOTAL, 0.009));
