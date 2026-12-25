// Pure rank-tracking math: CTR curve, visibility, traffic, SERP parsing, competitors,
// cannibalization and Sensor volatility. No DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ctrFor, visibility, estimatedTraffic, averagePosition, parsePositions, domainMatches, competitors, cannibalization, volatility, positionBuckets, CTR_CURVE } from '../src/engines/ranktrack.js';
import { serpFixture } from './engines.fixture.js';

test('CTR curve matches the documented numbers', () => {
  assert.deepEqual(CTR_CURVE, { 1: 0.28, 2: 0.15, 3: 0.11, 4: 0.08, 5: 0.07, 6: 0.05, 7: 0.04, 8: 0.03, 9: 0.03, 10: 0.02 });
  assert.equal(ctrFor(1), 0.28);
  assert.equal(ctrFor(10), 0.02);
  assert.equal(ctrFor(11), 0.01);
  assert.equal(ctrFor(20), 0.01);
  assert.equal(ctrFor(21), 0);
  assert.equal(ctrFor(null), 0);
  assert.equal(ctrFor(0), 0);
});

test('visibility, traffic, average position', () => {
  // (0.28 + 0.11 + 0) / 3 x 100 = 13.0
  assert.equal(visibility([1, 3, null]), 13);
  assert.equal(visibility([]), null);
  assert.equal(visibility([1]), 28);
  assert.equal(estimatedTraffic([{ position: 1, volume: 1000 }, { position: 3, volume: 500 }, { position: null, volume: 900 }, { position: 15, volume: 100 }]), 336); // 280 + 55 + 0 + 1
  assert.equal(averagePosition([1, 3, null, 8]), 4);
  assert.equal(averagePosition([null]), null);
  assert.deepEqual(positionBuckets([1, 3, 4, 10, 11, 25, 60, null]), { top3: 2, '4-10': 2, '11-20': 1, '21-50': 1, '51-100': 1, unranked: 1 });
});

test('domain matching: bare and www match, subdomains and lookalikes do not', () => {
  assert.ok(domainMatches('www.ours.example', 'ours.example'));
  assert.ok(domainMatches('ours.example', 'https://www.ours.example/'));
  assert.ok(!domainMatches('blog.ours.example', 'ours.example'));
  assert.ok(!domainMatches('ours.example.net', 'ours.example'));
});

test('parsePositions reads our organic rank, the feature flags and the top-10 from a regular SERP result', () => {
  const r = serpFixture({ ours: 'ours-roofing.example', ourRank: 3 });
  const p = parsePositions(r, 'ours-roofing.example');
  assert.equal(p.position, 3);
  assert.equal(p.rankAbsolute, 4);
  assert.equal(p.url, 'https://www.ours-roofing.example/page-3');
  assert.equal(p.featured, false, 'the snippet belongs to another domain');
  assert.deepEqual(p.top10.map((t) => t.rank), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(p.top10[2].domain, 'ours-roofing.example');
  assert.equal(p.featureFlags.ai_overview, true);
  assert.equal(p.featureFlags.local_pack, true);
  assert.equal(p.featureFlags.people_also_ask, true);
  assert.equal(p.featureFlags.video, true);
  assert.equal(p.featureFlags.knowledge_graph, false);
  assert.deepEqual(p.features.sort(), ['ai_overview', 'featured_snippet', 'local_pack', 'people_also_ask', 'video']);
  // not ranking -> null position, top10 still parsed
  const none = parsePositions(serpFixture({ ours: 'ours-roofing.example', ourRank: 3 }), 'nobody.example');
  assert.equal(none.position, null);
  assert.equal(none.top10.length, 10);
  // no result at all (40102) -> empty, no throw
  const empty = parsePositions(null, 'x.example');
  assert.equal(empty.position, null);
  assert.deepEqual(empty.top10, []);
});

test('competitors: presence score = sum(11 - rank), ours labelled', () => {
  const runs = [
    { top10: JSON.stringify([{ rank: 1, domain: 'a.example' }, { rank: 2, domain: 'ours.example' }]) },
    { top10: [{ rank: 1, domain: 'ours.example' }, { rank: 5, domain: 'a.example' }] },
  ];
  const c = competitors(runs, 'www.ours.example');
  assert.equal(c[0].domain, 'ours.example');
  assert.equal(c[0].score, 19); // 9 + 10
  assert.equal(c[0].ours, true);
  assert.equal(c[1].domain, 'a.example');
  assert.equal(c[1].score, 16); // 10 + 6
  assert.equal(c[1].avgPosition, 3);
});

test('cannibalization: two of our URLs for one keyword across days', () => {
  const runs = [
    { keyword: 'roof repair', location_code: 1, device: 'desktop', run_date: '2026-09-01', url: 'https://ours.example/roof-repair' },
    { keyword: 'roof repair', location_code: 1, device: 'desktop', run_date: '2026-09-02', url: 'https://www.ours.example/roof-repair/' },
    { keyword: 'roof repair', location_code: 1, device: 'desktop', run_date: '2026-09-03', url: 'https://ours.example/blog/roof-repair-cost' },
    { keyword: 'metal roof', location_code: 1, device: 'desktop', run_date: '2026-09-03', url: 'https://ours.example/metal' },
    { keyword: 'metal roof', location_code: 1, device: 'desktop', run_date: '2026-09-04', url: null },
  ];
  const c = cannibalization(runs);
  assert.equal(c.length, 1);
  assert.equal(c[0].keyword, 'roof repair');
  assert.equal(c[0].urls.length, 2, 'www / trailing slash variants are one URL');
  assert.equal(c[0].urls[0].days, 2);
});

test('volatility: collecting under 7 days, mean absolute move otherwise', () => {
  const top = (order) => order.map((d, i) => ({ rank: i + 1, domain: d }));
  const short = [];
  for (let d = 1; d <= 3; d++) short.push({ keyword_id: 1, run_date: `2026-09-0${d}`, top10: top(['a', 'b', 'c']) });
  const v0 = volatility(short);
  assert.equal(v0.state, 'collecting');
  assert.equal(v0.days, 3);
  assert.equal(v0.needed, 7);

  const runs = [];
  for (let d = 1; d <= 7; d++) {
    // frozen SERP for keyword 1
    runs.push({ keyword_id: 1, run_date: `2026-09-0${d}`, top10: top(['a', 'b', 'c']) });
    // keyword 2: day 7 swaps a and b (moves 1 each) and drops c (counts as 11 - 3 = 8): mean 10/3
    runs.push({ keyword_id: 2, run_date: `2026-09-0${d}`, top10: d < 7 ? top(['a', 'b', 'c']) : top(['b', 'a', 'z']) });
  }
  const v = volatility(runs);
  assert.equal(v.state, 'ok');
  assert.equal(v.days, 7);
  assert.equal(v.series.length, 6);
  assert.equal(v.series[0].value, 0);
  // day 7: kw1 moves 0,0,0 ; kw2 moves 1,1,8 -> 10 / 6 = 1.67
  assert.equal(v.series[5].value, 1.67);
  assert.equal(v.score, 1.67);
  assert.equal(v.series[5].keywords, 2);
});
