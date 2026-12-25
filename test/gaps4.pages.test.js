import { browserRequest } from './helpers.js';
// Lane 4: every new page, view and form route renders through the app (EJS smoke + auth/scoping).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;
for (const k of ['YOUTUBE_API_KEY', 'GOOGLE_API_KEY', 'PSI_API_KEY']) delete process.env[k];

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { getTool, registerTool } = await import('../src/tools/registry.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'p4@example.com', password: 'longenough123', name: 'P4', workspace: 'P4 Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  return { cookie, project: await one('SELECT * FROM projects') };
}

test('lane 4 pages render and the form routes are authed and workspace-scoped', async () => {
  const saved = { dfsLogin: config.dataforseo.login, dfsPass: config.dataforseo.password, key: config.anthropicKey };
  config.dataforseo.login = ''; config.dataforseo.password = ''; config.anthropicKey = '';
  try {
    const { cookie, project } = await signup();
    const get = (url) => app.inject({ method: 'GET', url, headers: { cookie } });
    const post = (url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie }, payload });

    // unauthenticated form posts go to login
    let res = await browserRequest(app, { method: 'POST', url: '/x/social/youtube', payload: { project: String(project.id), channel: '@x' } });
    assert.equal(res.statusCode, 302);
    assert.match(res.headers.location, /^\/login/);

    // Social tracker: add a channel (stored only), page renders the needs card without a key
    res = await post('/x/social/youtube', { project: String(project.id), channel: 'https://www.youtube.com/@SampleRealtor', ours: '1' });
    assert.equal(res.statusCode, 302);
    assert.equal((await one('SELECT channel_ref, ours FROM youtube_channels')).channel_ref, '@SampleRealtor');
    res = await get(`/social/tracker?project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Track a YouTube channel/);
    assert.match(res.body, /YOUTUBE_API_KEY/);
    const ch = await one('SELECT id FROM youtube_channels');
    await post(`/x/social/youtube/${ch.id}/delete`, { project: String(project.id) });
    assert.equal(await one('SELECT id FROM youtube_channels'), null);

    // Social dashboard: recommendations table + queue-now route
    res = await get(`/social/dashboard?project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Weekly recommendations/);
    res = await post(`/x/social/recommendations?project=${project.id}`, {});
    assert.match(res.headers.location, /reco=1/);
    assert.ok(await one('SELECT id FROM jobs WHERE type = "social_reco" AND JSON_EXTRACT(payload, "$.once") = true'));

    // Competitor monitoring: sitemap button + queue-now route
    await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "rival.com")', [project.id]);
    res = await get(`/traffic/competitor-monitoring?project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Check competitor sitemaps now/);
    res = await post('/x/traffic/sitemaps', { project: String(project.id) });
    assert.match(res.headers.location, /sitemaps=\d+/);
    res = await get(res.headers.location);
    assert.match(res.body, /Sitemap check queued/);

    // Market overview without DataForSEO: stored market still described, no number invented
    res = await get(`/traffic/market-overview?project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Market summary and growth quadrant/);

    // Ads: money-keyword tab with no tracked keywords is an honest empty state
    res = await get(`/ads/advertising-research?project=${project.id}&tab=money`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /No tracked keywords on this project/);

    // Reports: compare select + snapshot route; my-reports renders the new columns
    await post('/x/reports/new', { project: String(project.id), name: 'R', widgets: ['reports/portfolio-audit', 'seo/position-tracking'] });
    const report = await one('SELECT * FROM reports');
    res = await get('/reports/my-reports');
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /set compare/);
    assert.match(res.body, /Share snapshot \(UTC\)/);
    res = await post(`/x/reports/${report.id}/snapshot`, {});
    assert.equal(res.statusCode, 302);
    res = await get('/reports/my-reports?snapshot=1');
    assert.match(res.body, /Share snapshot stored/);
    res = await get('/reports/create');
    assert.match(res.body, /value="reports\/ghl-pipeline"/);

    // traffic-insights view renders an insight paragraph and its provenance line
    const orig = getTool('traffic/overview');
    registerTool('traffic/overview', async () => ({ state: 'ok', view: 'traffic-insights', kpis: [{ label: 'Est. organic traffic / mo', value: 120 }], extra: { insights: { text: 'Estimated organic traffic is 120 visits a month.', model: 'fake-model' } } }), orig.meta);
    try {
      res = await get(`/traffic/overview?project=${project.id}&insights=1`);
      assert.equal(res.statusCode, 200);
      assert.match(res.body, /Traffic insights/);
      assert.match(res.body, /from the figures on this page only/);
      registerTool('traffic/overview', async () => ({ state: 'ok', view: 'traffic-insights', extra: { insights: { text: null, note: 'Needs ANTHROPIC_API_KEY; no insight is written without it.', needs: { what: 'Claude API key', envVar: 'ANTHROPIC_API_KEY' } } } }), orig.meta);
      res = await get(`/traffic/overview?project=${project.id}&insights=1`);
      assert.match(res.body, /ANTHROPIC_API_KEY/);
    } finally { registerTool('traffic/overview', orig.handler, orig.meta); }
  } finally {
    config.dataforseo.login = saved.dfsLogin; config.dataforseo.password = saved.dfsPass; config.anthropicKey = saved.key;
  }
});
