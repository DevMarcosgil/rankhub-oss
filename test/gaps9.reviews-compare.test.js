// Lane 9 gap 8 (G101): review competitor comparison on /local/reviews. Rivals and their rating/review count
// come from stored Maps grid rows ($0); a rival's velocity is one priced Run, cached 7 days. Paid calls faked.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { signup, fakeDfs, ctx, pj } from './gaps9.fixture.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const { getTool } = await import('../src/tools/registry.js');
const local = await import('../src/tools/local.js');
const { velocity, rivalsFromGrids, reviewHint } = await import('../src/engines/local-compare.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const DAY = 86400000;
const ago = (d) => new Date(Date.now() - d * DAY);

test('velocity counts reviews in the last 30 days and flags a floor when every fetched review is newer', () => {
  assert.deepEqual(velocity([]), { last30: 0, fetched: 0, oldest: null, floor: false });
  const v = velocity([{ review_time: ago(2) }, { review_time: ago(20) }, { review_time: ago(45) }, { review_time: null }]);
  assert.equal(v.last30, 2);
  assert.equal(v.fetched, 3);
  assert.equal(v.floor, false);
  assert.equal(velocity([{ review_time: ago(1) }, { review_time: ago(3) }]).floor, true);
});

test('rivals come from every stored grid, exclude us, keep the best rank, and the hint needs a top-3 spot and 2x our reviews', () => {
  const biz = { name: 'Acme Roofing', domain: 'acmeroofing.example', cid: '1' };
  const grids = [
    { label: 'Richmond 3x3', grid: { cells: [{ results: [{ title: 'Roof Cat', rank: 1, cid: '900', rating: 4.9, votes: 120 }, { title: 'Acme Roofing', rank: 2, cid: '1' }] }] } },
    { label: 'Lexington 5x5', grid: { cells: [{ top: [{ title: 'Dog Roofing', rank: 2, domain: 'dog.example', rating: 4.2, votes: 9 }, { title: 'Roof Cat', rank: 3, cid: '900', votes: 121 }] }] } },
    { label: 'Far', grid: { cells: [{ results: [{ title: 'Big Slow Co', rank: 8, domain: 'big.example', votes: 500 }] }] } },
  ];
  const rivals = rivalsFromGrids(grids, biz);
  assert.deepEqual(rivals.map((r) => r.name), ['Roof Cat', 'Dog Roofing', 'Big Slow Co']);
  const cat = rivals[0];
  assert.equal(cat.top3Cells, 2);
  assert.equal(cat.bestRank, 1);
  assert.equal(cat.votes, 121);
  assert.deepEqual(cat.grids, ['Richmond 3x3', 'Lexington 5x5']);
  assert.equal(reviewHint(cat, 40), 'Ask for a GoHighLevel review campaign');
  assert.equal(reviewHint(cat, 61), '', '121 < 2 x 61');
  assert.equal(reviewHint(rivals[2], 40), '', 'never in the top 3');
});

test('Competitors tab: us vs grid rivals at $0, priced rival fetch through the queue, cached 7 days, page renders', async () => {
  const s = await signup(app);
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [s.project.id, JSON.stringify({ profile: { title: 'Acme Roofing', domain: 'acmeroofing.example', cid: '1', rating: { value: 4.7, votes_count: 40 } } })]);
  for (const [id, d] of [['a', 3], ['b', 12], ['c', 40]]) await q('INSERT INTO reviews (project_id, review_id, rating, review_time) VALUES (?, ?, 5, ?)', [s.project.id, id, ago(d)]);
  const cell = (pos) => ({ position: pos, results: [{ title: 'Roof Cat', rank: 1, domain: 'roofcat.example', cid: '900', rating: 4.9, votes: 120 }, { title: 'Acme Roofing', rank: 2, domain: 'acmeroofing.example' }, { title: 'Dog Roofing', rank: 3, domain: 'dog.example', rating: 4.2, votes: 9 }] });
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost) VALUES (?, "roof repair", ?, 0.018)', [s.project.id, JSON.stringify({ n: 1, radiusKm: 2, keyword: 'roof repair', center: { lat: 37.7479, lon: -84.2947 }, cells: [cell(2)] })]);

  const tool = getTool('local/reviews');
  const all = await tool.handler(ctx(s));
  assert.ok(all.tabs.some((t) => t.key === 'competitors'), 'Competitors tab on Review Management');

  const vm = await tool.handler(ctx(s, { tab: 'competitors' }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].value, 40);
  assert.equal(vm.kpis[1].value, 4.7);
  assert.equal(vm.kpis[2].value, '2', 'two stored reviews inside 30 days');
  const rows = vm.tables[0].rows;
  assert.match(rows[0].business, /\(you\)/);
  const cat = rows.find((r) => r.business === 'Roof Cat');
  assert.equal(cat.votes, 120);
  assert.equal(cat.rating, 4.9);
  assert.equal(cat.velocity, '—', 'no velocity until a priced Run');
  assert.equal(cat.hint, 'Ask for a GoHighLevel review campaign');
  assert.equal(rows.find((r) => r.business === 'Dog Roofing').hint, '');
  assert.match(cat.actions[0].label, /Fetch recent reviews \(about \$0\.01\)/);
  assert.equal(vm.source.cost, 0);

  // priced Run for one rival: posts the reviews task by CID, queues the poll
  const dfs = fakeDfs((endpoint, task) => { assert.equal(endpoint, 'business_data/google/reviews/task_post'); assert.equal(task.keyword, 'cid:900'); return { cost: 0.01, taskId: 'rival-task-1' }; });
  const ran = await tool.handler(ctx(s, { tab: 'competitors', run: true }, { action: 'rival_reviews', rival: 'cid:900' }, dfs));
  assert.equal(dfs.calls.length, 1);
  assert.match(ran.message, /Review task posted for Roof Cat/);
  const job = await one('SELECT * FROM jobs WHERE type = "dfs_task"');
  assert.equal(pj(job.payload).kind, 'rival_reviews');

  local.deps.fetch = async () => ({ json: async () => ({ tasks: [{ status_code: 20000, result: [{ reviews_count: 121, rating: { value: 4.9 }, items: [
    { review_id: 'x1', timestamp: ago(1).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +00:00') },
    { review_id: 'x2', timestamp: ago(5).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +00:00') },
    { review_id: 'x3', timestamp: ago(9).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +00:00') },
    { review_id: 'x4', timestamp: ago(70).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +00:00') },
  ] }] }] }) });
  await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [job.id]);
  await tick({ budgetMs: 5000 });
  const stored = await one('SELECT * FROM local_rival_reviews');
  assert.equal(stored.status, 'done');
  assert.equal(stored.last30, 3);
  assert.equal(stored.fetched, 4);
  assert.equal((await one('SELECT COUNT(*) AS n FROM reviews')).n, 3, 'rival review texts are not stored with ours');

  const after2 = await tool.handler(ctx(s, { tab: 'competitors' }));
  const cat2 = after2.tables[0].rows.find((r) => r.business === 'Roof Cat');
  assert.equal(cat2.velocity, '3');
  assert.deepEqual(cat2.actions, [], 'cached: no fetch button for 7 days');
  const again = await tool.handler(ctx(s, { tab: 'competitors', run: true }, { action: 'rival_reviews', rival: 'cid:900' }, dfs));
  assert.equal(dfs.calls.length, 1, 'a second Run inside 7 days spends nothing');
  assert.match(again.message, /reused for 7 days/);

  const html = await app.inject({ method: 'GET', url: `/local/reviews?project=${s.project.id}&tab=competitors`, headers: { cookie: s.cookie } });
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Competitors from your Map Rank grids/);
  assert.match(html.body, /Ask for a GoHighLevel review campaign/);
  const allHtml = await app.inject({ method: 'GET', url: `/local/reviews?project=${s.project.id}`, headers: { cookie: s.cookie } });
  assert.equal(allHtml.statusCode, 200);
  assert.match(allHtml.body, /Competitors/);
});

test('Competitors tab without grids is an honest empty state with no call', async () => {
  const s = await signup(app);
  const dfs = fakeDfs(() => { throw new Error('no call expected'); });
  const vm = await getTool('local/reviews').handler(ctx(s, { tab: 'competitors' }, {}, dfs));
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /Run a Map Rank grid first/);
  assert.equal(dfs.calls.length, 0);
});
