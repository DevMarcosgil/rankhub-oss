// r12 track 6, BQ-36: SERP Checker stores every priced check as a snapshot and shows the history with position diffs
// (price gate before each check); Keyword Overview shows Clicks / Traffic Potential / Parent topic from cached data, or
// 'not available for this keyword' (never an invented number).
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
const qt = await import('../src/tools/quick-tools.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
const auth = { kind: 'session', user: { ui_mode: 'advanced', role: 'owner' } };
const ctx = ({ workspace, project }, input = {}, query = {}, dfs) => ({ req: { query, auth, method: input.run ? 'POST' : 'GET' }, user: { id: 1 }, workspace, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, keyword: '', url: '', competitors: [], location: project.location_code, device: 'desktop', date: '30d', prompt: '', run: false, ...input }, dfs, log: { info() {}, error() {} } });

const serp = (order) => ({ keyword: 'roof repair', item_types: ['organic', 'local_pack'], items: [
  { type: 'local_pack', rank_absolute: 1, title: 'Pack', domain: 'maps.google.com' },
  ...order.map((d, i) => ({ type: 'organic', rank_group: i + 1, rank_absolute: i + 2, domain: d, url: `https://${d}/roof-repair`, title: `${d} roof repair` })),
] });
function fakeDfs(responses) {
  const calls = [];
  let i = 0;
  return { calls, call: async (endpoint, task, opts = {}) => { calls.push({ endpoint, task, opts }); const r = responses[Math.min(i++, responses.length - 1)]; return { result: [r], cost: 0.003, cached: false, fetchedAt: new Date(), task }; }, items: (res) => res?.result?.[0]?.items || [], isConfigured: () => true };
}
async function putCache(endpoint, task, result) {
  const raw = { tasks: [{ result: [result] }] };
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.003, NOW(), 1)', [cacheKey(endpoint, task), endpoint, JSON.stringify(task), JSON.stringify(raw)]);
}

test('SERP Checker: two priced checks -> two snapshots, history with the change, URL diff; a price gate before each', async () => {
  const s = await seed();
  const h = getTool('seo/serp-checker').handler;
  const dfs = fakeDfs([serp(['rival.com', 'acmeroofing.example', 'other.com']), serp(['acmeroofing.example', 'rival.com', 'newcomer.com'])]);
  // gate 1: nothing fetched -> a POST Run button with its price, no call
  let vm = await h(ctx(s, { keyword: 'Roof Repair' }, {}, dfs));
  assert.equal(vm.state, 'empty');
  assert.equal(dfs.calls.length, 0);
  assert.equal(vm.actions[0].method, 'post');
  assert.match(vm.actions[0].label, /Run for about \$0\.003/);
  assert.match(vm.actions[0].href, /run=1&f=1/);
  // check 1
  vm = await h(ctx(s, { keyword: 'Roof Repair', run: true }, { run: '1', f: '1' }, dfs));
  assert.equal(dfs.calls.length, 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM serp_snapshots')).n), 1);
  // gate 2: the cached answer is shown with a priced "Check again" POST; a plain load spends nothing and stores nothing
  await putCache(qt.SERP_ADV, qt.serpTask('roof repair', s.project.location_code, 'desktop'), serp(['rival.com', 'acmeroofing.example', 'other.com']));
  vm = await h(ctx(s, { keyword: 'roof repair' }, {}, dfs));
  assert.equal(dfs.calls.length, 1, 'cache read: no call');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM serp_snapshots')).n), 1, 'a cache read is not a snapshot');
  const again = vm.actions.find((a) => /Check again/.test(a.label));
  assert.ok(again, 'Check again offered');
  assert.equal(again.method, 'post');
  assert.match(again.label, /\$0\.003/);
  assert.match(again.href, /fresh=1/);
  // check 2 (fresh: skips the day cache, forced call)
  vm = await h(ctx(s, { keyword: 'roof repair', run: true }, { run: '1', f: '1', fresh: '1' }, dfs));
  assert.equal(dfs.calls.length, 2);
  assert.equal(dfs.calls[1].opts.force, true);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM serp_snapshots')).n), 2);
  const hist = vm.tables.find((t) => /^SERP history/.test(t.title));
  assert.equal(hist.rows.length, 2);
  assert.equal(hist.rows[0].position, 1);
  assert.equal(hist.rows[0].change, 1, 'moved from #2 to #1');
  assert.equal(hist.rows[1].position, 2);
  const diff = vm.tables.find((t) => /^Changes between the last two checks/.test(t.title));
  const by = Object.fromEntries(diff.rows.map((r) => [r.domain, r]));
  assert.equal(by['acmeroofing.example'].status, 'up');
  assert.equal(by['rival.com'].status, 'down');
  assert.equal(by['newcomer.com'].status, 'new');
  assert.equal(by['other.com'].status, 'dropped out');
});

test('snapshotDiff is pure arithmetic on stored rows', () => {
  const d = qt.snapshotDiff([{ p: 1, u: 'https://a.com/x', d: 'a.com' }], [{ p: 3, u: 'https://a.com/x/', d: 'a.com' }]);
  assert.deepEqual(d, [{ position: 1, url: 'https://a.com/x', domain: 'a.com', was: 3, change: 2, status: 'up' }]);
});

// ---------- Keyword Overview depth ----------
const kwData = (keyword, core) => ({ se_type: 'google', keyword, location_code: 2840, language_code: 'en', keyword_info: { search_volume: 1000, cpc: 4, competition: 0.5, monthly_searches: [] }, keyword_properties: { keyword_difficulty: 30, core_keyword: core }, serp_info: { serp_item_types: ['organic'] }, avg_backlinks_info: null, search_intent_info: { main_intent: 'commercial' } });
const FIX = {
  'dataforseo_labs/google/keyword_overview/live': (t) => [{ items: [kwData(t.keywords[0], t.keywords[0] === 'roof repair cost' ? 'roof repair' : null)] }],
  'serp/google/organic/live/advanced': (t) => [{ keyword: t.keyword, items: [{ type: 'organic', rank_group: 1, rank_absolute: 1, domain: 'rival.com', url: 'https://rival.com/roof', title: 'Rival' }, { type: 'organic', rank_group: 2, rank_absolute: 2, domain: 'b.com', url: 'https://b.com/', title: 'B' }] }],
  'dataforseo_labs/google/keyword_suggestions/live': () => [{ items: [] }],
};
let calls = [];
const http = async (endpoint, tasks) => { calls.push(endpoint); const f = FIX[endpoint]; if (!f) throw new Error(`no fixture ${endpoint}`); return { status_code: 20000, cost: 0.01, tasks: [{ status_code: 20000, cost: 0.01, data: tasks[0], result: f(tasks[0]) }] }; };
const realDfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }), isConfigured: () => true };

test('Keyword Overview: Parent topic + Traffic Potential from cached data; Clicks not available', async () => {
  const s = await seed();
  const rankedTask = { target: 'rival.com', location_code: 2840, language_code: 'en' };
  const ranked = { tasks: [{ result: [{ items: [
    { keyword_data: { keyword: 'roof repair cost' }, ranked_serp_element: { serp_item: { url: 'https://rival.com/roof', etv: 120.4 } } },
    { keyword_data: { keyword: 'roof fix' }, ranked_serp_element: { serp_item: { url: 'https://rival.com/roof/', etv: 30 } } },
    { keyword_data: { keyword: 'other' }, ranked_serp_element: { serp_item: { url: 'https://rival.com/other', etv: 999 } } },
  ] }] }] };
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey('dataforseo_labs/google/ranked_keywords/live', rankedTask), 'dataforseo_labs/google/ranked_keywords/live', JSON.stringify(rankedTask), JSON.stringify(ranked)]);
  calls = [];
  const vm = await getTool('seo/keyword-overview').handler(ctx(s, { keyword: 'roof repair cost', location: 2840, run: true }, { f: '1', ideas: '0' }, realDfs));
  assert.equal(vm.state, 'ok');
  const k = Object.fromEntries(vm.kpis.map((x) => [x.label, x]));
  assert.equal(k['Parent topic'].value, 'roof repair');
  assert.equal(k['Traffic Potential'].value, 150, '120.4 + 30 for the #1 URL only, rounded');
  assert.match(k['Traffic Potential'].sub, /2 ranked keyword/);
  assert.equal(k.Clicks.value, 'not available for this keyword');
  assert.ok(!calls.includes('dataforseo_labs/google/ranked_keywords/live'), 'Traffic Potential never fetches');
});

test('Keyword Overview: no synonym group and no cached page data -> not available, nothing invented', async () => {
  const s = await seed();
  const vm = await getTool('seo/keyword-overview').handler(ctx(s, { keyword: 'flat roof coating', location: 2840, run: true }, { f: '1', ideas: '0' }, realDfs));
  const k = Object.fromEntries(vm.kpis.map((x) => [x.label, x]));
  for (const label of ['Clicks', 'Traffic Potential', 'Parent topic']) assert.equal(k[label].value, 'not available for this keyword', label);
  assert.match(k['Traffic Potential'].sub, /no cached ranked-keywords data for rival\.com/);
});
