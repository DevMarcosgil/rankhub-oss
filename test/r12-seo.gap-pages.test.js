// r12 track 6, BQ-37: Keyword Strategy > Pages to improve (our pages ranking 4-20 for keywords with volume, $0) and
// Keyword Gap showing all five sets (missing, weak, untapped, unique, strong) with counts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test'; // every call below goes to an in-test http stub
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { call, cacheKey } = await import('../src/data/dataforseo.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
const auth = { kind: 'session', user: { ui_mode: 'advanced', role: 'owner' } };
const kwd = (keyword, vol) => ({ keyword, keyword_info: { search_volume: vol }, keyword_properties: { keyword_difficulty: 20 } });
let calls = 0;
const noCall = { call: async () => { calls++; throw new Error('no call expected'); }, isConfigured: () => true };
const ctx = (s, input = {}, query = {}, dfs = noCall) => ({ req: { query, auth, method: input.run ? 'POST' : 'GET' }, user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { domain: s.project.domain, keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', tab: '', run: false, ...input }, dfs, log: console });

test('Pages to improve: our URLs in positions 4-20 with volume, grouped by page, from data on disk', async () => {
  const s = await seed();
  const u = (p) => `https://acmeroofing.example/${p}`;
  const item = (keyword, vol, pos, path) => ({ keyword_data: kwd(keyword, vol), ranked_serp_element: { serp_item: { rank_group: pos, url: u(path) } } });
  const task = { target: 'acmeroofing.example', location_code: 2840, language_code: 'en' };
  const raw = { tasks: [{ result: [{ items: [item('roof repair richmond', 500, 2, 'repair'), item('roof leak repair', 300, 6, 'repair'), item('flat roof repair', 200, 14, 'flat'), item('metal roof cost', 900, 25, 'metal'), item('roof coating', 0, 8, 'coating')] }] }] };
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 30)', [cacheKey('dataforseo_labs/google/ranked_keywords/live', task), 'dataforseo_labs/google/ranked_keywords/live', JSON.stringify(task), JSON.stringify(raw)]);
  const k = (await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume, difficulty) VALUES (?, "emergency roof repair", 1017874, "desktop", 150, 30)', [s.project.id])).insertId;
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url) VALUES (?, CURDATE(), ?, "emergency roof repair", 1017874, "desktop", 9, ?)', [s.project.id, k, u('repair')]);
  calls = 0;
  const vm = await getTool('seo/keyword-strategy').handler(ctx(s, { tab: 'pages' }, { tab: 'pages' }));
  assert.equal(calls, 0, 'nothing fetched');
  assert.equal(vm.state, 'ok');
  const rows = vm.tables[0].rows;
  assert.deepEqual(rows.map((r) => r.url), [u('repair'), u('flat')]);
  assert.equal(rows[0].keywords, 2, 'leak repair #6 + emergency #9; the #2 keyword is not in 4-20');
  assert.equal(rows[0].volume, 450);
  assert.equal(rows[0].best, 6);
  assert.equal(rows[1].volume, 200);
  assert.match(rows[0].checkHref, /on-page-checker/);
  assert.ok(vm.tabs.some((t) => t.key === 'pages'));
  // the default tab still renders the lists view and links to the new tab
  const lists = await getTool('seo/keyword-strategy').handler(ctx(s));
  assert.ok(lists.tabs.some((t) => t.key === 'pages'));
});

const FIX = (t) => {
  const us = 'acmeroofing.example';
  // repair-07 (#155) Semrush sets: missing = every competitor ranks and we do not; untapped = at least one does;
  // shared/weak/strong are per keyword across ALL competitors, so the shared lists name the same keywords.
  const miss = (kw, vol, pos) => ({ keyword_data: kwd(kw, vol), first_domain_serp_element: { rank_group: pos } });
  if (t.target1 !== us && t.intersections === false) return [{ total_count: 9, items: t.target1 === 'a.com' ? [miss('both miss', 100, 3), miss('both miss too', 60, 6), miss('only a', 50, 4)] : [miss('both miss', 100, 5), miss('both miss too', 60, 7)] }];
  const sh = (kw, vol, ours, theirs) => ({ keyword_data: kwd(kw, vol), first_domain_serp_element: { rank_group: ours }, second_domain_serp_element: { rank_group: theirs } });
  if (t.target1 === us && t.intersections === true) return [{ total_count: 4, items: [sh('weak one', 70, 9, 2), sh('weak two', 70, 8, t.target2 === 'a.com' ? 3 : 4), sh('strong one', 40, 1, 5), sh('strong two', 40, 2, 6)] }];
  return [{ total_count: 2, items: [{ keyword_data: kwd('only us', 30), first_domain_serp_element: { rank_group: 2 } }] }];
};
const http = async (endpoint, tasks) => ({ status_code: 20000, cost: 0.01, tasks: [{ status_code: 20000, cost: 0.01, data: tasks[0], result: FIX(tasks[0]) }] });
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }), isConfigured: () => true };

test('Keyword Gap: all five sets with counts in one table', async () => {
  const s = await seed();
  const vm = await getTool('seo/keyword-gap').handler(ctx(s, { competitors: ['a.com', 'b.com'], run: true }, { f: '1' }, dfs));
  assert.equal(vm.state, 'ok');
  const all = vm.tables.find((t) => t.title === 'All five sets');
  assert.ok(all, 'summary table present');
  const by = Object.fromEntries(all.rows.map((r) => [r.key, r]));
  assert.deepEqual(Object.keys(by), ['missing', 'weak', 'untapped', 'unique', 'strong']);
  assert.equal(by.missing.keywords, 2);
  assert.equal(by.weak.keywords, 2);
  assert.equal(by.strong.keywords, 2);
  assert.equal(by.untapped.keywords, 3, 'at least one competitor ranks: the two missing plus "only a"');
  assert.equal(by.unique.keywords, 1, '"only us"');
  assert.equal(by.weak.volume, 140);
  assert.match(by.untapped.href, /tab=untapped/);
  assert.equal(vm.tables[1].title, 'Totals per competitor', 'existing table order kept');
});
