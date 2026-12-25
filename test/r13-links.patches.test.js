// r13 track 2, item 7 (Ahrefs #38): patches as drafts. Suggested 301s (crawl 404s + broken backlink targets from cached
// lists and first-party imports) as an nginx snippet and a WordPress Redirection CSV, plus a title/meta fixes CSV.
// Nothing is applied to a live site.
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
const { cacheKey } = await import('../src/data/dataforseo.js');

test('Patches: suggested 301s from crawl 404s + broken backlink targets, as an nginx snippet and a Redirection CSV; meta fixes CSV; nothing applied', async () => {
  const { b, p } = await tenant();
  await crawlFixture(p.id, p.workspace_id);
  // a cached DataForSEO backlinks list (read at $0) with a link to a dead roof page, and a Search Console import pointing at /old-page
  const task = { target: 'crawl.example', include_subdomains: true, exclude_internal_backlinks: true, backlinks_status_type: 'live', mode: 'one_per_domain', limit: 100, order_by: ['rank,desc'] };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, "backlinks/backlinks/live", ?, ?, 0.02, NOW(), 7)', [cacheKey('backlinks/backlinks/live', task), JSON.stringify(task), JSON.stringify({ tasks: [{ result: [{ items: [{ url_from: 'https://news.example/a', domain_from: 'news.example', url_to: 'https://crawl.example/roof-repair-old', is_broken: true, url_to_status_code: 404, anchor: 'roof repair' }] }] }] })]);
  await b.post(`/seo/backlink-audit?project=${p.id}&domain=crawl.example`, { action: 'gsc_import', gsc_text: 'Source URL,Target URL\nhttps://blog.example/x,https://crawl.example/old-page\n' });
  const vm = (await b.get(`/seo/site-audit?project=${p.id}&tab=patches&format=json`)).json();
  assert.equal(vm.state, 'ok', JSON.stringify(vm).slice(0, 300));
  const red = vm.tables[0].rows;
  const old = red.find((r) => r.from === '/old-page');
  assert.ok(old, JSON.stringify(red));
  assert.equal(old.domains, 1, 'the imported link to /old-page counts');
  assert.match(old.source, /broken backlink target \+ crawl/);
  const rr = red.find((r) => r.from === '/roof-repair-old');
  assert.equal(rr.to, '/services/roof-repair', 'word overlap picks the live roof repair page');
  assert.equal(rr.source, 'broken backlink target');
  const nginx = vm.tables[1].rows.map((r) => r.line);
  assert.ok(nginx.includes('location = /roof-repair-old { return 301 /services/roof-repair; }'));
  const wp = vm.tables[2].rows;
  assert.deepEqual(wp.find((r) => r.source === '/roof-repair-old'), { source: '/roof-repair-old', target: '/services/roof-repair', regex: 0, code: 301 });
  const meta = vm.tables[3].rows;
  assert.ok(meta.some((r) => r.url === 'https://crawl.example/private/ok' && r.field === 'title' && r.issue === 'too short'));
  assert.ok(!meta.some((r) => r.url === 'https://crawl.example/blog/post-1'), 'a page canonicalised elsewhere is not indexable, so not listed');
  assert.ok(meta.some((r) => r.url === 'https://crawl.example/services/roof-repair' && r.field === 'meta description' && r.issue === 'missing'));
  assert.ok(!meta.some((r) => r.url === 'https://crawl.example/services/gutters'), 'noindex pages are not in the fix list');
  assert.equal(vm.kpis.find((k) => k.label === 'Applied to the site').value, 'none');
  // CSV exports go through the formula guard
  const csvMeta = await b.get(`/seo/site-audit?project=${p.id}&tab=patches&format=csv&table=3`);
  assert.match(csvMeta.body, /'=SUM\(1\+1\) Roof repair/);
  const csvWp = await b.get(`/seo/site-audit?project=${p.id}&tab=patches&format=csv&table=2`);
  assert.match(csvWp.body, /^source,target,regex,code\r\n/);
  assert.match(csvWp.body, /\/roof-repair-old,\/services\/roof-repair,0,301/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n), 0);
  assert.deepEqual(outside, [], 'nothing fetched, nothing sent');
});

test('patch exports drop unsafe paths and self-redirects', () => {
  const rows = [{ from: '/a', to: '/b' }, { from: '/a;rm', to: '/b' }, { from: '/x', to: '/x' }, { from: '/q"', to: '/' }, { from: '/ok%20space', to: '/' }];
  assert.deepEqual(il.nginxLines(rows).map((r) => r.line), ['location = /a { return 301 /b; }', 'location = /ok%20space { return 301 /; }']);
  assert.equal(il.redirectionCsvRows(rows).length, 2);
  const meta = il.metaFixRows([
    { url: 'https://a.com/1', status: 200, title: 'Same title for both pages here ok', metaDescription: 'x'.repeat(200) },
    { url: 'https://a.com/2', status: 200, title: 'Same title for both pages here ok', metaDescription: '' },
    { url: 'https://a.com/3', status: 404, title: '' },
  ]);
  assert.deepEqual(meta.map((m) => [m.url, m.field, m.issue]), [['https://a.com/1', 'title', 'duplicate (2 pages)'], ['https://a.com/1', 'meta description', 'too long'], ['https://a.com/2', 'title', 'duplicate (2 pages)'], ['https://a.com/2', 'meta description', 'missing']]);
});
