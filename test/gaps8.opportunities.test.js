// Lane 8, gap 2: opportunity scoring on /reports/discoveries (Opportunities tab) + weekly task list.
// Sources are rows already on disk (api_cache, keywords, rank_runs); the test asserts no DataForSEO call is made.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/reports.js');
const opp = await import('../src/tools/opportunities.js');
const { getTool } = await import('../src/tools/registry.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const kwData = (keyword, vol, kd) => ({ keyword, keyword_info: { search_volume: vol }, keyword_properties: { keyword_difficulty: kd } });
const rankedItem = (keyword, vol, kd, pos, url) => ({ keyword_data: kwData(keyword, vol, kd), ranked_serp_element: { serp_item: { type: 'organic', rank_group: pos, url } } });
async function cache(endpoint, params, items, ageDays = 1) {
  const raw = { tasks: [{ status_code: 20000, result: [{ items }] }] };
  await q(`INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, DATE_SUB(NOW(), INTERVAL ${ageDays} DAY), 7)`, [crypto.randomBytes(32).toString('hex'), endpoint, JSON.stringify(params), JSON.stringify(raw)]);
}

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-opp", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 1017818)', [ws.insertId]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  await cache(opp.RANKED_ENDPOINT, { target: 'acmeroofing.example', location_code: 2840 }, [
    rankedItem('roof repair lexington', 1000, 30, 7, 'https://acmeroofing.example/a'),
    rankedItem('flat roof', 500, 20, 15, 'https://acmeroofing.example/b'),
    rankedItem('metal roof', 800, 50, 35, 'https://acmeroofing.example/c'),
    rankedItem('roof top three', 5000, 10, 2, 'https://acmeroofing.example/'),
  ]);
  // the "lost" list and another domain's response are ignored; a response older than 30 days too
  await cache(opp.RANKED_ENDPOINT, { target: 'acmeroofing.example', historical_serp_mode: 'lost' }, [rankedItem('lost kw', 9000, 1, 8, 'https://acmeroofing.example/z')]);
  await cache(opp.RANKED_ENDPOINT, { target: 'rival.com' }, [rankedItem('rival kw', 9000, 1, 8, 'https://rival.com/z')]);
  await cache(opp.RANKED_ENDPOINT, { target: 'acmeroofing.example', limit: 1 }, [rankedItem('stale kw', 9000, 1, 8, 'https://acmeroofing.example/s')], 45);
  // keyword gap: rival ranks, we do not (missing) -> effort 3
  await cache(opp.GAP_ENDPOINT, { target1: 'rival.com', target2: 'acmeroofing.example', intersections: false }, [{ keyword_data: kwData('roof replacement cost', 2000, 60), first_domain_serp_element: { rank_group: 3, url: 'https://rival.com/cost' } }]);
  // position tracking
  const k1 = await q('INSERT INTO keywords (project_id, keyword, volume, difficulty) VALUES (?, "emergency roof", 300, 10)', [project.id]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, url) VALUES (?, CURDATE() - INTERVAL 3 DAY, ?, "emergency roof", 9, "https://acmeroofing.example/e")', [project.id, k1.insertId]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, url) VALUES (?, CURDATE(), ?, "emergency roof", 5, "https://acmeroofing.example/e")', [project.id, k1.insertId]);
  await q('INSERT INTO keywords (project_id, keyword) VALUES (?, "no volume yet")', [project.id]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project };
}
const noDfs = { call: async () => { throw new Error('no DataForSEO call allowed'); }, isConfigured: () => true };
const ctx = (s, query = {}, method = 'GET') => ({ req: { query, method }, user: { id: 1, role: 'owner', name: 'Marcos' }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { tab: query.tab || '' }, dfs: noDfs, log: { info() {}, error() {} } });
const run = (c) => getTool('reports/discoveries').handler(c);

test('score formula, position bonus and effort rules', () => {
  assert.equal(opp.positionBonus(4), 3);
  assert.equal(opp.positionBonus(10), 3);
  assert.equal(opp.positionBonus(11), 2);
  assert.equal(opp.positionBonus(20), 2);
  assert.equal(opp.positionBonus(21), 1);
  assert.equal(opp.positionBonus(null), 1);
  assert.equal(opp.effortFor({ position: 8, url: '/a' }), 1);
  assert.equal(opp.effortFor({ position: 40, url: '/a' }), 2);
  assert.equal(opp.effortFor({ position: null, url: null }), 3);
  assert.equal(opp.scoreOf({ volume: 1000, kd: 30, position: 7, effort: 1 }), 2100);
  assert.equal(opp.scoreOf({ volume: 2000, kd: 60, position: null, effort: 3 }), 266.67);
  assert.equal(opp.scoreOf({ volume: 100, kd: null, position: 5, effort: 1 }), null, 'no KD -> unscored, never guessed');
  assert.equal(opp.weekStart(new Date('2026-10-01T12:00:00Z')), '2026-09-28');
});

test('Opportunities tab: merged sources ranked by score, unscored listed, no API call', async () => {
  const s = await seed();
  const vm = await run(ctx(s, { tab: 'opportunities' }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.view, 'reports-discoveries');
  assert.ok(vm.tabs.some((t) => t.key === 'opportunities'));
  const rows = vm.tables[0].rows;
  assert.deepEqual(rows.map((r) => `${r.keyword}:${r.score}`), ['roof repair lexington:2100', 'emergency roof:810', 'flat roof:800', 'roof replacement cost:266.67', 'metal roof:200']);
  const miss = rows.find((r) => r.keyword === 'roof replacement cost');
  assert.equal(miss.effort, 3);
  assert.match(miss.action, /new page/);
  assert.equal(rows.find((r) => r.keyword === 'metal roof').effort, 2);
  assert.equal(rows.find((r) => r.keyword === 'emergency roof').position, 5, 'latest rank_runs row');
  assert.ok(!rows.some((r) => /top three|lost kw|rival kw|stale kw/.test(r.keyword)));
  assert.deepEqual(vm.tables[1].rows.map((r) => r.keyword), ['no volume yet']);
  assert.equal(vm.source.cost, 0);
  assert.match(vm.computed, /position bonus/);
  assert.equal(vm.kpis[1].sub.startsWith('1 already top 3'), true);
  assert.equal(rows[0].actions[0].method, 'post');
  // the default discoveries view carries the tab with its count
  const d = await run(ctx(s, {}));
  assert.equal(d.tabs.find((t) => t.key === 'opportunities').count, 5);
});

test('weekly task list: add from an opportunity, max 5 per week, status change, no duplicates', async () => {
  const s = await seed();
  const first = (await run(ctx(s, { tab: 'opportunities' }))).tables[0].rows[0];
  let vm = await run(ctx(s, { tab: 'opportunities', ...first.actions[0].body }, 'POST'));
  assert.match(vm.flash, /Added to this week's tasks/);
  const t = await one('SELECT * FROM weekly_tasks');
  assert.equal(t.keyword, 'roof repair lexington');
  assert.equal(t.page, 'https://acmeroofing.example/a');
  assert.match(t.change_text, /Tighten the title/);
  assert.match(t.expected_effect, /from #7 into the top 3/);
  assert.equal(t.owner, 'Marcos');
  assert.match(t.gate, /14 days/);
  assert.equal(t.status, 'planned');
  assert.equal(vm.extra.tasks.length, 1);
  assert.equal(vm.tables[0].rows[0].actions[0].label, "on this week's list");
  vm = await run(ctx(s, { tab: 'opportunities', ...first.actions[0].body }, 'POST'));
  assert.match(vm.flash, /already on this week's list/);
  for (const k of ['a', 'b', 'c', 'd']) await run(ctx(s, { tab: 'opportunities', action: 'add-task', keyword: `kw ${k}`, change: 'manual change' }, 'POST'));
  vm = await run(ctx(s, { tab: 'opportunities', action: 'add-task', keyword: 'kw e', change: 'one too many' }, 'POST'));
  assert.match(vm.flash, /already has 5 tasks/);
  assert.equal((await one('SELECT COUNT(*) AS n FROM weekly_tasks')).n, 5);
  vm = await run(ctx(s, { tab: 'opportunities', action: 'task-status', task: String(t.id), task_status: 'dropped' }, 'POST'));
  assert.equal(vm.flash, 'Task updated.');
  vm = await run(ctx(s, { tab: 'opportunities', action: 'add-task', keyword: 'kw e', change: 'fits after a drop' }, 'POST'));
  assert.match(vm.flash, /Added/);
  // GET never writes
  await run(ctx(s, { tab: 'opportunities', action: 'add-task', keyword: 'kw f', change: 'x' }, 'GET'));
  assert.equal(await one('SELECT id FROM weekly_tasks WHERE keyword = "kw f"'), null);
  // another workspace cannot change the status
  const other = await opp.setTaskStatus({ id: s.workspace.id + 99 }, t.id, 'done');
  assert.equal(other.ok, false);
});

test('Opportunities tab without data or project: honest empty states', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("E", "e-opp", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, "E", "empty.com")', [ws.insertId]);
  const s = { workspace: { id: ws.insertId }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
  let vm = await run(ctx(s, { tab: 'opportunities' }));
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /No ranking data on disk for empty.com/);
  vm = await run({ ...ctx(s, { tab: 'opportunities' }), project: null });
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /Pick a project/);
});
