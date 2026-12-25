// Research desk, stored SERP rows, issue history, work, plan, public robots and sitemap.
// No paid call: the rank check is given a fixture result.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { browserRequest, dbAvailable, resetTables, cookieFrom } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { getTool } = await import('../src/tools/registry.js');
const { checkKeyword, rankCheckDeps, todayUtc } = await import('../src/jobs/rank_check.js');
const { syncIssueStates, pairGscRows, workFromStoredGaps } = await import('../src/seo/research-store.js');
const { gscQueryPairs } = await import('../src/tools/seo-research.js');
const researchRoutes = (await import('../src/routes/seo-research.js')).default;

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const AREAS = [
  'seo/domain-overview', 'seo/organic-rankings', 'seo/top-pages', 'seo/compare-domains', 'seo/keyword-gap', 'seo/backlink-gap', 'seo/page-gap',
  'seo/keyword-overview', 'seo/keyword-magic-tool', 'seo/keyword-strategy', 'seo/backlink-audit', 'seo/backlinks', 'seo/on-page-checker',
  'seo/topic-research', 'seo/writing-assistant', 'seo/site-audit', 'seo/position-tracking', 'seo/research-desk', 'seo/traffic-insights',
  'local/map-rank', 'local/listings', 'traffic/overview', 'traffic/market-overview', 'ads/advertising-research', 'ads/pla-research',
  'reports/my-reports', 'content/brief-generator',
];

function serp(n, ourRank) {
  const items = [];
  for (let i = 1; i <= n; i++) {
    const domain = i === ourRank ? 'www.ours.example' : `other-${i}.example`;
    items.push({ type: 'organic', rank_group: i, rank_absolute: i, domain, url: `https://${domain}/p/${i}`, title: `Title ${i}` });
  }
  return { item_types: ['organic'], items };
}

async function account() {
  const email = `research-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'R', workspace: `Research ${email}` } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'ours.example', name: 'Ours', location_code: '2840' } });
  const project = await one('SELECT * FROM projects WHERE domain = ? ORDER BY id DESC LIMIT 1', ['ours.example']);
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [project.workspace_id]);
  return { cookie, project, workspace };
}

test('the SEO research areas already in the app have a handler, including the research desk', () => {
  for (const key of AREAS) assert.ok(getTool(key), `${key} has no handler`);
  assert.equal(typeof researchRoutes, 'function');
  assert.equal(typeof gscQueryPairs, 'function');
});

test('public robots.txt and sitemap.xml answer without a login', async () => {
  const robots = await app.inject({ method: 'GET', url: '/robots.txt' });
  assert.equal(robots.statusCode, 200);
  assert.match(robots.headers['content-type'], /text\/plain/);
  assert.match(robots.body, /Sitemap: /);
  assert.match(robots.body, /Disallow: \/settings/);
  const map = await app.inject({ method: 'GET', url: '/sitemap.xml' });
  assert.equal(map.statusCode, 200);
  assert.match(map.headers['content-type'], /xml/);
  assert.match(map.body, /\/login</);
  assert.doesNotMatch(map.body, /research-desk/);
});

test('robots.txt and sitemap.xml ignore a spoofed Host header', async () => {
  const headers = { host: 'evil.example', 'x-forwarded-proto': 'https' };
  const robots = await app.inject({ method: 'GET', url: '/robots.txt', headers });
  assert.equal(robots.statusCode, 200);
  assert.doesNotMatch(robots.body, /evil\.example/);
  assert.match(robots.body, /Sitemap: http:\/\/localhost:3000\/sitemap\.xml/);
  assert.doesNotMatch(String(robots.headers['cache-control'] || ''), /public/);
  const map = await app.inject({ method: 'GET', url: '/sitemap.xml', headers });
  assert.equal(map.statusCode, 200);
  assert.doesNotMatch(map.body, /evil\.example/);
  assert.match(map.body, /<loc>http:\/\/localhost:3000\/login<\/loc>/);
  assert.doesNotMatch(String(map.headers['cache-control'] || ''), /public/);
});

test('a rank check stores every organic row, pairs positions 4-20, and closes the work item in the top 3', async () => {
  const { project, workspace } = await account();
  const keywordId = (await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, ?, 2840, "desktop", 80)', [project.id, 'roof repair'])).insertId;
  const keyword = await one('SELECT * FROM keywords WHERE id = ?', [keywordId]);
  rankCheckDeps.call = async () => ({ result: [serp(15, 8)], cost: 0, cached: false });
  const first = await checkKeyword({ project, keyword, runDate: '2026-11-01', workspace, plan: { caps: {} } });
  assert.equal(first.rows, 15);
  assert.equal(first.position, 8);
  const stored = await q('SELECT rank_group, is_own FROM rank_serp_rows WHERE keyword_id = ? AND run_date = ? ORDER BY rank_group', [keywordId, '2026-11-01']);
  assert.equal(stored.length, 15);
  assert.equal(stored[7].is_own, 1);
  const page = await one('SELECT keyword, url, position, source FROM onpage_campaign_pages');
  assert.equal(page.keyword, 'roof repair');
  assert.equal(page.position, 8);
  assert.equal(page.source, 'rank');
  const work = await one('SELECT status, source, baseline_json FROM seo_work_items WHERE source = "striking"');
  assert.equal(work.status, 'open');
  rankCheckDeps.call = async () => ({ result: [serp(15, 2)], cost: 0, cached: true });
  await checkKeyword({ project, keyword, runDate: '2026-11-02', workspace, plan: { caps: {} } });
  const again = await q('SELECT COUNT(*) AS n FROM rank_serp_rows WHERE keyword_id = ? AND run_date = ?', [keywordId, '2026-11-02']);
  assert.equal(Number(again[0].n), 15);
  const closed = await one('SELECT status, outcome_json FROM seo_work_items WHERE source = "striking"');
  assert.equal(closed.status, 'done');
  const outcome = typeof closed.outcome_json === 'string' ? JSON.parse(closed.outcome_json) : closed.outcome_json;
  assert.match(outcome.measured, /top 3/);
  const line = await one('SELECT summary FROM project_timeline WHERE project_id = ? AND kind = "rank_close"', [project.id]);
  assert.match(line.summary, /roof repair/);
});

test('crawl issue state opens, closes and reopens work, and a muted issue stays muted', async () => {
  const { project, cookie } = await account();
  const issue = { ruleId: 'title_missing', url: 'https://ours.example/a', severity: 'error', detail: 'missing' };
  const opened = await syncIssueStates({ project, crawlId: 11, issues: [issue] });
  assert.equal(opened.opened, 1);
  const row = await one('SELECT id, status FROM audit_issue_states WHERE project_id = ?', [project.id]);
  assert.equal(row.status, 'open');
  const work = await one('SELECT status FROM seo_work_items WHERE source = "audit"');
  assert.equal(work.status, 'open');
  const fixed = await syncIssueStates({ project, crawlId: 12, issues: [] });
  assert.equal(fixed.fixed, 1);
  assert.equal((await one('SELECT status FROM audit_issue_states WHERE id = ?', [row.id])).status, 'fixed');
  assert.equal((await one('SELECT status FROM seo_work_items WHERE source = "audit"')).status, 'done');
  const back = await syncIssueStates({ project, crawlId: 13, issues: [issue] });
  assert.equal(back.regressed, 1);
  assert.equal((await one('SELECT status FROM seo_work_items WHERE source = "audit"')).status, 'reopened');
  const mute = await browserRequest(app, { method: 'POST', url: `/x/research/issue-state?id=${row.id}&project=${project.id}&status=muted`, headers: { cookie } });
  assert.equal(mute.statusCode, 302);
  await syncIssueStates({ project, crawlId: 14, issues: [] });
  assert.equal((await one('SELECT status FROM audit_issue_states WHERE id = ?', [row.id])).status, 'muted');
  const other = await account();
  await browserRequest(app, { method: 'POST', url: `/x/research/issue-state?id=${row.id}&project=${other.project.id}&status=open`, headers: { cookie: other.cookie } });
  assert.equal((await one('SELECT status FROM audit_issue_states WHERE id = ?', [row.id])).status, 'muted');
});

test('starting a keyword plan tracks keywords, writes briefs and work, and the desk shows them', async () => {
  const { project, cookie } = await account();
  const listId = (await q(
    'INSERT INTO keyword_lists (workspace_id, project_id, name, seed, location_code, items_count) VALUES (?, ?, "Repair plan", "roof", 2840, 2)',
    [project.workspace_id, project.id],
  )).insertId;
  await q(
    'INSERT INTO keyword_list_items (list_id, keyword, cluster, role, volume, difficulty, intent) VALUES (?, "roof repair", "repair", "pillar", 90, 22, "commercial"), (?, "roof leak", "repair", "subpage", 40, 18, "transactional")',
    [listId, listId],
  );
  const res = await browserRequest(app, { method: 'POST', url: `/x/research/plan?list=${listId}&project=${project.id}`, headers: { cookie } });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /tab=work/);
  const kws = await q('SELECT keyword FROM keywords WHERE project_id = ? ORDER BY keyword', [project.id]);
  assert.deepEqual(kws.map((r) => r.keyword), ['roof leak', 'roof repair']);
  const briefs = await q('SELECT title FROM content_docs WHERE project_id = ? AND kind = "brief" ORDER BY title', [project.id]);
  assert.equal(briefs.length, 2);
  const work = await q('SELECT title, source FROM seo_work_items WHERE project_id = ? AND source = "plan" ORDER BY title', [project.id]);
  assert.equal(work.length, 2);
  assert.match(work[1].title, /pillar/);
  const page = await browserRequest(app, { method: 'GET', url: `/seo/research-desk?project=${project.id}&tab=work`, headers: { cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Write the pillar page/);
  const again = await browserRequest(app, { method: 'POST', url: `/x/research/plan?list=${listId}&project=${project.id}`, headers: { cookie } });
  assert.equal(again.statusCode, 302);
  assert.equal((await q('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [project.id]))[0].n, 2);
});

test('a keyword plan refuses a list from another project in the same workspace', async () => {
  const { project, cookie, workspace } = await account();
  const otherId = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Other", "other.example", 2840)', [workspace.id])).insertId;
  const listId = (await q(
    'INSERT INTO keyword_lists (workspace_id, project_id, name, seed, location_code, items_count) VALUES (?, ?, "Other plan", "roof", 2840, 1)',
    [workspace.id, otherId],
  )).insertId;
  await q('INSERT INTO keyword_list_items (list_id, keyword, cluster, role, volume) VALUES (?, "stolen keyword", "x", "pillar", 10)', [listId]);
  const res = await browserRequest(app, { method: 'POST', url: `/x/research/plan?list=${listId}&project=${project.id}`, headers: { cookie } });
  assert.equal(res.statusCode, 302);
  assert.doesNotMatch(String(res.headers.location || ''), /started=1/);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ? AND keyword = ?', [project.id, 'stolen keyword']))[0].n), 0);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM seo_work_items WHERE project_id = ? AND source = "plan"', [project.id]))[0].n), 0);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM content_docs WHERE project_id = ? AND kind = "brief"', [project.id]))[0].n), 0);
});

test('stored gap responses become work, Search Console rows pair, and pages and places render', async () => {
  const { project, cookie, workspace } = await account();
  await q(
    'INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0, NOW(), 7)',
    ['abc123', 'dataforseo_labs/google/domain_intersection/live', JSON.stringify({ target1: 'rival.example', target2: 'ours.example', intersections: false }), JSON.stringify({ tasks: [{ result: [{ items: [{ keyword_data: { keyword: 'hail damage', keyword_info: { search_volume: 30 } }, first_domain_serp_element: { rank_group: 5 } }] }] }] })],
  );
  const gaps = await browserRequest(app, { method: 'POST', url: `/x/research/gap-work?project=${project.id}`, headers: { cookie } });
  assert.equal(gaps.statusCode, 302);
  const gap = await one('SELECT title, source, baseline_json FROM seo_work_items WHERE source = "gap"');
  assert.match(gap.title, /hail damage/);
  const paired = await pairGscRows(project, [{ query: 'roof repair', page: 'https://ours.example/roof', position: 11 }]);
  assert.equal(paired.pairs, 1);
  assert.equal((await one('SELECT source FROM onpage_campaign_pages WHERE keyword = "roof repair"')).source, 'gsc');
  await q(
    'INSERT INTO page_snapshots (workspace_id, domain, location_code, snapshot_date, page, page_hash, organic_etv, organic_keywords) VALUES (?, "ours.example", 2840, ?, "https://ours.example/roof", ?, 15, 3)',
    [workspace.id, todayUtc(), 'a'.repeat(40)],
  );
  const crawlId = (await q('INSERT INTO crawls (project_id, workspace_id, state, finished_at) VALUES (?, ?, "done", NOW())', [project.id, workspace.id])).insertId;
  await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status, title, word_count) VALUES (?, "https://ours.example/roof", ?, 200, "Roof", 320)', [crawlId, 'b'.repeat(64)]);
  const pages = await browserRequest(app, { method: 'GET', url: `/seo/research-desk?project=${project.id}&tab=pages`, headers: { cookie } });
  assert.equal(pages.statusCode, 200);
  assert.match(pages.body, /\/roof/);
  assert.match(pages.body, />320</);
  const grid = JSON.stringify({ n: 3, cells: [{ position: 1 }, { position: 4 }, { position: null }] });
  const gridId = (await q('INSERT INTO map_rank_grids (workspace_id, project_id, label, city, lat, lon, keyword) VALUES (?, ?, "Richmond", "Richmond", 37.7, -84.3, "roof")', [workspace.id, project.id])).insertId;
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost, grid_id) VALUES (?, "roof", ?, 0, ?)', [project.id, grid, gridId]);
  const places = await browserRequest(app, { method: 'GET', url: `/seo/research-desk?project=${project.id}&tab=places`, headers: { cookie } });
  assert.equal(places.statusCode, 200);
  assert.match(places.body, /Richmond/);
  const desk = await browserRequest(app, { method: 'GET', url: `/seo/research-desk?project=${project.id}&tab=serp`, headers: { cookie } });
  assert.equal(desk.statusCode, 200);
  assert.match(desk.body, /Research Desk/);
  const anon = await app.inject({ method: 'GET', url: `/seo/research-desk?project=${project.id}` });
  assert.equal(anon.statusCode, 302);
});

test('stored gaps stay on this domain when newer cache rows belong to other domains', async () => {
  const { project } = await account();
  const endpoint = 'dataforseo_labs/google/domain_intersection/live';
  const bodyFor = (keyword) => JSON.stringify({ tasks: [{ result: [{ items: [{ keyword_data: { keyword, keyword_info: { search_volume: 10 } }, first_domain_serp_element: { rank_group: 4 } }] }] }] });
  for (let i = 0; i < 30; i++) {
    await q(
      'INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0, NOW(), 7)',
      [`other${String(i).padStart(4, '0')}${'a'.repeat(55)}`.slice(0, 64), endpoint, JSON.stringify({ target1: 'rival.example', target2: `other-${i}.example`, intersections: false }), bodyFor(`other keyword ${i}`)],
    );
  }
  await q(
    'INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0, DATE_SUB(NOW(), INTERVAL 2 DAY), 7)',
    ['ours'.padEnd(64, 'b'), endpoint, JSON.stringify({ target1: 'rival.example', target2: 'ours.example', intersections: false }), bodyFor('ours only')],
  );
  const saved = await workFromStoredGaps(project);
  assert.equal(saved.found, 1);
  const titles = await q('SELECT title FROM seo_work_items WHERE project_id = ? AND source = "gap"', [project.id]);
  assert.equal(titles.length, 1);
  assert.match(titles[0].title, /ours only/);
});
