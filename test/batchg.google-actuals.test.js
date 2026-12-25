// Batch G (2026-10-02): Organic Traffic Insights from GSC + GA4 (E19), GA4 actuals beside Labs estimates on
// Traffic Overview / Top Pages / Subfolders (E41, E62, E64, E68), and the dashboard + report widgets (E116, E136).
// Google is faked at globalThis.fetch; DataForSEO is faked through the adapter's http seam. $0, no network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
process.env.GOOGLE_CLIENT_ID = 'cid.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'csecret';

const ok = await dbAvailable();
const { q } = await import('../src/db.js');
const { call, items } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/index.js');
const google = await import('../src/integrations/google.js');
const actuals = await import('../src/engines/ga4-actuals.js');

const realFetch = globalThis.fetch;
before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { globalThis.fetch = realFetch; const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed({ ga4 = true, gsc = true } = {}) {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-g", "pro")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 2840)', [ws.insertId]);
  const workspace = { id: ws.insertId, plan: 'pro' };
  const project = { id: pr.insertId, workspace_id: ws.insertId, name: 'CRR', domain: 'acmeroofing.example', location_code: 2840 };
  await google.saveConnector(workspace.id, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000 });
  await google.selectTargets(workspace.id, { propertyId: ga4 ? '777' : undefined, siteUrl: gsc ? 'sc-domain:acmeroofing.example' : undefined, projectId: project.id });
  return { workspace, project };
}

// Documented response shapes: GA4 runReport (dimensionHeaders/metricHeaders/rows) and GSC searchAnalytics.query (rows[].keys).
const GA4_PAGES = { dimensionHeaders: [{ name: 'landingPage' }], metricHeaders: [{ name: 'sessions' }, { name: 'engagedSessions' }, { name: 'keyEvents' }], rows: [
  { dimensionValues: [{ value: '/' }], metricValues: [{ value: '300' }, { value: '150' }, { value: '6' }] },
  { dimensionValues: [{ value: '/services/roof-repair/' }], metricValues: [{ value: '90' }, { value: '60' }, { value: '3' }] },
  { dimensionValues: [{ value: '/services/tpo' }], metricValues: [{ value: '30' }, { value: '10' }, { value: '0' }] },
  { dimensionValues: [{ value: '/blog/new-post' }], metricValues: [{ value: '12' }, { value: '5' }, { value: '0' }] },
  { dimensionValues: [{ value: '(not set)' }], metricValues: [{ value: '4' }, { value: '0' }, { value: '0' }] },
] };
const GA4_CHANNELS = { dimensionHeaders: [{ name: 'sessionDefaultChannelGroup' }], metricHeaders: [{ name: 'sessions' }, { name: 'totalUsers' }], rows: [
  { dimensionValues: [{ value: 'Organic Search' }], metricValues: [{ value: '436' }, { value: '400' }] },
  { dimensionValues: [{ value: 'Direct' }], metricValues: [{ value: '100' }, { value: '90' }] },
] };
const GA4_VIEWS = { dimensionHeaders: [{ name: 'pagePath' }], metricHeaders: [{ name: 'screenPageViews' }, { name: 'sessions' }], rows: [{ dimensionValues: [{ value: '/' }], metricValues: [{ value: '500' }, { value: '400' }] }] };
const GSC_PAGES = { rows: [
  { keys: ['https://acmeroofing.example/'], clicks: 250, impressions: 5000, ctr: 0.05, position: 6.2 },
  { keys: ['https://acmeroofing.example/services/roof-repair'], clicks: 80, impressions: 2000, ctr: 0.04, position: 8.1 },
  { keys: ['https://acmeroofing.example/roof-leak-richmond-ky'], clicks: 1, impressions: 400, ctr: 0.0025, position: 14.5 },
] };

function fakeGoogle({ failGa4 = false, failGsc = false } = {}) {
  const calls = [];
  globalThis.fetch = async (u, opts = {}) => {
    const url = String(u);
    const body = opts.body ? JSON.parse(opts.body) : {};
    calls.push({ url, body });
    const reply = (status, json) => ({ ok: status < 400, status, json: async () => json });
    if (url.includes(':runReport')) {
      if (failGa4) return reply(403, { error: { message: 'User does not have sufficient permissions' } });
      const dim = body.dimensions?.[0]?.name;
      if (dim === 'landingPage') return reply(200, GA4_PAGES);
      if (dim === 'sessionDefaultChannelGroup') return reply(200, GA4_CHANNELS);
      if (dim === 'pagePath') return reply(200, GA4_VIEWS);
      return reply(200, { dimensionHeaders: [], metricHeaders: [], rows: [] });
    }
    if (url.includes('searchAnalytics/query')) return failGsc ? reply(500, { error: { message: 'backend error' } }) : reply(200, GSC_PAGES);
    throw new Error(`unexpected fetch ${url}`);
  };
  return calls;
}

const labsPages = { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items: [
  { page_address: 'https://acmeroofing.example/', metrics: { organic: { etv: 400, count: 30 }, paid: { etv: 0, count: 0 } } },
  { page_address: 'https://acmeroofing.example/services/roof-repair', metrics: { organic: { etv: 300, count: 20 }, paid: { etv: 0, count: 0 } } },
  { page_address: 'https://acmeroofing.example/services/tpo', metrics: { organic: { etv: 100, count: 10 }, paid: { etv: 0, count: 0 } } },
] }] }] };
const labsBulk = (targets) => ({ status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items: targets.map((t) => ({ target: t, metrics: { organic: { etv: 218, count: 50 }, paid: { etv: 0, count: 0 } } })) }] }] });
const labsSub = { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items: [{ subdomain: 'acmeroofing.example', metrics: { organic: { etv: 800, count: 60 }, paid: { etv: 0, count: 0 } } }] }] }] };
function fakeDfs(workspace) {
  const router = (endpoint, task) => {
    if (endpoint.includes('bulk_traffic')) return labsBulk(task.targets);
    if (endpoint.includes('relevant_pages')) return labsPages;
    if (endpoint.includes('subdomains')) return labsSub;
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
  return { call: (e, t, o = {}) => call(e, t, { workspaceId: workspace.id, plan: PLANS.pro, http: async (endpoint, tasks) => router(endpoint, tasks[0]), ...o }), items, isConfigured: () => true };
}

test('normPath / errorBand are exact', () => {
  assert.equal(actuals.normPath('https://www.x.com/A/b/?q=1#z'), '/a/b');
  assert.equal(actuals.normPath('https://x.com'), '/');
  assert.equal(actuals.normPath('/'), '/');
  const b = actuals.errorBand(218, 436, 30);
  assert.equal(b.actualMonthly, 436);
  assert.equal(b.ratio, 0.5);
  assert.match(b.label, /50% below/);
  assert.equal(actuals.errorBand(100, 0, 30).ratio, null);
  assert.equal(actuals.errorBand(100, 140, 7).actualMonthly, 600);
});

test('E19 Organic Traffic Insights joins GSC pages and GA4 organic landing pages by path', async () => {
  const { workspace, project } = await seed();
  const calls = fakeGoogle();
  const vm = await getTool('seo/traffic-insights').handler({ workspace, project, input: { date: '30d' }, req: { query: {} } });
  assert.equal(vm.state, 'ok');
  assert.doesNotMatch(JSON.stringify(vm), /phase E/);
  const rows = vm.tables[0].rows;
  const home = rows.find((r) => r.page === '/');
  assert.deepEqual([home.clicks, home.impressions, home.ctr, home.position, home.sessions, home.engagement, home.keyEvents, home.clickToSession], [250, 5000, 5, 6.2, 300, 50, 6, 1.2]);
  const repair = rows.find((r) => r.page === '/services/roof-repair');
  assert.equal(repair.sessions, 90, 'trailing slash on the GA4 path still joins');
  assert.equal(rows.find((r) => r.page === '/blog/new-post').clicks, 0, 'GA4-only page has 0 GSC clicks');
  assert.ok(!rows.some((r) => r.page.includes('not set')));
  assert.equal(vm.kpis[0].value, 331);
  assert.equal(vm.kpis[2].value, 432);
  assert.equal(vm.tables[1].rows.length, 1, 'low-CTR table: 400 impressions at 0.25%');
  const ga4Call = calls.find((c) => c.url.includes(':runReport'));
  assert.equal(ga4Call.body.dimensionFilter.filter.stringFilter.value, 'Organic Search');
  assert.ok(calls.some((c) => c.url.includes('searchAnalytics/query') && c.body.dimensions[0] === 'page'));
  assert.equal(vm.source.cost, 0);
});

test('E19 shows one side when the other fails, needs-card when nothing is connected or picked', async () => {
  const { workspace, project } = await seed();
  fakeGoogle({ failGa4: true });
  const vm = await getTool('seo/traffic-insights').handler({ workspace, project, input: {}, req: { query: {} } });
  assert.equal(vm.state, 'ok');
  assert.match(vm.message, /GA4 request failed: Google API 403/);
  assert.equal(vm.kpis[2].value, '—');
  fakeGoogle({ failGa4: true, failGsc: true });
  const both = await getTool('seo/traffic-insights').handler({ workspace, project, input: {}, req: { query: {} } });
  assert.equal(both.state, 'error');
  await resetTables();
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("N", "w-n", "pro")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "N", "n.com", 2840)', [ws.insertId]);
  const none = await getTool('seo/traffic-insights').handler({ workspace: { id: ws.insertId }, project: { id: pr.insertId, domain: 'n.com' }, input: {}, req: { query: {} } });
  assert.equal(none.state, 'needs');
  await google.saveConnector(ws.insertId, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000 });
  const unpicked = await getTool('seo/traffic-insights').handler({ workspace: { id: ws.insertId }, project: { id: pr.insertId, domain: 'n.com' }, input: {}, req: { query: {} } });
  assert.equal(unpicked.state, 'needs');
  assert.match(unpicked.message, /no Search Console site or GA4 property/);
});

test('Traffic Overview / Top Pages / Subfolders put GA4 organic actuals and the error band beside Labs (own project only)', async () => {
  const { workspace, project } = await seed();
  fakeGoogle();
  const dfs = fakeDfs(workspace);
  const base = { workspace, project, plan: PLANS.pro, dfs, req: { query: {} } };
  const ov = await getTool('traffic/overview').handler({ ...base, input: { domain: project.domain, location: 2840, date: '30d', competitors: [] } });
  const band = ov.kpis.find((k) => k.label === 'Labs vs GA4 (organic)');
  assert.equal(band.value, 'x0.5', 'Labs 218 vs GA4 organic 436 over 30 days');
  assert.equal(ov.errorBand.actualMonthly, 436);
  const rival = await getTool('traffic/overview').handler({ ...base, input: { domain: 'rival.com', location: 2840, date: '30d', competitors: [] } });
  assert.ok(!rival.kpis.some((k) => k.label === 'Labs vs GA4 (organic)'), 'competitors stay estimate-only');

  const tp = await getTool('traffic/top-pages').handler({ ...base, input: { domain: project.domain, location: 2840, date: '30d' } });
  const labs = tp.tables.find((t) => /Labs/.test(t.title));
  assert.ok(labs.columns.some((c) => c.key === 'ga4'));
  const home = labs.rows.find((r) => r.page === 'https://acmeroofing.example/');
  assert.equal(home.ga4, 300);
  assert.equal(home.band, 'x1.33');
  assert.equal(labs.rows.find((r) => r.page.endsWith('/services/roof-repair')).ga4, 90);

  const sf = await getTool('traffic/subfolders-subdomains').handler({ ...base, input: { domain: project.domain, location: 2840, date: '30d' } });
  const folders = sf.tables[1];
  const services = folders.rows.find((r) => r.folder === '/services/');
  assert.equal(services.ga4, 120);
  assert.equal(services.etv, 400);
  assert.equal(services.band, 'x3.33');
  assert.equal(folders.rows.find((r) => r.folder === '/blog/').ga4, 12, 'a GA4-only folder is listed with 0 estimate');
  const sfRival = await getTool('traffic/subfolders-subdomains').handler({ ...base, input: { domain: 'rival.com', location: 2840, date: '30d' } });
  assert.ok(!sfRival.tables[1].columns.some((c) => c.key === 'ga4'));
});

test('E136 dashboard shows GA4 organic sessions; E116 GA4 / GSC report templates list only widgets that exist and render', async () => {
  const { workspace, project } = await seed();
  fakeGoogle();
  const dfs = { call: async () => { const e = new Error('no creds'); e.code = 'needs_credentials'; throw e; }, items, isConfigured: () => false };
  const dash = await getTool('seo/dashboard').handler({ workspace, project, plan: PLANS.pro, dfs, input: {}, req: { query: {} } });
  const k = dash.kpis.find((x) => x.label === 'Organic sessions (GA4)');
  assert.ok(k, 'traffic widget present');
  assert.equal(k.value, 432);
  const reports = await import('../src/tools/reports.js');
  const templates = (reports.TEMPLATES || []).filter((t) => t.needs === 'google');
  assert.ok(templates.length >= 2, 'GA4 and Search Console templates exist');
  for (const t of templates) {
    for (const w of t.widgets) {
      const tool = getTool(w);
      assert.ok(tool, `widget ${w} is a registered tool`);
      const vm = await tool.handler({ workspace, project, plan: PLANS.pro, dfs, input: { date: '30d', domain: project.domain, location: 2840 }, req: { query: {} } });
      assert.ok(vm && typeof vm.state === 'string', `widget ${w} returns a view model`);
      assert.notEqual(vm.state, 'error', `widget ${w} does not error with Google connected (${vm.message || ''})`);
    }
  }
});
