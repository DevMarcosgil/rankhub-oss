import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.EXPERIMENT_TRACKER = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { summarizeRounds, evaluateExperiment } = await import('../src/ros/experiment-tracker.js');

let app, me, other, campaignId;
const plan = { action: 'start', tactic: 'search', owner: 'Morgan', objective: 'Baseline objective', stop: 'Margin turns negative', goal: '10', wins: '5', weeks: '6', cap: '900', hours: '60', margin: '50.40' };
const round = (over) => ({ action: 'record', leads: 10, qualified: 5, won: 2, spent: '100', revenue: '500', costs: '100', hours: '5', lesson: 'Round note', decision: 'continue', ...over });

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  async function owner(name) {
    const user = await createWorkspaceWithOwner({ email: name + '@example.org', password: 'test-password-123', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, name + ' HQ'])).insertId;
    const sibling = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, name + ' second'])).insertId;
    const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
    return { browser, project, sibling, ...user };
  }
  me = await owner('expfrontier');
  other = await owner('expseparate');
  const board = '/ros/grow/territories?project=' + me.project;
  const area = (await me.browser.post(board + '&format=json', { action: 'claim', name: 'The Heights', lat: '38', lon: '-85', radiusKm: '8' })).json().id;
  const campaigns = '/ros/grow/campaigns?project=' + me.project + '&format=json&vertical=services';
  const res = await me.browser.post(campaigns, { ...plan, area });
  assert.equal(res.statusCode, 200, res.body.slice(0, 160));
  campaignId = res.json().id;
  let revision = 1;
  // Rounds 1-2 baseline: spend 10000c / 10 leads each. Rounds 3-4 test: spend 10000c / 20 leads each.
  for (const r of [round({}), round({}), round({ leads: 20, qualified: 10, won: 4, revenue: '1200', costs: '200' }), round({ leads: 20, qualified: 10, won: 4, revenue: '1200', costs: '200' })]) {
    const out = await me.browser.post(campaigns, { ...r, id: campaignId, revision });
    assert.equal(out.statusCode, 200, out.body.slice(0, 160));
    revision++;
  }
});
after(async () => { await app?.close(); await closePool(); });

const url = (p = me.project) => '/ros/grow/experiments?project=' + p;
const getJson = async (b, p, extra = '') => b.get(url(p) + '&format=json' + extra);
const expBody = (over = {}) => ({
  action: 'save', campaign: campaignId, hypothesis: 'Faster first response lowers acquisition cost',
  variableKind: 'tactic', variableLabel: 'Speed to lead',
  baselineFrom: '1', baselineTo: '2', testFrom: '3', testTo: '4',
  metric: 'cac', threshold: '7.50', status: 'running', ...over,
});

test('pure: CAC/contribution math over a round range', () => {
  const rounds = [
    { leads: 10, qualified: 5, won: 2, spent: 10000, revenue: 50000, costs: 10000 },
    { leads: 10, qualified: 5, won: 2, spent: 10000, revenue: 50000, costs: 10000 },
    { leads: 20, qualified: 10, won: 4, spent: 10000, revenue: 120000, costs: 20000 },
  ];
  const base = summarizeRounds(rounds, 1, 2);
  assert.equal(base.rounds, 2); assert.equal(base.spend, 20000); assert.equal(base.leads, 20);
  assert.equal(base.cac, 1000); assert.equal(base.contribution, 60000);
  const tst = summarizeRounds(rounds, 3, 3);
  assert.equal(tst.cac, 500); assert.equal(tst.contribution, 90000);
  assert.equal(summarizeRounds(rounds, 5, 6).rounds, 0);
  assert.equal(summarizeRounds(rounds, 5, 6).cac, null);
});

test('(a)+(b) verdict met against declared CAC threshold, from real rounds', async () => {
  const created = await me.browser.post(url() + '&format=json', expBody());
  assert.equal(created.statusCode, 200, created.body.slice(0, 200));
  const id = created.json().id;
  assert.ok(id);
  const r = await getJson(me.browser, me.project, '&id=' + id);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  const exp = r.json().experiments.find(e => e.id === id);
  assert.ok(exp, 'experiment listed');
  assert.equal(exp.result.baseline.spend, 20000);
  assert.equal(exp.result.baseline.leads, 20);
  assert.equal(exp.result.baseline.cac, 1000);
  assert.equal(exp.result.baseline.contribution, 60000);
  assert.equal(exp.result.test.spend, 20000);
  assert.equal(exp.result.test.leads, 40);
  assert.equal(exp.result.test.cac, 500);
  assert.equal(exp.result.test.contribution, 180000);
  assert.equal(exp.result.metricValue, 500);
  assert.equal(exp.result.verdict, 'met');
  const page = await me.browser.get(url() + '&id=' + id);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /Experiment tracker/);
  assert.match(page.body, /Faster first response/);
  assert.match(page.body, /\$5\.00/);
});

test('(b) verdict not met when the test metric misses the threshold', async () => {
  const created = await me.browser.post(url() + '&format=json', expBody({ metric: 'contribution', threshold: '2000', hypothesis: 'Contribution clears two thousand' }));
  assert.equal(created.statusCode, 200, created.body.slice(0, 200));
  const r = await getJson(me.browser, me.project, '&id=' + created.json().id);
  const exp = r.json().experiments.find(e => e.id === created.json().id);
  assert.equal(exp.result.test.contribution, 180000);
  assert.equal(exp.result.metricValue, 180000);
  assert.equal(exp.result.verdict, 'not_met');
  // Pure evaluator agrees and never verdicts on an empty side.
  assert.equal(evaluateExperiment({ metric: 'cac', threshold: 750 }, { rounds: 1, cac: 500 }, { rounds: 0, cac: null }).verdict, 'insufficient_data');
});

test('(c) insufficient data when a period has no rounds', async () => {
  const created = await me.browser.post(url() + '&format=json', expBody({ testFrom: '5', testTo: '6', hypothesis: 'Future test period' }));
  assert.equal(created.statusCode, 200, created.body.slice(0, 200));
  const id = created.json().id;
  const r = await getJson(me.browser, me.project, '&id=' + id);
  const exp = r.json().experiments.find(e => e.id === id);
  assert.equal(exp.result.test.rounds, 0);
  assert.equal(exp.result.verdict, 'insufficient_data');
  const page = await me.browser.get(url() + '&id=' + id);
  assert.match(page.body, /no rounds recorded for the test period yet/i);
  assert.match(page.body, /Insufficient data/);
});

test('(e) create/edit persists and re-reads', async () => {
  const created = await me.browser.post(url() + '&format=json', expBody({ hypothesis: 'Original wording' }));
  const id = created.json().id;
  const edited = await me.browser.post(url() + '&format=json', expBody({ id, hypothesis: 'Edited wording', status: 'decided', threshold: '12.00' }));
  assert.equal(edited.statusCode, 200, edited.body.slice(0, 200));
  const r = await getJson(me.browser, me.project, '&id=' + id);
  const exp = r.json().experiments.find(e => e.id === id);
  assert.equal(exp.hypothesis, 'Edited wording');
  assert.equal(exp.status, 'decided');
  assert.equal(exp.threshold, 1200);
  const row = await q('SELECT hypothesis,status,threshold FROM strategy_experiments WHERE workspace_id=? AND project_id=? AND id=?', [me.workspaceId, me.project, id]);
  assert.equal(row[0].hypothesis, 'Edited wording');
});

test('(d) scoping: foreign experiment never leaks, cross-project is 404', async () => {
  const created = await me.browser.post(url() + '&format=json', expBody({ hypothesis: 'Scoped secret hypothesis' }));
  const id = created.json().id;
  const foreign = await getJson(other.browser, other.project);
  assert.equal(foreign.statusCode, 200);
  assert.ok(!foreign.body.includes('Scoped secret hypothesis'));
  assert.equal((await getJson(other.browser, me.project)).statusCode, 404);
  assert.equal((await getJson(me.browser, other.project)).statusCode, 404);
  assert.equal((await getJson(me.browser, me.sibling, '&id=' + id)).statusCode, 404);
  const badEdit = await other.browser.post(url(other.project) + '&format=json', expBody({ id, hypothesis: 'Hijacked' }));
  assert.equal(badEdit.statusCode, 404, badEdit.body.slice(0, 200));
});
