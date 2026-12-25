import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.STRATEGY_COACH = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { changeCampaign } = await import('../src/ros/campaign-store.js');
const { strategyBrief } = await import('../src/api/strategy-brief.js');

let app, me, other, sibling;
const month = new Date().toISOString().slice(0, 7);
const earlier = new Date(month + '-01T00:00:00Z'); earlier.setUTCMonth(earlier.getUTCMonth() - 1);
const previous = earlier.toISOString().slice(0, 7);
const coach = (project, extra = '') => '/ros/grow/strategy-coach?project=' + project + extra;
const scopeOf = (o, project) => ({ workspaceId: o.workspaceId, projectId: project, userId: o.userId });
const counts = async () => {
  const r = await one(`SELECT
    (SELECT COUNT(*) FROM map_rank_runs) runs,
    (SELECT COUNT(*) FROM competitor_watch) watch,
    (SELECT COUNT(*) FROM competitor_snapshots) snaps,
    (SELECT COUNT(*) FROM strategy_areas) areas,
    (SELECT COUNT(*) FROM strategy_campaigns) campaigns,
    (SELECT COUNT(*) FROM strategy_campaign_events) events`);
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)]));
};

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  async function owner(name) {
    const user = await createWorkspaceWithOwner({ email: name + '@example.org', password: 'test-password-123', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, name + ' HQ'])).insertId;
    const sib = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, name + ' sibling'])).insertId;
    const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
    return { browser, project, sibling: sib, ...user };
  }
  me = await owner('coachfrontier');
  other = await owner('coachseparate');
  sibling = me.sibling;
  const project = me.project;
  // Seed the brief's real evidence sources exactly as the API suite does:
  // a saved territory, two months of map grids, watched competitor snapshots,
  // and an over-limit services campaign with one recorded round.
  const area = (await q("INSERT INTO strategy_areas(workspace_id,project_id,name,lat,lon,radius_km,created_by) VALUES (?,?,?,38.123456,-85.567891,5,?)",
    [me.workspaceId, project, 'Coach area', me.userId])).insertId;
  for (const [pid, day, first] of [[project, previous, 4], [project, month, 2], [sibling, month, 6]]) {
    const cells = Array.from({ length: 6 }, (_, i) => ({ lat: 38.123456 + i * .001, lon: -85.567891, position: i < first ? 1 : 2,
      top: [{ rank: i < first ? 2 : 1, title: 'Listing', domain: 'private.example' }] }));
    await q('INSERT INTO map_rank_runs(project_id,keyword,grid,cost,run_at) VALUES (?,?,?,0,?)', [pid, 'Coach service', JSON.stringify({ cells }), day + '-01 00:00:00']);
    await q("INSERT INTO competitor_snapshots(project_id,domain,month,organic_etv) VALUES (?,'private.example',?,?)", [pid, day, day === month ? 1234 : 650]);
  }
  await q("INSERT INTO competitor_watch(project_id,domain) VALUES (?,'private.example'),(?,'untested.example')", [project, project]);
  const plan = { action: 'start', tactic: 'search', area, owner: 'Lead', objective: 'Test', stop: 'Stop', goal: '3', wins: '2', weeks: '3', cap: '80.09', hours: '30', margin: '50.40' };
  const { id } = await changeCampaign(scopeOf(me, project), 'services', plan);
  await changeCampaign(scopeOf(me, project), 'services', { id, action: 'record', revision: 1, leads: 5, qualified: 3, won: 1, spent: '90.01', revenue: '160', costs: '35.15', hours: '4.5', lesson: 'Note', decision: 'continue' });
});
after(async () => { await app?.close(); await closePool(); });

test('(a) in-app JSON equals a direct strategyBrief call and page renders its actual decisions', async () => {
  const direct = await strategyBrief(scopeOf(me, me.project), { month });
  assert.equal(direct.decisions[0].code, 'review_limits');
  const r = await me.browser.get(coach(me.project, '&format=json&month=' + month));
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.deepEqual(r.json(), direct, 'in-app read is the same brief computation, not a fork');
  const page = await me.browser.get(coach(me.project, '&month=' + month));
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /Strategy coach/);
  assert.match(page.body, /Hold expansion\. Compare recorded effort and spending with the original limits\./);
  assert.match(page.body, /Diagnose|Inspect lost first positions/);
  assert.ok(page.body.includes('/ros/grow/campaigns?project=' + me.project), 'decision links out to campaigns');
  assert.ok(page.body.includes('/ros/grow/territories?project=' + me.project), 'decision links out to territories');
  assert.match(page.body, new RegExp(month));
  assert.match(page.body, /Read-only/);
  assert.doesNotMatch(page.body, /Practice \/ starter/);
});

test('(b) simulation starter is labelled practice/starter, never real-data coaching', async () => {
  const direct = await strategyBrief(scopeOf(me, me.project), { month, simulation: 'services' });
  assert.ok(direct.simulation, 'direct call returns the simulation starter');
  const r = await me.browser.get(coach(me.project, '&format=json&month=' + month + '&simulation=services'));
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.deepEqual(r.json(), direct);
  const page = await me.browser.get(coach(me.project, '&month=' + month + '&simulation=services'));
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Practice \/ starter/);
  assert.match(page.body, /not real-data coaching/i);
  assert.match(page.body, /fictional/i);
});

test('(c) workspace/project scoping: sibling brief differs, other workspace is shut out', async () => {
  const sib = await me.browser.get(coach(sibling, '&format=json&month=' + month));
  assert.equal(sib.statusCode, 200, sib.body.slice(0, 200));
  assert.equal(sib.json().projectId, sibling);
  assert.ok(!sib.json().decisions.some(d => d.code === 'review_limits'), 'sibling has no over-limit campaign decision from the main project');
  const denied = await other.browser.get(coach(me.project, '&format=json&month=' + month));
  assert.equal(denied.statusCode, 404);
  const deniedPage = await other.browser.get(coach(me.project, '&month=' + month));
  assert.equal(deniedPage.statusCode, 404);
  assert.doesNotMatch(deniedPage.body, /Hold expansion/);
});

test('(e) rendering performs no writes to the evidence tables', async () => {
  const beforeCounts = await counts();
  await me.browser.get(coach(me.project, '&month=' + month));
  await me.browser.get(coach(me.project, '&format=json&month=' + month));
  await me.browser.get(coach(me.project, '&month=' + month + '&simulation=services'));
  assert.deepEqual(await counts(), beforeCounts);
});

test('invalid brief parameters surface as 400, not a rendered brief', async () => {
  assert.equal((await me.browser.get(coach(me.project, '&format=json&month=2099-01'))).statusCode, 400);
  assert.equal((await me.browser.get(coach(me.project, '&format=json&simulation=bogus'))).statusCode, 400);
});

test('nav card: Strategy coach appears in Grow cards and Classic owner directory only with flag on', async () => {
  const { strategyCards, ownerDirectory } = await import('../src/ros/strategy-navigation.js');
  const { config } = await import('../src/config.js');
  const req = {
    auth: { kind: 'session', user: { role: 'owner' }, workspace: { id: me.workspaceId } },
    ros: { access: { grow: 'full', jobs: 'full', money: 'full' }, role: {} },
    apps: new Set(['seo', 'field', 'crm']), packScope: { canMoney: true }, canOpenRelated: () => true,
  };
  // strategyCards checks directOwner via req.auth shape used by the CEO test:
  const card = strategyCards(req, me.project).find(c => c.key === 'strategy-coach');
  assert.ok(card, 'card present with flag on');
  assert.equal(card.title, 'Strategy coach');
  assert.equal(card.href, '/ros/grow/strategy-coach?project=' + me.project);
  const dir = ownerDirectory(req, me.project).find(d => d.id === 'business-strategy-coach');
  assert.ok(dir, 'Classic directory entry present');
  config.strategyCoach = false;
  try { assert.equal(strategyCards(req, me.project).some(c => c.key === 'strategy-coach'), false); }
  finally { config.strategyCoach = true; }
});
