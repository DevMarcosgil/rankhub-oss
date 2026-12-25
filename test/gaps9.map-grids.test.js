import { browserRequest } from './helpers.js';
// Lane 9 gap 7: Map Rank multi-city grids. Configs seeded only on click (no call), per-grid Run and weekly
// schedule, competitor share of voice from stored results, history of identical runs only. Paid calls faked.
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
const { defaultGridsFor, shareOfVoice, gridSignature, runSignature } = await import('../src/engines/local-compare.js');
const { gridKpis, gridPrice } = await import('../src/tools/local.js');
const { mapRankJobDeps } = await import('../src/jobs/map_rank_schedule.js');
const { mapRankRunDeps } = await import('../src/jobs/map_rank_run.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

function mapsDfs() {
  return fakeDfs((endpoint) => {
    assert.equal(endpoint, 'serp/google/maps/live/advanced');
    return { cost: 0.002, result: [{ items: [
      { type: 'maps_search', rank_group: 1, title: 'Roof Cat', domain: 'roofcat.example', cid: '900', rating: { value: 4.9, votes_count: 120 } },
      { type: 'maps_search', rank_group: 2, title: 'Dog Roofing', domain: 'dogroof.example', rating: { value: 4.2, votes_count: 9 } },
      { type: 'maps_search', rank_group: 3, title: 'Bird Exteriors', domain: 'bird.example', rating: { value: 4.5, votes_count: 30 } },
      { type: 'maps_search', rank_group: 4, title: 'Acme Roofing', domain: 'acmeroofing.example', rating: { value: 4.7, votes_count: 40 } },
    ] }] };
  });
}

test('defaults: MGR gets Richmond 3x3, Lexington 5x5 and Beattyville 5x5; CRR Richmond 3x3 and Lexington 5x5; others need a keyword', () => {
  const mgr = defaultGridsFor({ domain: 'www.acmeproperty.example' });
  assert.deepEqual(mgr.map((g) => [g.label, g.n]), [['Richmond 3x3', 3], ['Lexington 5x5', 5], ['Beattyville 5x5', 5]]);
  assert.equal(mgr[1].lat, 38.0406);
  const crr = defaultGridsFor({ domain: 'acmeroofing.example' });
  assert.deepEqual(crr.map((g) => g.label), ['Richmond 3x3', 'Lexington 5x5']);
  assert.equal(crr[0].keyword, 'roof repair');
  assert.deepEqual(defaultGridsFor({ domain: 'other.example' }), []);
  assert.equal(defaultGridsFor({ domain: 'other.example' }, 'plumber').length, 2);
});

test('share of voice: same formula as the Visibility index; ranks 4-20 count when full results are stored; old runs fall back to top 3', () => {
  const biz = { name: 'Acme Roofing', domain: 'acmeroofing.example' };
  const it = (title, rank, extra = {}) => ({ title, rank, domain: `${title.split(' ')[0].toLowerCase()}.example`, ...extra });
  const grid = { n: 2, cells: [
    { position: 1, results: [{ title: 'Acme Roofing', rank: 1, domain: 'acmeroofing.example' }, it('Roof Cat', 2, { rating: 4.9, votes: 120 })] },
    { position: 4, results: [it('Roof Cat', 1), it('Dog Roofing', 2), it('Bird Exteriors', 3), { title: 'Acme Roofing', rank: 4, domain: 'acmeroofing.example' }] },
    { position: null, results: [it('Roof Cat', 1)] },
    { position: null, results: [] },
  ] };
  const sov = shareOfVoice(grid, biz);
  assert.equal(sov.depth, 'top20');
  const ours = sov.rows.find((r) => r.ours);
  const kpiVis = gridKpis(grid).find((k) => k.label === 'Visibility index').value;
  assert.equal(`${ours.sov}%`, kpiVis, 'our SoV equals the Visibility index KPI');
  assert.equal(ours.sov, 31.3); // (1 + 1/4) / 4 cells
  assert.equal(ours.avgRank, 2.5);
  assert.equal(ours.top3, 1);
  const cat = sov.rows.find((r) => r.business === 'Roof Cat');
  assert.equal(cat.sov, 62.5); // (1/2 + 1 + 1) / 4
  assert.equal(cat.avgRank, 1.3);
  assert.equal(cat.top3, 3);
  assert.equal(cat.votes, 120);
  assert.equal(sov.rows[0].business, 'Roof Cat', 'sorted by SoV');
  const old = shareOfVoice({ n: 1, cells: [{ position: 5, top: [it('Roof Cat', 1)] }] }, biz);
  assert.equal(old.depth, 'top3');
  assert.equal(old.rows.find((r) => r.ours).avgRank, 5, 'our own position is known beyond the stored top 3');
});

test('city grids: defaults seeded on click with no call, Run stores a tagged run, SoV + identical history, weekly schedule per grid', async () => {
  const s = await signup(app);
  const get = (url) => app.inject({ method: 'GET', url, headers: { cookie: s.cookie } });
  const post = (url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie: s.cookie }, payload: { project: String(s.project.id), ...payload } });
  const empty = (await get(`/local/map-rank?project=${s.project.id}&tab=grids&format=json`)).json();
  assert.equal(empty.state, 'empty');
  assert.match(empty.message, /Add default grids/);
  const home = (await get(`/local/map-rank?project=${s.project.id}&format=json`)).json();
  assert.ok(home.tabs.some((t) => t.key === 'grids'), 'grid tab on the Map Rank page');

  await post('/x/map-rank/grids/defaults', {});
  await post('/x/map-rank/grids/defaults', {});
  const grids = await q('SELECT * FROM map_rank_grids ORDER BY id');
  assert.deepEqual(grids.map((g) => [g.label, g.grid_n, g.keyword]), [['Richmond 3x3', 3, 'roof repair'], ['Lexington 5x5', 5, 'roof repair']], 'seeded once');
  assert.equal((await one('SELECT COUNT(*) AS n FROM map_rank_runs')).n, 0, 'configs only, no results');
  assert.equal((await one('SELECT COUNT(*) AS n FROM jobs')).n, 0, 'nothing queued');
  assert.equal((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n, 0, 'nothing spent');

  const rich = grids[0];
  const view = (await get(`/local/map-rank?project=${s.project.id}&tab=grids&grid=${rich.id}&format=json`)).json();
  assert.equal(view.extra.sel.label, 'Richmond 3x3');
  assert.equal(view.extra.price, gridPrice(3));
  assert.match(view.message, /no run yet/);

  // Run through the handler with a fake client: 9 calls at the grid's own centre, run tagged with grid_id
  // BUG-008: Run queues a background job keyed by the request; the tick runs it; ?mr_job= shows the stored run.
  const dfs = mapsDfs();
  const queued = await getTool('local/map-rank').handler(ctx(s, { tab: 'grids', run: true }, { grid: String(rich.id), action: 'run_grid', rk: 'g9' }, dfs));
  assert.equal(dfs.calls.length, 0, 'the request only queues');
  assert.match(queued.redirect, new RegExp(`tab=grids&grid=${rich.id}&mr_job=\\d+`));
  mapRankRunDeps.client = () => dfs;
  await tick({ budgetMs: 15000 });
  const vm = await getTool('local/map-rank').handler(ctx(s, { tab: 'grids' }, { grid: String(rich.id), mr_job: String(queued.extra.pending.jobId) }, dfs));
  assert.equal(dfs.calls.length, 9);
  assert.match(dfs.calls[4].task.location_coordinate, /^37\.7479,-84\.2947,15z$/, 'centre cell = Richmond centre');
  const run = await one('SELECT * FROM map_rank_runs');
  assert.equal(run.grid_id, rich.id);
  assert.equal(pj(run.grid).cells[0].results.length, 4, 'full results stored');
  const sovT = vm.tables[0];
  assert.match(sovT.title, /Share of voice: Richmond 3x3/);
  assert.equal(sovT.rows[0].business, 'Roof Cat');
  assert.equal(sovT.rows[0].sov, 100);
  const ours = sovT.rows.find((r) => r.ours);
  assert.equal(ours.avgRank, 4);
  assert.equal(ours.sov, 25);
  assert.match(sovT.note, /same formula as the Visibility index/);

  // a run of a different keyword (manual page) never enters this grid's history
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost) VALUES (?, "roof repair", ?, 0)', [s.project.id, JSON.stringify({ n: 3, radiusKm: 5, keyword: 'roof repair', center: { lat: 37.7479, lon: -84.2947 }, cells: [] })]);
  const after = (await get(`/local/map-rank?project=${s.project.id}&tab=grids&grid=${rich.id}&format=json`)).json();
  const hist = after.tables.find((t) => t.title.startsWith('History'));
  assert.equal(hist.rows.length, 1, 'radius differs -> not identical');
  assert.match(hist.note, /Only runs with the same centre, size, radius and keyword/);
  assert.equal(runSignature(pj(run.grid)), gridSignature({ keyword: 'roof repair', n: 3, radiusKm: 2, lat: 37.7479, lon: -84.2947 }));

  // weekly schedule per grid: owner + price tick; the job stores a run tagged with the grid
  await post(`/x/map-rank/grids/${rich.id}/schedule`, {});
  assert.equal((await one('SELECT COUNT(*) AS n FROM map_rank_schedules')).n, 0, 'needs the price tick');
  await post(`/x/map-rank/grids/${rich.id}/schedule`, { confirm: '1', start: 'now' });
  const sched = await one('SELECT * FROM map_rank_schedules');
  assert.equal(sched.grid_id, rich.id);
  assert.equal(Number(sched.est_cost), gridPrice(3));
  const jobDfs = mapsDfs();
  mapRankJobDeps.client = () => jobDfs;
  await tick({ budgetMs: 15000 });
  assert.equal(jobDfs.calls.length, 9);
  const tagged = await q('SELECT id FROM map_rank_runs WHERE grid_id = ?', [rich.id]);
  assert.equal(tagged.length, 2);
  const after2 = (await get(`/local/map-rank?project=${s.project.id}&tab=grids&grid=${rich.id}&format=json`)).json();
  assert.equal(after2.tables.find((t) => t.title.startsWith('History')).rows.length, 2);
  assert.ok(after2.kpis.some((k) => k.label === 'Change vs previous run'));

  // pages render
  const html = await get(`/local/map-rank?project=${s.project.id}&tab=grids&grid=${rich.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /City grids/);
  assert.match(html.body, /Share of voice: Richmond 3x3/);
  assert.match(html.body, /map-cell/);
  for (const t of ['', '&tab=by-tag', '&tab=schedule-share']) assert.equal((await get(`/local/map-rank?project=${s.project.id}${t}`)).statusCode, 200);

  // delete keeps the runs, pauses the schedule
  await post(`/x/map-rank/grids/${rich.id}/delete`, {});
  assert.equal((await one('SELECT COUNT(*) AS n FROM map_rank_grids')).n, 1);
  assert.equal((await one('SELECT active FROM map_rank_schedules')).active, 0);
  assert.equal((await one('SELECT COUNT(*) AS n FROM map_rank_runs WHERE grid_id = ?', [rich.id])).n, 2);
});

test('custom grid: validated, stored as a config; MGR defaults include Beattyville', async () => {
  const s = await signup(app, { domain: 'acmeproperty.example', name: 'Acme Property Group' });
  const post = (url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie: s.cookie }, payload: { project: String(s.project.id), ...payload } });
  await post('/x/map-rank/grids', { label: 'Bad', lat: 'x', lon: '1', keyword: 'realtor' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM map_rank_grids')).n, 0);
  await post('/x/map-rank/grids', { label: 'Berea 3x3', city: 'Berea KY', lat: '37.5687', lon: '-84.2963', grid: '3', radius: '2', keyword: 'realtor' });
  await post('/x/map-rank/grids/defaults', {});
  const labels = (await q('SELECT label FROM map_rank_grids ORDER BY id')).map((r) => r.label);
  assert.deepEqual(labels, ['Berea 3x3', 'Richmond 3x3', 'Lexington 5x5', 'Beattyville 5x5']);
  const html = await app.inject({ method: 'GET', url: `/local/map-rank?project=${s.project.id}&tab=grids`, headers: { cookie: s.cookie } });
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Beattyville 5x5/);
});
