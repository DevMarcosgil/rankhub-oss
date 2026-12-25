// r13 track 2, item 3 (Ahrefs #33): Site Audit Page explorer + Link explorer with a filter builder (field / operator /
// value, AND, saved filters, CSV) over the stored crawl. Whitelisted fields and operators only, applied in memory.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');

const realFetch = globalThis.fetch;
const outside = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { outside.push(url); throw new Error(`network call: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { outside.length = 0; await resetTables(); });

async function tenant(email = 'audit@example.com', domain = 'crawl.example') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'T', workspace: `${email} Co` } });
  const cookie = cookieFrom(res);
  const ws = await one('SELECT w.id FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [email]);
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [ws.id]);
  await q('UPDATE users SET ui_mode = "advanced" WHERE workspace_id = ?', [ws.id]);
  const pid = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Crawl", ?, 1017874)', [ws.id, domain])).insertId;
  return { b: createBrowser(app, { cookie }), p: { id: pid, workspace_id: ws.id } };
}
// ---- fake site for the crawler (no network): robots.txt with a Disallow, a sitemap, stylesheets, a redirect, a 404,
// a noindex page, a canonicalised page, nofollow + follow external links and a formula-looking title.
const SITE = 'https://crawl.example';
const page = (title, body, head = '') => `<!doctype html><html lang="en"><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
const words = (n, w = 'roof') => Array.from({ length: n }, (_, i) => `${w}${i % 7}`).join(' ');
const PAGES = {
  '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /private/\nAllow: /private/ok\nSitemap: https://crawl.example/sitemap.xml\n' },
  '/sitemap.xml': { type: 'application/xml', body: '<?xml version="1.0"?><urlset><url><loc>https://crawl.example/</loc></url><url><loc>https://crawl.example/services/roof-repair</loc></url><url><loc>https://crawl.example/private/secret</loc></url><url><loc>https://crawl.example/old-page</loc></url></urlset>' },
  '/': { body: page('Home | Crawl Example roofers in Richmond KY', `<p>${words(120)}</p><a href="/services/roof-repair">Roof repair</a> <a href="/services/gutters">Gutters</a> <a href="/blog/post-1">Blog</a> <a href="/private/secret">Secret</a> <a href="/private/ok">OK page</a> <a href="/moved">Moved</a> <a href="/old-page">Old page</a> <a href="https://partner.org/page" rel="nofollow sponsored">Partner</a> <a href="https://partner.org/page2">Partner two</a>`, '<meta name="description" content="Roof repair and replacement in Richmond and Lexington, Kentucky, from a local crew with twenty years on the job."><link rel="stylesheet" href="/static/site.css"><link rel="stylesheet" href="https://cdn.other.com/lib.css"><link rel="stylesheet" href="http://insecure.example/x.css">') },
  '/services/roof-repair': { body: page('=SUM(1+1) Roof repair', `<p>${words(300)}</p><a href="/">Home</a> <a href="/services/gutters">click here</a> <a href="https://partner.org/page">Partner</a>`, '<link rel="stylesheet" href="/static/site.css">') },
  '/services/gutters': { body: page('Gutters', `<p>${words(40)}</p><a href="/">Home</a>`, '<meta name="robots" content="noindex">') },
  '/blog/post-1': { body: page('Home | Crawl Example roofers in Richmond KY', `<p>${words(80)}</p><a href="/services/roof-repair">roof repair</a>`, '<link rel="canonical" href="https://crawl.example/blog/other">') },
  '/private/ok': { body: page('OK', '<p>ok</p>') },
  '/moved': { status: 301, location: '/services/gutters' },
};
function fakeFetch(seen = []) {
  return async (url) => {
    seen.push(url);
    const u = new URL(url);
    if (u.origin !== SITE) throw new Error(`fixture: outside fetch ${url}`);
    const p = PAGES[u.pathname];
    if (!p) return new Response('<html><head><title>Not found</title></head><body>gone</body></html>', { status: 404, headers: { 'content-type': 'text/html' } });
    if (p.status === 301) return new Response(null, { status: 301, headers: { location: p.location } });
    return new Response(p.body, { status: 200, headers: { 'content-type': p.type || 'text/html; charset=utf-8' } });
  };
}
async function crawlFixture(projectId, workspaceId, seen = []) {
  const { startCrawl, crawlStep } = await import('../src/engines/crawler.js');
  const { finishCrawl } = await import('../src/jobs/site_audit.js');
  const fetchImpl = fakeFetch(seen);
  const id = await startCrawl({ projectId, workspaceId, domain: 'crawl.example', pageLimit: 50, fetchImpl, tlsProbe: async (host) => ({ host, ok: true, authorized: true, daysLeft: 200, hsts: null }) });
  for (let i = 0; i < 6; i++) { const r = await crawlStep(id, { fetchImpl, deadline: Date.now() + 20000 }); if (r.done) break; }
  await finishCrawl(id);
  return id;
}
// ---- end fake site ----

const J = async (b, url) => (await b.get(`${url}&format=json`)).json();

test('Page explorer: every crawled URL, filters by status, indexable, words and inlinks (AND), CSV through the formula guard', async () => {
  const { b, p } = await tenant();
  await crawlFixture(p.id, p.workspace_id);
  const base = `/seo/site-audit?project=${p.id}&tab=explorer`;
  const all = await J(b, base);
  assert.equal(all.state, 'ok', JSON.stringify(all).slice(0, 300));
  assert.ok(all.moreTabs.some((t) => t.key === 'explorer') && all.moreTabs.some((t) => t.key === 'linkx'), 'explorers sit in their own row');
  assert.ok(!all.tabs.some((t) => t.key === 'explorer'), 'the main tab row is unchanged');
  const urls = all.tables[0].rows.map((r) => r.url);
  assert.ok(urls.includes('https://crawl.example/old-page') && urls.includes('https://crawl.example/services/gutters'));
  assert.ok(!urls.some((u) => u.includes('/private/secret')), 'robots-blocked URL was never fetched');
  assert.ok(all.extra.filterBuilder.fields.some((f) => f.key === 'indexable'));
  const errors = await J(b, `${base}&ff=status&fo=gte&fv=400`);
  assert.deepEqual(errors.tables[0].rows.map((r) => r.url), ['https://crawl.example/old-page']);
  const notIdx = (await J(b, `${base}&ff=indexable&fo=is&fv=no`)).tables[0].rows.map((r) => r.url);
  assert.ok(notIdx.includes('https://crawl.example/services/gutters'), 'noindex');
  assert.ok(notIdx.includes('https://crawl.example/blog/post-1'), 'canonicalised elsewhere');
  assert.ok(!notIdx.includes('https://crawl.example/'));
  const both = await J(b, `${base}&ff=words&fo=gt&fv=200&ff=inlinks&fo=gte&fv=1`);
  assert.deepEqual(both.tables[0].rows.map((r) => r.url), ['https://crawl.example/services/roof-repair']);
  assert.match(both.kpis[1].sub, /Word count > 200 AND Internal links in ≥ 1/);
  const csv = await b.get(`${base}&ff=title&fo=contains&fv=sum&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /'=SUM\(1\+1\) Roof repair/, 'formula guard on export');
  assert.deepEqual(outside, []);
});

test('Link explorer: anchor contains, nofollow, target status', async () => {
  const { b, p } = await tenant();
  await crawlFixture(p.id, p.workspace_id);
  const base = `/seo/site-audit?project=${p.id}&tab=linkx`;
  const click = await J(b, `${base}&ff=anchor&fo=contains&fv=CLICK`);
  assert.deepEqual(click.tables[0].rows.map((r) => [r.from, r.to]), [['https://crawl.example/services/roof-repair', 'https://crawl.example/services/gutters']]);
  const nf = await J(b, `${base}&ff=nofollow&fo=is&fv=yes`);
  assert.deepEqual(nf.tables[0].rows.map((r) => r.to), ['https://partner.org/page']);
  const broken = await J(b, `${base}&ff=target_status&fo=eq&fv=404&ff=internal&fo=is&fv=yes`);
  assert.deepEqual(broken.tables[0].rows.map((r) => r.to), ['https://crawl.example/old-page']);
});

test('the builder refuses unknown fields, wrong operators and non-numbers; no input reaches SQL', async () => {
  const { b, p } = await tenant();
  const crawlId = await crawlFixture(p.id, p.workspace_id);
  const base = `/seo/site-audit?project=${p.id}&tab=explorer`;
  const unknown = await J(b, `${base}&ff=password&fo=eq&fv=x`);
  assert.match(unknown.flash, /Filter refused: Unknown field "password"/);
  assert.equal(unknown.tables[0].rows.length, 0, 'nothing listed while a condition is refused');
  const op = await J(b, `${base}&ff=status&fo=contains&fv=4`);
  assert.match(op.flash, /Operator "contains" does not apply to HTTP status/);
  const inj = await J(b, `${base}&ff=status&fo=gte&fv=${encodeURIComponent('1; DROP TABLE crawls; --')}`);
  assert.match(inj.flash, /HTTP status needs a number/);
  const sqlField = await J(b, `${base}&ff=${encodeURIComponent('status) OR 1=1 --')}&fo=eq&fv=1`);
  assert.match(sqlField.flash, /Unknown field/);
  const proto = await J(b, `${base}&ff=__proto__&fo=eq&fv=1`);
  assert.match(proto.flash, /Unknown field/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crawls WHERE id = ?', [crawlId])).n), 1, 'crawls intact');
});

test('saved filters: POST saves and deletes per project; a GET never saves; another workspace cannot load them', async () => {
  const { b, p } = await tenant();
  await crawlFixture(p.id, p.workspace_id);
  const base = `/seo/site-audit?project=${p.id}&tab=explorer`;
  await b.get(`${base}&action=save_filter&filter_name=Sneaky&ff=status&fo=gte&fv=400`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crawl_saved_filters')).n), 0, 'GET never writes');
  const save = await b.post(base, { action: 'save_filter', filter_name: 'Errors', ff: ['status'], fo: ['gte'], fv: ['400'] });
  assert.match(save.body, /Filter &#34;Errors&#34; saved/);
  const row = await one('SELECT * FROM crawl_saved_filters');
  assert.equal(row.kind, 'pages');
  assert.equal(row.project_id, p.id);
  const badSave = await b.post(base, { action: 'save_filter', filter_name: 'Bad', ff: ['nope'], fo: ['eq'], fv: ['1'] });
  assert.match(badSave.body, /Not saved: Unknown field/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crawl_saved_filters')).n), 1, 'an invalid filter is not saved');
  const loaded = await J(b, `${base}&sf=${row.id}`);
  assert.deepEqual(loaded.tables[0].rows.map((r) => r.url), ['https://crawl.example/old-page']);
  assert.ok(loaded.extra.filterBuilder.saved.find((s) => s.name === 'Errors').active);
  // another workspace, same crawl shape, asks for A's saved filter id
  const other = await tenant('audit-b@example.com');
  await crawlFixture(other.p.id, other.p.workspace_id);
  const vmB = await J(other.b, `/seo/site-audit?project=${other.p.id}&tab=explorer&sf=${row.id}`);
  assert.equal(vmB.extra.filterBuilder.saved.length, 0);
  assert.ok(vmB.tables[0].rows.length > 1, "A's filter is not applied");
  await other.b.post(`/seo/site-audit?project=${other.p.id}&tab=explorer`, { action: 'delete_filter', sf_id: String(row.id) });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crawl_saved_filters')).n), 1, "B cannot delete A's filter");
  await b.post(base, { action: 'delete_filter', sf_id: String(row.id) });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crawl_saved_filters')).n), 0);
});
