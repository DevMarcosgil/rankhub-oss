// r10 money track through the HTTP pages, the store and the real job tick: BUG-004 (formula guard in the data export
// zip), BUG-006 (licence guard in the AI writers), BUG-007 (no internal spend on a client share link or its CSV),
// BUG-008 (Map Rank Run is a queued job with an idempotency key; a retry never pays twice), BUG-010 (Job page KPIs =
// Job Profit), BQ-02 (opening a page never buys a DataForSEO call). Every name and number is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { hashToken } from '../src/util/token-hash.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const field = await import('../src/field/store.js');
const { zipEntries } = await import('../src/util/zip.js');
const { getTool } = await import('../src/tools/registry.js');
const { DataForSeoError } = await import('../src/data/dataforseo.js');
const { mapRankRunDeps } = await import('../src/jobs/map_rank_run.js');
const content = await import('../src/tools/content.js');
const { descriptionFacts } = await import('../src/tools/quick-tools.js');
const { pitchFacts } = await import('../src/tools/pr.js');
const { loadFacts } = await import('../src/harvest/qa.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, { domain = 'acmeroofing.example', name = 'Acme Roofing' } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?,?,?,?,?)', [workspaceId, name, domain, 1017874, 'Richmond KY']);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const project = await one('SELECT * FROM projects WHERE id = ?', [projectId]);
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [workspaceId]);
  return { workspaceId, userId, projectId, project, workspace, scope: { workspaceId, projectId, userId }, b };
}

// A DataForSEO client that refuses to spend when the caller asked for the cache only (like the real one) and counts
// every call it would have paid for.
function strictDfs(items = []) {
  const paid = [];
  return {
    paid,
    call: async (endpoint, task, opts = {}) => {
      if (opts.cacheOnly) throw new DataForSeoError('Not fetched yet. Press Run to fetch it; opening a page never spends.', { code: 'needs_run', endpoint, estimate: 0.02 });
      paid.push(endpoint);
      return { result: [{ items, total_count: items.length }], cost: 0.002, cached: false, fetchedAt: new Date(), task, raw: {} };
    },
    items: (r) => r?.result?.[0]?.items || [],
    isConfigured: () => true,
  };
}
const ctxOf = (t, input = {}, query = {}, dfs = strictDfs()) => ({ req: { query, auth: { kind: 'session', user: { id: t.userId, role: 'owner', ui_mode: 'advanced' } } }, user: { id: t.userId, role: 'owner' }, workspace: t.workspace, plan: { key: 'internal' }, project: t.project, projects: [t.project], input: { domain: t.project.domain, keyword: '', url: '', competitors: [], location: t.project.location_code, device: 'desktop', date: '30d', prompt: '', tab: '', run: false, ...input }, dfs, log: { info() {}, error() {} } });

test('BUG-004: the data export zip neutralises formula cells in contacts.csv and log.csv', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: '=1+1 TEST', price: '1,000', status: 'Sold' });
  await field.addNote(a.scope, { job_id: job.id, said: '=1+2 TEST e2e formula probe' });
  const r = await a.b.get(`/x/field/export.zip?project=${a.projectId}`);
  assert.equal(r.statusCode, 200, r.body);
  const entries = zipEntries(r.rawPayload);
  const contacts = entries.find((e) => e.name === 'contacts.csv').data.toString();
  const log = entries.find((e) => e.name === 'log.csv').data.toString();
  assert.match(contacts, /'=1\+1 TEST/);
  assert.doesNotMatch(contacts, /(^|,)=1\+1 TEST/m, 'never a raw formula cell');
  assert.match(log, /'=1\+2 TEST e2e formula probe/);
  assert.doesNotMatch(log, /(^|,)=1\+2 TEST/m);
});

test('BUG-010: the Job page money KPIs show the same numbers as the Job Profit row', async () => {
  const a = await tenant('owner-b@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Wren Willow', price: '10,000', status: 'Sold' });
  await field.addAp(a.scope, { job_id: job.id, supplier: 'Fake Supply Co', amount: '1500' });
  await field.addAr(a.scope, { job_id: job.id, amount: '4000', paid: '4000' });
  const page = await a.b.get(`/field/job?format=json&project=${a.projectId}&job=${job.id}`);
  assert.equal(page.statusCode, 200, page.body);
  const kpi = Object.fromEntries(page.json().kpis.map((k) => [k.label, k.value]));
  const row = (await field.jobProfit(a.scope, {})).rows.find((r) => r.id === job.id);
  assert.equal(row.gross_profit_cents, 850000);
  assert.equal(kpi.Price, field.money(row.price_cents));
  assert.equal(kpi.Received, field.money(row.received_cents));
  assert.equal(kpi['Total cost'], field.money(row.total_cost_cents));
  assert.equal(kpi['Gross profit'], field.money(row.gross_profit_cents));
  assert.equal(kpi.Outstanding, field.money(row.outstanding_cents));
  assert.deepEqual([kpi.Received, kpi['Total cost'], kpi['Gross profit']], ['$4,000.00', '$1,500.00', '$8,500.00']);
  const rec = await field.readJob(a.scope, job.id);
  assert.deepEqual(rec.totals.money, field.jobMoney({ job_price_cents: 1000000, ap_cents: 150000, received_cents: 400000, billed_cents: 400000, status: 'Sold' }));
});

test('BUG-007: a client share link (HTML and CSV) shows no internal data spend', async () => {
  const a = await tenant('owner-c@example.com');
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached) VALUES (?, ?, 0.236, 0)', [a.workspaceId, 'serp/google/maps/live/advanced']);
  const token = 'r10moneysharetoken'.padEnd(48, 'x');
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token_hash, share_token_hint) VALUES (?, ?, ?, ?, ?, ?)', [a.workspaceId, a.projectId, 'Client monthly', JSON.stringify(['seo/dashboard']), hashToken(token), token.slice(-6)]);
  const html = await app.inject({ method: 'GET', url: `/reports/share/${token}` }); // no cookie: a client
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Client monthly/);
  assert.doesNotMatch(html.body, /Data spend/i);
  assert.doesNotMatch(html.body, /serp\/google\/maps\/live\/advanced/);
  assert.doesNotMatch(html.body, /Background jobs/);
  const csv = await app.inject({ method: 'GET', url: `/reports/share/${token}/csv` });
  assert.equal(csv.statusCode, 200);
  assert.doesNotMatch(csv.body, /Data spend|serp\/google\/maps|cost 0\.2/i);
  // the owner's own dashboard still shows it
  const own = await a.b.get(`/seo/dashboard?format=json&project=${a.projectId}`);
  assert.ok(own.json().tables.some((t) => /Data spend by endpoint/.test(t.title)));
});

test('BUG-008: Map Rank Run queues one job per request key; a retry or resubmit never pays twice; the page polls the job', async () => {
  const a = await tenant('owner-d@example.com');
  const items = [{ type: 'maps_search', rank_group: 2, title: 'Acme Roofing', domain: 'acmeroofing.example' }];
  const fake = strictDfs(items);
  mapRankRunDeps.client = () => fake;
  const run = (rk) => a.b.post('/local/map-rank', { project: String(a.projectId), keyword: 'roof repair', grid: '3', radius: '2', run: '1', action: 'run', rk });
  const first = await run('req-1');
  assert.equal(first.statusCode, 302, first.body);
  assert.match(first.headers.location, /mr_job=(\d+)/);
  const jobId = Number(first.headers.location.match(/mr_job=(\d+)/)[1]);
  assert.equal(fake.paid.length, 0, 'the Run request itself spends nothing (no proxy timeout)');
  // the 504-retry case: the same Run posted again while the first is still queued
  const retry = await run('req-1');
  assert.equal(Number(retry.headers.location.match(/mr_job=(\d+)/)[1]), jobId, 'same job');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "map_rank_run"')).n), 1);
  // the page polls the job while it waits
  const waiting = await a.b.get(first.headers.location);
  assert.equal(waiting.statusCode, 200);
  assert.match(waiting.body, /id="mr-pending"/);
  const poll = (await a.b.get(`${first.headers.location}&format=json`)).json();
  assert.equal(poll.extra.pending.state, 'queued');
  await tick({ budgetMs: 15000 });
  assert.equal(fake.paid.length, 9, 'one 3x3 grid = 9 paid calls');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM map_rank_runs')).n), 1);
  const done = (await a.b.get(`${first.headers.location}&format=json`)).json();
  assert.equal(done.extra.pending.state, 'done');
  assert.equal(done.extra.grid.cells.length, 9);
  assert.match(done.message, /Grid run #\d+ stored/);
  // the same Run after it finished (browser resubmit): still the same job, nothing new is paid or stored
  const again = await run('req-1');
  assert.equal(Number(again.headers.location.match(/mr_job=(\d+)/)[1]), jobId);
  await tick({ budgetMs: 15000 });
  assert.equal(fake.paid.length, 9);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM map_rank_runs')).n), 1);
  // a new Run (a fresh page render has a new rk) is a new grid
  await run('req-2');
  await tick({ budgetMs: 15000 });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM map_rank_runs')).n), 2);
  // a job that stored its run but crashed before completing: the worker retry reuses the stored run, pays nothing
  const j2 = await one('SELECT id FROM jobs WHERE type = "map_rank_run" ORDER BY id DESC LIMIT 1');
  await q('UPDATE jobs SET state = "queued", result = NULL, run_after = NOW() WHERE id = ?', [j2.id]);
  await tick({ budgetMs: 15000 });
  assert.equal(fake.paid.length, 18);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM map_rank_runs')).n), 2);
  // the page form carries a request key
  const page = await a.b.get(`/local/map-rank?project=${a.projectId}&keyword=roof%20repair&grid=3`);
  assert.match(page.body, /name="rk" value="[A-Za-z0-9_-]{8,}"/);
});

test('BQ-02: a plain open of every cost-on-load page spends nothing (GET is cache only), and the Traffic pages keep their content on a miss', async () => {
  const a = await tenant('owner-g@example.com');
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "rival.example")', [a.projectId]);
  const pages = ['/seo/domain-overview?domain=rival.example', '/seo/organic-rankings?domain=rival.example', '/seo/top-pages?domain=rival.example', '/seo/backlinks?domain=rival.example', '/seo/backlink-audit?domain=rival.example', '/seo/dashboard', '/traffic/market-overview', '/traffic/competitor-monitoring', '/traffic/market-overview?run=1&action=market'];
  for (const p of pages) {
    const r = await a.b.get(`${p}${p.includes('?') ? '&' : '?'}project=${a.projectId}&format=json`);
    assert.equal(r.statusCode, 200, `${p}: ${r.body.slice(0, 200)}`);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE cached = 0')).n), 0, 'no paid call was recorded');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM spend_reservations')).n), 0, 'no spend was even reserved');
  const cm = (await a.b.get(`/traffic/competitor-monitoring?project=${a.projectId}&format=json`)).json();
  assert.ok(cm.tables.some((t) => t.title === 'Watchlist'), 'the watchlist still shows when this month is not fetched');
  assert.match(cm.message, /Refresh this month/);
  const mo = (await a.b.get(`/traffic/market-overview?project=${a.projectId}&format=json`)).json();
  assert.ok(mo.actions.some((x) => /run=1/.test(x.href)), 'market overview offers Run instead of a bare error');
});

test('BQ-02: Market Overview and Competitor Monitoring never buy a call on open, whoever calls them (the dashboard already reads a cache-only client)', async () => {
  const a = await tenant('owner-e@example.com');
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "rival.example")', [a.projectId]);
  const dfs = strictDfs([{ target: 'acmeroofing.example', metrics: { organic: { etv: 10, count: 2 } } }]);
  const mo = await getTool('traffic/market-overview').handler(ctxOf(a, {}, {}, dfs));
  assert.equal(dfs.paid.length, 0, 'market overview: no paid call on open');
  assert.match(mo.message, /Press Run/);
  assert.ok(mo.actions.some((x) => /run=1/.test(x.href)), 'a Run action is offered');
  const cm = await getTool('traffic/competitor-monitoring').handler(ctxOf(a, {}, {}, dfs));
  assert.equal(dfs.paid.length, 0, 'competitor monitoring: no snapshot bought on the first view of the month');
  assert.match(cm.message, /Refresh this month/);
  const dash = await getTool('seo/dashboard').handler(ctxOf(a, {}, {}, dfs));
  assert.equal(dfs.paid.length, 0, 'dashboard: no paid call on open');
  assert.match(dash.kpis.find((k) => k.label === 'Organic keywords').sub, /not fetched yet/);
  // an explicit Run still buys exactly what it says
  await getTool('traffic/competitor-monitoring').handler(ctxOf(a, { run: true }, {}, dfs));
  assert.deepEqual(dfs.paid, ['dataforseo_labs/google/bulk_traffic_estimation/live']);
});

test('BUG-006: the CRR article prompt, GBP description facts and PR pitch facts carry no licence; MGR keeps its real estate licence', async () => {
  const a = await tenant('owner-f@example.com');
  const sent = [];
  const real = content.deps.claude;
  content.deps.claude = async (args) => { sent.push(args); return { text: '# Roof repair\n\nKentucky has roofers. Ours is 900100.', model: 'fake', usage: { input: 1, output: 1 }, truncated: false }; };
  try {
    const vm = await getTool('content/article-generator').handler({ workspace: a.workspace, project: a.project, input: { keyword: 'roof repair richmond', location: 1017874, run: true }, req: { query: {} } });
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0].system, /900100/, 'the writer is never given the real estate licence for the roofing site');
    assert.match(sent[0].system, /No roofing licence is on record/);
    const check = vm.tables.find((t) => /Claims check/.test(t.title));
    assert.ok(check.rows.some((r) => r.kind === 'licence not in register'), 'a licence in the draft is flagged');
  } finally { content.deps.claude = real; }
  assert.ok(!descriptionFacts(a.project, null).some((f) => /licen/i.test(f.fact)), 'GBP description facts: no licence for CRR');
  const facts = loadFacts();
  assert.ok(!pitchFacts({ profile: { name: 'Acme Roofing', industry: 'real estate' }, facts, project: a.project }).some((l) => /900100/.test(l)), 'PR pitch: no licence for CRR');
  const mgr = { domain: 'acmeproperty.example', name: 'Acme Property Group', location_code: 1017874 };
  assert.ok(descriptionFacts(mgr, null).some((f) => /KY real estate licence 900100/.test(f.value)), 'MGR keeps its licence, labelled');
});
