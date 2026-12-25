// Lane S3 through the app (mocked DataForSEO, real DB): row paging, backlink history, page gap, content discovery and
// web brand mentions. No paid call is ever made: global fetch is replaced and every DataForSEO answer is a fixture.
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
const { BACKLINKS_SUMMARY_TASK } = await import('../src/tools/seo-links.js');

const realFetch = globalThis.fetch;
const dfsCalls = [];
const pageFetches = [];
let app;

const D = 'acmeroofing.example';
const COST = 0.0276;

function dfsResult(url, task) {
  if (url.includes('backlinks/backlinks/live')) return [{ total_count: 250, items: [{ url_from: 'https://a.example/p', domain_from: 'a.example', domain_from_rank: 400, page_from_rank: 300, url_to: `https://${D}/`, dofollow: true, anchor: 'roof repair', first_seen: '2026-01-02 00:00:00 +00:00', last_seen: '2026-10-01 00:00:00 +00:00', item_type: 'anchor' }] }];
  if (url.includes('backlinks/history/live')) {
    return [{ target: task.target, items: [
      { date: '2021-05-01 00:00:00 +00:00', rank: 300, backlinks: 100, referring_domains: 20, new_backlinks: 4, lost_backlinks: 1, new_referring_domains: 1, lost_referring_domains: 0 },
      { date: '2021-06-01 00:00:00 +00:00', rank: 310, backlinks: 70, referring_domains: 18, new_backlinks: 2, lost_backlinks: 32, new_referring_domains: 0, lost_referring_domains: 2 },
      { date: '2019-03-01 00:00:00 +00:00', rank: 200, backlinks: 30, referring_domains: 8 },
    ] }];
  }
  if (url.includes('page_intersection')) {
    return [{ total_count: 7, items: [{ keyword_data: { keyword: 'roof repair richmond ky', keyword_info: { search_volume: 880, cpc: 12.5 }, search_intent_info: { main_intent: 'transactional' } }, intersection_result: { 1: { rank_group: 3, url: 'https://rival.com/roof-repair/' } } }] }];
  }
  if (url.includes('content_analysis/search')) {
    const own = /Acme Roofing/.test(JSON.stringify(task.filters || ''));
    return [{ total_count: 42, items: [
      { url: 'https://news.example/story', domain: 'news.example', main_domain: 'news.example', domain_rank: 640, spam_score: '2', page_types: ['news'], content_info: { main_title: 'Richmond roofer wins award', snippet: 'Acme Roofing of Richmond', date_published: '2026-09-20 08:00:00 +00:00', connotation_types: { positive: 0.8, negative: 0.05, neutral: 0.15 } } },
      { url: 'https://shop.example/buy', domain: 'shop.example', main_domain: 'shop.example', domain_rank: 100, spam_score: '80', page_types: ['ecommerce'], content_info: { main_title: 'Shingles', snippet: 'buy', connotation_types: {} } },
    ], _own: own }];
  }
  if (url.includes('backlinks/summary')) return [{ target: D, backlinks: 500, referring_domains: 60, referring_main_domains: 55, referring_ips: 50, broken_backlinks: 1, rank: 300 }];
  return [{ total_count: 0, items: [] }];
}

before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/dataforseo\.com/i.test(url)) {
      const task = JSON.parse(opts.body)[0];
      dfsCalls.push({ url, task });
      return new Response(JSON.stringify({ status_code: 20000, cost: COST, tasks: [{ status_code: 20000, cost: COST, data: task, result: dfsResult(url, task) }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) {
      pageFetches.push(url);
      if (/robots\.txt/.test(url)) return new Response('', { status: 404 });
      const linked = /news\.example/.test(url);
      const body = `<html><head><title>Story</title></head><body><p>${'Local news about a roofer. '.repeat(40)}</p>${linked ? `<a href="https://${D}/">Acme Roofing</a>` : ''}</body></html>`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); dfsCalls.length = 0; pageFetches.length = 0; });

async function cache(endpoint, task, result) {
  const raw = { status_code: 20000, tasks: [{ status_code: 20000, data: task, result }] };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey(endpoint + (config.dataforseo.sandbox ? '#sandbox' : ''), task), endpoint, JSON.stringify(task), JSON.stringify(raw)]);
}
async function setup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 's3@example.com', password: 'longenough123', name: 'S3', workspace: 'S3 Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: D, name: 'Acme Roofing', location_code: '2840' } });
  await cache('backlinks/summary/live', BACKLINKS_SUMMARY_TASK(D), [{ target: D, backlinks: 500, referring_domains: 60, referring_main_domains: 55, referring_ips: 50, broken_backlinks: 1, rank: 300 }]);
  return { b: createBrowser(app, { cookie }), p: await one('SELECT id, workspace_id FROM projects LIMIT 1') };
}
const get = async (b, url) => { const r = await b.get(url); assert.equal(r.statusCode, 200, String(r.body).slice(0, 400)); return r.json(); };
const run = async (b, url) => { const r = await b.post(`${url}&run=1`, { run: '1' }); assert.equal(r.statusCode, 200, String(r.body).slice(0, 400)); return r.json(); };

test('backlinks paging: page 2 is a separate paid call with offset, bought only by Run, then re-read free', async () => {
  const { b, p } = await setup();
  const url = `/seo/backlinks?project=${p.id}&domain=${D}&tab=backlinks&format=json&page=2`;
  const g = await get(b, url);
  assert.equal(dfsCalls.length, 0, 'GET page 2 buys nothing');
  const t0 = g.tables[0];
  assert.equal(t0.rows.length, 0);
  assert.equal(t0.pager.page, 2);
  assert.match(t0.pager.prev.href, /\/seo\/backlinks\?/);
  assert.doesNotMatch(t0.pager.prev.href, /page=/, 'previous of page 2 is page 1');
  const r = await run(b, url);
  const paid = dfsCalls.filter((c) => /backlinks\/backlinks/.test(c.url));
  assert.equal(paid.length, 1, JSON.stringify(dfsCalls.map((c) => c.url)));
  assert.equal(paid[0].task.offset, 100);
  assert.equal(paid[0].task.limit, 100);
  assert.equal(r.tables[0].rows.length, 1);
  assert.equal(r.tables[0].pager.from, 101);
  assert.equal(r.tables[0].pager.total, 250);
  assert.equal(r.tables[0].pager.next.quote, COST, 'quote is the vendor list price for one 100-row page');
  dfsCalls.length = 0;
  const again = await get(b, url);
  assert.equal(dfsCalls.length, 0, 'cached page re-read costs nothing');
  assert.equal(again.tables[0].rows.length, 1);
  assert.equal(again.source.cost, 0);
});

test('backlinks paging: page 1 keeps its original cache key (no offset), later pages never collide with it', async () => {
  const { b, p } = await setup();
  await run(b, `/seo/backlinks?project=${p.id}&domain=${D}&tab=backlinks&format=json`);
  await run(b, `/seo/backlinks?project=${p.id}&domain=${D}&tab=backlinks&format=json&page=3`);
  const lists = dfsCalls.filter((c) => /backlinks\/backlinks/.test(c.url));
  assert.equal(lists.length, 2);
  assert.equal('offset' in lists[0].task, false);
  assert.equal(lists[1].task.offset, 200);
  const keys = await q("SELECT cache_key FROM api_cache WHERE endpoint = 'backlinks/backlinks/live'");
  assert.equal(keys.length, 2);
  // page 1 is cached: the next page's button says so only after page 2 exists
  const g = await get(b, `/seo/backlinks?project=${p.id}&domain=${D}&tab=backlinks&format=json`);
  assert.equal(g.tables[0].pager.next.cached, false);
  assert.match(g.tables[0].pager.next.href, /page=2&run=1/);
});

test('referring domains paging: page 2 needs Run (it is not the primary call) and sends the offset', async () => {
  const { b, p } = await setup();
  const url = `/seo/referring-domains?project=${p.id}&domain=${D}&format=json&page=2`;
  const g = await get(b, url);
  assert.equal(dfsCalls.length, 0);
  assert.equal(g.state, 'empty');
  assert.equal(g.tables[0].pager.page, 2);
  await run(b, url);
  const rd = dfsCalls.filter((c) => /referring_domains/.test(c.url));
  assert.equal(rd.length, 1);
  assert.equal(rd[0].task.offset, 100);
});

test('backlink history: one call, monthly rows, lost counts only where given, big-loss month flagged, then free', async () => {
  const { b, p } = await setup();
  const url = `/seo/backlinks?project=${p.id}&domain=${D}&tab=history&format=json`;
  const g = await get(b, url);
  assert.equal(g.state, 'empty');
  assert.match(g.message, /Press Run/);
  assert.equal(dfsCalls.length, 0);
  const r = await run(b, url);
  const calls = dfsCalls.filter((c) => /backlinks\/history/.test(c.url));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task.target, D);
  assert.equal('date_from' in calls[0].task || 'date_to' in calls[0].task, false, 'no dates in the task: a stable cache key');
  assert.equal(r.state, 'ok');
  const monthly = r.tables.find((t) => t.title.startsWith('Monthly history'));
  assert.deepEqual(monthly.rows.map((x) => x.month), ['2021-06', '2021-05', '2019-03']);
  const old = monthly.rows.find((x) => x.month === '2019-03');
  assert.equal(old.lostBacklinks, null);
  const loss = r.tables.find((t) => t.title.startsWith('Biggest link-loss months'));
  assert.equal(loss.rows[0].month, '2021-06');
  assert.equal(loss.rows[0].bigLoss, 'big loss');
  assert.equal(r.verdict.tone, 'warn');
  assert.ok(r.charts.length >= 2);
  dfsCalls.length = 0;
  const again = await get(b, url);
  assert.equal(again.state, 'ok');
  assert.equal(dfsCalls.length, 0);
});

test('page gap: GET only quotes; Run sends pages + exclude_pages and shows competitor positions', async () => {
  const { b, p } = await setup();
  const us = `https://${D}/roof-repair-richmond-ky/`;
  const url = `/seo/page-gap?project=${p.id}&url=${encodeURIComponent(us)}&competitors=${encodeURIComponent('https://rival.com/roof-repair/')}&format=json`;
  const g = await get(b, url);
  assert.equal(g.state, 'empty');
  assert.match(g.message, /Press Run.*page_intersection call.*\$0\.024/);
  assert.equal(dfsCalls.length, 0);
  const r = await run(b, url);
  const c = dfsCalls.filter((x) => /page_intersection/.test(x.url));
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].task.pages, { 1: 'https://rival.com/roof-repair/' });
  assert.deepEqual(c[0].task.exclude_pages, [us]);
  assert.equal(c[0].task.location_code, 2840);
  assert.equal(r.state, 'ok');
  assert.equal(r.tables[0].rows[0].keyword, 'roof repair richmond ky');
  assert.equal(r.tables[0].rows[0].bestPos, 3);
  assert.equal(r.kpis[0].value, 7);
  const sh = await run(b, `${url}&tab=shared`);
  assert.equal(dfsCalls.filter((x) => /page_intersection/.test(x.url)).length, 2, 'the shared tab is its own call');
  assert.equal(sh.state, 'ok');
});

test('content discovery: Run searches once, own domain excluded, spammy page not offered; prospect action writes only on POST', async () => {
  const { b, p } = await setup();
  const url = `/seo/content-discovery?project=${p.id}&keyword=${encodeURIComponent('"roof repair richmond"')}&format=json`;
  const g = await get(b, url);
  assert.equal(g.state, 'empty');
  assert.equal(dfsCalls.length, 0);
  const r = await run(b, url);
  const c = dfsCalls.filter((x) => /content_analysis\/search/.test(x.url));
  assert.equal(c.length, 1);
  assert.equal(c[0].task.keyword, '"roof repair richmond"');
  assert.deepEqual(c[0].task.filters, ['main_domain', '<>', D]);
  assert.equal(r.tables[0].rows.length, 2);
  const news = r.tables[0].rows.find((x) => x.domain === 'news.example');
  const shop = r.tables[0].rows.find((x) => x.domain === 'shop.example');
  assert.equal(news.authority, 64);
  assert.equal(news.sentiment, 'positive');
  assert.equal(news.actions.length, 1);
  assert.equal(shop.actions.length, 0, 'high spam score and an ecommerce page: no prospect action');
  assert.match(shop.flag, /spam/);
  // GET with the action in the URL writes nothing
  await get(b, `/seo/content-discovery?project=${p.id}&keyword=x&action=prospect&domain=news.example&format=json`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM outreach_prospects')).n), 0);
  const post = await b.post(news.actions[0].href + '&format=json', {});
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 300));
  assert.match(post.json().flash, /Added news\.example to outreach/);
  const pr = await one('SELECT domain, stage, source, workspace_id FROM outreach_prospects');
  assert.equal(pr.domain, 'news.example');
  assert.equal(pr.stage, 'new');
  assert.equal(pr.source, 'content-discovery');
  assert.equal(pr.workspace_id, p.workspace_id);
  const dr = await one('SELECT COUNT(*) AS n FROM outreach_drafts');
  assert.equal(Number(dr.n), 0, 'nothing is drafted or sent by adding a prospect');
});

test('brand mentions: Run stores new citations once, GET writes nothing, free link check marks linked vs unlinked', async () => {
  const { b, p } = await setup();
  const url = `/seo/content-discovery?project=${p.id}&tab=mentions&format=json`;
  const g = await get(b, url);
  assert.equal(g.state, 'empty');
  assert.match(g.message, /Press Run.*2 Content Analysis calls.*\$0\.0552/);
  assert.equal(dfsCalls.length, 0);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM mentions")).n), 0);
  const r = await run(b, url);
  assert.equal(dfsCalls.filter((x) => /content_analysis\/search/.test(x.url)).length, 2, 'one call per brand term');
  const terms = dfsCalls.map((x) => x.task.keyword).sort();
  assert.deepEqual(terms, ['"Acme Roofing"', D].sort());
  assert.ok(dfsCalls.every((x) => x.task.filters[2] === D), 'own domain excluded on every call');
  // both terms return the same two URLs: stored once each
  const rows = await q('SELECT url, source, sentiment, domain_rank, page_type, link_status FROM mentions ORDER BY url');
  assert.equal(rows.length, 2);
  assert.ok(rows.every((x) => x.source === 'content_analysis' && x.link_status === null));
  assert.equal(r.kpis.find((k) => k.label === 'Web mentions stored').value, 2);
  assert.equal(r.kpis.find((k) => k.label === 'Not checked yet').value, 2);
  assert.ok(r.actions.some((a) => /action=check_links/.test(a.href)));
  // GET again: no calls, no writes
  dfsCalls.length = 0;
  const again = await get(b, url);
  assert.equal(dfsCalls.length, 0);
  assert.equal(again.tables[0].rows.length, 2);
  // free link check: POST only
  await get(b, `${url}&action=check_links`);
  assert.equal(pageFetches.length, 0, 'GET never fetches the pages');
  const chk = await b.post(`${url}&action=check_links`, {});
  assert.equal(chk.statusCode, 200, String(chk.body).slice(0, 300));
  assert.match(chk.json().flash, /Checked 2 page\(s\): 1 link to acmeroofing.example, 1 do not/);
  const done = await q('SELECT url, link_status FROM mentions ORDER BY url');
  assert.deepEqual(done.map((x) => [x.url, x.link_status]), [['https://news.example/story', 'live'], ['https://shop.example/buy', 'absent']]);
  const final = await get(b, url);
  assert.equal(final.kpis.find((k) => k.label === 'Link to you').value, 1);
  assert.equal(final.kpis.find((k) => k.label === 'Unlinked mentions').value, 1);
  assert.equal(dfsCalls.length, 0, 'the link check never touches DataForSEO');
});

test('media monitoring shows web mentions beside Google News ones with their source', async () => {
  const { b, p } = await setup();
  await run(b, `/seo/content-discovery?project=${p.id}&tab=mentions&format=json`);
  const mm = await get(b, `/pr/media-monitoring?project=${p.id}&format=json`);
  const t = mm.tables.find((x) => x.title === 'Your mentions');
  assert.equal(t.rows.length, 2);
  assert.ok(t.rows.every((x) => x.sourceLabel === 'Web (Content Analysis)'));
});

test('the pager renders in the HTML page: a quoted Run form for an uncached next page', async () => {
  const { b, p } = await setup();
  await run(b, `/seo/backlinks?project=${p.id}&domain=${D}&tab=backlinks&format=json`);
  const html = await b.get(`/seo/backlinks?project=${p.id}&domain=${D}&tab=backlinks`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /class="pager"/);
  assert.match(html.body, /Fetch page 2, about \$0\.0276/);
  assert.match(html.body, /<form method="post" action="[^"]*page=2&amp;run=1"/);
  assert.match(html.body, /Rows 1 to 1 of 250 in the index/);
});
