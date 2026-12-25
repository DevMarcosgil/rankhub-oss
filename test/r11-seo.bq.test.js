// r11 Track E: BQ-07 (Organic Traffic Insights on the project's Google connection), BQ-10 (broken backlinks reclaim
// list), BQ-34 (alerts: new crawl errors, new/lost backlinks, new ranking keywords), BQ-35 (internal links per page +
// anchor table, anchors stored by the crawler) and BQ-09 (internal link opportunities). Google is faked at
// globalThis.fetch, DataForSEO through the adapter's http seam; no network, $0.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
process.env.GOOGLE_CLIENT_ID = 'cid.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'csecret';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const google = await import('../src/integrations/google.js');
const { reclaimRows, suggestRedirect } = await import('../src/backlinks/reclaim.js');
const il = await import('../src/engines/internal-links.js');
const { startCrawl, crawlStep, loadCrawl } = await import('../src/engines/crawler.js');
const { finishCrawl } = await import('../src/jobs/site_audit.js');
const { findTool } = await import('../src/ia.js');

const realFetch = globalThis.fetch;
let app; let site;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  site = http.createServer((req, res) => {
    const page = (title, h1, body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><html lang="en"><head><title>${title}</title><meta name="description" content="${title} in Richmond"></head><body><h1>${h1}</h1>${body}</body></html>`); };
    if (req.url === '/') return page('Acme Roofing', 'Roofers in Richmond', '<a href="/roof-repair">Roof repair</a> <a href="/services">click here</a> <a href="/blog/roof-leak"><img src="/i.png" alt="Our blog"></a>');
    if (req.url === '/roof-repair') return page('Roof repair Richmond KY', 'Roof repair', '<a href="/">Home</a>');
    if (req.url === '/services') return page('Metal roof replacement services', 'Services', '<a href="/">Home</a> <a href="/blog/roof-leak">read more</a>');
    if (req.url === '/blog/roof-leak') return page('Fix a roof leak fast', 'Roof repair or leak help', '<p>Need roof repair richmond ky? We help.</p><a href="/services">Services</a>');
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); await new Promise((r) => site.close(r)); });
beforeEach(async () => { globalThis.fetch = realFetch; await resetTables(); });

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r11bq@example.com', password: 'longenough123', name: 'S', workspace: 'BQ Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await q('UPDATE users SET ui_mode = "advanced"');
  for (const [domain, name] of [['first.example', 'First'], ['acmeroofing.example', 'CRR']]) await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain, name, location_code: '1017874' } });
  const projects = await q('SELECT * FROM projects ORDER BY id');
  const workspace = await one('SELECT * FROM workspaces LIMIT 1');
  return { b: createBrowser(app, { cookie }), projects, workspace };
}

test('BQ-07: Organic Traffic Insights uses project 2\'s Google connection; no "Needs the Google connector" text', async () => {
  const { b, projects, workspace } = await owner();
  const crr = projects[1];
  await google.saveConnector(workspace.id, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000 });
  await google.selectTargets(workspace.id, { propertyId: '777', siteUrl: 'sc-domain:acmeroofing.example', projectId: crr.id });
  globalThis.fetch = async (u, opts = {}) => {
    const url = String(u);
    const reply = (json) => ({ ok: true, status: 200, json: async () => json });
    if (url.includes(':runReport')) return reply({ dimensionHeaders: [{ name: 'landingPage' }], metricHeaders: [{ name: 'sessions' }, { name: 'engagedSessions' }, { name: 'keyEvents' }], rows: [{ dimensionValues: [{ value: '/' }], metricValues: [{ value: '120' }, { value: '60' }, { value: '2' }] }] });
    if (url.includes('searchAnalytics/query')) return reply({ rows: [{ keys: ['https://acmeroofing.example/'], clicks: 40, impressions: 900, ctr: 0.044, position: 7.1 }] });
    return realFetch(u, opts);
  };
  const res = await b.get(`/seo/traffic-insights?project=${crr.id}`);
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(res.body, /Needs the Google connector/);
  assert.doesNotMatch(res.body, /Needs a connection/);
  const vm = (await b.get(`/seo/traffic-insights?project=${crr.id}&format=json`)).json();
  assert.equal(vm.state, 'ok', vm.message);
  assert.equal(vm.kpis[0].value, 40);
  assert.equal(vm.extra.connection.projectId, crr.id);
  const first = (await b.get(`/seo/traffic-insights?project=${projects[0].id}&format=json`)).json();
  assert.equal(first.state, 'needs', 'project 1 has nothing picked');
  assert.match(first.message, /no Search Console site or GA4 property is picked for first\.example/);
  assert.doesNotMatch(findTool('seo', 'traffic-insights').tool.blurb, /Needs the Google connector/);
});

test('BQ-10: reclaim list: backlinks to our dead URLs with a 301 suggestion from the crawl', async () => {
  assert.deepEqual(suggestRedirect('/old-roof-repair-page', ['/', '/roof-repair', '/services']).path, '/roof-repair');
  assert.equal(suggestRedirect('/zzz', ['/roof-repair']).path, '/');
  const items = [
    { url_to: 'https://acmeroofing.example/old-roof-repair-page', url_to_status_code: 404, is_broken: true, domain_from: 'news.example', url_from: 'https://news.example/a', anchor: 'roof repair' },
    { url_to: 'https://www.acmeroofing.example/old-roof-repair-page/', is_broken: true, domain_from: 'blog.example', url_from: 'https://blog.example/b' },
    { url_to: 'https://acmeroofing.example/gone', domain_from: 'dir.example', url_from: 'https://dir.example/c' },
    { url_to: 'https://acmeroofing.example/', is_broken: false, domain_from: 'ok.example' },
    { url_to: 'https://elsewhere.com/x', is_broken: true, domain_from: 'x.example' },
  ];
  const rows = reclaimRows('acmeroofing.example', items, { dead: new Map([['/gone', 410]]), live: ['/', '/roof-repair', '/services'] });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].path, '/old-roof-repair-page');
  assert.equal(rows[0].domains, 2);
  assert.equal(rows[0].suggestion, '/roof-repair');
  assert.equal(rows[0].rule, 'Redirect 301 /old-roof-repair-page /roof-repair');
  assert.equal(rows[1].status, 410, 'our own crawl saw it fail');

  // through Backlink Analytics: the reclaim table reads lists already fetched, and offers the one paid list as a POST
  const httpCalls = [];
  const fakeHttp = async (endpoint, tasks) => {
    httpCalls.push(endpoint);
    const result = endpoint === 'backlinks/summary/live' ? [{ target: 'acmeroofing.example', rank: 120, backlinks: 30, referring_domains: 6, broken_backlinks: 2 }]
      : endpoint === 'backlinks/backlinks/live' ? [{ total_count: 2, items: items.slice(0, 2) }] : [{ items: [] }];
    return { status_code: 20000, status_message: 'Ok.', cost: 0.01, tasks: [{ status_code: 20000, status_message: 'Ok.', cost: 0.01, data: tasks[0], result }] };
  };
  const dfs = { call: (e, t, o = {}) => call(e, t, { workspaceId: 1, plan: PLANS.internal, http: fakeHttp, ...o }), items: (r) => r?.result?.[0]?.items || [] };
  const project = { id: 99, domain: 'acmeroofing.example', name: 'CRR' };
  const vm = await getTool('seo/backlinks').handler({ req: { auth: { kind: 'session', user: { ui_mode: 'advanced', role: 'owner' } }, query: {} }, user: { id: 1 }, workspace: { id: 1, plan: 'internal' }, plan: PLANS.internal, project, projects: [project], dfs, log: console, input: { domain: 'acmeroofing.example', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', range: '6m', run: true, tab: 'overview' } });
  const t = vm.tables.find((x) => /Broken backlinks to reclaim/.test(x.title));
  assert.ok(t, 'reclaim table on the overview');
  assert.equal(t.rows[0].suggestion, '/', 'no crawl for this project: the home page');
  assert.equal(t.rows[0].domains, 2);
  const action = vm.actions.find((a) => /Fetch the broken backlinks list/.test(a.label));
  assert.ok(action && action.method === 'post' && /broken=1&run=1/.test(action.href));
  assert.ok(!httpCalls.some((e, i) => e === 'backlinks/backlinks/live' && httpCalls.filter((x) => x === e).length > 1), 'the broken list was not bought by the overview run');
});

test('BQ-34: alerts list new crawl errors, new and lost backlinks and new ranking keywords from stored data', async () => {
  const { b, projects, workspace } = await owner();
  const crr = projects[1];
  const c1 = (await q('INSERT INTO crawls (project_id, workspace_id, state, finished_at) VALUES (?, ?, "done", NOW() - INTERVAL 7 DAY)', [crr.id, workspace.id])).insertId;
  const c2 = (await q('INSERT INTO crawls (project_id, workspace_id, state, finished_at) VALUES (?, ?, "done", NOW())', [crr.id, workspace.id])).insertId;
  await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url) VALUES (?, "http_4xx", "error", "https://acmeroofing.example/old"), (?, "http_4xx", "error", "https://acmeroofing.example/old"), (?, "http_5xx", "error", "https://acmeroofing.example/api"), (?, "missing_alt", "warning", "https://acmeroofing.example/")', [c1, c2, c2, c2]);
  const ins = (url, dom, status, first, checked) => q('INSERT INTO backlinks (workspace_id, target, source_url, url_hash, source_domain, status, origin, first_seen, last_checked) VALUES (?, "acmeroofing.example", ?, SHA2(?, 256), ?, ?, "test", ?, ?)', [workspace.id, url, url, dom, status, first, checked]);
  await ins('https://news.example/story', 'news.example', 'live', new Date(Date.now() - 3 * 86400000), new Date());
  await ins('https://old.example/page', 'old.example', 'live', new Date(Date.now() - 200 * 86400000), new Date());
  await ins('https://gone.example/page', 'gone.example', 'lost', new Date(Date.now() - 300 * 86400000), new Date(Date.now() - 2 * 86400000));
  const kw = async (k) => (await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, ?, 1017874, "desktop")', [crr.id, k])).insertId;
  const k1 = await kw('roof repair richmond ky'); const k2 = await kw('metal roof richmond'); const k3 = await kw('roofer richmond');
  const run = (kid, k, d, pos) => q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position) VALUES (?, DATE_SUB(CURDATE(), INTERVAL ? DAY), ?, ?, 1017874, "desktop", ?)', [crr.id, d, kid, k, pos]);
  await run(k1, 'roof repair richmond ky', 1, null); await run(k1, 'roof repair richmond ky', 0, 14);
  await run(k2, 'metal roof richmond', 1, 15); await run(k2, 'metal roof richmond', 0, 8);
  await run(k3, 'roofer richmond', 1, 5); await run(k3, 'roofer richmond', 0, 4);
  const vm = (await b.get(`/pr/alerts?project=${crr.id}&format=json`)).json();
  const tab = (re) => vm.tables.find((t) => re.test(t.title));
  assert.deepEqual(tab(/New crawl errors/).rows.map((r) => r.url), ['https://acmeroofing.example/api'], 'only the error the previous crawl did not have');
  assert.deepEqual(tab(/New backlinks/).rows.map((r) => r.domain), ['news.example']);
  assert.deepEqual(tab(/Lost backlinks/).rows.map((r) => r.domain), ['gone.example']);
  assert.deepEqual(tab(/New ranking keywords/).rows.map((r) => r.keyword).sort(), ['metal roof richmond', 'roof repair richmond ky']);
  assert.equal(vm.kpis.find((k) => k.label === 'New crawl errors').value, 1);
  const html = await b.get(`/pr/alerts?project=${crr.id}`);
  assert.match(html.body, /New ranking keywords \(2\)/);
});

test('BQ-35 + BQ-09: the crawler stores anchors; Site Audit shows links per page, an anchor table and link opportunities', async () => {
  const { b, workspace } = await owner();
  const base = `http://127.0.0.1:${site.address().port}`;
  const pr = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Local", "127.0.0.1", 1017874)', [workspace.id])).insertId;
  const crawlId = await startCrawl({ fetchImpl: realFetch, projectId: pr, workspaceId: workspace.id, domain: '127.0.0.1', startUrl: `${base}/`, pageLimit: 20 });
  let step; let n = 0;
  do { step = await crawlStep(crawlId, { fetchImpl: realFetch, deadline: Date.now() + 20000 }); n++; } while (!step.done && n < 10);
  assert.ok(step.done);
  await finishCrawl(crawlId);
  const data = await loadCrawl(crawlId);
  const anchors = data.links.filter((l) => Number(l.internal)).map((l) => l.anchor);
  assert.ok(anchors.includes('Roof repair') && anchors.includes('click here') && anchors.includes('read more'), JSON.stringify(anchors));
  const per = il.linksPerPage(data.pages, data.links);
  assert.equal(per.find((r) => r.url.endsWith('/roof-repair')).incoming, 1);
  const table = il.anchorTable(data.links);
  assert.equal(table.rows.find((r) => r.anchor === 'click here').flag, 'generic');

  const kid = (await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair", 1017874, "desktop")', [pr])).insertId;
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url) VALUES (?, CURDATE(), ?, "roof repair", 1017874, "desktop", 6, ?)', [pr, kid, `${base}/roof-repair`]);
  const res = await b.get(`/seo/site-audit?project=${pr}&tab=links&format=json`);
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  const vm = res.json();
  assert.ok(vm.tabs?.some((t) => t.key === "links"), JSON.stringify({ state: vm.state, message: vm.message, tabs: vm.tabs, keys: Object.keys(vm) }).slice(0, 600));
  const perT = vm.tables.find((t) => /Internal links per page/.test(t.title));
  const anchT = vm.tables.find((t) => /Anchor text/.test(t.title));
  const oppT = vm.tables.find((t) => /Internal link opportunities/.test(t.title));
  assert.ok(perT.rows.length >= 4);
  assert.ok(anchT.rows.some((r) => r.anchor === 'read more' && r.flag === 'generic'));
  assert.ok(anchT.rows.some((r) => r.anchor === '[img] Our blog'), 'an image link keeps its alt text as the anchor');
  // /blog/roof-leak and /roof-repair mention "roof repair"... only pages that do not already link to the ranking page qualify
  assert.ok(oppT.rows.some((r) => r.from.endsWith('/blog/roof-leak') && r.mentionedIn === 'H1'), JSON.stringify(oppT.rows));
  assert.ok(oppT.rows.every((r) => r.to.endsWith('/roof-repair') && !r.from.endsWith('/roof-repair')));
  assert.ok(!oppT.rows.some((r) => r.from === `${base}/`), 'the home page already links to /roof-repair');
  assert.equal(vm.source.cost, 0);
});
