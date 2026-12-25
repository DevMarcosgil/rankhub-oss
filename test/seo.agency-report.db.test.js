import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app, scope, other, browser;
const reportUrl = () => '/ros/grow/report?project=' + scope.projectId;

async function setup(name) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: name + '@example.com', workspaceName: name, password: 'longenough123',
  });
  await q('DELETE FROM workspace_apps WHERE workspace_id=?',[workspaceId]);
  await setWorkspaceApps(workspaceId, ['seo']);
  const { insertId: projectId } = await q('INSERT INTO projects (workspace_id,name,domain,settings) VALUES (?,?,?,?)',
    [workspaceId, name, name + '.example', JSON.stringify({ secret: 'private-value' })]);
  return { workspaceId, projectId, userId };
}
before(async () => {
  await ensureTestDb();
  await resetTables();
  scope = await setup('fresh');
  other = await setup('outside');
  app = await buildApp({ logger: false });
  const session = signSession({ uid: scope.userId, wid: scope.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  browser = createBrowser(app, { cookie: 'rh_session=' + session });
});
after(async () => { await app?.close(); await closePool(); });

test('SEO-only owner reaches a printable report from Grow before the first measurement', async () => {
  const hub = await browser.get('/ros/grow?project=' + scope.projectId);
  assert.equal(hub.statusCode, 200);
  assert.ok(hub.body.includes(reportUrl()));
  const page = await browser.get(reportUrl());
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /data-print-report/);
  assert.match(page.body, /No completed crawl/);
  assert.doesNotMatch(page.body, /private-value|0%/);
  const report = (await browser.get(reportUrl() + '&format=json')).json();
  assert.equal(report.crawl, null);
  assert.equal(report.keywords.total, 0);
  assert.deepEqual(report.competitors, []);
  assert.equal(report.href, reportUrl());
  assert.ok(report.actions.length >= 3);
  for (const action of report.actions) assert.ok(action.href.endsWith('?project=' + scope.projectId));
});

async function seed({workspaceId, projectId}) {
  const {insertId} = await q("INSERT INTO keywords(project_id, keyword, volume) VALUES (?, 'repair <doors>', 80)", [projectId]);
  await q("INSERT INTO keywords(project_id, keyword) VALUES (?, 'paint doors')", [projectId]);
  const top = [
    {domain:'rival.example',rank:1,url:'https://rival.example/?token=hidden-secret'},
    {domain:'rival.example',rank:2}, {domain:'www.fresh.example',rank:7},
    {domain:'not-a-domain@bad.example',rank:8}, {domain:'bogus.example',rank:30},
  ];
  for (const [day, rank, device] of [[2,11,'desktop'],[3,1,'mobile'],[4,7,'desktop']]) {
    await q(`INSERT INTO rank_runs (project_id, keyword_id, keyword, run_date, device, position, top10, url)
      VALUES (?,?,'repair <doors>',?,?,?,?,?)`, [projectId,insertId,'2026-12-0'+day,device,rank,JSON.stringify(top),'https://fresh.example/service?key=hidden-secret']);
  }
  await q("INSERT INTO map_rank_runs(project_id,keyword,grid) VALUES (?, 'door repair',?)", [projectId, JSON.stringify({
    gridLabel:'Eastside',runKey:'hidden-secret',cells:[
      { results:[{ title:'Rival Doors',domain:'rival.example',rank:1 }] },
      { position:2, results:[] },
    ],
  })]);
  for (const baseline of [0,1]) {
    await q("INSERT INTO competitor_pages(project_id,domain,url,url_hash,baseline,first_seen) VALUES (?, 'rival.example',?,?,?,?)",
      [projectId,'https://rival.example/?token=hidden-secret',String(baseline).repeat(64),baseline,'2026-11-02']);
  }
  await q("INSERT INTO competitor_snapshots(project_id,domain,month,organic_etv) VALUES (?, 'rival.example','2026-09',200)", [projectId]);
  await q("INSERT INTO competitor_watch(project_id, domain) VALUES (?, 'rival.example'), (?, 'pending.example')", [projectId,projectId]);
  await q(`INSERT INTO competitor_snapshots(project_id, domain, month, organic_etv, organic_count) VALUES
    (?, 'rival.example','2026-11',100,5), (?, 'rival.example','2026-12',120,6), (?, 'forgotten.example','2026-12',400,9)`, [projectId,projectId,projectId]);
  const crawl = await q("INSERT INTO crawls (project_id,workspace_id,state,pages_crawled,health_score,finished_at) VALUES (?,?,'done',20,81.5,UTC_TIMESTAMP())", [projectId,workspaceId]);
  await q("INSERT INTO crawl_issues(crawl_id,rule_id,severity,url,detail) VALUES (?, 'missing_title','error','https://fresh.example/service?q=hidden-secret','hidden-secret')", [crawl.insertId]);
  await q("INSERT INTO crawls(project_id,workspace_id,state,pages_crawled) VALUES (?,?,'running',2), (?,?,'done',333)", [projectId,workspaceId,projectId,other.workspaceId]);
  await q("INSERT INTO seo_fix_actions(workspace_id,project_id,fingerprint,state,payload) VALUES (?,?,?,'proposed',?)",
    [workspaceId,projectId,'1'.repeat(64),JSON.stringify({ token:'hidden-secret' })]);
  await q("INSERT INTO competitor_watch(project_id, domain) VALUES (?, 'foreign.example')", [other.projectId]);
}

test('latest comparable keyword observations, overlaps, estimates and crawl fixes come from saved records only', async () => {
  await seed(scope);
  const { readAgencyReport } = await import('../src/seo/agency-report.js');
  const before = await one('SELECT COUNT(*) n FROM usage_ledger');
  const requests = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url) => { requests.push(url); throw Error('Network disabled in report test'); };
  let report, page;
  try {
    report = await readAgencyReport(scope);
    page = await browser.get(reportUrl());
  } finally { globalThis.fetch = fetch; }
  assert.deepEqual(requests, []);
  assert.deepEqual(await one('SELECT COUNT(*) n FROM usage_ledger'), before);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /repair &lt;doors&gt;/);
  assert.ok(page.body.includes(report.tools.optimizer));
  assert.doesNotMatch(JSON.stringify(report) + page.body, /private-value|hidden-secret|forgotten\.example|foreign\.example|bad\.example|bogus\.example/);
  assert.equal(report.keywords.total, 2);
  assert.equal(report.keywords.measured, 1);
  assert.equal(report.keywords.top10, 1);
  assert.equal(report.keywords.opportunities, 1);
  assert.equal(report.keywords.items[0].position, 7);
  assert.equal(report.keywords.items[0].change, 4);
  assert.equal(report.keywords.items[1].position, null);
  assert.equal(report.competitors.length, 2);
  const [rival, pending] = report.competitors;
  assert.equal(rival.domain, 'rival.example');
  assert.deepEqual(rival.discoveries, [{month:'2026-11',new_pages:1}]);
  assert.equal(rival.top10_count, 1);
  assert.equal(rival.avg_position, 1);
  assert.equal(rival.organic_etv, 120);
  assert.equal(rival.etv_change, 20);
  assert.equal(rival.month, '2026-12');
  assert.equal(rival.trend[0].etv_change_pct, 20);
  assert.equal(rival.trend[1].etv_change, null, 'do not compare November to September');
  assert.equal(rival.trend[0].count_change, 1);
  assert.equal(rival.territories[0].location, 'United States');
  assert.equal(report.territories[0].gaps[0].leader, rival.domain);
  assert.equal(report.territories[0].leaders[0].top10_count, 1);
  assert.equal(report.maps[0].leaders[0].business, 'Rival Doors');
  assert.equal(report.maps[0].ours.top3, 1);
  assert.equal(report.maps[0].cells, 2);
  assert.match(page.body, /Eastside/);
  assert.equal(rival.example_keyword, 'repair <doors>');
  assert.equal(pending.organic_etv, null);
  assert.equal(report.crawl.health_score, 81.5);
  assert.equal(report.crawl.pages_crawled, 20);
  assert.equal(report.crawl.errors, 1);
  assert.equal(report.optimizer.actions.length, 1);
  assert.match(report.optimizer.actions[0].title, /missing_title/);
  assert.deepEqual(report.optimizer.states, [{state:'proposed', count:1}]);
  assert.equal(report.actions[0].href, report.tools.audit);
  assert.ok(report.actions.some(row => row.why.includes('repair <doors>')));
});

test('tool destinations work without carrying any run or charge instruction', async () => {
  const {tools} = (await browser.get(reportUrl() + '&format=json')).json();
  for (const href of Object.values(tools)) {
    assert.match(href, /^\/(traffic|seo|local)\/[a-z-]+\?project=\d+$/);
    const res = await browser.get(href);
    assert.equal(res.statusCode, 200, href);
  }
});

test('foreign projects, conflicting scopes, members and disabled SEO cannot read the report', async () => {
  const { readAgencyReport } = await import('../src/seo/agency-report.js');
  assert.equal(await readAgencyReport({...scope,projectId:other.projectId}), null);
  assert.equal(await readAgencyReport({...scope,projectId:[scope.projectId]}), null);
  assert.equal((await browser.get('/ros/grow/report?project=' + other.projectId)).statusCode, 404);
  assert.equal((await browser.get(reportUrl() + '&project_id=' + other.projectId)).statusCode, 404);
  await q("UPDATE users SET role='member' WHERE id=?", [scope.userId]);
  assert.equal((await browser.get(reportUrl() + '&format=json')).statusCode, 403);
  await q("UPDATE users SET role='owner' WHERE id=?", [scope.userId]);
  await setWorkspaceApps(scope.workspaceId, ['seo'], {status:'canceled'});
  assert.equal((await browser.get(reportUrl())).statusCode, 403);
  assert.equal(await readAgencyReport(scope), null);
  await setWorkspaceApps(scope.workspaceId, ['seo']);
});
