// Research loop rules. No database and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePositions } from '../src/engines/ranktrack.js';
import {
  organicRows, advanceIssues, strikingFromRank, strikingFromGsc, rankWorkTransition,
  joinPages, locationTimeline, planBundle, gapRowsFromCache, robotsTxt, sitemapXml, publicUrls,
  addDays, inStrikingBand,
} from '../src/engines/research-loop.js';

function serp(n, ourRank) {
  const items = [];
  for (let i = 1; i <= n; i++) {
    const domain = i === ourRank ? 'www.ours.example' : `other-${i}.example`;
    items.push({ type: 'organic', rank_group: i, rank_absolute: i, domain, url: `https://${domain}/p/${i}`, title: `Title ${i}` });
  }
  items.push({ type: 'paid', rank_group: 1, domain: 'ads.example', url: 'https://ads.example/' });
  return { item_types: ['organic', 'paid'], items };
}

test('a rank result keeps every organic row, and the top-10 summary stays the first 10', () => {
  const result = serp(15, 12);
  const rows = organicRows(result, 'ours.example');
  assert.equal(rows.length, 15);
  assert.equal(rows[11].own, true);
  assert.equal(rows[11].rank, 12);
  assert.equal(rows[0].own, false);
  const parsed = parsePositions(result, 'ours.example');
  assert.equal(parsed.rows.length, 15);
  assert.equal(parsed.top10.length, 10);
  assert.equal(parsed.position, 12);
  assert.equal(parsed.top10.some((t) => t.domain === 'ours.example'), false);
  assert.equal(organicRows({ items: [null, { type: 'organic' }, { type: 'organic', rank_group: 1, domain: 'a.example', url: 'https://a.example' }, { type: 'organic', rank_group: 1, domain: 'dup.example' }] }, 'a.example').length, 1);
});

test('issue history: open, fixed, regressed, and muted stays muted', () => {
  const first = advanceIssues([], [
    { ruleId: 'title_missing', url: 'https://a.example/x', severity: 'error', detail: 'no title' },
  ], { crawlId: 1 });
  assert.equal(first.work.length, 1);
  assert.equal(first.work[0].action, 'open');
  assert.equal(first.events[0].kind, 'issue_opened');
  const stored = first.upserts.map((u, i) => ({ ...u, id: i + 1, status: u.status }));
  const fixed = advanceIssues(stored, [], { crawlId: 2 });
  assert.equal(fixed.upserts[0].status, 'fixed');
  assert.equal(fixed.work[0].action, 'close');
  assert.equal(fixed.work[0].outcome.measured, 'absent on the next crawl');
  const back = advanceIssues(fixed.upserts, [{ ruleId: 'title_missing', url: 'https://a.example/x', severity: 'warning' }], { crawlId: 3 });
  assert.equal(back.upserts[0].status, 'regressed');
  assert.equal(back.work[0].action, 'reopen');
  const muted = advanceIssues([{ ...back.upserts[0], status: 'muted' }], [{ ruleId: 'title_missing', url: 'https://a.example/x', severity: 'error' }], { crawlId: 4 });
  assert.equal(muted.upserts[0].status, 'muted');
  assert.equal(muted.work.length, 0);
  assert.equal(muted.events.length, 0);
  const still = advanceIssues(fixed.upserts, [], { crawlId: 5 });
  assert.equal(still.events.length, 0, 'a fixed issue that stays gone does not close twice');
});

test('positions 4-20 open on-page work; top 3 closes it; dropping out reopens it', () => {
  assert.equal(inStrikingBand(3), false);
  assert.equal(inStrikingBand(4), true);
  assert.equal(inStrikingBand(20), true);
  assert.equal(inStrikingBand(20.4), false);
  assert.equal(strikingFromRank({ keyword: 'roof repair', url: 'https://a.example/r', position: 3 }), null);
  assert.equal(strikingFromRank({ keyword: 'roof repair', url: 'https://a.example/r', position: 8 }).source, 'rank');
  const open = rankWorkTransition(null, 8, 'roof repair');
  assert.equal(open.action, 'open');
  assert.equal(rankWorkTransition(8, 6, 'roof repair'), null);
  assert.equal(rankWorkTransition(8, 2, 'roof repair').action, 'close');
  assert.match(rankWorkTransition(8, 2, 'roof repair').outcome.measured, /top 3/);
  assert.equal(rankWorkTransition(8, null, 'roof repair').action, 'reopen');
  const gsc = strikingFromGsc([
    { query: 'Roof Repair', page: 'https://a.example/r', position: 4.2 },
    { query: 'roof repair', page: 'https://a.example/r', position: 4.2 },
    { query: 'brand', page: 'https://a.example/', position: 1.2 },
    { query: '', page: 'https://a.example/', position: 9 },
  ]);
  assert.equal(gsc.length, 1);
  assert.equal(gsc[0].keyword, 'roof repair');
  assert.equal(gsc[0].position, 4.2);
  assert.equal(addDays('2026-11-04', 28), '2026-12-02');
});

test('pages join on the path, and each place keeps its own timeline', () => {
  const rows = joinPages({
    labs: [{ page: 'https://www.A.example/services/', traffic: 12, keywords: 4 }],
    crawl: [{ url: 'https://a.example/services', status: 200, title: 'Services', word_count: 400 }],
    gsc: [{ page: 'https://a.example/services/', clicks: 3, impressions: 40, position: 8.24 }],
    ga4: [{ page: '/services', sessions: 9 }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path, '/services');
  assert.equal(rows[0].status, 200);
  assert.equal(rows[0].words, 400);
  assert.equal(rows[0].traffic, 12);
  assert.equal(rows[0].clicks, 3);
  assert.equal(rows[0].gscPosition, 8.2);
  assert.equal(rows[0].sessions, 9);
  const places = locationTimeline([
    { location: 'Richmond', keyword: 'roof', runAt: '2026-11-01T12:00:00Z', cells: [{ position: 1 }, { position: null }, { position: 3 }] },
    { city: 'Lexington', keyword: 'roof', runAt: '2026-11-02', cells: [{ position: 2 }] },
    { location: 'Richmond', keyword: 'roof', runAt: '2026-11-03', avg: 2 },
  ]);
  assert.deepEqual(places.map((p) => p.location), ['Lexington', 'Richmond']);
  assert.equal(places[1].points[0].avg, 2);
  assert.equal(places[1].points[0].ranked, 2);
  assert.equal(places[1].points[1].avg, 2);
});

test('a keyword plan and a stored gap become tracking, briefs and work, with no fetch', () => {
  const plan = planBundle([
    { keyword: 'Roof Repair', role: 'pillar', cluster: 'repair', volume: 100, difficulty: 20, intent: 'commercial' },
    { keyword: 'roof repair', role: 'subpage', volume: 100 },
    { keyword: '  ', role: 'subpage' },
    { keyword: 'cost to repair a roof', role: 'subpage', volume: 40 },
  ], { locationCode: 1017874 });
  assert.equal(plan.track.length, 2);
  assert.equal(plan.track[0].locationCode, 1017874);
  assert.equal(plan.briefs.length, 2);
  assert.match(plan.briefs[0].body, /Keyword: roof repair/);
  assert.match(plan.tasks[0].title, /pillar/);
  assert.match(plan.tasks[1].title, /Cover/);
  const gaps = gapRowsFromCache([{
    tasks: [{ result: [{ items: [
      { keyword_data: { keyword: 'Storm Damage', keyword_info: { search_volume: 50 } }, first_domain_serp_element: { rank_group: 4 } },
      { keyword_data: { keyword: 'storm damage' }, first_domain_serp_element: { rank_group: 6 } },
    ] }] }],
  }]);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].source, 'gap');
  assert.equal(gaps[0].baseline.volume, 50);
  assert.equal(gaps[0].baseline.competitorPosition, 4);
  assert.deepEqual(gapRowsFromCache([]), []);
  assert.deepEqual(gapRowsFromCache([{ tasks: [{ result: [{ items: [{ keyword_data: { keyword: 'no rank' } }] }] }] }]), []);
});

test('gap rows we already rank for are not work', async () => {
  const { gapWork } = await import('../src/engines/research-loop.js');
  assert.deepEqual(gapWork([{ keyword: 'we rank', ourPosition: 2, competitorPosition: 4 }]), []);
  assert.equal(gapWork([{ keyword: 'Missing', competitorPosition: 9, volume: 10 }]).length, 1);
});

test('public robots.txt and sitemap.xml name only the public pages', () => {
  const robots = robotsTxt({ origin: 'https://ops.example.com' });
  assert.match(robots, /^User-agent: \*/);
  assert.match(robots, /Disallow: \/api\//);
  assert.match(robots, /Sitemap: https:\/\/centraltree\.pro\/sitemap\.xml/);
  const urls = publicUrls('https://ops.example.com');
  // d53c239af added /verticalagent, /terms, /privacy, and /download to publicUrls (pinned by test/website.facts.pure.test.js).
  assert.deepEqual(urls, ['/', '/login', '/signup', '/verticalagent', '/terms', '/privacy', '/download'].map((p) => `https://ops.example.com${p}`));
  const xml = sitemapXml(urls);
  assert.match(xml, /<loc>https:\/\/centraltree\.pro\/login<\/loc>/);
  assert.doesNotMatch(xml, /seo\/research-desk/);
  assert.match(sitemapXml(['https://a.example/?q=1&x=2']), /q=1&amp;x=2/);
});
