// G-05 AEO pack pure tests: the four pillars, the GSC import shape (the exact output of
// the fleet gsc-generative-ai.mjs pull script), and the no-blended-score rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewVelocity, citationConsistency, normalizeGscImport, gscSection, buildAeoPack } from '../src/seo/aeo-pack.js';

const NOW = new Date('2026-12-27T12:00:00Z').getTime();
const daysAgo = (d, rating = 5) => ({ rating, review_time: new Date(NOW - d * 86400000).toISOString(), owner_answer: 'thanks' });

test('reviewVelocity: windows, pace, rating floor and reply rate', () => {
  const rows = [daysAgo(1), daysAgo(5), daysAgo(10), daysAgo(20, 4), daysAgo(40), daysAgo(50, 3)];
  const v = reviewVelocity(rows, NOW);
  assert.equal(v.status, 'measured');
  assert.equal(v.last28, 4); assert.equal(v.prev28, 2); assert.equal(v.delta28, 2);
  assert.equal(v.perWeek28, 1);
  assert.equal(v.avgRating, 4.5);
  assert.equal(v.replyRate, 100);
  assert.deepEqual(v.alerts, []); // exactly at the floor and at pace: no alert
  const slow = reviewVelocity([daysAgo(2, 4)], NOW);
  assert.equal(slow.alerts.length, 2); // under 4.5 stars AND under pace
  assert.equal(reviewVelocity([], NOW).status, 'unmeasured');
});

test('citationConsistency: consistent share is match/found, coverage is found/checked', () => {
  const c = citationConsistency({ listingSummary: { checked: 80, found: 40, match: 30, mismatch: 5 }, tracker: { tracked: 17, live: 9 } });
  assert.equal(c.status, 'measured');
  assert.equal(c.consistentPct, 75); assert.equal(c.coveragePct, 50);
  assert.equal(c.live, 9); assert.equal(c.tracked, 17);
  assert.equal(c.alerts.length, 1);
  assert.equal(citationConsistency({}).status, 'unmeasured');
  assert.equal(citationConsistency({ tracker: { tracked: 3, live: 1 } }).consistentPct, null);
});

const SCRIPT_OUTPUT = {
  ok: true, generatedAt: '2026-12-26T00:00:00Z', authPair: 'GSC_REFRESH_TOKEN',
  sites: [{ siteUrl: 'sc-domain:example-roofing.com', permission: 'siteOwner' }],
  results: {
    'sc-domain:example-roofing.com': {
      siteUrl: 'sc-domain:example-roofing.com',
      baseline: { window: '2026-05-18..2026-12-24', totals: { clicks: 120, impressions: 4000 }, pages: [] },
      period: { window: '2026-11-27..2026-12-24', totals: { clicks: 14, impressions: 1000 }, pages: [{ page: 'https://example-roofing.com/', clicks: 10, impressions: 700, ctr: 0.0143 }, { page: 'https://example-roofing.com/x', clicks: 4, impressions: 300, ctr: 0.0133 }] },
      periodAiShare: { clicks: 0.14, impressions: 0.326, overallTotals: { clicks: 100, impressions: 3067 } },
    },
    'sc-domain:other.example': { siteUrl: 'sc-domain:other.example', period: { window: '2026-11-27..2026-12-24', totals: { clicks: 1, impressions: 2 }, pages: [] }, periodAiShare: { clicks: 0.5, impressions: 0.5, overallTotals: { clicks: 2, impressions: 4 } } },
  },
};

test('normalizeGscImport: script output picks the project property, AI stays a subset', () => {
  const n = normalizeGscImport(SCRIPT_OUTPUT, 'example-roofing.com');
  assert.equal(n.siteUrl, 'sc-domain:example-roofing.com');
  assert.equal(n.windowStart, '2026-11-27'); assert.equal(n.windowEnd, '2026-12-24');
  assert.equal(n.aiClicks, 14); assert.equal(n.aiImpressions, 1000);
  assert.equal(n.overallClicks, 100); assert.equal(n.overallImpressions, 3067);
  assert.equal(n.shareClicks, 0.14); assert.equal(n.shareImpressions, 0.326);
  assert.equal(n.pages.length, 2);
  assert.equal(n.baseline.clicks, 120);
  const fromString = normalizeGscImport(JSON.stringify(SCRIPT_OUTPUT), 'example-roofing.com');
  assert.equal(fromString.aiImpressions, 1000);
  assert.throws(() => normalizeGscImport('not json'), /not valid JSON/);
  assert.throws(() => normalizeGscImport({ results: { 'sc-domain:x.example': { error: 'boom' } } }), /boom/);
});

test('gscSection: shares become percents; a verified zero alerts instead of hiding', () => {
  const s = gscSection(normalizeGscImport(SCRIPT_OUTPUT, 'example-roofing.com'));
  assert.equal(s.shareClicksPct, 14); assert.equal(s.shareImpressionsPct, 32.6);
  assert.deepEqual(s.alerts, []);
  const zero = gscSection({ siteUrl: 'sc-domain:z.example', period: { window: '2026-11-27..2026-12-24', totals: { clicks: 0, impressions: 0 }, pages: [] }, periodAiShare: { clicks: null, impressions: null, overallTotals: { clicks: 9, impressions: 90 } } });
  assert.equal(zero.aiImpressions, 0);
  assert.equal(zero.alerts.length, 1);
  assert.equal(gscSection(null).status, 'unmeasured');
});

test('buildAeoPack: four pillars, no blended score, unmeasured pillars name their first step', () => {
  const empty = buildAeoPack({ now: NOW });
  assert.equal(empty.pillars.length, 4);
  assert.equal(empty.measuredCount, 0);
  assert.ok(empty.pillars.every((p) => p.status === 'unmeasured' && p.fixes.length >= 1));
  assert.ok(!('score' in empty));

  const full = buildAeoPack({
    now: NOW,
    gbp: { score: 82, measured: 11, total: 13, checks: [{ id: 'photos', label: 'Photos (10+)', status: 'fail', detail: '3 photo(s)' }] },
    reviews: [daysAgo(1), daysAgo(3), daysAgo(9), daysAgo(15)],
    citations: { listingSummary: { checked: 80, found: 40, match: 38, mismatch: 2 }, tracker: { tracked: 17, live: 12 } },
    gsc: normalizeGscImport(SCRIPT_OUTPUT, 'example-roofing.com'),
  });
  assert.equal(full.measuredCount, 4);
  assert.equal(full.pillars[0].headline, '82 / 100 over the 11 of 13 checks that have data');
  assert.ok(full.nextActions.some((a) => a.pillar === 'GBP completeness'));
  assert.match(full.evidence, /28\.6%/);
});
