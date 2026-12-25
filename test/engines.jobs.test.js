import { browserRequest } from './helpers.js';
// Jobs + tool pages: site_audit and rank_check through the real tick(), the daily scheduler's
// dedupe, and the phase-C tool handlers rendered through the app. DataForSEO is replaced by a
// fake `call` (no network, no spend); the crawler hits the local fixture site.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';
import { startFixtureSite, serpFixture } from './engines.fixture.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
await import('../src/jobs/index.js');
const { enqueue, tick } = await import('../src/jobs.js');
const { q, one } = await import('../src/db.js');
const { rankCheckDeps, todayUtc, SERP_DEPTH } = await import('../src/jobs/rank_check.js');
const { siteAuditDeps } = await import('../src/jobs/site_audit.js');
siteAuditDeps.fetchImpl = globalThis.fetch; // Local fixture transport only.
const { enqueueDaily } = await import('../src/jobs/schedule.js');
const { buildApp } = await import('../src/app.js');

let site;
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); site = await startFixtureSite(); app = await buildApp({ logger: false }); });
after(async () => { await site.close(); await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function seed({ domain = 'ours-roofing.example', keywords = ['roof repair richmond ky', 'metal roof lexington'] } = {}) {
  const w = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w", "internal")');
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "P", ?, 1017874)', [w.insertId, domain]);
  for (const k of keywords) await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, ?, 1017874, "desktop", 500)', [p.insertId, k]);
  return { workspaceId: w.insertId, projectId: p.insertId };
}

async function runUntilDone(id, max = 15) {
  for (let i = 0; i < max; i++) {
    await tick({ budgetMs: 20000 });
    const row = await one('SELECT state, last_error FROM jobs WHERE id = ?', [id]);
    if (row.state === 'done' || row.state === 'failed') return row;
  }
  return one('SELECT state, last_error FROM jobs WHERE id = ?', [id]);
}

test('rank_check job: one SERP call per keyword, positions stored, same-day rerun replaces rows', async () => {
  const { workspaceId, projectId } = await seed();
  const calls = [];
  rankCheckDeps.call = async (endpoint, task, opts) => {
    calls.push({ endpoint, task, opts });
    return { result: [serpFixture({ ours: 'ours-roofing.example', ourRank: task.keyword.startsWith('metal') ? 7 : 3, keyword: task.keyword })], cost: 0.002, cached: false, fetchedAt: new Date() };
  };
  const today = todayUtc();
  const id = await enqueue('rank_check', { key: `rank:${projectId}:${today}`, projectId, runDate: today }, { workspaceId, dedupe: true });
  const row = await runUntilDone(id);
  assert.equal(row.state, 'done', row.last_error);
  assert.equal(calls.length, 2);
  // Lane S2: ownership tracking is on by default, so the advanced endpoint (same price per page) with the AI Overview load.
  assert.equal(calls[0].endpoint, 'serp/google/organic/live/advanced');
  assert.deepEqual(calls[0].task, { keyword: 'roof repair richmond ky', location_code: 1017874, language_code: 'en', device: 'desktop', os: 'windows', depth: SERP_DEPTH, load_async_ai_overview: true });
  assert.equal(calls[0].opts.workspaceId, workspaceId);
  assert.equal(calls[0].opts.ttlDays, 1);
  const runs = await q('SELECT * FROM rank_runs WHERE project_id = ? ORDER BY keyword_id', [projectId]);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].position, 3);
  assert.equal(runs[0].url, 'https://www.ours-roofing.example/page-3');
  assert.equal(runs[1].position, 7);
  const f = typeof runs[0].serp_features === 'string' ? JSON.parse(runs[0].serp_features) : runs[0].serp_features;
  assert.equal(f.ai_overview, true);
  assert.equal(f.local_pack, true);
  const top = typeof runs[0].top10 === 'string' ? JSON.parse(runs[0].top10) : runs[0].top10;
  assert.equal(top.length, 10);
  const result = await one('SELECT result FROM jobs WHERE id = ?', [id]);
  const res = typeof result.result === 'string' ? JSON.parse(result.result) : result.result;
  assert.equal(res.checked, 2);
  assert.equal(res.cost, 0.004);

  // same day again: rows replaced, not duplicated
  const id2 = await enqueue('rank_check', { key: `rank:${projectId}:${today}:again`, projectId, runDate: today }, { workspaceId });
  await runUntilDone(id2);
  assert.equal((await q('SELECT COUNT(*) AS n FROM rank_runs WHERE project_id = ?', [projectId]))[0].n, 2);
});

test('enqueueDaily: one job per project per day, skips projects without keywords, never repeats a finished day', async () => {
  const { workspaceId, projectId } = await seed();
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, "empty", "empty.example")', [workspaceId]);
  const a = await enqueueDaily({ date: '2026-09-29' });
  assert.equal(a.enqueued, 1);
  assert.equal(a.skipped, 1);
  const b = await enqueueDaily({ date: '2026-09-29' });
  assert.equal(b.enqueued, 0);
  assert.equal(b.existing, 1);
  await q('UPDATE jobs SET state = "done" WHERE id = ?', [a.jobIds[0]]);
  const c = await enqueueDaily({ date: '2026-09-29' });
  assert.equal(c.enqueued, 0, 'a finished run for the day is not repeated');
  const d = await enqueueDaily({ date: '2026-09-30' });
  assert.equal(d.enqueued, 1, 'next day gets its own job');
  const job = await one('SELECT payload FROM jobs WHERE id = ?', [a.jobIds[0]]);
  const payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
  assert.equal(payload.key, `rank:${projectId}:2026-09-29`);
});

test('site_audit job: chunked crawl through tick() ends with a scored crawl and issues in the DB', async () => {
  const { workspaceId, projectId } = await seed({ domain: '127.0.0.1' });
  const id = await enqueue('site_audit', { key: `audit:${projectId}`, projectId, pageLimit: 50, startUrl: `${site.base}/` }, { workspaceId, dedupe: true });
  const row = await runUntilDone(id);
  assert.equal(row.state, 'done', row.last_error);
  const crawl = await one('SELECT * FROM crawls WHERE project_id = ? ORDER BY id DESC LIMIT 1', [projectId]);
  assert.equal(crawl.state, 'done');
  assert.ok(Number(crawl.pages_crawled) >= 12, `pages ${crawl.pages_crawled}`);
  assert.ok(crawl.health_score != null && Number(crawl.health_score) < 100);
  const issues = await q('SELECT rule_id, url FROM crawl_issues WHERE crawl_id = ?', [crawl.id]);
  assert.ok(issues.some((i) => i.rule_id === 'title_missing' && i.url === `${site.base}/notitle`));
  const summary = typeof crawl.summary === 'string' ? JSON.parse(crawl.summary) : crawl.summary;
  assert.equal(summary.previousCrawlId, null);
  assert.ok(summary.counts.error >= 2);

  // second crawl: diff against the first (nothing changed -> 0 new, 0 fixed)
  const id2 = await enqueue('site_audit', { key: `audit:${projectId}`, projectId, pageLimit: 50, startUrl: `${site.base}/` }, { workspaceId, dedupe: true });
  const row2 = await runUntilDone(id2);
  assert.equal(row2.state, 'done', row2.last_error);
  const crawl2 = await one('SELECT * FROM crawls WHERE project_id = ? ORDER BY id DESC LIMIT 1', [projectId]);
  const s2 = typeof crawl2.summary === 'string' ? JSON.parse(crawl2.summary) : crawl2.summary;
  assert.equal(s2.previousCrawlId, crawl.id);
  // The off-site link stays in the external check queue, but neither pass
  // depends on a public DNS result or a remote site's availability.
  for (const run of [crawl, crawl2]) {
    const link = await one("SELECT state,error FROM crawl_external_checks WHERE crawl_id=? AND kind='link' AND url=?",
      [run.id,'http://example.org.localhost/']);
    assert.equal(link?.state, 'done');
    assert.match(link.error, /^blocked:/);
  }
  assert.equal(s2.diff.added, 0, JSON.stringify(s2.diff));
  assert.equal(s2.diff.fixed, 0, JSON.stringify(s2.diff));
  assert.equal(Number(crawl2.health_score), Number(crawl.health_score));
});

test('tool pages: site-audit, position-tracking, sensor, authority-rank render honest states and real data', async () => {
  const res0 = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'c@example.com', password: 'longenough123', name: 'C', workspace: 'C Co' } });
  const cookie = cookieFrom(res0);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'ours-roofing.example', name: 'Ours', location_code: '1017874' } });
  const project = await one('SELECT * FROM projects ORDER BY id DESC LIMIT 1');
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [project.workspace_id]);

  // empty states
  let r = await app.inject({ method: 'GET', url: '/seo/site-audit', headers: { cookie } });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /No crawl yet/);
  assert.match(r.body, /Start crawl/);
  r = await app.inject({ method: 'GET', url: '/seo/position-tracking', headers: { cookie } });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Add keywords to start tracking/);
  r = await app.inject({ method: 'GET', url: '/seo/sensor', headers: { cookie } });
  assert.match(r.body, /Collecting/);
  assert.match(r.body, /0 day\(s\) of rank runs/);
  r = await app.inject({ method: 'GET', url: '/seo/authority-score', headers: { cookie } });
  assert.match(r.body, /No rank runs yet/);
  r = await app.inject({ method: 'GET', url: '/seo/on-page-checker', headers: { cookie } });
  assert.match(r.body, /Enter a page URL/);

  // start action enqueues the crawl job and answers 'collecting'
  r = await browserRequest(app, { method: 'POST', url: `/seo/site-audit?project=${project.id}&action=start&run=1`, headers: { cookie } });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Crawl queued as job #\d+/);
  const job = await one('SELECT * FROM jobs WHERE type = "site_audit" ORDER BY id DESC LIMIT 1');
  assert.ok(job);
  const payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
  assert.equal(payload.projectId, project.id);
  assert.equal(payload.pageLimit, 2000, 'internal plan ceiling');
  // point the queued job at the fixture site and run it
  await q('UPDATE jobs SET payload = ? WHERE id = ?', [JSON.stringify({ ...payload, startUrl: `${site.base}/` }), job.id]);
  const done = await runUntilDone(job.id);
  assert.equal(done.state, 'done', done.last_error);
  r = await app.inject({ method: 'GET', url: `/seo/site-audit?project=${project.id}`, headers: { cookie } });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Health score/);
  assert.match(r.body, /Title missing/);
  assert.match(r.body, /Orphan page/);
  assert.match(r.body, /Passed checks/);
  assert.match(r.body, /How this is computed/);
  const json = await app.inject({ method: 'GET', url: `/seo/site-audit?project=${project.id}&format=json`, headers: { cookie } });
  const vm = json.json();
  assert.equal(vm.state, 'ok');
  assert.ok(vm.kpis[0].value !== '—');
  assert.ok(vm.tabs.length === 13 && vm.tabs.some((t) => t.key === 'links') && /* r11 BQ-35: Internal links tab */ vm.tabs.some((t) => t.key === 'checklist') && vm.tabs.some((t) => t.key === 'ai') && vm.verdict, 'site audit has the 6 base tabs, the Phase H checklist tab, the lane A deep tabs and a verdict chip');
  const iss = (await app.inject({ method: 'GET', url: `/seo/site-audit?project=${project.id}&tab=issues&format=json`, headers: { cookie } })).json();
  assert.ok(iss.tables.some((t) => t.title.startsWith('Issues')));

  // position tracking with keywords but no runs -> collecting; queue action -> job row
  await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "roof repair richmond ky", 1017874, "desktop", 500)', [project.id]);
  r = await app.inject({ method: 'GET', url: `/seo/position-tracking?project=${project.id}`, headers: { cookie } });
  assert.match(r.body, /Collecting/);
  assert.match(r.body, /Check rankings now/);
  r = await browserRequest(app, { method: 'POST', url: `/seo/position-tracking?project=${project.id}&action=check&run=1`, headers: { cookie } });
  assert.match(r.body, /Rank check queued as job #\d+/);
  const rj = await one('SELECT id FROM jobs WHERE type = "rank_check" ORDER BY id DESC LIMIT 1');
  assert.ok(rj);
  rankCheckDeps.call = async (endpoint, task) => ({ result: [serpFixture({ ours: 'ours-roofing.example', ourRank: 2, keyword: task.keyword })], cost: 0.002, cached: false, fetchedAt: new Date() });
  await runUntilDone(rj.id);
  r = await app.inject({ method: 'GET', url: `/seo/position-tracking?project=${project.id}`, headers: { cookie } });
  assert.equal(r.statusCode, 200);
  const pt = (await app.inject({ method: 'GET', url: `/seo/position-tracking?project=${project.id}&format=json`, headers: { cookie } })).json();
  assert.equal(pt.state, 'ok');
  assert.equal(pt.kpis[1].value, '15%', 'visibility = CTR(2)');
  assert.equal(pt.kpis[2].value, 75, 'traffic = 500 x 0.15');
  assert.equal(pt.tables[0].rows[0].position, 2);
  assert.equal(pt.tables[0].rows[0].ai, 'yes');
  const ptc = (await app.inject({ method: 'GET', url: `/seo/position-tracking?project=${project.id}&tab=competitors&format=json`, headers: { cookie } })).json();
  assert.ok(ptc.tables[0].rows.some((c) => c.domain === 'ours-roofing.example' && c.ours === 'this project'));
  assert.equal(pt.charts[0].datasets[0].data[0], 15);

  r = await app.inject({ method: 'GET', url: `/seo/authority-score?project=${project.id}&format=json`, headers: { cookie } });
  const ar = r.json();
  assert.equal(ar.state, 'ok');
  assert.equal(ar.tables[0].rows[1].domain, 'ours-roofing.example');
  assert.equal(ar.tables[0].rows[1].label, 'ours');
  r = await app.inject({ method: 'GET', url: `/seo/sensor?project=${project.id}&format=json`, headers: { cookie } });
  assert.equal(r.json().state, 'collecting');
  assert.equal(r.json().kpis[0].value, 1);
});
