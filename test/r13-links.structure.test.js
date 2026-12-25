// r13 track 2, item 4 (Ahrefs #34): Structure explorer folder tree over the stored crawl (pages, 2xx, issues, links in).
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

const il = await import('../src/engines/internal-links.js');

test('Structure explorer: folder tree with pages, 2xx pages, issues and internal links in per folder', async () => {
  const { b, p } = await tenant();
  const crawlId = await crawlFixture(p.id, p.workspace_id);
  const vm = (await b.get(`/seo/site-audit?project=${p.id}&tab=structure&format=json`)).json();
  assert.equal(vm.state, 'ok');
  const rows = vm.tables[0].rows;
  const by = Object.fromEntries(rows.map((r) => [r.folder, r]));
  const pages = Number((await one('SELECT COUNT(*) AS n FROM crawl_pages WHERE crawl_id = ?', [crawlId])).n);
  assert.equal(by['/'].pages, pages, 'the root folder totals the crawl');
  assert.equal(by['/services/'].pages, 2);
  assert.equal(by['/services/'].ok, 2);
  assert.equal(by['/services/'].level, 1);
  assert.ok(by['/services/'].linksIn >= 3, 'roof-repair is linked from home and the blog, gutters from home and roof-repair');
  assert.equal(by['/blog/'].pages, 1);
  assert.equal(by['/private/'].pages, 1, 'only the allowed page was crawled');
  const issues = Number((await one('SELECT COUNT(*) AS n FROM crawl_issues WHERE crawl_id = ? AND url LIKE "https://crawl.example/services/%"', [crawlId])).n);
  assert.equal(by['/services/'].issues, issues);
  assert.equal(by['/services/'].tree, '· /services/');
  assert.deepEqual(outside, []);
});

test('folderTree: three levels deep, a trailing-slash URL is its own folder', () => {
  const pages = ['https://a.com/', 'https://a.com/a/b/c/d/page', 'https://a.com/a/', 'https://a.com/a/x'].map((url) => ({ url, status: 200 }));
  const t = il.folderTree(pages, [], []);
  assert.deepEqual(t.map((r) => r.folder), ['/', '/a/', '/a/b/', '/a/b/c/']);
  assert.equal(t.find((r) => r.folder === '/a/').pages, 3);
  assert.equal(t.find((r) => r.folder === '/a/b/c/').pages, 1, 'deeper than 3 levels rolls up into level 3');
});
