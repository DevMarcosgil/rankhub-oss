// Search Opportunities score and GA4 measurement health: pure functions, no network, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreOpportunities, normalizePageKey, percentileRanks, opportunityWindow, WEIGHTS, MIN_JOINED_PAGES } from '../src/engines/search-opportunity.js';
import { evaluateGa4Health, isInternalHost, bareHost } from '../src/engines/ga4-health.js';

test('percentile ranks follow open-seo: strictly-lower count over n-1, one value ranks 1', () => {
  assert.deepEqual(percentileRanks([1, 2, 3]), [0, 0.5, 1]);
  assert.deepEqual(percentileRanks([5]), [1]);
  assert.deepEqual(percentileRanks([]), []);
  assert.deepEqual(percentileRanks([2, 2, 4]), [0, 0, 1]);
});

test('page key joins host and path, drops query and trailing slash, refuses (not set)', () => {
  assert.equal(normalizePageKey('https://WWW.Site.com/roof/?utm=1'), 'www.site.com/roof');
  assert.equal(normalizePageKey('www.site.com/'), 'www.site.com/');
  assert.equal(normalizePageKey('(not set)'), null);
  assert.equal(normalizePageKey(''), null);
});

test('weights are the audit weights 0.5 / 0.3 / 0.2 and the minimum is 3 joined pages', () => {
  assert.deepEqual({ ...WEIGHTS }, { demand: 0.5, businessValue: 0.3, reachability: 0.2 });
  assert.equal(MIN_JOINED_PAGES, 3);
});

// Three joined pages: a (top on all three inputs), c (middle), b (bottom).
const GSC3 = [
  { page: 'https://www.s.com/a/', clicks: 10, impressions: 400, ctr: 0.025, position: 6 },
  { page: 'https://www.s.com/b', clicks: 2, impressions: 90, ctr: 0.02, position: 12 },
  { page: 'https://www.s.com/c', clicks: 4, impressions: 200, ctr: 0.02, position: 9 },
  { page: 'https://www.s.com/top', clicks: 9, impressions: 300, ctr: 0.03, position: 2 }, // outside 4..20: not a candidate
];
const GA43 = [
  { hostName: 'www.s.com', landingPage: '/a', sessions: 50, engagedSessions: 30, keyEvents: 4, engagementRate: 0.6, sessionKeyEventRate: 0.08 },
  { hostName: 'www.s.com', landingPage: '/b/', sessions: 10, engagedSessions: 4, keyEvents: 0, engagementRate: 0.4, sessionKeyEventRate: 0 },
  { hostName: 'www.s.com', landingPage: '/c', sessions: 20, engagedSessions: 10, keyEvents: 1, engagementRate: 0.5, sessionKeyEventRate: 0.04 },
];

test('score = round(100 x (0.5 demand + 0.3 business value + 0.2 reachability)) over joined pages', () => {
  const r = scoreOpportunities({ gscRows: GSC3, ga4Rows: GA43 });
  const get = (end) => r.rows.find((x) => x.page.endsWith(end));
  assert.equal(r.totalCandidateRows, 3);
  assert.equal(get('/a/').score, 100);
  assert.deepEqual(get('/a/').components, { demand: 1, businessValue: 1, reachability: 1 });
  assert.equal(get('/c').score, 50); // 0.5 x 0.5 + 0.3 x 0.5 + 0.2 x 0.5 = 0.5
  assert.equal(get('/b').score, 0);
  assert.equal(r.scoring.businessValueMetric, 'sessionKeyEventRate');
  assert.equal(r.scoring.scoringEnabled, true);
  assert.equal(r.scoredRows, 3);
  assert.equal(r.partialRows, 0);
});

test('fewer than 3 joined pages: no score for any page, real numbers kept, reason named', () => {
  const r = scoreOpportunities({ gscRows: GSC3.slice(0, 2), ga4Rows: GA43.slice(0, 2) });
  assert.equal(r.scoring.scoringEnabled, false);
  for (const row of r.rows) {
    assert.equal(row.score, null);
    assert.equal(row.status, 'partial');
    assert.ok(row.missing.includes('too_few_pages'));
    assert.deepEqual(row.components, { demand: null, businessValue: null, reachability: null });
  }
  assert.equal(r.rows.find((x) => x.page.endsWith('/a/')).impressions, 400, 'the real impressions are still on the row');
});

test('a lone page never scores 100', () => {
  const r = scoreOpportunities({ gscRows: [GSC3[0]], ga4Rows: [GA43[0]] });
  assert.equal(r.rows[0].score, null);
  assert.equal(r.scoredRows, 0);
  assert.equal(r.partialRows, 1);
});

test('engagement fallback when every joined page with a key-event count has zero key events', () => {
  const gsc = [
    { page: 'https://s.com/a', impressions: 100, clicks: 1, ctr: 0.01, position: 5 },
    { page: 'https://s.com/b', impressions: 100, clicks: 1, ctr: 0.01, position: 9 },
    { page: 'https://s.com/c', impressions: 100, clicks: 1, ctr: 0.01, position: 12 },
  ];
  const ga4 = [
    { hostName: 's.com', landingPage: '/a', sessions: 10, engagedSessions: 9, keyEvents: 0, engagementRate: 0.9, sessionKeyEventRate: 0 },
    { hostName: 's.com', landingPage: '/b', sessions: 10, engagedSessions: 2, keyEvents: 0, engagementRate: 0.2, sessionKeyEventRate: 0 },
    { hostName: 's.com', landingPage: '/c', sessions: 10, engagedSessions: 5, keyEvents: 0, engagementRate: 0.5, sessionKeyEventRate: 0 },
  ];
  const r = scoreOpportunities({ gscRows: gsc, ga4Rows: ga4 });
  assert.equal(r.scoring.engagementFallback, true);
  assert.equal(r.scoring.businessValueMetric, 'engagementRate');
  assert.equal(r.rows.find((x) => x.page.endsWith('/a')).components.businessValue, 1);
});

test('a page with no GA4 match is partial: no score, no invented component, the gap is named', () => {
  const gsc = [...GSC3.slice(0, 3), { page: 'https://s.com/unmatched', impressions: 300, clicks: 3, ctr: 0.01, position: 8 }];
  const r = scoreOpportunities({ gscRows: gsc, ga4Rows: GA43 });
  const u = r.rows.find((x) => x.page.endsWith('unmatched'));
  assert.equal(u.status, 'partial');
  assert.equal(u.score, null);
  assert.deepEqual(u.components, { demand: null, businessValue: null, reachability: null });
  assert.ok(u.missing.includes('ga4_page_match'));
  assert.equal(r.partialRows, 1);
  assert.equal(r.coverage.unmatchedGscRows, 1);
});

test('a joined page whose GA4 business metric is missing is partial and stays out of the business-value rank', () => {
  const ga4 = GA43.map((r) => (r.landingPage === '/b/' ? { ...r, sessionKeyEventRate: null } : r));
  const r = scoreOpportunities({ gscRows: GSC3.slice(0, 3), ga4Rows: ga4 });
  const b = r.rows.find((x) => x.page.endsWith('/b'));
  assert.equal(b.status, 'partial');
  assert.equal(b.score, null);
  assert.ok(b.missing.includes('sessionKeyEventRate'));
  // a and c are the only pool members: a is top (1), c is bottom (0).
  assert.equal(r.rows.find((x) => x.page.endsWith('/a/')).components.businessValue, 1);
  assert.equal(r.rows.find((x) => x.page.endsWith('/c')).components.businessValue, 0);
});

test('a null impressions value is partial and never enters the demand pool as zero', () => {
  const gsc = [GSC3[0], { ...GSC3[1], impressions: null }, GSC3[2]];
  const r = scoreOpportunities({ gscRows: gsc, ga4Rows: GA43 });
  const b = r.rows.find((x) => x.page.endsWith('/b'));
  assert.equal(b.status, 'partial');
  assert.ok(b.missing.includes('impressions'));
  assert.equal(b.components.demand, null);
  // Demand pool is a and c only: a (400) ranks 1, c (200) ranks 0. Had b entered as 0 it would shift c to 0.5.
  assert.equal(r.rows.find((x) => x.page.endsWith('/c')).components.demand, 0);
  assert.equal(r.rows.find((x) => x.page.endsWith('/a/')).components.demand, 1);
});

test('GA4 rows with no landing path or duplicate keys are counted, not silently merged', () => {
  const ga4 = [
    { hostName: 's.com', landingPage: '(not set)', sessions: 3 },
    { hostName: 's.com', landingPage: '/a', sessions: 4, engagedSessions: 1, keyEvents: 0, engagementRate: 0.25, sessionKeyEventRate: 0 },
    { hostName: 's.com', landingPage: '/a?x=1', sessions: 2, engagedSessions: 1, keyEvents: 0, engagementRate: 0.5, sessionKeyEventRate: 0 },
  ];
  const r = scoreOpportunities({ gscRows: [{ page: 'https://s.com/a', impressions: 10, clicks: 0, ctr: 0, position: 6 }], ga4Rows: ga4 });
  assert.equal(r.coverage.invalidGa4Rows, 1);
  assert.equal(r.coverage.duplicateGa4Keys, 1);
});

test('limit trims rows but the totals still count every candidate', () => {
  const gsc = [4, 5, 6].map((p, i) => ({ page: `https://s.com/p${i}`, impressions: 10 * (i + 1), clicks: 0, ctr: 0, position: p }));
  const ga4 = [0, 1, 2].map((i) => ({ hostName: 's.com', landingPage: `/p${i}`, sessions: 1, engagedSessions: 1, keyEvents: 1, engagementRate: 1, sessionKeyEventRate: 0.1 * (i + 1) }));
  const r = scoreOpportunities({ gscRows: gsc, ga4Rows: ga4, limit: 2 });
  assert.equal(r.rows.length, 2);
  assert.equal(r.totalCandidateRows, 3);
  assert.equal(r.truncated, true);
});

test('the window is 28 days ending 3 days before today (UTC)', () => {
  const w = opportunityWindow(new Date('2026-11-12T12:00:00Z'));
  assert.deepEqual(w, { startDate: '2026-10-13', endDate: '2026-11-09' });
});

test('isInternalHost: localhost, loopback, RFC 1918 ranges; a public host is not internal', () => {
  assert.equal(isInternalHost('localhost / referral'), true);
  assert.equal(isInternalHost('127.0.0.1:8080 / referral'), true);
  assert.equal(isInternalHost('10.1.2.3 / referral'), true);
  assert.equal(isInternalHost('172.20.0.1 / referral'), true);
  assert.equal(isInternalHost('172.32.0.1 / referral'), false);
  assert.equal(isInternalHost('192.168.1.5 / referral'), true);
  assert.equal(isInternalHost('google / organic'), false);
});

test('bareHost strips scheme, path, port and www', () => {
  assert.equal(bareHost('https://www.acmeroofing.example/roofing'), 'acmeroofing.example');
  assert.equal(bareHost('acmeroofing.example:443'), 'acmeroofing.example');
});

const healthyStreams = [{ name: 'properties/1/dataStreams/9', measurementId: 'G-1', enhanced: { streamEnabled: true, siteSearchEnabled: true } }];

test('health: every check passes on a healthy property, and the verdict is pass', () => {
  const e = evaluateGa4Health({
    streams: healthyStreams,
    keyEvents: [{ eventName: 'generate_lead' }],
    arrival: { last3: 40 },
    sourceRows: [{ sessionSourceMedium: 'google / organic', sessions: 900 }, { sessionSourceMedium: 'bing / organic', sessions: 100 }],
    ownDomain: 'acmeroofing.example',
  });
  assert.equal(e.verdict, 'pass');
  assert.equal(e.counts.fail, 0);
  assert.equal(e.counts.warn, 0);
  assert.equal(e.checks.length, 9);
});

test('health: no key events is fail; no arrival in 3 days is warn with the GA4 lag text, never fail', () => {
  const e = evaluateGa4Health({
    streams: healthyStreams,
    keyEvents: [],
    arrival: { last3: 0 },
    sourceRows: [{ sessionSourceMedium: 'google / organic', sessions: 500 }],
    ownDomain: 'acmeroofing.example',
  });
  assert.equal(e.verdict, 'fail');
  const arrive = e.checks.find((c) => c.id === 'data_arriving');
  assert.equal(arrive.result, 'warn');
  assert.match(arrive.value, /0 sessions in the last 3 days/);
  assert.match(arrive.value, /GA4 can lag up to 48 hours/);
  assert.equal(e.checks.find((c) => c.id === 'key_events').result, 'fail');
});

test('health: an unread arrival is warn with the reason', () => {
  const e = evaluateGa4Health({ streams: healthyStreams, keyEvents: [{ eventName: 'x' }], arrival: null, sourceRows: [], ownDomain: 'x.com', errors: { arrival: 'permission missing or the API is not enabled' } });
  assert.equal(e.checks.find((c) => c.id === 'data_arriving').result, 'warn');
  assert.match(e.checks.find((c) => c.id === 'data_arriving').value, /permission missing/);
});

test('health: (not set) share at 5% or more is warn, with the share in the value', () => {
  const e = evaluateGa4Health({
    streams: healthyStreams, keyEvents: [{ eventName: 'x' }], arrival: { last3: 1 },
    sourceRows: [{ sessionSourceMedium: '(not set)', sessions: 10 }, { sessionSourceMedium: 'google / organic', sessions: 90 }],
    ownDomain: 'x.com',
  });
  const c = e.checks.find((x) => x.id === 'not_set_share');
  assert.equal(c.result, 'warn');
  assert.match(c.value, /10 of 100 sessions \(10%\)/);
});

test('health: own-domain referral and private-network referrer are warn; case variants are warn', () => {
  const e = evaluateGa4Health({
    streams: healthyStreams, keyEvents: [{ eventName: 'x' }], arrival: { last3: 1 },
    sourceRows: [
      { sessionSourceMedium: 'www.acmeroofing.example / referral', sessions: 4 },
      { sessionSourceMedium: '192.168.0.9 / referral', sessions: 2 },
      { sessionSourceMedium: 'google / organic', sessions: 50 },
      { sessionSourceMedium: 'Google / Organic', sessions: 1 },
    ],
    ownDomain: 'acmeroofing.example',
  });
  assert.equal(e.checks.find((c) => c.id === 'self_referral').result, 'warn');
  assert.equal(e.checks.find((c) => c.id === 'internal_referral').result, 'warn');
  assert.equal(e.checks.find((c) => c.id === 'source_medium_case').result, 'warn');
});

test('health: a truncated or limited source report judges nothing: the four source checks are warn, not judged', () => {
  for (const reason of ['truncated: 2 of 5 rows read', 'Google marked the data as sampled or limited']) {
    const e = evaluateGa4Health({
      streams: healthyStreams, keyEvents: [{ eventName: 'x' }], arrival: { last3: 1 },
      sourceRows: [{ sessionSourceMedium: 'google / organic', sessions: 100 }], // clean rows, still not judged
      sourcesIncomplete: reason, ownDomain: 'x.com',
    });
    for (const id of ['self_referral', 'internal_referral', 'not_set_share', 'source_medium_case']) {
      const c = e.checks.find((x) => x.id === id);
      assert.equal(c.result, 'warn', id);
      assert.equal(c.value, `incomplete data, not judged (${reason})`, id);
    }
    assert.equal(e.sourcesJudged, false);
    assert.notEqual(e.verdict, 'pass');
  }
});

test('health: a source report that could not be read shows warn with "read failed"', () => {
  const e = evaluateGa4Health({ streams: healthyStreams, keyEvents: [{ eventName: 'x' }], arrival: { last3: 1 }, sourceRows: null, ownDomain: 'x.com' });
  assert.equal(e.checks.find((c) => c.id === 'not_set_share').value, 'incomplete data, not judged (read failed)');
});

test('health: a read that failed is warn with the reason, never a pass', () => {
  const e = evaluateGa4Health({ streams: null, keyEvents: null, arrival: null, sourceRows: null, ownDomain: 'x.com', errors: { streams: 'permission missing or the API is not enabled', keyEvents: 'permission missing or the API is not enabled', arrival: 'Google did not answer; try again later' } });
  for (const id of ['data_arriving', 'web_stream', 'enhanced_measurement', 'site_search', 'key_events', 'self_referral', 'internal_referral', 'not_set_share', 'source_medium_case']) {
    const c = e.checks.find((x) => x.id === id);
    assert.equal(c.result, 'warn', id);
    assert.match(c.value, /could not read|not read|incomplete data, not judged/, id);
  }
  assert.equal(e.counts.pass, 0);
});
