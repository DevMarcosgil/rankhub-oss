import { browserRequest } from './helpers.js';
// Lane A, G29: project home card strip and the one-click Set up. Cards read RankHub tables and the DataForSEO
// cache at $0; Set up queues the audit, the keyword seed (only when none are tracked) and the first rank check.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { cacheKey } = await import('../src/data/dataforseo.js');
await import('../src/jobs/index.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { setupProject, setupPriceNote } = await import('../src/tools/project-home.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const a = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  const b = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Property Group", "acmeproperty.example", 1017818, "Lexington KY")', [ws.insertId]);
  const projects = await q('SELECT * FROM projects WHERE workspace_id = ? ORDER BY id', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, projects };
}

const noNetwork = () => { const calls = []; return { calls, call: async (endpoint) => { calls.push(endpoint); throw new Error('paid call attempted'); }, items: () => [], isConfigured: () => true }; };
// ---- r12-seo ---- a real request always carries auth; without it showPrices() hides every dollar figure (the safe
// default), which is why test #1 failed on 'Site audit is free; seeding ...' since round 11.
const ctx = (s, project, input = {}, query = {}, user = { id: 1, role: 'owner' }, dfs = noNetwork()) => ({ req: { query, auth: { kind: 'session', user } }, user, workspace: s.workspace, plan: PLANS.internal, project, projects: s.projects, input: { domain: project.domain, keyword: '', url: '', competitors: [], location: project.location_code, device: 'desktop', date: '30d', prompt: '', tab: '', run: false, ...input }, dfs, log: console });
const home = (s, project, input, query, user, dfs) => getTool('seo/dashboard').handler(ctx(s, project, input, query, user, dfs));

async function cacheOverview(project, etv, count) {
  const task = { target: project.domain, location_code: 2840, language_code: 'en' };
  const raw = { tasks: [{ result: [{ items: [{ metrics: { organic: { etv, count, pos_1: 1 }, paid: {} } }] }] }] };
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey('dataforseo_labs/google/domain_rank_overview/live', task), 'dataforseo_labs/google/domain_rank_overview/live', JSON.stringify(task), JSON.stringify(raw)]);
}
async function cacheBacklinks(project, backlinks, rd) {
  const task = { target: project.domain, include_subdomains: true, exclude_internal_backlinks: true, internal_list_limit: 10 };
  const raw = { tasks: [{ result: [{ backlinks, referring_domains: rd, rank: 300 }] }] };
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey('backlinks/summary/live', task), 'backlinks/summary/live', JSON.stringify(task), JSON.stringify(raw)]);
}

test('a fresh workspace: seven cards per project, nothing fetched, Set up offered with its price', async () => {
  const s = await seed();
  const dfs = noNetwork();
  const vm = await home(s, s.projects[0], {}, {}, undefined, dfs);
  assert.equal(vm.view, 'project-home');
  assert.equal(vm.extra.strips.length, 2, 'one strip per project');
  const strip = vm.extra.strips[0];
  assert.deepEqual(strip.cards.map((c) => c.key), ['ai', 'mentions', 'health', 'visibility', 'traffic', 'keywords', 'backlinks']);
  assert.equal(dfs.calls.length, 0, 'opening the home page never spends');
  const health = strip.cards.find((c) => c.key === 'health');
  assert.equal(health.value, '—');
  assert.equal(health.setup.label, 'Set up');
  assert.match(health.setup.href, /action=setup&run=1/);
  assert.equal(strip.needsSetup, true);
  assert.match(strip.price.text, /seeding 15 starter keywords is about \$0\.02/);
  assert.equal(strip.cards.find((c) => c.key === 'traffic').sub, 'not fetched: open Domain Overview and press Run');
  assert.equal(vm.state, 'ok', 'the base dashboard still renders from tables and the cache');
});

test('cards fill from tables and the cache: audit, rank runs, AI runs, Labs and backlinks summaries', async () => {
  const s = await seed();
  const p = s.projects[0];
  await q('INSERT INTO crawls (project_id, workspace_id, state, started_at, finished_at, pages_crawled, health_score) VALUES (?, ?, "done", NOW(), NOW(), 40, 87.5)', [p.id, s.workspace.id]);
  const k = (await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair richmond ky", 1017874, "desktop")', [p.id])).insertId;
  const k2 = (await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "metal roof richmond ky", 1017874, "desktop")', [p.id])).insertId;
  for (const [id, kwd, pos] of [[k, 'roof repair richmond ky', 1], [k2, 'metal roof richmond ky', 11]]) await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position) VALUES (?, CURDATE(), ?, ?, 1017874, "desktop", ?)', [p.id, id, kwd, pos]);
  await q('INSERT INTO ai_runs (project_id, engine, prompt, mentions_brand, mentions_domain) VALUES (?, "chatgpt", "best roofer richmond", 1, 1), (?, "gemini", "best roofer richmond", 0, 0), (?, "claude", "roof repair cost", 1, 0), (?, "perplexity", "roof repair cost", 0, 0)', [p.id, p.id, p.id, p.id]);
  await cacheOverview(p, 1234.4, 321);
  await cacheBacklinks(p, 4124, 1237);
  const dfs = noNetwork();
  const vm = await home(s, p, {}, {}, undefined, dfs);
  const c = Object.fromEntries(vm.extra.strips[0].cards.map((x) => [x.key, x]));
  assert.equal(c.health.value, '87.5%');
  assert.equal(c.health.setup, null, 'already set up: no Set up button');
  assert.equal(c.visibility.value, '14.5%', '(0.28 + 0.01) / 2 x 100');
  assert.equal(c.keywords.value, 2);
  assert.match(c.keywords.sub, /321 organic/);
  assert.equal(c.traffic.value, 1234);
  assert.equal(c.backlinks.value, 4124);
  assert.match(c.backlinks.sub, /1237 referring domains/);
  assert.equal(c.ai.value, '50%', '2 of 4 answers named the brand or domain');
  assert.equal(c.mentions.value, 2);
  assert.equal(dfs.calls.length, 0);
  assert.equal(vm.extra.strips[0].needsSetup, false);
  const other = vm.extra.strips[1];
  assert.equal(other.needsSetup, true, 'the second project has nothing yet');
  assert.equal(vm.kpis.find((x) => x.label === 'Organic keywords').value, 321, 'the base dashboard reads the same cached Labs copy');
});

test('Set up: queues audit, seed (when no keywords) and rank check in order; a second click adds nothing', async () => {
  const s = await seed();
  const p = s.projects[0];
  const vm = await home(s, p, { run: true }, { action: 'setup', run: '1' });
  assert.match(vm.flash, /Set up queued for acmeroofing.example: site audit job #\d+, keyword seed job #\d+, first rank check job #\d+/);
  const jobs = await q('SELECT id, type, payload FROM jobs ORDER BY id');
  assert.deepEqual(jobs.map((j) => j.type), ['site_audit', 'seed_keywords', 'rank_check'], 'seed runs before the rank check on one tick');
  const pay = (j) => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload);
  assert.equal(pay(jobs[0]).projectId, p.id);
  assert.equal(pay(jobs[1]).domain, 'acmeroofing.example');
  assert.match(pay(jobs[2]).key, new RegExp(`^rank:${p.id}:\\d{4}-\\d{2}-\\d{2}$`));
  await home(s, p, { run: true }, { action: 'setup', run: '1' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 3, 'dedupe: the same three jobs');
});

test('Set up with keywords already tracked skips the paid seed; a non-owner is refused; page load alone queues nothing', async () => {
  const s = await seed();
  const p = s.projects[1];
  await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "realtor lexington ky", 1017818, "desktop")', [p.id]);
  await home(s, p, {}, {});
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 0, 'plain load queues nothing');
  const refused = await home(s, p, { run: true }, { action: 'setup', run: '1' }, { id: 2, role: 'member' });
  assert.match(refused.flash, /Only the workspace owner/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 0);
  const r = await setupProject(p, s.workspace, PLANS.internal);
  assert.equal(r.seeded, false);
  assert.deepEqual((await q('SELECT type FROM jobs ORDER BY id')).map((j) => j.type), ['site_audit', 'rank_check']);
  assert.equal(setupPriceNote(true).seed, 0);
  assert.equal(setupPriceNote(false).total, 0.05);
});

test('no project: the empty state, no strips', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("E", "e", "internal")');
  const s = { workspace: { id: ws.insertId, plan: 'internal' }, projects: [] };
  const vm = await getTool('seo/dashboard').handler({ req: { query: {} }, user: { id: 1, role: 'owner' }, workspace: s.workspace, plan: PLANS.internal, project: null, projects: [], input: { run: false }, dfs: noNetwork(), log: console });
  assert.equal(vm.state, 'empty');
  assert.deepEqual(vm.extra.strips, []);
});

test('rendered through the real app: strip, Set up button, and the click queues jobs', async () => {
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  try {
    const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'home@example.com', password: 'longenough123', name: 'T', workspace: 'W' } });
    const cookie = cookieFrom(res);
    await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'example.com', location_code: '1017874' } });
    await q('DELETE FROM jobs');
    const page = await app.inject({ method: 'GET', url: '/seo/dashboard', headers: { cookie } });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /class="project-strip"/);
    assert.match(page.body, /AI visibility/);
    assert.match(page.body, /Site health/);
    assert.match(page.body, /Backlinks/);
    assert.match(page.body, />Set up</);
    assert.match(page.body, /Site audit is free/);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 0);
    const click = await browserRequest(app, { method: 'POST', url: '/seo/dashboard?action=setup&run=1', headers: { cookie } });
    assert.equal(click.statusCode, 200);
    assert.match(click.body, /Set up queued for example\.com/);
    const types = (await q('SELECT type FROM jobs ORDER BY id')).map((j) => j.type);
    assert.ok(types.includes('site_audit') && types.includes('rank_check'), types.join(','));
  } finally { await app.close(); }
});

test('live defect 2026-10-12: a cache row past its TTL still fills the cards and the KPI (marked with its date); the backlinks card also reads the Backlink Analytics key', async () => {
  const s = await seed();
  const p = s.projects[0];
  const ov = { target: p.domain, location_code: 2840, language_code: 'en' };
  const ovRaw = { tasks: [{ result: [{ items: [{ metrics: { organic: { etv: 1, count: 5, pos_1: 0 }, paid: {} } }] }] }] };
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW() - INTERVAL 13 DAY, 7)', [cacheKey('dataforseo_labs/google/domain_rank_overview/live', ov), 'dataforseo_labs/google/domain_rank_overview/live', JSON.stringify(ov), JSON.stringify(ovRaw)]);
  // the row seo/backlinks writes (backlinks_status_type live + include_indirect_links false), not Domain Overview's
  const bl = { target: p.domain, include_subdomains: true, exclude_internal_backlinks: true, backlinks_status_type: 'live', include_indirect_links: false, internal_list_limit: 10 };
  const blRaw = { tasks: [{ result: [{ backlinks: 6, referring_domains: 6, rank: 30 }] }] };
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW() - INTERVAL 12 DAY, 7)', [cacheKey('backlinks/summary/live', bl), 'backlinks/summary/live', JSON.stringify(bl), JSON.stringify(blRaw)]);
  const dfs = noNetwork();
  const vm = await home(s, p, {}, {}, undefined, dfs);
  const c = Object.fromEntries(vm.extra.strips[0].cards.map((x) => [x.key, x]));
  assert.equal(c.traffic.value, 1, 'stale Labs row still shows the cached traffic');
  assert.match(c.traffic.sub, /cached \d{4}-\d{2}-\d{2}/);
  assert.match(c.keywords.sub, /5 organic/);
  assert.equal(c.backlinks.value, 6, 'the Backlink Analytics summary row fills the card');
  assert.match(c.backlinks.sub, /6 referring domains \(cached \d{4}-\d{2}-\d{2}\)/);
  assert.equal(vm.kpis.find((x) => x.label === 'Organic keywords').value, 5, 'the base dashboard KPI reads the stale row too');
  assert.equal(dfs.calls.length, 0, 'still $0');
});
