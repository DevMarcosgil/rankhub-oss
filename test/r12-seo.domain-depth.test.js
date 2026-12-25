// r12 track 6, BQ-15: Domain Overview depth. Live vs all-time links toggle (all-time = backlinks/summary with
// backlinks_status_type 'all', its own cache entry, fetched only by a POST Run), pages-by-traffic buckets from the cached
// Top Pages list ($0), and the AI visibility block from stored AI runs.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { cacheKey } = await import('../src/data/dataforseo.js');
const { config } = await import('../src/config.js');
const { LANGUAGE } = await import('../src/data/locations.js');
const { overviewSummaryTask, ALL_TIME_SUMMARY_TASK, pageBuckets } = await import('../src/tools/seo-domain.js');

const realFetch = globalThis.fetch;
const dfsCalls = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/dataforseo\.com/i.test(url)) {
      const task = JSON.parse(opts.body)[0];
      dfsCalls.push({ url, task });
      const result = !url.includes('backlinks/summary') ? [{ total_count: 0, items: [] }] : [{ target: task.target, backlinks: 900, referring_domains: 120, referring_main_domains: 110, referring_ips: 100, broken_backlinks: 7, rank: 300 }];
      return new Response(JSON.stringify({ status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, data: task, result }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) throw new Error(`network call: ${url}`);
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); dfsCalls.length = 0; });

const D = 'acmeroofing.example';
const LOC = 2840;
async function cache(endpoint, task, result) {
  const raw = { status_code: 20000, tasks: [{ status_code: 20000, data: task, result }] };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey(endpoint + (config.dataforseo.sandbox ? '#sandbox' : ''), task), endpoint, JSON.stringify(task), JSON.stringify(raw)]);
}
async function setup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r12dom@example.com', password: 'longenough123', name: 'D', workspace: 'Dom Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: D, name: 'Acme Roofing', location_code: '2840' } });
  const base = { target: D, location_code: LOC, language_code: LANGUAGE };
  await cache('dataforseo_labs/google/domain_rank_overview/live', base, [{ items: [{ metrics: { organic: { count: 40, etv: 500, pos_1: 2, pos_2_3: 3, pos_4_10: 5 }, paid: { count: 0 } } }] }]);
  await cache('backlinks/summary/live', overviewSummaryTask(D), [{ target: D, backlinks: 300, referring_domains: 45, referring_main_domains: 40, referring_ips: 38, broken_backlinks: 2, rank: 250 }]);
  const page = (u, etv) => ({ page_address: `https://${D}${u}`, metrics: { organic: { etv, count: 3 } } });
  await cache('dataforseo_labs/google/relevant_pages/live', { ...base, limit: 100, item_types: ['organic'], order_by: ['metrics.organic.etv,desc'] }, [{ total_count: 6, items: [page('/', 1500), page('/a', 400), page('/b', 150), page('/c', 50), page('/d', 5), page('/e', 0)] }]);
  return { b: createBrowser(app, { cookie }), p: await one('SELECT id FROM projects LIMIT 1') };
}
const get = async (b, url) => { const r = await b.get(url); assert.equal(r.statusCode, 200, String(r.body).slice(0, 400)); return r.json(); };

test('pageBuckets counts pages and traffic per bucket', () => {
  const rows = pageBuckets([0, 5, 50, 150, 400, 1500]);
  assert.deepEqual(rows.map((r) => r.pages), [1, 1, 1, 2, 1]);
  assert.equal(rows[4].traffic, 1500);
  assert.equal(rows[4].share, Math.round((1500 / 2105) * 1000) / 10);
});

test('Domain Overview: live vs all-time links, all-time only by POST Run; pages by traffic from the cache; GET fetches nothing', async () => {
  const { b, p } = await setup();
  const url = `/seo/domain-overview?project=${p.id}&domain=${D}&location=2840`;
  const live = await get(b, `${url}&format=json&run=1`);
  assert.equal(live.state, 'ok');
  const prof = live.tables.find((t) => t.title.startsWith('Backlink profile: live vs all-time'));
  assert.ok(prof, live.tables.map((t) => t.title).join(' | '));
  assert.equal(prof.rows.find((r) => r.k === 'Referring domains').live, 45);
  assert.equal(prof.rows.find((r) => r.k === 'Referring domains').all, null, 'all-time not fetched');
  assert.ok(live.actions.some((a) => /links=all/.test(a.href)), 'toggle offered');
  const buckets = live.tables.find((t) => t.title === 'Pages by traffic');
  assert.deepEqual(buckets.rows.map((r) => r.pages), [1, 1, 1, 2, 1]);
  assert.match(buckets.note, /cached Labs relevant_pages/);
  assert.ok(live.extra?.ai, 'AI visibility block present');
  // GET with links=all and run=1 in the URL still spends nothing
  const allGet = await get(b, `${url}&links=all&format=json&run=1`);
  assert.match(allGet.tables.find((t) => t.title.startsWith('Backlink profile: live vs all-time')).note, /not fetched yet\. Press Run/);
  assert.equal(dfsCalls.length, 0, 'no DataForSEO call on GET');
  // POST Run on the all-time view buys exactly the all-time summary (other blocks are already cached)
  const r = await b.post(`${url}&links=all&format=json`, { run: '1' });
  assert.equal(r.statusCode, 200, String(r.body).slice(0, 300));
  const allTime = dfsCalls.filter((c) => /backlinks\/summary/.test(c.url));
  assert.equal(allTime.length, 1, JSON.stringify(dfsCalls.map((c) => c.url)));
  assert.equal(allTime[0].task.backlinks_status_type, 'all');
  dfsCalls.length = 0;
  const after = await get(b, `${url}&links=all&format=json`);
  const prof2 = after.tables.find((t) => t.title.startsWith('Backlink profile: live vs all-time'));
  assert.equal(prof2.rows.find((r) => r.k === 'Referring domains').all, 120);
  assert.equal(prof2.rows.find((r) => r.k === 'Referring domains').live, 45);
  assert.equal(after.kpis.find((k) => k.label === 'Ref. domains').value, 120, 'KPI follows the toggle');
  assert.equal(dfsCalls.length, 0, 'served from cache');
  // the cache entry for all-time is separate from the live one
  assert.ok(await one('SELECT 1 AS x FROM api_cache WHERE cache_key = ?', [cacheKey('backlinks/summary/live' + (config.dataforseo.sandbox ? '#sandbox' : ''), ALL_TIME_SUMMARY_TASK(D))]));
  // HTML renders
  const html = await b.get(`${url}&links=all`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Pages by traffic/);
});
