// r13 track 2, item 8 (Ahrefs #45): Brand Radar competitor suggest on /ai/competitor-research from the cached organic
// competitors (DataForSEO Labs competitors_domain already in api_cache), $0; adding one to the watchlist is a POST.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');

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
beforeEach(async () => { outside.length = 0; await resetTables(); });

async function tenant(email = 'audit@example.com', domain = 'crawl.example') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'T', workspace: `${email} Co` } });
  const cookie = cookieFrom(res);
  const ws = await one('SELECT w.id FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [email]);
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [ws.id]);
  await q('UPDATE users SET ui_mode = "advanced" WHERE workspace_id = ?', [ws.id]);
  const pid = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Crawl", ?, 1017874)', [ws.id, domain])).insertId;
  return { b: createBrowser(app, { cookie }), p: { id: pid, workspace_id: ws.id } };
}

const { cacheKey } = await import('../src/data/dataforseo.js');

async function cacheCompetitors(target, items) {
  const task = { target, location_code: 2840, language_code: 'en', limit: 50, exclude_top_domains: true };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, "dataforseo_labs/google/competitors_domain/live", ?, ?, 0.02, NOW(), 7)', [cacheKey('dataforseo_labs/google/competitors_domain/live', task), JSON.stringify(task), JSON.stringify({ tasks: [{ result: [{ items }] }] })]);
}

test('Brand Radar competitor suggest: chips from cached organic competitors ($0), add by POST, GET never writes', async () => {
  const { b, p } = await tenant('comp@example.com', 'acmeroofing.example');
  await cacheCompetitors('acmeroofing.example', [
    { domain: 'acmeroofing.example', intersections: 500 },
    { domain: 'www.kyroofers.com', intersections: 40, avg_position: 12.34, full_domain_metrics: { organic: { count: 900 } } },
    { domain: 'lexroof.com', intersections: 25, avg_position: 20 },
    { domain: 'watched.com', intersections: 30 },
  ]);
  await cacheCompetitors('rival.com', [{ domain: 'not-ours.com', intersections: 99 }]);
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "watched.com")', [p.id]);
  const ledger0 = Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n);
  const vm = (await b.get(`/ai/competitor-research?project=${p.id}&format=json`)).json();
  const t = vm.tables.find((x) => /^Suggested competitors/.test(x.title));
  assert.ok(t, 'suggestions show even before any AI run');
  assert.deepEqual(t.rows.map((r) => r.domain), ['kyroofers.com', 'lexroof.com'], 'own domain, watched domains and other targets are left out');
  assert.equal(t.rows[0].shared, 40);
  assert.equal(t.rows[0].avgPosition, 12.3);
  assert.equal(t.rows[0].actions[0].body.action, 'watch_add');
  // a GET carrying the action changes nothing
  await b.get(`/ai/competitor-research?project=${p.id}&action=watch_add&watch=kyroofers.com`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM competitor_watch')).n), 1);
  const add = await b.post(`/ai/competitor-research?project=${p.id}`, { action: 'watch_add', watch: 'kyroofers.com' });
  assert.match(add.body, /kyroofers\.com added to the watchlist/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM competitor_watch WHERE project_id = ? AND domain = "kyroofers.com"', [p.id])).n), 1);
  const after = (await b.get(`/ai/competitor-research?project=${p.id}&format=json`)).json();
  assert.deepEqual(after.tables.find((x) => /^Suggested competitors/.test(x.title)).rows.map((r) => r.domain), ['lexroof.com']);
  const bad = await b.post(`/ai/competitor-research?project=${p.id}`, { action: 'watch_add', watch: 'not a domain' });
  assert.match(bad.body, /That is not a competitor domain/);
  // with AI runs the suggestions ride along as the last table
  await q('INSERT INTO ai_runs (project_id, engine, prompt, answer, mentions_brand, cited_domains, run_at) VALUES (?, "chatgpt", "best roofer", "Try lexroof.com", 0, ?, NOW())', [p.id, JSON.stringify(['lexroof.com'])]);
  const withRuns = (await b.get(`/ai/competitor-research?project=${p.id}&format=json`)).json();
  assert.equal(withRuns.state, 'ok');
  assert.match(withRuns.tables[withRuns.tables.length - 1].title, /^Suggested competitors/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n), ledger0, 'nothing bought');
  assert.deepEqual(outside, []);
});
