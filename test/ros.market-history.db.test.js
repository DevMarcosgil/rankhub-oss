import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const root = '/ros/grow/market';
let app, owner, other, second;
const project = async (t, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
  [t.workspaceId, name, name + '.example'])).insertId;
async function tenant(name) {
  const t = await createWorkspaceWithOwner({ workspaceName: name, email: name + '@example.com', password: 'only-a-test-12345' });
  const cookie = 'rh_session=' + signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { ...t, browser: createBrowser(app, { cookie }), cookie, project: await project(t, name) };
}
before(async () => {
  assert.ok(ok);
  app = await buildApp({ logger: false });
});
beforeEach(async () => {
  await resetTables();
  owner = await tenant('market-start');
  other = await tenant('market-other');
  second = await project(owner, 'market-second');
});
after(async () => { await app?.close(); await closePool(); });
const get = async (t, p = t.project) => (await t.browser.get(root + '?format=json&project=' + p)).json();
const save = (t, body) => t.browser.post(root, { project: t.project, ...body });
const history = () => import('../src/seo/market-history.js');
const schedule = () => import('../src/jobs/market-month.js');
const now = new Date();
const month = n => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1)).toISOString().slice(0, 7);
const domain = 'example.org';
const w = () => owner.workspaceId;
const p = () => owner.project;
const enable = { action: 'schedule', revision: 0 };
const insert = async (project, month, id, hits) => q(
  'INSERT INTO rank_runs(project_id,run_date,keyword_id,keyword,loc_name,top10) VALUES(?,?,?,?,?,?)',
  [project, month + '-05', id, 'Roof ' + id, 'Denver, CO', JSON.stringify(hits)]);
const hit = { domain, rank: 3, url: 'https://example.org/roof?key=secret' };

test('free owners can see a preview but no report or paid work starts by default', async () => {
  assert.match((await owner.browser.get('/ros/grow?project=' + p())).body, /\/ros\/grow\/market\?project=/);
  assert.equal((await get(owner)).enabled, false);
  const invalid = await save(owner, enable);
  assert.equal(invalid.statusCode, 400);
  assert.match(invalid.body, /role="alert"/);
  assert.equal((await (await schedule()).enqueueMarketReports()).length, 0);
  assert.equal((await owner.browser.get(root + '?project=' + other.project)).statusCode, 404);
  assert.equal((await save(owner, { ...enable, project: other.project })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: root, headers: { cookie: owner.cookie }, payload: { project: p(), ...enable } })).statusCode, 403);
  await q("UPDATE users SET role='admin' WHERE id=?", [other.userId]);
  assert.equal((await other.browser.get(root + '?project=' + other.project)).statusCode, 403);
  assert.equal((await save(other, enable)).statusCode, 403);
});

async function seedSearch() {
  await q('INSERT INTO competitor_watch(project_id,domain) VALUES (?,?), (?,?)', [p(), domain, p(), 'other.example.com']);
  await insert(p(), month(2), 100, [{ ...hit, domain: 'different.org', url: 'https://different.org' }]);
  await insert(p(), month(1), 100, [hit, { ...hit, rank: 5 }]);
  await insert(p(), month(1), 101, [{ ...hit, domain: 'different.org', url: 'https://different.org' }]);
  await insert(p(), month(1), 102, []);
  await insert(second, month(1), 103, [hit]);
  await q('INSERT INTO competitor_snapshots(project_id,domain,month,organic_count,organic_etv) VALUES (?,?,?,?,?), (?,?,?,?,?)',
    [p(), domain, month(1), 122, 130, p(), domain, month(2), 105, 100]);
}

test('coverage counts distinct measured searches and compares only matched cohorts with dated evidence', async () => {
  await seedSearch();
  const { readMarketStrength } = await history();
  const rows = await readMarketStrength(w(), p());
  assert.equal(rows.length, 2);
  const r = rows.find(d => d.domain === domain);
  assert.deepEqual([r.keywords, r.topTenKeywords, r.coveragePct, r.deltaPct, r.matched, r.rankingKeywords, r.etvChangePct], [2, 1, 50, 100, 1, 122, 30]);
  assert.deepEqual(r.locations, ['Denver, CO']);
  assert.equal(r.observations[0].position, 3);
  assert.equal(r.evidenceUrl, 'https://example.org/roof');
  assert.equal(r.observations[0].date, month(1) + '-05');
  assert.equal(rows.find(d => d.domain !== domain).etv, null);
  assert.deepEqual(await readMarketStrength(other.workspaceId, p()), []);
  const preview = await get(owner);
  assert.equal(preview.report.rows.length, 2);
  assert.equal(preview.saved.length, 0);
});

test('monthly worker deduplicates across ticks and persists a fixed report, owner can pause', async () => {
  await seedSearch();
  const { enqueueMarketReports } = await schedule();
  assert.equal((await save(owner, { ...enable, render: '1' })).statusCode, 409);
  assert.equal((await save(owner, enable)).statusCode, 303);
  assert.equal((await save(owner, enable)).statusCode, 409);
  const [a, b] = await Promise.all([enqueueMarketReports(), enqueueMarketReports()]);
  assert.equal(a.length, 1); assert.deepEqual(a, b);
  assert.equal((await get(owner)).pulse.status, 'queued');
  const grow = await owner.browser.get('/ros/grow?project=' + p());
  assert.match(grow.body, /Monthly report queued/);
  await (await import('../src/jobs.js')).tick({ limit: 3 });
  const result = await get(owner);
  assert.deepEqual(result.saved, [month(1)]);
  assert.equal(result.pulse.status, 'saved');
  assert.equal(result.pulse.latest, month(1));
  assert.match((await owner.browser.get('/ros/grow?project=' + p())).body, /Report saved for /);
  assert.equal(result.report.rows[0].coveragePct, 50);
  assert.deepEqual(await enqueueMarketReports(), []);
  await insert(p(), month(1), 104, [hit]);
  assert.equal((await get(owner)).report.rows[0].coveragePct, 50);
  assert.equal((await owner.browser.get(root + '?project=' + p() + '&month=' + month(2))).statusCode, 404);
  assert.equal((await save(owner, { action: 'pause', revision: 1 })).statusCode, 303);
  assert.equal((await get(owner)).enabled, false);
});

test('staged public rendering requires explicit consent, rejects blocked pages and does not repeat on retries', async () => {
  const { runMarketReport } = await schedule();
  const env = { MARKET_FIRECRAWL: '1', FIRECRAWL_API_KEY: 'fake-only' };
  const t = await tenant('render');
  const args = [t.workspaceId, t.project];
  for (let i = 0; i < 5; i++)await q('INSERT INTO competitor_watch(project_id,domain) VALUES (?,?)', [t.project, 'a' + i + '.example.org']);
  await q("INSERT INTO launch_dark_flags(workspace_id,project_id,flag_key,is_enabled,staging_verified) VALUES (?,?,'firecrawl_live',1,1)", args);
  const { saveMarketSchedule } = await history();
  const scope = { workspaceId: t.workspaceId, projectId: t.project, userId: t.userId };
  await assert.rejects(() => saveMarketSchedule(scope, { ...enable, render: '1' }, env), /confirm/i);
  await saveMarketSchedule(scope, { ...enable, render: '1', confirm: 'yes', domains: ['a0.example.org', 'a1.example.org', 'a2.example.org'] }, env);
  const calls = [];
  const request = async url => url.endsWith('/robots.txt') ? new Response(url.includes('a0.') ? 'User-agent: *\nDisallow: /' : '') :
    new Response('plain', { status: url.includes('a1.') ? 403 : 200 });
  const http = async (api, options) => {
    const { url } = JSON.parse(options.body); calls.push(url);
    return Response.json({ success: true, data: { html: '<title>Roof &amp; skylights</title><h1>Denver roofing</h1><script>evil()</script><script type="application/ld+json">{"@type":"RoofingContractor","url":"https://a2.example.org/","legalName":"Mountain Roofing LLC","founder":{"@type":"Person","name":"Private Sample"}}</script><a href="/services/roofing">Roofing</a>', metadata: { sourceURL: url } } });
  };
  const opts = { env, request, http };
  await runMarketReport(...args, month(1), opts);
  await runMarketReport(...args, month(1), opts);
  assert.deepEqual(calls, ['https://a2.example.org/']);
  const result = await get(t);
  assert.equal(result.report.rows[2].page.title, 'Roof & skylights');
  assert.doesNotMatch(JSON.stringify(result.report), /evil\(\)|fake-only/);
  const html = (await t.browser.get(root + '?project=' + t.project)).body;
  assert.match(html, /Denver roofing/);
  assert.match(html, /Website evidence/);
  assert.match(html, /Mountain Roofing LLC/);
  assert.doesNotMatch(html, /Private Sample/);
  const facts = await (await history()).readCompanySiteSignals(scope, 'a2.example.org');
  assert.deepEqual(facts, result.report.rows[2].siteSignals);
  assert.equal(calls.length, 1);
});

test('worker checks revocation, project ownership and entitlement at execution', async () => {
  const { runMarketReport } = await schedule();
  const options = { request() { assert.fail('network'); } };
  await seedSearch();
  assert.equal((await save(owner, enable)).statusCode, 303);
  assert.equal((await runMarketReport(other.workspaceId, p(), month(1), options)).status, 'disabled');
  assert.equal((await save(owner, { action: 'pause', revision: 1 })).statusCode, 303);
  assert.equal((await runMarketReport(w(), p(), month(1), options)).status, 'disabled');
  assert.equal((await get(owner)).saved.length, 0);
  assert.equal((await save(owner, { action: 'schedule', revision: 2 })).statusCode, 303);
  await q("UPDATE workspace_apps SET status='canceled' WHERE workspace_id=? AND app='seo'", [w()]);
  assert.equal((await runMarketReport(w(), p(), month(1), options)).status, 'disabled');
  assert.equal((await owner.browser.get(root + '?project=' + p())).statusCode, 403);
});

test('owners can select any three watched sites, changes compare source dates and monthly slots stay spent after a worker crash', async () => {
  const t = await tenant('selection');
  const { saveMarketSchedule } = await history();
  const { runMarketReport } = await schedule();
  const args = [t.workspaceId, t.project];
  const scope = { workspaceId: t.workspaceId, projectId: t.project, userId: t.userId };
  const env = { MARKET_FIRECRAWL: '1', FIRECRAWL_API_KEY: 'fixture' };
  const sites = ['first.org', 'fourth.org', 'second.org', 'third.org'];
  const form = { ...enable, render: '1', confirm: 'yes' };
  await q("INSERT INTO launch_dark_flags(workspace_id,project_id,flag_key,is_enabled,staging_verified) VALUES (?,?,'firecrawl_live',1,1)", args);
  for (const name of sites) await q('INSERT INTO competitor_watch(project_id,domain) VALUES (?,?)', [t.project, name]);
  for (const domains of [sites, ['outside.org'], ['first.org', 'first.org'], [], ['127.0.0.1']]) {
    await assert.rejects(() => saveMarketSchedule(scope, { ...form, domains }, env));
  }
  await saveMarketSchedule(scope, { ...form, domains: sites.slice(1) }, env);
  const previous = {
    month: month(2), rows: [{
      domain: 'third.org', page: {
        status: 'observed', title: 'Earlier', heading: 'Before', observedAt: month(1) + '-01',
        links: [{ url: 'https://third.org/before', label: 'Old page' }],
      }
    }]
  };
  await q('INSERT INTO market_reports(workspace_id,project_id,report_month,report_json) VALUES (?,?,?,?)', [...args, month(2), JSON.stringify(previous)]);
  await q('INSERT INTO market_render_slots(workspace_id,project_id,capture_month,slot,domain) VALUES (?,?,?,?,?)', [...args, month(0), 0, 'fourth.org']);
  const calls = [];
  const opts = {
    env,
    request: async url => new Response(url.endsWith('/robots.txt') ? '' : '<title>Public</title>'),
    http: async (api, options) => {
      const { url } = JSON.parse(options.body); calls.push(url);
      return Response.json({
        success: true, data: {
          html: '<title>Latest</title><h1>After</h1><a href="/new?auth=secret">Service</a><a href="https://outside.org">News</a>',
          metadata: { sourceURL: url.includes('second.org') ? 'https://outside.org/' : url },
        }
      });
    }
  };
  await runMarketReport(...args, month(1), opts);
  assert.deepEqual(calls, ['https://second.org/', 'https://third.org/']);
  const { report } = await get(t);
  const site = name => report.rows.find(row => row.domain === name);
  assert.ok(!site('first.org').page);
  assert.equal(site('fourth.org').page.status, 'reserved');
  assert.equal(site('second.org').page.status, 'unavailable');
  const d = site('third.org').changes;
  assert.equal(d.previousTitle, 'Earlier');
  assert.equal(d.previousHeading, 'Before');
  assert.deepEqual(d.added, [{ url: 'https://third.org/new', label: 'Service' }]);
  assert.deepEqual(d.missing, previous.rows[0].page.links);
  const csv = await t.browser.get(root + '?project=' + t.project + '&format=csv');
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /third\.org/);
  assert.doesNotMatch(csv.body, /secret|fixture|auth=/);
});

test('schedule stops accepting work with ROS disabled and public captures recheck authorization', async () => {
  const { enqueueMarketReports } = await schedule();
  const { captureHomepage } = await import('../src/seo/market-render.js');
  const { marketDomain, evidenceLink } = await import('../src/seo/market-evidence.js');
  assert.equal(evidenceLink('javascript:alert(1)', 'site.org'), null);
  assert.equal(evidenceLink('https://site.org.attacker.net/', 'site.org'), null);
  for (const host of ['localhost', '127.0.0.1', 'user@site.org', 'host.internal', '[::1]', 'a.org:8443', 'foo.site.org/path']) {
    assert.equal(marketDomain(host), '');
  }
  let external = 0;
  const args = {
    request: async () => new Response('<title>Public</title>'), authorized: async () => false,
    env: { FIRECRAWL_API_KEY: 'fake' }, http: async () => { external++; }
  };
  assert.equal((await captureHomepage('example.org', args)).status, 'disabled');
  assert.equal(external, 0);
  const before = config.rosFullSuite.enabled;
  try {
    config.rosFullSuite.enabled = false;
    assert.deepEqual(await enqueueMarketReports(), []);
  } finally { config.rosFullSuite.enabled = before; }
});
