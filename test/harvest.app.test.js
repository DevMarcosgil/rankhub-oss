import { browserRequest } from './helpers.js';
// Phase H pages end to end against the test DB: Assets, checklist tab, GBP audit job, Portfolio audit,
// the publish gate on the Social routes, Poster rules, Agents. Network and DataForSEO are stubbed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const assetsLib = await import('../src/harvest/assets.js');
const harvest = await import('../src/tools/harvest.js');
const gbpRun = await import('../src/harvest/gbp-run.js');
await import('../src/jobs/social_publish.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); assetsLib.resetSeededFlag(); });

async function signup(email = 'o@example.com', internal = true) {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'O', workspace: 'O Co' } });
  const cookie = cookieFrom(res);
  if (internal) await q('UPDATE workspaces SET plan = "internal"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeproperty.example', location_code: '2840' } });
  const project = await one('SELECT * FROM projects');
  return { cookie, project };
}
const mockFetch = (map = {}) => {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    const r = map[url] || map['*'] || { status: 200, body: '<html><head><title>Hello Site</title></head><body>x</body></html>' };
    if (r instanceof Error) throw r;
    return { status: r.status ?? 200, url: r.finalUrl || url, redirected: false, headers: new Map(), text: async () => r.body ?? '' };
  };
  f.calls = calls;
  return f;
};

test('seed: 18 Hostinger websites, both GBP CIDs, the fenced page and the two open questions', async () => {
  await signup();
  const list = await assetsLib.listAssets();
  const sites = list.filter((a) => a.type === 'website');
  assert.equal(sites.filter((a) => a.url).length, 18);
  const seed = assetsLib.loadSeed();
  assert.equal(seed.hostingerLive.length, 18);
  for (const d of ['acmelistings.example', 'acmefacilities.example', 'acmefacilities.example', 'ops.example.com', 'acmeworkbooks.example', 'acmeservices.example']) assert.ok(sites.find((a) => a.slug === d), d);
  assert.equal(list.find((a) => a.slug === 'gbp-Acme Property Group').cid, '9914071330704883930');
  assert.equal(list.find((a) => a.slug === 'gbp-Acme Roofing').cid, '18122406535799358842');
  assert.equal(list.find((a) => a.slug === 'fb-affordable-property-repairs').status_flag, 'fenced');
  assert.equal(list.find((a) => a.slug === 'tri-sorrow-com').status_flag, 'unresolved');
  assert.match(list.find((a) => a.slug === 'acmefacilities.example').note, /canonical/);
  assert.ok(!list.some((a) => /legacyservices/i.test(`${a.url} ${a.slug}`)), 'WSG stays out');
  // credential columns hold names only
  for (const a of list) assert.ok(assetsLib.credentialNamesOnly(a.credential), `${a.slug} credential`);
});

test('assets page: owner sees the table, a non-internal user is told it is owner only', async () => {
  const { cookie } = await signup();
  const page = await app.inject({ method: 'GET', url: '/assets/list', headers: { cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /acmeproperty.example/);
  assert.match(page.body, /FENCED: no actions/);
  assert.match(page.body, /Credential \(name only\)/);
  assert.doesNotMatch(page.body.replaceAll('Bearer $RANKHUB_API_KEY', ''), /sk-|Bearer /); // the API-call panel shows a placeholder, never a key
  await resetTables();
  const other = await signup('x@example.com', false);
  const p2 = await app.inject({ method: 'GET', url: '/assets/list', headers: { cookie: other.cookie } });
  assert.equal(p2.statusCode, 403);
  assert.equal(p2.json().error, 'internal_workspace_only');
  assert.doesNotMatch(p2.body, /200 Example Rd/);
});

test('status check: one GET, title captured, cached one day, fenced and no-URL assets never fetched', async () => {
  await signup();
  const f = mockFetch({ 'https://acmeworkbooks.example': { body: '<html><title> WorkbookBarn - Workbooks </title></html>' } });
  harvest.deps.fetch = f;
  const a = await assetsLib.getAsset('acmeworkbooks.example');
  let r = await assetsLib.checkStatus(a, { fetch: f });
  assert.equal(r.status, 200);
  assert.equal(r.title, 'WorkbookBarn - Workbooks');
  assert.equal(r.cached, false);
  r = await assetsLib.checkStatus(a, { fetch: f });
  assert.equal(r.cached, true);
  assert.equal(f.calls.length, 1, 'second call served from cache');
  r = await assetsLib.checkStatus(a, { fetch: f, force: true });
  assert.equal(r.cached, false);
  assert.equal(f.calls.length, 2);
  // age the cache past a day: fetched again
  await q('UPDATE asset_checks SET checked_at = NOW() - INTERVAL 2 DAY');
  r = await assetsLib.checkStatus(a, { fetch: f });
  assert.equal(r.cached, false);
  const fenced = await assetsLib.getAsset('fb-affordable-property-repairs');
  assert.equal((await assetsLib.checkStatus(fenced, { fetch: f })).skipped, true);
  const tri = await assetsLib.getAsset('tri-sorrow-com');
  assert.equal((await assetsLib.checkStatus(tri, { fetch: f })).skipped, true);
});

test('Run button on the page posts, fetches and shows HTTP + title', async () => {
  const { cookie } = await signup();
  harvest.deps.fetch = mockFetch({ '*': { status: 200, body: '<title>Acme Roofing</title>' } });
  const a = await assetsLib.getAsset('acmeroofing.example');
  const res = await browserRequest(app, { method: 'POST', url: '/assets/list', headers: { cookie }, payload: { action: 'check', id: String(a.id), run: '1' } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /HTTP 200 · Acme Roofing/);
  const res2 = await browserRequest(app, { method: 'POST', url: '/assets/list', headers: { cookie }, payload: { action: 'check_all', run: '1' } });
  assert.match(res2.body, /Checked 18 website\(s\)/);
});

test('add and edit an asset; secret-looking credential values are refused', async () => {
  const { cookie } = await signup();
  let res = await browserRequest(app, { method: 'POST', url: '/assets/list', headers: { cookie }, payload: { action: 'save', run: '1', name: 'Example Site', type: 'website', url: 'https://example.com', brand: 'Ex', credential: 'WP_APPPASS_EXAMPLE, EXAMPLE_TOKEN' } });
  assert.match(res.body, /Asset added/);
  const row = await one('SELECT * FROM assets WHERE slug = "example.com"');
  assert.equal(row.audit, 'site');
  res = await browserRequest(app, { method: 'POST', url: '/assets/list', headers: { cookie }, payload: { action: 'save', run: '1', id: String(row.id), name: 'Example Site 2', type: 'website', url: 'https://example.com', credential: 'sk-ant-api03-AbCdEf1234567890AbCdEf1234567890' } });
  assert.match(res.body, /NAMES only/);
  assert.equal((await one('SELECT name FROM assets WHERE id = ?', [row.id])).name, 'Example Site');
  res = await browserRequest(app, { method: 'POST', url: '/assets/list', headers: { cookie }, payload: { action: 'save', run: '1', id: String(row.id), name: 'Example Site 2', type: 'website', url: 'https://example.com', credential: 'WP_APPPASS_EXAMPLE' } });
  assert.match(res.body, /Asset saved/);
  assert.equal((await one('SELECT name FROM assets WHERE id = ?', [row.id])).name, 'Example Site 2');
  assert.ok(!assetsLib.credentialNamesOnly('Zx9Qw81kLm3PaBcD4eFgH5iJ6kL7'));
  assert.ok(!assetsLib.credentialNamesOnly('Bearer abcdef'));
  assert.ok(assetsLib.credentialNamesOnly('WP_APPPASS_GMAIL_08C1, REALTY_WP_USER2 (see vault)'));
  res = await browserRequest(app, { method: 'POST', url: '/assets/list', headers: { cookie }, payload: { action: 'save', run: '1', name: 'Bad', type: 'website', url: 'javascript:alert(1)' } });
  assert.match(res.body, /http:\/\/ or https:\/\//);
});

test('portfolio audit: Run all fetches every website with mocked fetch and lists one row per site', async () => {
  const { cookie } = await signup();
  harvest.deps.fetch = mockFetch({ '*': { status: 200, body: '<html lang="en"><head><title>Site</title><meta name="description" content="d"></head><body>hi</body></html>' } });
  const res = await browserRequest(app, { method: 'POST', url: '/reports/portfolio-audit', headers: { cookie }, payload: { action: 'run_all', run: '1' } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Audited 18 site\(s\)/);
  const json = await app.inject({ method: 'GET', url: '/reports/portfolio-audit?format=json', headers: { cookie } });
  const vm = JSON.parse(json.body);
  assert.equal(vm.tables[0].rows.length, 18);
  assert.ok(vm.tables[0].rows.every((r) => r.status === '200' && r.score > 0));
  assert.ok(vm.tables[0].rows[0].actions.some((a) => /site-audit/.test(a.href)));
  // status column on Assets is filled by the same run
  const a = await app.inject({ method: 'GET', url: '/assets/list', headers: { cookie } });
  assert.match(a.body, /HTTP 200 · Site/);
});

test('site audit checklist tab evaluates the latest crawl', async () => {
  const { cookie, project } = await signup();
  const c = await q('INSERT INTO crawls (project_id, workspace_id, state, pages_crawled, health_score, summary, finished_at) VALUES (?, 1, "done", 1, 90, ?, NOW())', [project.id, JSON.stringify({ home: 'https://acmeproperty.example/', robotsTxt: 'present', sitemap: 'missing', robotsSitemaps: [] })]);
  await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status, title, structured_data) VALUES (?, "https://acmeproperty.example/", "h1", 200, "T", 1)', [c.insertId]);
  await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url) VALUES (?, "description_missing", "warning", "https://acmeproperty.example/")', [c.insertId]);
  const res = await app.inject({ method: 'GET', url: `/seo/site-audit?tab=checklist&project=${project.id}`, headers: { cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Checklist \(344\)/);
  assert.match(res.body, /Checklist score/);
  assert.match(res.body, /To-do list/);
  const vm = JSON.parse((await app.inject({ method: 'GET', url: `/seo/site-audit?tab=checklist&project=${project.id}&format=json`, headers: { cookie } })).body);
  const failed = vm.tables[0].rows.map((r) => r.id);
  assert.ok(failed.includes('S-E2'), 'meta description rule fails');
  assert.ok(failed.includes('S-A8'), 'sitemap rule fails');
  assert.ok(vm.tables[1].rows.length > 250, 'manual to-do list');
  // the other tabs still carry the new tab
  const ov = JSON.parse((await app.inject({ method: 'GET', url: `/seo/site-audit?project=${project.id}&format=json`, headers: { cookie } })).body);
  assert.ok(ov.tabs.some((t) => t.key === 'checklist'));
});

test('gbp audit: Run queues a job, the job posts tasks, polls, scores and stores; cost is summed; needs-creds card without DataForSEO', async () => {
  const { cookie, project } = await signup();
  const { config } = await import('../src/config.js');
  const saved = { ...config.dataforseo };
  config.dataforseo.login = ''; config.dataforseo.password = '';
  let page = await browserRequest(app, { method: 'POST', url: '/local/gbp-audit', headers: { cookie }, payload: { run: '1', action: 'run', asset: 'gbp-Acme Property Group', project: String(project.id) } });
  assert.match(page.body, /DATAFORSEO_LOGIN/);
  config.dataforseo.login = 'l'; config.dataforseo.password = 'p';
  const seen = [];
  gbpRun.gbpDeps.call = async (endpoint, task) => {
    seen.push(endpoint);
    if (endpoint.includes('my_business_info')) return { result: [{ items: [{ type: 'google_business_info', title: 'Acme Property Group', cid: '9914071330704883930', category: 'Real estate agent', is_claimed: true, phone: '+1 555-010-0100', url: 'https://acmeproperty.example/', address_info: { city: 'Beattyville' }, total_photos: 6, rating: { value: 5, votes_count: 5 }, services: [], description: 'x' }] }], cost: 0.003, cached: false, raw: {} };
    return { result: [], cost: 0.01, cached: false, raw: { tasks: [{ id: `task-${endpoint.split('/')[2]}` }] } };
  };
  gbpRun.gbpDeps.taskGet = async (base) => base.includes('reviews') ? { ready: true, result: [{ reviews_count: 2, items: [{ review_id: 'r1', profile_name: 'Pat', review_text: 'Great agent in Beattyville', rating: { value: 5 }, timestamp: '2026-09-25 10:00:00 +00:00', owner_answer: null }] }] } : { ready: true, result: [{ items: [{ timestamp: '2026-09-20 10:00:00 +00:00' }] }] };
  gbpRun.gbpDeps.fetch = mockFetch({ '*': { status: 200, body: '<html><head><title>MGR</title></head><body>Beattyville (555) 010-0100 Acme Property Group</body></html>' } });
  page = await browserRequest(app, { method: 'POST', url: '/local/gbp-audit', headers: { cookie }, payload: { run: '1', action: 'run', asset: 'gbp-Acme Property Group', project: String(project.id) } });
  assert.match(page.body, /queued/);
  await tick(); // posts the tasks
  await q('UPDATE jobs SET run_after = NOW()');
  await tick(); // polls and scores
  const audit = await one('SELECT * FROM gbp_audits');
  assert.equal(audit.state, 'done');
  // Stub costs: info 0.003, and 0.01 for each other call (reviews, updates, maps local pack, business listings).
  assert.equal(Number(audit.cost_usd), 0.043);
  assert.deepEqual(seen.sort(), ['business_data/business_listings/search/live', 'business_data/google/my_business_info/live', 'business_data/google/my_business_updates/task_post', 'business_data/google/reviews/task_post', 'serp/google/maps/live/advanced']);
  const vm = JSON.parse((await app.inject({ method: 'GET', url: `/local/gbp-audit?asset=gbp-Acme Property Group&project=${project.id}&format=json`, headers: { cookie } })).body);
  assert.equal(vm.state, 'ok');
  assert.match(vm.kpis[0].value, /\/100/);
  assert.equal(vm.tables[0].rows.length, 9, 'nine Paige blocks');
  assert.equal(vm.tables.length, 5);
  assert.equal(vm.source.cost, 0.043);
  // cached 1 day: pressing Run again does not queue a second job
  page = await browserRequest(app, { method: 'POST', url: '/local/gbp-audit', headers: { cookie }, payload: { run: '1', action: 'run', asset: 'gbp-Acme Property Group', project: String(project.id) } });
  assert.match(page.body, /cached 1 day/);
  assert.equal((await q('SELECT id FROM gbp_audits')).length, 1);
  // reply drafts are gated on ANTHROPIC_API_KEY
  config.anthropicKey = '';
  page = await browserRequest(app, { method: 'POST', url: '/local/gbp-audit', headers: { cookie }, payload: { run: '1', action: 'draft', asset: 'gbp-Acme Property Group', project: String(project.id) } });
  assert.match(page.body, /ANTHROPIC_API_KEY/);
  config.anthropicKey = 'test-key';
  harvest.deps.claude = async () => ({ text: 'Thank you, Pat. We appreciate you trusting us with your Beattyville move.', usage: { output: 20 } });
  page = await browserRequest(app, { method: 'POST', url: '/local/gbp-audit', headers: { cookie }, payload: { run: '1', action: 'draft', asset: 'gbp-Acme Property Group', project: String(project.id) } });
  assert.match(page.body, /Thank you, Pat/);
  assert.match(page.body, /gate: clear/);
  config.anthropicKey = '';
  Object.assign(config.dataforseo, saved);
});

test('publish gate on the Social routes: blocked drafts are kept with rule ids, clean posts pass, publish job re-checks', async () => {
  const { cookie, project } = await signup();
  let res = await browserRequest(app, { method: 'POST', url: '/x/social/posts', headers: { cookie }, payload: { project: String(project.id), body: 'Call (859) 555-0142 today, damn good prices from $99!', channel: 'facebook', scheduled_at: '2030-01-01T10:00' } });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /qa=/);
  let row = await one('SELECT status, error, scheduled_at FROM social_posts');
  assert.equal(row.status, 'draft');
  assert.match(row.error, /SPL-B1/);
  assert.match(row.error, /PQ-01/);
  assert.equal(row.scheduled_at, null);
  const page = await app.inject({ method: 'GET', url: `/social/poster?project=${project.id}&qa=SPL-B1%2C%20PQ-01`, headers: { cookie } });
  assert.match(page.body, /Blocked by the publish gate: SPL-B1, PQ-01/);
  assert.match(page.body, /blocked: /);
  await q('DELETE FROM social_posts');
  res = await browserRequest(app, { method: 'POST', url: '/x/social/posts', headers: { cookie }, payload: { project: String(project.id), body: 'New roof season tips for Central Kentucky homeowners', channel: 'facebook' } });
  assert.equal(res.statusCode, 302);
  assert.doesNotMatch(res.headers.location, /qa=/);
  row = await one('SELECT status, error FROM social_posts');
  assert.equal(row.status, 'draft');
  assert.equal(row.error, null);
  // release with the verified tick
  res = await browserRequest(app, { method: 'POST', url: '/x/social/posts', headers: { cookie }, payload: { project: String(project.id), body: 'Book by 555-010-0100 today', channel: 'facebook', verified: '1' } });
  assert.doesNotMatch(res.headers.location, /qa=/);
  // manual publish is gated, and so is the job
  await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?, "facebook", "Visit rogue-domain.com now", "draft")', [project.id]);
  const bad = await one('SELECT id FROM social_posts WHERE body LIKE "Visit rogue%"');
  res = await browserRequest(app, { method: 'POST', url: `/x/social/posts/${bad.id}/publish`, headers: { cookie }, payload: { project: String(project.id) } });
  assert.match(res.headers.location, /qa=PQ-02/);
  await q('INSERT INTO social_posts (project_id, channel, body, scheduled_at, status) VALUES (?, "facebook", "Damn it is hot", NOW() - INTERVAL 1 MINUTE, "scheduled")', [project.id]);
  const { enqueue } = await import('../src/jobs.js');
  await enqueue('social_publish', {});
  await tick();
  const held = await one('SELECT status, error FROM social_posts WHERE body = "Damn it is hot"');
  assert.equal(held.status, 'draft');
  assert.match(held.error, /blocked by publish gate: SPL-B1/);
});

test('poster rules page tests a draft and shows the failing rule ids; agents page is read-only cards', async () => {
  const { cookie } = await signup();
  const res = await browserRequest(app, { method: 'POST', url: '/social/poster-rules', headers: { cookie }, payload: { run: '1', action: 'test', channel: 'gbp', text: 'Call 555-010-0100 for gutters' } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /BLOCKED/);
  assert.match(res.body, /SPL-G1/);
  const agents = await app.inject({ method: 'GET', url: '/apps/agents', headers: { cookie } });
  assert.equal(agents.statusCode, 200);
  for (const n of ['Wanda', 'Sunny', 'Steve Jobs', 'Paige', '@sentinel']) assert.match(agents.body, new RegExp(n));
  assert.match(agents.body, /WP_APPPASS_FORSALELEXINGTONKY/);
  assert.doesNotMatch(agents.body, /<form[^>]*action="\/apps\/agents/);
});

test('top nav has Assets; IA carries the new tools', async () => {
  const { cookie } = await signup();
  const page = await app.inject({ method: 'GET', url: '/assets', headers: { cookie } });
  assert.equal(page.statusCode, 302);
  assert.equal(page.headers.location, '/assets/list');
  const home = await app.inject({ method: 'GET', url: '/assets/list', headers: { cookie } });
  assert.match(home.body, /href="\/assets"[^>]*>Assets</);
  for (const p of ['/local/gbp-audit', '/reports/portfolio-audit', '/social/poster-rules', '/apps/agents']) {
    const r = await app.inject({ method: 'GET', url: p, headers: { cookie } });
    assert.equal(r.statusCode, 200, p);
  }
});

test('DataForSEO task_post answers 20100 (Task Created) is a success carrying the task id, not an error', async () => {
  const { call } = await import('../src/data/dataforseo.js');
  const { config } = await import('../src/config.js');
  const saved = { ...config.dataforseo };
  config.dataforseo.login = 'l'; config.dataforseo.password = 'p';
  const http = async () => ({ status_code: 20000, cost: 0.01, tasks: [{ id: 'abc-123', status_code: 20100, status_message: 'Task Created.', cost: 0.01, result: null }] });
  const r = await call('business_data/google/reviews/task_post', { keyword: 'cid:1', location_code: 2840, language_code: 'en', depth: 20 }, { workspaceId: 1, http, ttlDays: 1 });
  assert.equal(r.raw.tasks[0].id, 'abc-123');
  assert.equal(r.cost, 0.01);
  const again = await call('business_data/google/reviews/task_post', { keyword: 'cid:1', location_code: 2840, language_code: 'en', depth: 20 }, { workspaceId: 1, http: async () => { throw new Error('must be served from cache'); }, ttlDays: 1 });
  assert.equal(again.cached, true);
  assert.equal(again.raw.tasks[0].id, 'abc-123');
  Object.assign(config.dataforseo, saved);
});
