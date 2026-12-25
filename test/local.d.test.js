import { browserRequest } from './helpers.js';
// Phase D Local toolkit: pure rubric/grid/NAP fixtures + handlers with a fake DataForSEO client + the task job.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { config } = await import('../src/config.js');
const local = await import('../src/tools/local.js');
const { gridPoints, scoreGbp, GBP_RUBRIC, napCheck, deps, DIRECTORIES } = local;
const { tick } = await import('../src/jobs.js');

const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; });

// ---------- fixtures ----------
async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  const workspace = { id: ws.insertId, plan: 'internal' };
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  return { workspace, project };
}

function fakeDfs(responder) {
  const calls = [];
  return {
    calls,
    call: async (endpoint, task, opts = {}) => {
      calls.push({ endpoint, task, opts });
      const r = await responder(endpoint, task);
      if (r instanceof Error) throw r;
      return { result: r.result ?? [], cost: r.cost ?? 0.003, cached: false, fetchedAt: new Date(), task, raw: r.raw ?? { tasks: [{ id: 'task-1', result: r.result ?? [] }] }, noResults: !!r.noResults };
    },
    items: (res) => res?.result?.[0]?.items || [],
    isConfigured: () => true,
  };
}

function ctx({ workspace, project }, input = {}, query = {}, dfs = fakeDfs(() => ({ result: [] }))) {
  return { req: { query }, user: { id: 1 }, workspace, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, keyword: '', url: '', competitors: [], location: project.location_code, device: 'desktop', date: '30d', prompt: '', run: false, ...input }, dfs, log: { info() {}, error() {} } };
}

const PROFILE = {
  type: 'google_business_info', title: 'Acme Roofing', category: 'Roofing contractor', additional_categories: [], description: 'Flat and shingle roof repair for Richmond and Lexington, Kentucky. Same-week inspections.',
  cid: '123', place_id: 'pl', address: '123 Main St, Richmond, KY 40475', address_info: { city: 'Richmond' }, phone: '+1 859-555-0100', url: 'https://acmeroofing.example', domain: 'acmeroofing.example',
  total_photos: 5, latitude: 37.7479, longitude: -84.2947, is_claimed: true, attributes: { service_options: ['onsite', 'online estimates', 'language assistance'] },
  rating: { rating_type: 'Max5', value: 4.7, votes_count: 40 }, work_hours: { timetable: { monday: [{ open: { hour: 8, minute: 0 }, close: { hour: 17, minute: 0 } }], tuesday: [{}], wednesday: [{}], thursday: [{}], friday: [{}], saturday: [{}], sunday: [] }, current_status: 'opened' },
};

// ---------- pure: GBP rubric (this fixture MUST fail if any weight or threshold changes) ----------
test('GBP rubric weights sum to 100 and the mixed fixture scores exactly 78 (76.5 of 98, 12 of 13 measured)', () => {
  assert.equal(GBP_RUBRIC.reduce((n, r) => n + r.weight, 0), 100);
  assert.equal(GBP_RUBRIC.length, 13);
  const ago45 = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 19).replace('T', ' ') + ' +00:00';
  const s = scoreGbp(PROFILE, { reviews: [{ owner_answer: 'x' }, { owner_answer: 'y' }, {}, {}, {}], posts: [{ timestamp: ago45 }], qa: null });
  const by = Object.fromEntries(s.checks.map((c) => [c.id, c]));
  assert.equal(by.claimed.earned, 10);
  assert.equal(by.primary_category.earned, 8);
  assert.equal(by.additional_categories.status, 'fail');
  assert.equal(by.description.status, 'partial'); // 88 chars < 250
  assert.equal(by.description.earned, 6);
  assert.equal(by.hours.earned, 10); // 6 days
  assert.equal(by.photos.status, 'partial'); // 5 photos
  assert.equal(by.attributes.earned, 6);
  assert.equal(by.rating.earned, 10);
  assert.equal(by.reply_rate.status, 'partial'); // 40%
  assert.equal(by.posts.status, 'partial'); // 45 days
  assert.equal(by.posts.earned, 2.5);
  assert.equal(by.qa.status, 'unknown');
  assert.equal(s.measured, 12);
  assert.equal(s.total, 13);
  assert.equal(s.possible, 98);
  assert.equal(s.earned, 76.5);
  assert.equal(s.score, 78);
});

test('GBP rubric: unknown checks are excluded, a full profile scores 100, an empty one scores low', () => {
  const full = scoreGbp({ ...PROFILE, additional_categories: ['Gutter service'], description: 'x'.repeat(300), total_photos: 25 }, { reviews: [{ owner_answer: 'a' }, { owner_answer: 'b' }], posts: [{ timestamp: new Date().toISOString().slice(0, 19).replace('T', ' ') + ' +00:00' }], qa: [{ items: [{}] }] });
  assert.equal(full.score, 100);
  assert.equal(full.measured, 13);
  const empty = scoreGbp({}, {});
  assert.ok(empty.score <= 5, `empty profile scored ${empty.score}`);
  assert.equal(empty.checks.find((c) => c.id === 'rating').status, 'unknown');
  const live = scoreGbp({ ...PROFILE, attributes: { available_attributes: { service_options: ['onsite'], planning: ['estimates'] }, unavailable_attributes: { payments: ['a', 'b', 'c', 'd'] } } }, {});
  assert.equal(live.checks.find((c) => c.id === 'attributes').status, 'partial', 'live shape: only available_attributes count (2)');
  const url = scoreGbp({ ...PROFILE, description: 'a'.repeat(300) + ' https://x.com' }, {});
  assert.equal(url.checks.find((c) => c.id === 'description').status, 'partial');
});

// ---------- pure: grid geometry ----------
test('gridPoints: 3x3 at 2 km around Lexington gives the right lat/lon deltas and the centre cell', () => {
  const centre = { lat: 38.0406, lon: -84.5037 };
  const g = gridPoints(centre, 3, 2);
  assert.equal(g.n, 3);
  assert.equal(g.points.length, 9);
  const c = g.points.find((p) => p.row === 1 && p.col === 1);
  assert.equal(c.lat, centre.lat);
  assert.equal(c.lon, centre.lon);
  const ne = g.points.find((p) => p.row === 0 && p.col === 2);
  assert.ok(Math.abs((ne.lat - centre.lat) - 2 / 110.574) < 1e-5, `lat delta ${ne.lat - centre.lat}`);
  const expLon = 2 / (111.32 * Math.cos((centre.lat * Math.PI) / 180));
  assert.ok(Math.abs((ne.lon - centre.lon) - expLon) < 1e-5, `lon delta ${ne.lon - centre.lon} vs ${expLon}`);
  assert.ok(Math.abs(ne.lat - centre.lat - 0.018087) < 1e-4);
  assert.ok(Math.abs(ne.lon - centre.lon - 0.02281) < 1e-4);
  const sw = g.points.find((p) => p.row === 2 && p.col === 0);
  assert.ok(sw.lat < centre.lat && sw.lon < centre.lon);
  assert.equal(gridPoints(centre, 4, 1).n, 5, 'even sizes bump to the next odd so the business sits on the centre');
  assert.equal(gridPoints(centre, 9, 1).n, 7, 'capped at 7');
});

// ---------- pure: NAP mismatch detection ----------
test('napCheck flags match, phone mismatch, name variant, phone-not-shown and not-found', () => {
  const biz = { name: 'Acme Roofing', phone: '(859) 555-0100', address: '123 Main St' };
  const items = [
    { domain: 'www.yelp.com', url: 'https://www.yelp.com/biz/Acme Roofing', title: 'Acme Roofing - Richmond, KY', description: 'Call (859) 555-0100. 123 Main St' },
    { domain: 'bbb.org', url: 'https://bbb.org/x', title: 'Acme Roofing LLC | BBB', description: 'Phone: 859-555-0199' },
    { domain: 'facebook.com', url: 'https://facebook.com/crr', title: 'Acme Roofing - Home', description: 'Roofing in Richmond' },
    { domain: 'houzz.com', url: 'https://houzz.com/x', title: 'CRR Roofing', description: '(859) 555-0100' },
    { domain: 'nextdoor.com', url: 'https://nextdoor.com/x', title: 'Roofers near you', description: 'Best roofers' },
    { domain: 'example.com', url: 'https://example.com', title: 'Acme Roofing', description: '(859) 555-0100' },
  ];
  const { rows, summary } = napCheck(items, biz);
  const by = Object.fromEntries(rows.map((r) => [r.domain, r]));
  assert.equal(by['yelp.com'].status, 'match');
  assert.equal(by['yelp.com'].address, true);
  assert.equal(by['bbb.org'].status, 'phone mismatch');
  assert.equal(by['facebook.com'].status, 'phone not shown');
  assert.equal(by['houzz.com'].status, 'name variant');
  assert.equal(by['nextdoor.com'].status, 'not ours', 'BUG-036: a page naming neither the business nor its phone is not our listing');
  assert.equal(by['nextdoor.com'].found, false);
  assert.equal(by['yellowpages.com'].status, 'not found');
  // 2026-11-30: the catalog grew to ~80 sources; manual-check sources (Google, Apple, aggregators)
  // are rows in the catalog but are not SERP-checked, so `checked` counts only SERP-checked rows.
  assert.equal(summary.checked, DIRECTORIES.filter((d) => d.checkVia !== 'manual').length);
  assert.equal(summary.catalog, DIRECTORIES.length);
  assert.equal(summary.found, 4);
  assert.equal(summary.match, 1);
  assert.equal(summary.mismatch, 2);
});

// ---------- handlers with a fake DataForSEO ----------
test('gbp-optimization: refresh stores a snapshot from my_business_info and scores it; page renders the profile', async () => {
  const s = await seed();
  const dfs = fakeDfs((endpoint) => endpoint === 'business_data/google/my_business_info/live' ? { result: [{ items: [PROFILE] }], cost: 0.0054 } : { result: [] });
  const vm = await getTool('local/gbp-optimization').handler(ctx(s, { run: true }, { action: 'refresh', business: 'Acme Roofing' }, dfs));
  assert.equal(dfs.calls.length, 1);
  assert.deepEqual(dfs.calls[0].task, { keyword: 'Acme Roofing', location_code: 1017874, language_code: 'en' });
  assert.equal(vm.state, 'ok');
  assert.equal(vm.source.cost, 0.0054);
  const snap = await one('SELECT * FROM gbp_snapshots');
  assert.ok(snap);
  assert.equal(pj(snap.data).profile.cid, '123');
  const scoreKpi = vm.kpis.find((k) => k.label === 'GBP score');
  assert.equal(typeof scoreKpi.value, 'number');
  assert.equal(vm.tables[0].rows.length, 13);
  // second load without action: no call, same snapshot
  const vm2 = await getTool('local/gbp-optimization').handler(ctx(s, {}, {}, dfs));
  assert.equal(dfs.calls.length, 1);
  assert.equal(vm2.state, 'ok');
  assert.equal(vm2.extra.biz.cid, '123');
  assert.equal(vm2.extra.biz.lat, 37.7479);
});

test('gbp-optimization: no results is reported honestly, and missing credentials render state needs', async () => {
  const s = await seed();
  const vm = await getTool('local/gbp-optimization').handler(ctx(s, { run: true }, { action: 'refresh', business: 'Nope Inc' }, fakeDfs(() => ({ result: [], noResults: true }))));
  assert.equal(vm.state, 'error');
  assert.match(vm.message, /no business/);
  assert.equal(await one('SELECT COUNT(*) AS n FROM gbp_snapshots').then((r) => Number(r.n)), 0);
  const err = Object.assign(new Error('DataForSEO credentials are not configured'), { code: 'needs_credentials' });
  const vm2 = await getTool('local/gbp-optimization').handler(ctx(s, { run: true }, { action: 'refresh', business: 'X' }, fakeDfs(() => err)));
  assert.equal(vm2.state, 'needs');
  assert.match(vm2.needs.envVar, /DATAFORSEO_LOGIN/);
});

test('map-rank: prices before running, then makes n*n Maps calls with search_this_area:false and stores the run', async () => {
  const s = await seed();
  const dfs = fakeDfs((endpoint, task) => {
    assert.equal(endpoint, 'serp/google/maps/live/advanced');
    // business shows up at rank 2 on the centre point, rank 7 elsewhere, absent on one corner
    const [lat, lon] = task.location_coordinate.split(',').map(Number);
    const centre = lat === 37.7479 && lon === -84.2947;
    const corner = lat < 37.73 && lon < -84.31; // the south-west corner cell
    const items = [{ type: 'maps_search', rank_group: 1, title: 'Other Roofer', domain: 'other.com', rating: { value: 4.9 } }];
    if (!corner) items.push({ type: 'maps_search', rank_group: centre ? 2 : 7, title: 'Acme Roofing', domain: 'acmeroofing.example', cid: '999' });
    return { result: [{ items }], cost: 0.002 };
  });
  const priced = await getTool('local/map-rank').handler(ctx(s, { run: true, keyword: 'roof repair' }, { grid: '3' }, dfs));
  assert.equal(dfs.calls.length, 0, 'no spend without action=run');
  assert.equal(priced.state, 'empty');
  assert.match(priced.message, /9 Maps calls/);
  assert.equal(priced.extra.estimate, 0.027);
  assert.equal(priced.extra.biz.latLonSource, 'city centre (Richmond KY)');

  // BUG-008: Run queues a background job; nothing is spent inside the request.
  const queued = await getTool('local/map-rank').handler(ctx(s, { run: true, keyword: 'roof repair' }, { action: 'run', grid: '3', rk: 'local-d' }, dfs));
  assert.equal(dfs.calls.length, 0, 'the request only queues');
  assert.match(queued.redirect, /mr_job=\d+/);
  (await import('../src/jobs/map_rank_run.js')).mapRankRunDeps.client = () => dfs;
  await tick({ budgetMs: 15000 });
  const vm = await getTool('local/map-rank').handler(ctx(s, { keyword: 'roof repair' }, { mr_job: String(queued.extra.pending.jobId) }, dfs));
  assert.equal(dfs.calls.length, 9);
  for (const c of dfs.calls) {
    assert.equal(c.task.search_this_area, false);
    assert.equal(c.task.keyword, 'roof repair');
    assert.match(c.task.location_coordinate, /^-?\d+\.\d+,-?\d+\.\d+,15z$/);
    assert.equal(c.task.depth, 20);
  }
  assert.equal(vm.state, 'ok');
  assert.equal(vm.source.cost, 0.018);
  const g = vm.extra.grid;
  assert.equal(g.cells.length, 9);
  assert.equal(g.cells[4].position, 2);
  assert.equal(g.cells[4].matchedBy, 'domain');
  assert.equal(g.cells.filter((c) => c.position == null).length, 1);
  assert.equal(vm.kpis[0].value, 6.4); // 7 cells at position 7 + the centre at 2 -> (49 + 2) / 8 = 6.375 -> 6.4
});

test('map-rank: needs state when no centre is known', async () => {
  const s = await seed();
  await q('UPDATE projects SET location_code = 2840 WHERE id = ?', [s.project.id]);
  s.project = await one('SELECT * FROM projects WHERE id = ?', [s.project.id]);
  const vm = await getTool('local/map-rank').handler(ctx(s, { run: true, keyword: 'roof repair' }, {}));
  assert.equal(vm.state, 'needs');
  assert.match(vm.needs.what, /coordinates/);
});

test('listings: check runs two organic SERPs, stores the result and reports directories', async () => {
  const s = await seed();
  const dfs = fakeDfs((endpoint, task) => {
    assert.equal(endpoint, 'serp/google/organic/live/regular');
    assert.equal(task.location_code, 1017874);
    return { result: [{ items: [
      { type: 'organic', domain: 'www.yelp.com', url: 'https://www.yelp.com/biz/crr', title: 'Acme Roofing - Richmond, KY', description: '(859) 555-0100' },
      { type: 'organic', domain: 'acmeroofing.example', url: 'https://acmeroofing.example', title: 'Acme Roofing', description: 'Home' },
      { type: 'people_also_ask', items: [] },
    ] }], cost: 0.002 };
  });
  const vm = await getTool('local/listings').handler(ctx(s, { run: true }, { action: 'check', business: 'Acme Roofing', phone: '859-555-0100' }, dfs));
  assert.equal(dfs.calls.length, 2);
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].value, 1);
  assert.equal(vm.kpis[1].value, 1);
  assert.equal(vm.source.cost, 0.004);
  const row = await one('SELECT results FROM listing_checks');
  assert.equal(pj(row.results).summary.found, 1);
  const again = await getTool('local/listings').handler(ctx(s, {}, {}, dfs));
  assert.equal(dfs.calls.length, 2, 'no call without the action');
  assert.equal(again.state, 'ok');
});

test('reviews: posting a task queues dfs_task; the job polls task_get and stores reviews; drafting without a key is state needs', async () => {
  const s = await seed();
  const dfs = fakeDfs((endpoint, task) => {
    assert.equal(endpoint, 'business_data/google/reviews/task_post');
    assert.equal(task.sort_by, 'newest');
    assert.equal(task.depth, 20);
    return { result: [], cost: 0.00075, raw: { tasks: [{ id: 'rev-task-1', status_code: 20100 }] } };
  });
  const vm = await getTool('local/reviews').handler(ctx(s, { run: true }, { action: 'fetch', business: 'Acme Roofing' }, dfs));
  assert.equal(vm.state, 'collecting');
  const job = await one('SELECT * FROM jobs WHERE type = "dfs_task"');
  assert.ok(job);
  const payload = pj(job.payload);
  assert.equal(payload.taskId, 'rev-task-1');
  assert.equal(payload.base, 'business_data/google/reviews/task_get');
  assert.equal(payload.kind, 'reviews');

  // First poll: still in queue. Second poll: ready with two reviews.
  let polls = 0;
  const urls = [];
  deps.fetch = async (url) => {
    urls.push(url);
    polls++;
    const body = polls === 1
      ? { tasks: [{ status_code: 40602, status_message: 'Task In Queue.' }] }
      : { tasks: [{ status_code: 20000, result: [{ reviews_count: 40, rating: { value: 4.7 }, items: [
        { type: 'google_reviews_search', review_id: 'r1', profile_name: 'Ann', rating: { value: 5 }, review_text: 'Fast and fair.', timestamp: '2026-09-01 12:00:00 +00:00', owner_answer: null },
        { type: 'google_reviews_search', review_id: 'r2', profile_name: 'Bob', rating: { value: 2 }, review_text: 'Late.', timestamp: '2026-08-15 09:30:00 +00:00', owner_answer: 'Sorry Bob.' },
      ] }] }] };
    return { json: async () => body };
  };
  await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [job.id]);
  let t = await tick({ budgetMs: 5000 });
  assert.equal(t.requeued, 1);
  await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [job.id]);
  t = await tick({ budgetMs: 5000 });
  assert.equal(t.done, 1);
  assert.match(urls[0], /\/v3\/business_data\/google\/reviews\/task_get\/rev-task-1$/);
  const rows = await q('SELECT * FROM reviews ORDER BY review_id');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].author, 'Ann');
  assert.equal(rows[1].owner_answer, 'Sorry Bob.');
  assert.equal(new Date(rows[0].review_time).toISOString().slice(0, 10), '2026-09-01');

  const page = await getTool('local/reviews').handler(ctx(s, {}, {}, dfs));
  assert.equal(page.state, 'ok');
  assert.equal(page.kpis[0].value, 2);
  assert.equal(page.kpis[2].value, '50%');
  const draft = await getTool('local/reviews').handler(ctx(s, { run: true }, { action: 'draft', review_id: 'r1' }, dfs));
  assert.equal(draft.state, 'needs');
  assert.equal(draft.needs.envVar, 'ANTHROPIC_API_KEY');
  assert.equal((await one('SELECT reply_draft FROM reviews WHERE review_id = "r1"')).reply_draft, null, 'no fake draft');
});

test('reviews: with a key, the draft comes from the injected Claude and is stored on the review and in content_docs', async () => {
  const s = await seed();
  await q('INSERT INTO reviews (project_id, review_id, author, rating, text) VALUES (?, "r9", "Cara", 1, "Roof still leaks.")', [s.project.id]);
  config.anthropicKey = 'test-key';
  let prompt = null;
  local.deps.claude = async (args) => { prompt = args; return { text: 'Cara, we are sorry the leak came back. Please call the office so we can make it right.', usage: { input: 100, output: 30 }, model: 'test-model' }; };
  const vm = await getTool('local/reviews').handler(ctx(s, { run: true }, { action: 'draft', review_id: 'r9' }));
  assert.equal(vm.state, 'ok');
  assert.match(prompt.user, /Roof still leaks/);
  assert.match(prompt.system, /no phone numbers/);
  assert.equal((await one('SELECT reply_draft FROM reviews WHERE review_id = "r9"')).reply_draft.slice(0, 4), 'Cara');
  const doc = await one('SELECT * FROM content_docs');
  assert.equal(doc.kind, 'reply');
  const done = await getTool('local/reviews').handler(ctx(s, { run: true }, { action: 'replied', review_id: 'r9' }));
  assert.equal(done.kpis[2].value, '100%');
});

test('gbp-agent: post drafts need the key; with the key the draft is saved as kind post', async () => {
  const s = await seed();
  const none = await getTool('local/gbp-agent').handler(ctx(s, { run: true }, { action: 'post', topic: 'Fall inspections' }));
  assert.equal(none.state, 'needs');
  config.anthropicKey = 'k';
  local.deps.claude = async () => ({ text: 'Fall is here. Book a roof inspection before the leaves pile up. Learn more.', usage: { input: 1, output: 1 }, model: 'm' });
  const vm = await getTool('local/gbp-agent').handler(ctx(s, { run: true }, { action: 'post', topic: 'Fall inspections', post_type: 'offer' }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.drafts.length, 1);
  assert.equal(vm.extra.drafts[0].kind, 'post');
  assert.match(vm.extra.drafts[0].title, /^GBP offer/);
});

test('dashboard: empty without a snapshot, then reads the snapshot and the last grid run', async () => {
  const s = await seed();
  const empty = await getTool('local/dashboard').handler(ctx(s));
  assert.equal(empty.state, 'empty');
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [s.project.id, JSON.stringify({ profile: PROFILE })]);
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost) VALUES (?, "roof repair", ?, 0.018)', [s.project.id, JSON.stringify({ n: 3, cells: [{ position: 1 }, { position: 3 }, { position: null }] })]);
  const vm = await getTool('local/dashboard').handler(ctx(s));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[1].value, 4.7);
  assert.equal(vm.kpis[3].value, 2);
});

test('all Local pages render 200 through the app with and without a snapshot, and custom forms GET back with run=1', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'l@example.com', password: 'longenough123', name: 'L', workspace: 'L Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const project = await one('SELECT * FROM projects');
  for (const slug of ['dashboard', 'listings', 'reviews', 'gbp-optimization', 'gbp-agent', 'map-rank']) {
    const r = await app.inject({ method: 'GET', url: `/local/${slug}?keyword=roof+repair`, headers: { cookie } });
    assert.equal(r.statusCode, 200, `${slug} -> ${r.statusCode}`);
    assert.match(r.body, /Source:/);
    if (slug !== 'dashboard') assert.match(r.body, /name="run" value="1"/, `${slug} form carries run=1`);
  }
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [project.id, JSON.stringify({ profile: PROFILE })]);
  await q('INSERT INTO reviews (project_id, review_id, author, rating, text, reply_draft) VALUES (?, "r1", "Ann", 5, "Great", "Thanks Ann")', [project.id]);
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost) VALUES (?, "roof repair", ?, 0.018)', [project.id, JSON.stringify({ n: 3, radiusKm: 2, keyword: 'roof repair', matchedBy: 'domain', cells: Array.from({ length: 9 }, (_, i) => ({ row: Math.floor(i / 3), col: i % 3, lat: 1, lon: 2, position: i === 4 ? 1 : null, total: 3, top: [] })) })]);
  const run = await one('SELECT id FROM map_rank_runs');
  const checks = [
    ['/local/dashboard', /Acme Roofing/],
    ['/local/gbp-optimization', /Rubric \(/],
    ['/local/reviews', /Thanks Ann/],
    [`/local/map-rank?keyword=roof+repair&view_run=${run.id}`, /map-cell p1 centre/],
    ['/local/gbp-agent', /Draft a Google post/],
  ];
  for (const [url, re] of checks) {
    const r = await app.inject({ method: 'GET', url, headers: { cookie } });
    assert.equal(r.statusCode, 200, url);
    assert.match(r.body, re, url);
  }
  const json = await app.inject({ method: 'GET', url: '/local/gbp-optimization?format=json', headers: { cookie } });
  assert.equal(json.json().tables[0].rows.length, 13);
});

test('listingAssessment: Semrush-style Poor/Fair/Good and listings to fix (Phase F 15)', () => {
  assert.equal(DIRECTORIES.length, 78);
  const poor = local.listingAssessment({ checked: 37, found: 5, match: 1, mismatch: 1 });
  assert.equal(poor.assessment, 'Poor');
  assert.equal(poor.toFix, 33); // 32 not found + 1 wrong
  assert.equal(local.listingAssessment({ checked: 37, found: 37, match: 37, mismatch: 0 }).assessment, 'Good');
  assert.equal(local.listingAssessment({ checked: 10, found: 5, match: 5, mismatch: 0 }).assessment, 'Fair');
  assert.equal(local.listingAssessment(null).assessment, '—');
});

// ---------- Phase F23 (Semrush Local trial scan): visibility index, top-3 competitors, AI summary ----------
test('gridKpis adds a visibility index (mean of 1/position over ALL cells) and gridCompetitors ranks who holds the top 3', () => {
  const g = { n: 2, radiusKm: 2, keyword: 'roof repair', matchedBy: 'domain', cells: [
    { position: 1, top: [{ title: 'Us', rank: 1, domain: 'us.com', rating: 5, votes: 7 }, { title: 'Roof Cat', rank: 2, domain: 'roofcat.com', rating: 4.8, votes: 40 }] },
    { position: 2, top: [{ title: 'Roof Cat', rank: 1, domain: 'roofcat.com', rating: 4.8, votes: 41 }, { title: 'Us', rank: 2, domain: 'us.com', rating: 5, votes: 7 }] },
    { position: null, top: [{ title: 'Roof Cat', rank: 1, domain: 'roofcat.com', rating: 4.8, votes: 41 }] },
    { position: 4, top: [] },
  ] };
  const kp = local.gridKpis(g);
  const vi = kp.find((k) => k.label === 'Visibility index');
  assert.equal(vi.value, '43.8%'); // (1 + 0.5 + 0 + 0.25) / 4 = 0.4375
  const comp = local.gridCompetitors(g);
  assert.equal(comp[0].name, 'Roof Cat');
  assert.equal(comp[0].cells, 3);
  assert.equal(comp[0].share, '75%');
  assert.equal(comp[0].votes, 41);
  assert.equal(comp[1].name, 'Us');
});

test('aiSummary: needs the key when Claude is not configured, and only sends KPI text when it is (injected completion)', async () => {
  const { aiSummary, summaryInput } = await import('../src/tools/reports.js');
  const widgets = [{ toolkit: 'SEO', title: 'Domain Overview', vm: { state: 'ok', kpis: [{ label: 'Organic keywords', value: 8, sub: 'source DataForSEO' }] } }, { toolkit: 'Local', title: 'Reviews', vm: { state: 'needs', message: 'needs a Google connection' } }];
  const txt = summaryInput(widgets);
  assert.match(txt, /Organic keywords: 8/);
  assert.match(txt, /needs a Google connection/);
  const none = await aiSummary(widgets);
  assert.equal(none.text, null);
  assert.match(none.note, /ANTHROPIC_API_KEY/);
  let seen = null;
  const out = await aiSummary(widgets, { completeFn: async ({ system, user }) => { seen = { system, user }; return { text: 'Eight organic keywords. Add reviews.' }; } });
  assert.equal(out.text, 'Eight organic keywords. Add reviews.');
  assert.match(seen.system, /ONLY numbers/);
  assert.match(seen.user, /## SEO \/ Domain Overview/);
});
