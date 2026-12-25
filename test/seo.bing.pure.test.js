// Bing lane (2026-11-30): Webmaster stats adapter normalizers, the SSRF/allowlist guard, Bing rows
// in the SEO optimizer queue, and the IndexNow crawl-diff helper. Pure: no DB, no network — the
// transport is injected and fixtures follow the documented Bing Webmaster API response shapes.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const bing = await import('../src/integrations/bing.js');
const { buildQueue } = await import('../src/seo/optimizer.js');
const { newUrls } = await import('../src/engines/indexnow-events.js');

test('bingDate: parses /Date(ms)/, tz-suffixed and ISO forms', () => {
  assert.equal(bing.bingDate('/Date(1767225600000)/'), '2026-01-01');
  assert.equal(bing.bingDate('/Date(1767225600000-0500)/'), '2026-01-01');
  assert.equal(bing.bingDate('2026-01-02T03:04:05Z'), '2026-01-02');
  assert.equal(bing.bingDate('nonsense'), null);
  assert.equal(bing.bingDate(null), null);
});

test('buildStatsUrl: allowlist + fixed host; apikey is a query param, never logged by us', () => {
  const u = bing.buildStatsUrl('GetQueryStats', { siteUrl: 'https://example.com/' }, 'KEY');
  assert.equal(u.hostname, 'ssl.bing.com');
  assert.ok(u.pathname.endsWith('/GetQueryStats'));
  assert.throws(() => bing.buildStatsUrl('DeleteSite', {}, 'KEY'), /not allowed/);
  assert.throws(() => bing.buildStatsUrl('GetUrlLinks', {}, 'KEY'), /not allowed/); // links live in bing-wmt.js, not here
});

test('normalizeQueryStats: aggregates days, impressions-weighted position, ctr recomputed', () => {
  const rows = bing.normalizeQueryStats([
    { Query: 'roof repair richmond ky', Clicks: 2, Impressions: 100, AverageImpressionPosition: 8, Date: '/Date(1767225600000)/' },
    { Query: 'roof repair richmond ky', Clicks: 1, Impressions: 300, AverageImpressionPosition: 5, Date: '/Date(1767312000000)/' },
    { Query: 'gutters', Clicks: 0, Impressions: 10, AverageImpressionPosition: 18, Date: '/Date(1767225600000)/' },
  ]);
  assert.equal(rows.length, 2);
  const top = rows[0];
  assert.equal(top.query, 'roof repair richmond ky');
  assert.equal(top.clicks, 3);
  assert.equal(top.impressions, 400);
  assert.equal(top.position, (8 * 100 + 5 * 300) / 400);
  assert.equal(top.ctr, 3 / 400);
  assert.equal(top.days, 2);
});

test('normalizePageStats + normalizeRankTraffic shapes', () => {
  const pages = bing.normalizePageStats([{ Page: 'https://example.com/a', Clicks: 4, Impressions: 200, AverageImpressionPosition: 6 }]);
  assert.equal(pages[0].page, 'https://example.com/a');
  assert.equal(pages[0].ctr, 0.02);
  const traffic = bing.normalizeRankTraffic([
    { Date: '/Date(1767312000000)/', Clicks: 5, Impressions: 900 },
    { Date: '/Date(1767225600000)/', Clicks: 3, Impressions: 700 },
  ]);
  assert.deepEqual(traffic.map((r) => r.date), ['2026-01-01', '2026-01-02']);
});

test('siteCandidates: bare host then www, junk refused', () => {
  assert.deepEqual(bing.siteCandidates('https://www.Example.com/x'), ['https://example.com/', 'https://www.example.com/']);
  assert.deepEqual(bing.siteCandidates(''), []);
});

test('bingStats: needs_credentials without a key, and no request is made', async () => {
  let called = 0;
  await assert.rejects(
    bing.bingStats('example.com', { env: {}, http: async () => { called += 1; throw new Error('must not be called'); } }),
    (e) => e.code === 'needs_credentials',
  );
  assert.equal(called, 0);
});

test('bingStats: NotAuthorized maps to code not_authorized', async () => {
  const http = async () => ({ ok: false, status: 400, json: async () => ({ Message: 'ERROR!!! NotAuthorized' }) });
  await assert.rejects(
    bing.bingStats('example.com', { env: { BING_WEBMASTER_API_KEY: 'k' }, http }),
    (e) => e.code === 'not_authorized',
  );
});

test('queue: Bing rows become bing-tagged actions; Google rows unchanged without Bing inputs', () => {
  const bingQueryPages = [{ query: 'roof repair richmond ky', page: null, clicks: 3, impressions: 400, ctr: 3 / 400, position: 5.75 }];
  const q = buildQueue({ bingQueryPages, bingPages: [], titles: {}, inlinks: [], topPages: [], issues: [], brand: 'CRR' });
  assert.equal(q.length, 1);
  assert.equal(q[0].type, 'bing-striking-distance');
  assert.equal(q[0].source, 'bing');
  assert.match(q[0].title, /^Bing: push "roof repair richmond ky"/);
  // gain from Bing impressions only: 400 x (CTR@3 0.11 - CTR@6 0.05) = 24
  assert.equal(q[0].gain, 24);
  const gOnly = buildQueue({ queryPages: [{ query: 'x', page: 'https://e.com/', clicks: 1, impressions: 50, ctr: 0.02, position: 6 }], pages: [], titles: {}, inlinks: [], topPages: [], issues: [], brand: 'B' });
  assert.equal(gOnly[0].source, 'google');
  assert.equal(gOnly[0].type, 'striking-distance');
});

test('newUrls: only genuinely new URLs, deduped, capped', () => {
  assert.deepEqual(newUrls(['https://e.com/a', 'https://e.com/b', 'https://e.com/b', 'https://e.com/c'], ['https://e.com/a']), ['https://e.com/b', 'https://e.com/c']);
  assert.deepEqual(newUrls(['https://e.com/a'], [], 0), []);
  assert.equal(newUrls(['https://e.com/1', 'https://e.com/2', 'https://e.com/3'], [], 2).length, 2);
});
