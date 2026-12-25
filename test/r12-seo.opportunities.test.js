// r12 track 6, BQ-08: /seo/opportunities lists keyword, broken-backlink, 404-redirect, internal-link and technical rows
// from data on disk only. Every row carries source, why, effort and a link to the tool that fixes it. Nothing is fetched.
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
const { BROKEN_TASK } = await import('../src/tools/seo-links.js');
const { allTools } = await import('../src/ia.js');

const realFetch = globalThis.fetch;
const outside = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { outside.push(url); throw new Error(`network call: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const U = (p) => `https://acmeroofing.example${p}`;
async function setup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r12opp@example.com', password: 'longenough123', name: 'O', workspace: 'Opp Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT id, workspace_id FROM projects LIMIT 1');
  return { b: createBrowser(app, { cookie }), p };
}

async function seedAll(p) {
  // a finished crawl: live pages, one 404 linked internally, one 404 that also has a broken backlink, an error rule
  const c = (await q('INSERT INTO crawls (project_id, workspace_id, state, started_at, finished_at, pages_crawled) VALUES (?, ?, "done", NOW(), NOW(), 5)', [p.id, p.workspace_id])).insertId;
  const page = (url, status, title = null, h1 = null) => q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status, title, h1) VALUES (?, ?, SHA2(?, 256), ?, ?, ?)', [c, url, url, status, title, h1]);
  await page(U('/'), 200, 'Acme Roofing', 'Roofers in Richmond');
  await page(U('/flat-roof-repair'), 200, 'Flat roof repair Richmond KY', 'Flat roof repair');
  await page(U('/blog/metal-roofs'), 200, 'Metal roofs: emergency roof repair tips', 'Metal roofs');
  await page(U('/old-gutter-page'), 404);
  await page(U('/old-flat-roof'), 404);
  await q('INSERT INTO crawl_links (crawl_id, from_url, to_url, internal) VALUES (?, ?, ?, 1), (?, ?, ?, 1)', [c, U('/'), U('/old-gutter-page'), c, U('/'), U('/flat-roof-repair')]);
  await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url) VALUES (?, "http_error", "error", ?), (?, "http_error", "error", ?), (?, "title_missing", "error", ?), (?, "title_long", "warning", ?)', [c, U('/old-gutter-page'), c, U('/old-flat-roof'), c, U('/old-gutter-page'), c, U('/')]);
  // a tracked keyword ranking on /flat-roof-repair; /blog/metal-roofs names "emergency roof repair" ranking on /
  const k1 = (await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume, difficulty) VALUES (?, "flat roof repair", 1017874, "desktop", 300, 20)', [p.id])).insertId;
  const k2 = (await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume, difficulty) VALUES (?, "emergency roof repair", 1017874, "desktop", 200, 30)', [p.id])).insertId;
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url) VALUES (?, CURDATE(), ?, "flat roof repair", 1017874, "desktop", 7, ?), (?, CURDATE(), ?, "emergency roof repair", 1017874, "desktop", 12, ?)', [p.id, k1, U('/flat-roof-repair'), p.id, k2, U('/')]);
  // a cached broken-backlinks list (BQ-10 data): two domains link to /old-flat-roof
  const task = BROKEN_TASK('acmeroofing.example');
  const ep = 'backlinks/backlinks/live';
  const raw = { tasks: [{ status_code: 20000, result: [{ items: [
    { url_to: U('/old-flat-roof'), url_to_status_code: 404, is_broken: true, domain_from: 'kyroofers.org', url_from: 'https://kyroofers.org/members', anchor: 'CRR' },
    { url_to: U('/old-flat-roof'), url_to_status_code: 404, is_broken: true, domain_from: 'richmondchamber.com', url_from: 'https://richmondchamber.com/dir', anchor: 'flat roofs' },
  ] }] }] };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 30)', [cacheKey(ep + (config.dataforseo.sandbox ? '#sandbox' : ''), task), ep, JSON.stringify(task), JSON.stringify(raw)]);
  return c;
}

const count = async (t) => Number((await one(`SELECT COUNT(*) AS n FROM \`${t}\``)).n);

test('/seo/opportunities is its own SEO page and lists all five row types with source, why, effort and a fix link', async () => {
  assert.ok(allTools().some((t) => t.path === '/seo/opportunities'), 'in the SEO nav');
  const { b, p } = await setup();
  await seedAll(p);
  const before = { cache: await count('api_cache'), jobs: await count('jobs') };
  const r = await b.get(`/seo/opportunities?project=${p.id}&format=json&run=1`);
  assert.equal(r.statusCode, 200, String(r.body).slice(0, 300));
  const vm = r.json();
  const rows = vm.tables[0].rows;
  const of = (t) => rows.filter((x) => x.type === t);
  assert.ok(of('keyword').some((x) => x.what === 'flat roof repair'), 'scored keyword row');
  assert.deepEqual(of('backlink').map((x) => x.what), [U('/old-flat-roof')]);
  assert.match(of('backlink')[0].why, /2 referring domains/);
  assert.deepEqual(of('redirect').map((x) => x.what), [U('/old-gutter-page')], 'the 404 with a broken backlink is not listed twice');
  assert.match(of('redirect')[0].why, /1 internal link point here/);
  assert.ok(of('internal-link').some((x) => /blog\/metal-roofs -> https:\/\/acmeroofing.example\/$/.test(x.what)), JSON.stringify(of('internal-link')));
  assert.deepEqual(of('technical').map((x) => x.what), ['Page returns 4xx or 5xx (2 URLs)', 'Title missing (1 URL)'], 'errors only, one row per rule');
  for (const x of rows) {
    assert.ok(x.source && x.why && ['low', 'medium', 'high'].includes(x.effort) && x.fixHref?.startsWith('/'), JSON.stringify(x));
  }
  assert.equal(vm.source.cost, 0);
  // tabs filter by type
  const t = (await b.get(`/seo/opportunities?project=${p.id}&tab=technical&format=json`)).json();
  assert.ok(t.tables[0].rows.every((x) => x.type === 'technical') && t.tables[0].rows.length === 2);
  // HTML renders
  const html = await b.get(`/seo/opportunities?project=${p.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /404s to redirect/);
  assert.deepEqual(outside, [], 'nothing fetched');
  assert.deepEqual({ cache: await count('api_cache'), jobs: await count('jobs') }, before, 'no cache write, no job');
});

test('empty project says what is missing; the Discoveries Opportunities tab links to the page', async () => {
  const { b, p } = await setup();
  const vm = (await b.get(`/seo/opportunities?project=${p.id}&format=json`)).json();
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /no finished Site Audit crawl/);
  const d = await b.get(`/reports/discoveries?tab=opportunities&project=${p.id}`);
  assert.equal(d.statusCode, 200);
  assert.match(d.body, new RegExp(`/seo/opportunities\\?project=${p.id}`));
});
