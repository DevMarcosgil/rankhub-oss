// D-402 (2026-10-02): a tool page opened without Run reads the DataForSEO cache only. A miss shows the price and
// spends nothing; a hit is served at $0; Run (input.run) buys. No live call: the miss never reaches the network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';
import { browserRequest } from './helpers.js';
import { withContext } from '../src/context.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { makeClient, cacheKey } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const ENDPOINT = 'dataforseo_labs/google/domain_rank_overview/live';
const task = (target) => ({ target, location_code: 2840, language_code: 'en' });

test('cache-only client: a miss throws needs_run with the price and makes no request; a hit is served at $0', async () => {
  config.dataforseo.login = 'test'; config.dataforseo.password = 'test';
  let requests = 0;
  const http = async () => { requests++; throw new Error('must not be called'); };
  const dfs = makeClient({ workspaceId: 1, plan: PLANS.internal, cacheOnly: true });
  await withContext({ priceAuth: { user: { ui_mode: 'advanced' } } }, () => assert.rejects(dfs.call(ENDPOINT, task('nobody.com'), { http }), (e) => e.code === 'needs_run' && /Press Run/.test(e.message) && /\$0\.0\d\d/.test(e.message)));
  // A Simple-mode viewer gets the same refusal with no price in the words.
  await assert.rejects(dfs.call(ENDPOINT, task('nobody.com'), { http }), (e) => e.code === 'needs_run' && /Press Run/.test(e.message) && !/\$\d/.test(e.message) && e.estimate > 0);
  assert.equal(requests, 0);
  const raw = { tasks: [{ status_code: 20000, result: [{ items: [{ metrics: { organic: { count: 5, etv: 9 } } }] }] }] };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey(ENDPOINT + (config.dataforseo.sandbox ? '#sandbox' : ''), task('cached.com')), ENDPOINT, JSON.stringify(task('cached.com')), JSON.stringify(raw)]);
  const hit = await dfs.call(ENDPOINT, task('cached.com'), { http });
  assert.equal(hit.cached, true);
  assert.equal(hit.cost, 0);
  assert.equal(requests, 0);
});

test('through the app: opening Domain Overview without Run spends nothing and says how to fetch', async () => {
  config.dataforseo.login = 'test'; config.dataforseo.password = 'test';
  const res0 = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'd402@example.com', password: 'longenough123', name: 'M', workspace: 'D402' } });
  const cookie = cookieFrom(res0);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  const before = Number((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE cached = 0')).n);
  for (const url of ['/seo/domain-overview?domain=nobody-here.com', '/seo/organic-rankings?domain=nobody-here.com', '/seo/backlinks?domain=nobody-here.com', '/traffic/market-overview?domain=nobody-here.com']) {
    const res = await app.inject({ method: 'GET', url, headers: { cookie } });
    assert.equal(res.statusCode, 200, url);
    assert.match(res.body, /Not fetched yet\. Press Run/, url);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE cached = 0')).n), before, 'no paid ledger row from a page load');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM api_cache')).n), 0);
});
