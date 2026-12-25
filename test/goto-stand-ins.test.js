// D-473 review fixes: a goto-wrapped result whose page Google hid keeps only its site root, and that stand-in must never
// act as a page anywhere: not as a URL cell, not as the #1 page for Traffic Potential, not as a SERP-history row key,
// not as a page change in the summary, not as Google ranking first. Real trimmed response of 2026-11-14 where it
// matters. Pure functions; the DB pool is only opened by the modules' imports and closed at the end.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const { extractResult } = await import('../src/data/dataforseo.js');
const qt = await import('../src/tools/quick-tools.js');
const { keywordDepth } = await import('../src/tools/seo-keywords.js');
const { buildSummary } = await import('../src/engines/pt-summary.js');
const { clusterBySerp } = await import('../src/engines/serp-cluster.js');
const { whoIsFirst } = await import('../src/simple/score.js');
const { cannibalization, parsePositions } = await import('../src/engines/ranktrack.js');
const { linkOpportunities } = await import('../src/engines/internal-links.js');
const { rankUrlCell } = await import('../src/tools/seo-engines.js');

after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const ADV = () => extractResult(JSON.parse(fs.readFileSync(new URL('./fixtures/dfs/goto-organic-advanced-2026-11-14.json', import.meta.url), 'utf8')))[0];
const GOTO = (p) => `https://google.com/goto?url=${p}&gsessionid=s`;

test('SERP Checker rows: a hidden page shows "<site> · page hidden by Google", never the home page as the result URL', () => {
  const { rows } = qt.serpRows(ADV(), 'legacyservices.example');
  const organic = rows.filter((r) => r.type === 'organic');
  assert.ok(organic.length >= 8);
  for (const r of organic) {
    assert.equal(r.exact, false);
    assert.match(r.url, / · page hidden by Google$/);
    assert.doesNotMatch(r.url, /^https?:/, 'plain text, so the table renders no link');
  }
});

test('Keyword Rank Checker: our hidden page reads "legacyservices.example · page hidden by Google"; resolved, it is the page', () => {
  assert.deepEqual(qt.rankRow('commercial roofing richmond ky', ADV(), 'legacyservices.example').url, 'legacyservices.example · page hidden by Google');
  const res = ADV();
  const own = res.items.find((i) => i.type === 'organic' && i.domain === 'legacyservices.example');
  Object.assign(own, { url: 'https://legacyservices.example/commercial-roofing-services-richmond-ky/', url_exact: true });
  const row = qt.rankRow('commercial roofing richmond ky', res, 'legacyservices.example');
  assert.equal(row.position, 5);
  assert.equal(row.url, 'https://legacyservices.example/commercial-roofing-services-richmond-ky/');
});

test('SERP history: the same SERP twice shows no moves, even with two results on one site (two Facebook pages)', () => {
  const snap = qt.snapshotOf(qt.serpRows(ADV(), 'legacyservices.example').rows);
  assert.ok(snap.every((r) => r.u === null && r.x === 0), 'a stand-in is stored with no url');
  const domains = snap.map((r) => r.d);
  assert.ok(domains.length !== new Set(domains).size, 'the fixture has two results on one site');
  const diff = qt.snapshotDiff(snap, JSON.parse(JSON.stringify(snap)));
  assert.ok(diff.every((r) => r.status === 'same' && r.change === 0), JSON.stringify(diff.filter((r) => r.status !== 'same')));
  // A real move is still seen, and an old snapshot holding goto links (new every call) matches by site and title.
  const moved = qt.snapshotDiff([{ p: 1, u: null, x: 0, d: 'yelp.com', t: 'Best Roofers' }, { p: 2, u: null, x: 0, d: 'yelp.com', t: 'Top 10 Roofing' }], [{ p: 2, u: GOTO('A'), d: 'yelp.com', t: 'Best Roofers' }, { p: 1, u: GOTO('B'), d: 'yelp.com', t: 'Top 10 Roofing' }]);
  assert.deepEqual(moved.map((r) => [r.status, r.change]), [['up', 1], ['down', -1]]);
  assert.equal(moved[0].url, 'yelp.com · page hidden by Google');
  // Exact pages still match by URL.
  assert.equal(qt.snapshotDiff([{ p: 1, u: 'https://a.com/x', d: 'a.com' }], [{ p: 3, u: 'https://a.com/x/', d: 'a.com' }])[0].status, 'up');
});

test('Traffic Potential: a hidden #1 page gives no number (the home page etv would be wrong) and says why', async () => {
  const organic = ADV().items.filter((i) => i.type === 'organic');
  assert.equal(organic[0].url_exact, false);
  const d = await keywordDepth({ keyword_info: {} }, organic);
  assert.equal(d.values.trafficPotential, null);
  assert.equal(d.values.trafficPotentialUrl, null);
  const tile = d.kpis.find((k) => k.label === 'Traffic Potential');
  assert.equal(tile.na, true);
  assert.match(tile.sub, /Google hid the #1 page link \(homeadvisor\.com\)/);
});

test('summary: a keyword whose page is not known on one side is not a "page with the largest change"', () => {
  const base = { vis: 5, prevVis: 5, prevDate: '2026-11-13', potential: null, projectDomain: 'legacyservices.example' };
  const goto = buildSummary({ ...base, rows: [{ keyword: 'a', position: 5, prevPosition: 5, volume: 300, url: 'https://legacyservices.example/commercial/', prevUrl: GOTO('X') }] });
  assert.doesNotMatch(goto.text, /Page with the largest change/);
  const hidden = buildSummary({ ...base, rows: [{ keyword: 'a', position: 5, prevPosition: 5, volume: 300, url: null, prevUrl: 'https://legacyservices.example/commercial/' }] });
  assert.doesNotMatch(hidden.text, /Page with the largest change/);
  const real = buildSummary({ ...base, rows: [{ keyword: 'a', position: 2, prevPosition: 5, volume: 300, url: 'https://legacyservices.example/commercial/', prevUrl: 'https://legacyservices.example/commercial/' }] });
  assert.match(real.text, /Page with the largest change: legacyservices.example\/commercial/);
});

test('SERP clusters: stand-ins compare by site and title; a stored top 10 with no comparable entries is counted as hidden, not missing', () => {
  const now = parsePositions(ADV(), 'legacyservices.example').top10;
  const rows = [
    { keyword_id: 1, keyword: 'commercial roofing richmond ky', location_code: 1, device: 'desktop', top10: JSON.stringify(now) },
    { keyword_id: 2, keyword: 'commercial roofer richmond', location_code: 1, device: 'desktop', top10: JSON.stringify(now) },
    { keyword_id: 3, keyword: 'no titles', location_code: 1, device: 'desktop', top10: JSON.stringify(now.map(({ title, ...t }) => t)) },
    { keyword_id: 4, keyword: 'never checked', location_code: 1, device: 'desktop', top10: null },
  ];
  const res = clusterBySerp(rows, {});
  assert.equal(res.clusters.length, 1);
  assert.equal(res.clusters[0].keywords, 2);
  assert.equal(res.withoutSerp, 2);
  assert.equal(res.hidden, 1, 'keyword 3 has a stored top 10 whose links Google hid');
});

test('Simple home "who is first" skips an old google.com goto entry and names no page for a stand-in', () => {
  const row = { top10: [{ rank: 1, domain: 'google.com', url: GOTO('A') }, { rank: 2, domain: 'yelp.com', url: 'https://www.yelp.com/', exact: false }, { rank: 3, domain: 'legacyservices.example', url: 'https://legacyservices.example/a' }] };
  assert.deepEqual(whoIsFirst(row, 'legacyservices.example'), { domain: 'yelp.com', url: null });
});

test('readers of rank_runs.url: url NULL with site_url is one stand-in for cannibalization, a cell label, and no link target', () => {
  const base = { keyword: 'roof repair', location_code: 2840, device: 'desktop' };
  const stand = { ...base, run_date: '2026-11-14', url: null, position: 5, serp_features: JSON.stringify({ url_exact: false, site_url: 'https://legacyservices.example/' }) };
  assert.deepEqual(cannibalization([stand, { ...base, run_date: '2026-11-15', url: 'https://legacyservices.example/commercial/', serp_features: { url_exact: true } }]), []);
  assert.equal(cannibalization([stand, { ...base, run_date: '2026-11-15', url: 'https://other.com/x', serp_features: { url_exact: true } }]).length, 1, 'a stand-in alone still counts as one url');
  assert.equal(rankUrlCell(stand, JSON.parse(stand.serp_features)), 'legacyservices.example · page hidden by Google');
  assert.equal(rankUrlCell({ url: GOTO('A') }, {}), 'page hidden by Google');
  assert.equal(rankUrlCell({ url: 'https://legacyservices.example/a' }, {}), 'https://legacyservices.example/a');
  const pages = [{ url: 'https://legacyservices.example/about/', title: 'Roof repair experts', status: 200 }];
  assert.deepEqual(linkOpportunities(pages, [], [{ keyword: 'roof repair', url: GOTO('B'), position: 4 }]), [], 'never advise a link to a goto link');
  assert.equal(linkOpportunities(pages, [], [{ keyword: 'roof repair', url: 'https://legacyservices.example/roof-repair/', position: 4 }]).length, 1);
});
