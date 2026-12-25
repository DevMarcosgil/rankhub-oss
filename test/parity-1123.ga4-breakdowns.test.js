// API parity refresh, 2026-11-23: Ahrefs Web Analytics breakdowns (browsers, operating systems, OS versions,
// languages, continents, UTM) as tabs on Traffic > Audience Behavior, from the project's own GA4 property.
// Google is faked at fetch: $0, no network. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.GOOGLE_CLIENT_ID = 'cid.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'csecret';
const ok = await dbAvailable();
const { q } = await import('../src/db.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/index.js');
const google = await import('../src/integrations/google.js');

const realFetch = globalThis.fetch;
before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { globalThis.fetch = realFetch; const { closePool } = await import('../src/db.js'); await closePool(); });

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const calls = [];
function fakeGa4(answer, metadata = {}) {
  calls.length = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.includes('analyticsdata')) throw new Error(`unexpected outside call ${u}`);
    const body = JSON.parse(opts.body);
    calls.push(body);
    const dims = body.dimensions.map((d) => d.name);
    const mets = body.metrics.map((m) => m.name);
    const rows = answer(dims);
    return json({ metadata, dimensionHeaders: dims.map((name) => ({ name })), metricHeaders: mets.map((name) => ({ name })), rows: rows.map((r) => ({ dimensionValues: dims.map((d) => ({ value: String(r[d]) })), metricValues: mets.map((m) => ({ value: r[m] == null ? '' : String(r[m]) })) })), rowCount: rows.length });
  };
}
async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", ?, "pro")', [`w-ga-${Math.random().toString(36).slice(2, 9)}`]);
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 2840)', [ws.insertId]);
  const workspace = { id: ws.insertId, plan: 'pro' };
  const project = { id: pr.insertId, workspace_id: ws.insertId, name: 'CRR', domain: 'acmeroofing.example', location_code: 2840 };
  await google.saveConnector(workspace.id, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000 });
  await google.selectTargets(workspace.id, { propertyId: '777', siteUrl: 'sc-domain:acmeroofing.example', projectId: project.id });
  return { workspace, project };
}
const AB = () => getTool('traffic/audience-behavior').handler;

test('browser tab: one runReport on browser, share and engagement as percents', async () => {
  const { workspace, project } = await seed();
  fakeGa4(() => [{ browser: 'Chrome', sessions: 75, totalUsers: 60, engagementRate: 0.6 }, { browser: 'Safari', sessions: 25, totalUsers: 20, engagementRate: 0.5 }]);
  const vm = await AB()({ workspace, project, input: { tab: 'browsers', date: '30d' } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].dimensions, [{ name: 'browser' }]);
  assert.equal(vm.state, 'ok');
  assert.ok(vm.tabs.some((t) => t.key === 'utm'));
  assert.equal(vm.tables[0].title, 'Browsers (2)');
  assert.deepEqual(vm.tables[0].rows.map((r) => [r.browser, r.sessions, r.share, r.engagementRate]), [['Chrome', 75, 75, 60], ['Safari', 25, 25, 50]]);
  assert.equal(vm.source.cost, 0);
});

test('UTM tab asks for campaign, source and medium; unknown tab falls back to devices', async () => {
  const { workspace, project } = await seed();
  fakeGa4((dims) => (dims.includes('sessionCampaignName') ? [{ sessionCampaignName: 'spring-roof', sessionSource: 'facebook', sessionMedium: 'cpc', sessions: 10, totalUsers: 9, engagementRate: 0.4 }] : [{ deviceCategory: 'mobile', sessions: 5, engagementRate: 0.5, averageSessionDuration: 30, screenPageViewsPerSession: 2, bounceRate: 0.5 }]));
  const utm = await AB()({ workspace, project, input: { tab: 'utm', date: '30d' } });
  assert.deepEqual(calls[0].dimensions.map((d) => d.name), ['sessionCampaignName', 'sessionSource', 'sessionMedium']);
  assert.equal(utm.tables[0].rows[0].sessionCampaignName, 'spring-roof');
  const dev = await AB()({ workspace, project, input: { tab: 'nope', date: '30d' } });
  assert.equal(dev.tables[0].title, 'By device');
  assert.equal(dev.tabs[0].key, 'devices');
});

test('without GA4 connected the tab says what to connect and calls nothing', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-ga-none", "pro")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "X", "x.com", 2840)', [ws.insertId]);
  fakeGa4(() => []);
  const vm = await AB()({ workspace: { id: ws.insertId, plan: 'pro' }, project: { id: pr.insertId, workspace_id: ws.insertId, domain: 'x.com' }, input: { tab: 'languages' } });
  assert.equal(calls.length, 0);
  assert.notEqual(vm.state, 'ok');
  assert.ok(vm.tabs.some((t) => t.key === 'languages'));
});

const demographics = (scope, input = {}) => getTool('traffic/audience-demographics').handler({ ...scope, input });
test('demographics keeps age and gender as default, only the Interests tab reads brandingInterest', async () => {
  const scope = await seed();
  fakeGa4(([key]) => [{ [key]: 'unknown', totalUsers: 9 }]);
  const home = await demographics(scope);
  assert.deepEqual(calls.map(c => c.dimensions[0].name), ['userAgeBracket', 'userGender']);
  assert.deepEqual(home.tables.map(t => t.title), ['Age', 'Gender']);
  assert.ok(home.tabs.some(t => t.key === 'interests'));
  fakeGa4(() => [
    { brandingInterest: 'Home & Garden', totalUsers: 45 },
    { brandingInterest: 'Shoppers', totalUsers: 39 },
    { brandingInterest: '(not set)', totalUsers: 190 },
    { brandingInterest: 'unknown', totalUsers: 80 },
    { brandingInterest: 'Missing metric', totalUsers: null },
  ], { subjectToThresholding: true, samplingMetadatas: [{}] });
  const vm = await demographics(scope, { tab: 'interests', date: '7d' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].dimensions, [{ name: 'brandingInterest' }]);
  assert.deepEqual(calls[0].metrics, [{ name: 'totalUsers' }]);
  assert.deepEqual(calls[0].dateRanges, [{ startDate: '7daysAgo', endDate: 'yesterday' }]);
  assert.equal(vm.state, 'ok');
  assert.equal(vm.source.cost, 0);
  assert.match(vm.source.name, /777/);
  assert.deepEqual(vm.tables[0].rows.map(r => [r.brandingInterest, r.totalUsers]), [['Home & Garden', 45], ['Shoppers', 39]]);
  assert.match(vm.tables[0].note, /threshold/i);
  assert.match(vm.tables[0].note, /sampled/i);
  assert.match(vm.computed, /consent/i);
  assert.match(vm.computed, /overlap/i);
  assert.ok(!vm.kpis?.length, 'No totals from overlapping categories');
});

test('interests never borrows another project property or calls GA4 for rival domains', async () => {
  const { workspace, project } = await seed();
  const project2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, "Other", "other.example")', [workspace.id]);
  fakeGa4(() => []);
  const input = { tab: 'interests' };
  const unavailable = await demographics({ workspace, project: { id: project2.insertId, domain: 'other.example' } }, input);
  assert.equal(unavailable.state, 'needs');
  assert.ok(unavailable.tabs.some(t => t.key === 'interests'));
  const rival = await demographics({ workspace, project }, { ...input, domain: 'rival.example' });
  assert.equal(rival.state, 'empty');
  assert.equal(calls.length, 0);
  fakeGa4(() => [{ brandingInterest: '(not set)', totalUsers: 11 }]);
  const empty = await demographics({ workspace, project }, input);
  assert.equal(empty.state, 'empty');
  assert.match(empty.message, /threshold/i);
  assert.deepEqual(empty.tables[0].rows, []);
  fakeGa4(() => { throw new Error('no report'); });
  const failed = await demographics({ workspace, project }, input);
  assert.equal(failed.state, 'error');
  assert.ok(!failed.tables?.length);
});

test('Semrush audience_interests uses the selected project and returns only supported vendor columns', async () => {
  const { executeReport, reportSchema } = await import('../src/api/reports.js');
  const { workspace, project } = await seed();
  const auth = { workspace, user: { id: 1, role: 'owner' } };
  const name = 'audience_interests';
  const schema = reportSchema(name);
  assert.equal(schema.status, 'partial');
  assert.deepEqual(schema.vendor_columns, ['target', 'category', 'users']);
  fakeGa4(() => [{ brandingInterest: 'Travel', totalUsers: 47 }]);
  const other = await executeReport({ auth, name, params: { target: 'rival.example' } });
  assert.equal(other.status, 404);
  const mismatch = await executeReport({ auth, name, params: { project: project.id, target: 'rival.example', domain: project.domain } });
  assert.deepEqual(mismatch.body.data.rows, []);
  const filtered = await executeReport({ auth, name, params: { project: project.id, country: 'us' } });
  assert.deepEqual(filtered.body.data.rows, []);
  assert.equal(calls.length, 0);
  const res = await executeReport({ auth, name, params: { target: project.domain, tab: 'age' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'partial');
  assert.equal(res.body.data.table, 'Interests');
  assert.deepEqual(res.body.data.rows, [{ target: project.domain, category: 'Travel', users: 47 }]);
  assert.match(res.body.partial_note, /users_score/);
  assert.equal(calls.length, 1);
});
