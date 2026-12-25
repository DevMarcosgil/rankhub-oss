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
const traffic = await import('../src/tools/traffic.js');
const google = await import('../src/integrations/google.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-1", "pro")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 2840)', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'pro' }, project: { id: pr.insertId, name: 'CRR', domain: 'acmeroofing.example', location_code: 2840 } };
}

// Documented shapes (bulk_traffic_estimation, competitors_domain, relevant_pages, subdomains).
const bulk = (targets) => ({ status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items: targets.map((t, i) => ({ se_type: 'google', target: t, metrics: { organic: { etv: 1000 * (i + 1), count: 50 * (i + 1) }, paid: { etv: 5, count: 1 }, local_pack: null, featured_snippet: null } })) }] }] });
const competitors = { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items: [{ domain: 'rival.com', intersections: 40, full_domain_metrics: { organic: { etv: 5000, count: 300, pos_1: 3, pos_2_3: 5, pos_4_10: 20, is_new: 30, is_up: 20, is_down: 5, is_lost: 5 }, paid: { etv: 0, count: 0 } } }, { domain: 'other.com', intersections: 10, full_domain_metrics: { organic: { etv: 800, count: 100, is_new: 1, is_up: 2, is_down: 30, is_lost: 10 }, paid: { etv: 0, count: 0 } } }] }] }] };
const pages = { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items: [
  { page_address: 'https://acmeroofing.example/', metrics: { organic: { etv: 400, count: 30, pos_1: 2, pos_2_3: 3, pos_4_10: 5 }, paid: { etv: 0, count: 0 } } },
  { page_address: 'https://acmeroofing.example/services/roof-repair', metrics: { organic: { etv: 300, count: 20, pos_1: 1, pos_2_3: 1, pos_4_10: 4 }, paid: { etv: 0, count: 0 } } },
  { page_address: 'https://acmeroofing.example/services/tpo', metrics: { organic: { etv: 100, count: 10 }, paid: { etv: 0, count: 0 } } },
  { page_address: 'https://acmeroofing.example/blog/post-1', metrics: { organic: { etv: 50, count: 5 }, paid: { etv: 0, count: 0 } } },
] }] }] };
const subdomains = { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ items: [{ subdomain: 'acmeroofing.example', metrics: { organic: { etv: 850, count: 65 }, paid: { etv: 0, count: 0 } } }] }] }] };

function fakeDfs(workspace, router) {
  return { call: (e, t, o = {}) => call(e, t, { workspaceId: workspace.id, plan: PLANS.pro, http: async (endpoint, tasks) => router(endpoint, tasks[0]), ...o }), items, isConfigured: () => true };
}
const router = (endpoint, task) => {
  if (endpoint.includes('bulk_traffic')) return bulk(task.targets);
  if (endpoint.includes('competitors_domain')) return competitors;
  if (endpoint.includes('relevant_pages')) return pages;
  if (endpoint.includes('subdomains')) return subdomains;
  throw new Error(`unexpected endpoint ${endpoint}`);
};

test('overview / market overview / top pages / subfolders read Labs estimates and label them', async () => {
  const { workspace, project } = await seed();
  const dfs = fakeDfs(workspace, router);
  const base = { workspace, project, plan: PLANS.pro, dfs, req: { query: {} } };
  const ov = await getTool('traffic/overview').handler({ ...base, input: { domain: 'acmeroofing.example', location: 2840, date: '30d', competitors: [] } });
  assert.equal(ov.state, 'ok');
  assert.equal(ov.kpis[0].value, 1000);
  assert.match(ov.source.name, /bulk_traffic_estimation/);
  // BQ-02 / D-402: opening Market Overview reads the cache only; live discovery is bought on Run.
  const opened = await getTool('traffic/market-overview').handler({ ...base, input: { domain: 'acmeroofing.example', location: 2840, competitors: ['typed.com'] } });
  assert.match(opened.message, /Press Run/);
  assert.ok(opened.actions.some((x) => /run=1/.test(x.href)));
  const mk = await getTool('traffic/market-overview').handler({ ...base, input: { domain: 'acmeroofing.example', location: 2840, competitors: ['typed.com'], run: true } });
  assert.equal(mk.state, 'ok');
  const doms = mk.tables[0].rows.map((r) => r.domain);
  assert.ok(doms.includes('rival.com') && doms.includes('typed.com') && doms.includes('acmeroofing.example'));
  assert.equal(Math.round(mk.tables[0].rows.reduce((s, r) => s + r.share, 0)), 100);
  const tp = await getTool('traffic/top-pages').handler({ ...base, input: { domain: 'acmeroofing.example', location: 2840, date: '30d' } });
  assert.equal(tp.state, 'ok');
  assert.equal(tp.tables[0].rows[0].page, 'https://acmeroofing.example/');
  const sf = await getTool('traffic/subfolders-subdomains').handler({ ...base, input: { domain: 'acmeroofing.example', location: 2840 } });
  assert.equal(sf.state, 'ok');
  const services = sf.tables[1].rows.find((r) => r.folder === '/services/');
  assert.equal(services.pages, 2);
  assert.equal(services.etv, 400);
  const tw = await getTool('traffic/trending-websites').handler({ ...base, input: { domain: 'acmeroofing.example', location: 2840 } });
  assert.equal(tw.tables[0].rows[0].domain, 'rival.com');
  assert.ok(tw.tables[0].rows[1].momentum < 0);
  assert.match(tw.computed, /not traffic history/);
});

test('competitor monitoring stores a monthly snapshot on Refresh and computes deltas against last month', async () => {
  const { workspace, project } = await seed();
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "rival.com")', [project.id]);
  await q('INSERT INTO competitor_snapshots (project_id, domain, month, organic_etv, organic_count) VALUES (?, "rival.com", ?, 1500, 80)', [project.id, traffic.prevMonthKey()]);
  let calls = 0;
  const dfs = fakeDfs(workspace, (e, t) => { calls++; return router(e, t); });
  // BQ-02 / D-402: the first view of the month no longer buys the snapshot; it asks for Refresh.
  const opened = await getTool('traffic/competitor-monitoring').handler({ workspace, project, plan: PLANS.pro, dfs, input: { run: false }, req: { query: {} } });
  assert.equal(calls, 0, 'opening the page never spends');
  assert.match(opened.message, /Refresh this month/);
  const vm = await getTool('traffic/competitor-monitoring').handler({ workspace, project, plan: PLANS.pro, dfs, input: { run: true }, req: { query: {} } });
  assert.equal(vm.state, 'ok');
  assert.equal(calls, 1);
  const rival = vm.tables[0].rows.find((r) => r.domain === 'rival.com');
  assert.equal(rival.etv, 2000);
  assert.equal(rival.prevEtv, 1500);
  assert.equal(rival.delta, 500);
  assert.equal(rival.deltaPct, 33.3);
  const snaps = (await q('SELECT COUNT(*) AS n FROM competitor_snapshots WHERE month = ?', [traffic.monthKey()]))[0];
  assert.equal(Number(snaps.n), 2);
  // second view this month: no new call
  await getTool('traffic/competitor-monitoring').handler({ workspace, project, plan: PLANS.pro, dfs, input: { run: false }, req: { query: {} } });
  assert.equal(calls, 1);
});

test('GA4-only pages and Overlap are honest without the connector', async () => {
  const { workspace, project } = await seed();
  const ctx = { workspace, project, plan: PLANS.pro, dfs: { isConfigured: () => false }, input: { date: '30d' }, req: { query: {} } };
  for (const slug of ['channel-ai', 'channel-organic-search', 'regions', 'audience-demographics', 'audience-behavior', 'daily-trends', 'sources-destinations']) {
    const vm = await getTool(`traffic/${slug}`).handler(ctx);
    assert.equal(vm.state, 'needs', slug);
    assert.match(vm.actions[0].href, /connect\/google/, slug);
    assert.ok(!vm.kpis || vm.kpis.every((k) => typeof k.value !== 'number'), `${slug} must not carry numbers`);
  }
  const ov = await getTool('traffic/audience-overlap').handler(ctx);
  assert.equal(ov.state, 'empty');
  assert.match(ov.message, /clickstream/);
  const gs = await getTool('traffic/get-started').handler(ctx);
  assert.equal(gs.state, 'needs');
  assert.equal(gs.kpis[0].value, 'set');
  assert.equal(gs.actions[0].href, '/connect/google');
  delete process.env.GOOGLE_CLIENT_ID;
});

test('page groups match patterns and sum Labs estimates without Search Console', async () => {
  const { workspace, project } = await seed();
  // note: a literal "/*" in SQL text opens a comment for the placeholder parser, so patterns go in as parameters
  await q('INSERT INTO page_groups (project_id, name, patterns) VALUES (?, ?, ?)', [project.id, 'Services', '/services/*']);
  await q('INSERT INTO page_groups (project_id, name, patterns) VALUES (?, ?, ?)', [project.id, 'Blog', 're:^/blog/']);
  assert.equal(traffic.matchesPattern('/services/tpo', ['/services/*']), true);
  assert.equal(traffic.matchesPattern('/servicesx', ['/services/*']), false);
  assert.equal(traffic.matchesPattern('/blog/a', ['re:^/blog/']), true);
  const vm = await getTool('traffic/page-groups').handler({ workspace, project, plan: PLANS.pro, dfs: fakeDfs(workspace, router), input: { date: '30d' }, req: { query: {} } });
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.lane, 'labs');
  assert.equal(vm.tables[0].rows.find((r) => r.name === 'Services').etv, 400);
  assert.equal(vm.tables[0].rows.find((r) => r.name === 'Blog').pages, 1);
});

test('bulk analysis parses up to 100 domains and requires Run', async () => {
  const { workspace, project } = await seed();
  const dfs = fakeDfs(workspace, router);
  let vm = await getTool('traffic/bulk-analysis').handler({ workspace, project, plan: PLANS.pro, dfs, input: { location: 2840 }, req: { query: { domains: 'a.com\nhttps://www.B.com/x, not a domain, a.com' } } });
  assert.equal(vm.state, 'empty');
  assert.equal(vm.extra.count, 2);
  vm = await getTool('traffic/bulk-analysis').handler({ workspace, project, plan: PLANS.pro, dfs, input: { location: 2840 }, req: { query: { domains: 'a.com\nb.com', run: '1' } } });
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tables[0].rows.length, 2);
});

test('google oauth: auth url carries both read-only scopes and a signed state; ga4RunReport flattens rows', async () => {
  process.env.GOOGLE_CLIENT_ID = 'cid';
  const { workspace } = await seed();
  const url = new URL(google.authUrl({ workspaceId: workspace.id, userId: 1 }));
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('scope'), /analytics\.readonly/);
  assert.match(url.searchParams.get('scope'), /webmasters\.readonly/);
  assert.equal(google.readState(url.searchParams.get('state')).wid, workspace.id);
  assert.equal(google.readState(url.searchParams.get('state') + 'x'), null);
  await google.saveConnector(workspace.id, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000, propertyId: '123' });
  // Picks are per project (google_project_targets); with no project named, the workspace's first project is used.
  await google.selectTargets(workspace.id, { propertyId: '123' });
  const http = async (u, opts) => {
    assert.match(u, /properties\/123:runReport/);
    assert.equal(JSON.parse(opts.body).metrics[0].name, 'sessions');
    return { ok: true, json: async () => ({ dimensionHeaders: [{ name: 'date' }], metricHeaders: [{ name: 'sessions' }], rows: [{ dimensionValues: [{ value: '20260901' }], metricValues: [{ value: '42' }] }], rowCount: 1 }) };
  };
  const r = await google.ga4RunReport(workspace.id, { metrics: [{ name: 'sessions' }], dimensions: [{ name: 'date' }] }, { http });
  assert.deepEqual(r.rows, [{ date: '20260901', sessions: 42 }]);
  const st = await google.state(workspace.id);
  assert.equal(st.ga4, true);
  assert.equal(st.gsc, false);
});

test('ga4RunReport sends dateRanges with startDate/endDate only (GA4 400 "Unknown name days" regression)', async () => {
  const { workspace } = await seed();
  await google.saveConnector(workspace.id, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000, propertyId: '549924143' });
  await google.selectTargets(workspace.id, { propertyId: '549924143' });
  let sent = null;
  const http = async (u, opts) => { sent = JSON.parse(opts.body); return { ok: true, json: async () => ({ dimensionHeaders: [], metricHeaders: [{ name: 'sessions' }], rows: [], rowCount: 0 }) }; };
  const range = google.rangeFor('90d');
  assert.equal(range.days, 90, 'rangeFor keeps days for labels');
  await google.ga4RunReport(workspace.id, { dateRanges: [range], metrics: [{ name: 'sessions' }] }, { http });
  assert.deepEqual(sent.dateRanges, [{ startDate: '90daysAgo', endDate: 'yesterday' }]);
  assert.ok(!JSON.stringify(sent).includes('"days"'), 'no days field in the outgoing body');
});

test('Google picks are per project: each project reads its own GA4 property; migrations 037+045 map our two sites', async () => {
  const { workspace } = await seed();
  await q('DELETE FROM projects WHERE workspace_id = ?', [workspace.id]);
  const p1 = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Realty", "acmeproperty.example", 2840)', [workspace.id])).insertId;
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Roof", "acmeroofing.example", 2840)', [workspace.id])).insertId;
  // The live state before the fix: one workspace-level mixed pair, stored as plaintext JSON (pre-SaaS rows).
  await q('INSERT INTO connectors (workspace_id, kind, config, status) VALUES (?, "google", ?, "connected")', [workspace.id, JSON.stringify({ refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000, propertyId: '549956933', siteUrl: 'sc-domain:acmeproperty.example' })]);
  const fs = await import('node:fs');
  const runSql = async (file) => {
    const sql = fs.readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    for (const stmt of sql.split(/;\s*(?:\r?\n|$)/).map((x) => x.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean)) await q(stmt);
  };
  // 037 (main) writes the JSON targets map; 045 (SaaS merge) copies it into google_project_targets.
  await runSql('037_google_targets.sql');
  await runSql('045_google_targets_merge.sql');
  assert.deepEqual(await google.getConnector(workspace.id, p1).then((c) => [c.propertyId, c.siteUrl]), ['549924143', 'sc-domain:acmeproperty.example']);
  assert.deepEqual(await google.getConnector(workspace.id, p2).then((c) => [c.propertyId, c.siteUrl]), ['549956933', 'sc-domain:acmeroofing.example']);
  const seen = [];
  const http = async (u) => { seen.push(u); return { ok: true, json: async () => ({ dimensionHeaders: [], metricHeaders: [], rows: [], rowCount: 0 }) }; };
  await google.ga4RunReport(workspace.id, { dateRanges: [google.rangeFor('30d')] }, { http, projectId: p1 });
  await google.ga4RunReport(workspace.id, { dateRanges: [google.rangeFor('30d')] }, { http, projectId: p2 });
  assert.match(seen[0], /properties\/549924143:runReport/);
  assert.match(seen[1], /properties\/549956933:runReport/);
  // A third project with no pick gets none, never another project's property.
  const p3 = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Other", "other.com", 2840)', [workspace.id])).insertId;
  const st3 = await google.state(workspace.id, p3);
  assert.equal(st3.ga4, false);
  assert.equal((await google.state(workspace.id, p2)).gsc, true);
  // Saving a pick for one project leaves the other untouched.
  await google.selectTargets(workspace.id, { propertyId: '111', siteUrl: 'https://other.com/', projectId: p3 });
  assert.equal((await google.getConnector(workspace.id, p3)).propertyId, '111');
  assert.equal((await google.getConnector(workspace.id, p1)).propertyId, '549924143');
  assert.equal((await google.state(workspace.id, p2)).ga4, true);
});

test('a city-level project location is mapped to its country before any Labs call (DataForSEO 40501 regression)', async () => {
  const { workspace, project } = await seed();
  const seen = [];
  const dfs = fakeDfs(workspace, (endpoint, task) => { seen.push({ endpoint, loc: task.location_code }); return router(endpoint, task); });
  const cityProject = { ...project, location_code: 1017874 };
  const base = { workspace, project: cityProject, plan: PLANS.pro, dfs, req: { query: {} } };
  const input = { domain: 'acmeroofing.example', location: 1017874, date: '30d', competitors: [] };
  for (const key of ['traffic/overview', 'traffic/market-overview', 'traffic/top-pages', 'traffic/subfolders-subdomains', 'traffic/page-groups', 'traffic/competitor-monitoring']) {
    const vm = await getTool(key).handler({ ...base, input });
    assert.notEqual(vm.state, 'error', `${key}: ${vm.message}`);
  }
  assert.ok(seen.length > 0);
  for (const s of seen) assert.equal(s.loc, 2840, `${s.endpoint} got location ${s.loc}`);
});
