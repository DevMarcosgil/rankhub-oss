// r13 track 2, item 5 (Ahrefs #36/#39): per-URL crawl log captured by the crawler (no extra fetch), robots decision,
// blocked URLs, nofollow, and the External pages + CSS resources tables.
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

const { parseRobots, parsePage } = await import('../src/engines/crawler.js');

test('the crawler records the robots decision, blocked URLs, nofollow and stylesheets with no extra fetch', async () => {
  const { p } = await tenant();
  const seen = [];
  const crawlId = await crawlFixture(p.id, p.workspace_id, seen);
  // every request is robots.txt, the sitemap or a crawled page: stylesheets and external links are never fetched
  assert.ok(!seen.some((u) => /\.css$|partner\.org|cdn\.other|insecure\.example/.test(u)), JSON.stringify(seen));
  assert.ok(!seen.some((u) => u.includes('/private/secret')), 'robots.txt is obeyed');
  const fetchedPages = Number((await one('SELECT COUNT(*) AS n FROM crawl_pages WHERE crawl_id = ?', [crawlId])).n);
  // Lane S1 (migration 249) adds two host probes at the start of every https crawl: the http:// home page and the other of www / bare host.
  const probes = seen.filter((u) => u === 'http://crawl.example/' || u === 'https://www.crawl.example/');
  assert.equal(probes.length, 2, 'the http and www probes');
  assert.equal(seen.length - probes.length, fetchedPages + 2 + 1, 'robots.txt + sitemap + one GET per page (+1 hop for the redirect)');
  const ok = await one('SELECT robots_rule FROM crawl_pages WHERE crawl_id = ? AND url = "https://crawl.example/private/ok"', [crawlId]);
  assert.equal(ok.robots_rule, 'Allow: /private/ok');
  const home = await one('SELECT robots_rule FROM crawl_pages WHERE crawl_id = ? AND url = "https://crawl.example/"', [crawlId]);
  assert.equal(home.robots_rule, 'no rule matched (allowed)');
  const blocked = await q('SELECT url, rule, found_on, via FROM crawl_blocked WHERE crawl_id = ? ORDER BY via', [crawlId]);
  assert.deepEqual(blocked.map((r) => [r.url, r.rule, r.via]), [['https://crawl.example/private/secret', 'Disallow: /private/', 'sitemap']], 'found in the sitemap first; the later link is the same URL (one row)');
  const nf = await q('SELECT to_url, nofollow FROM crawl_links WHERE crawl_id = ? AND internal = 0 ORDER BY to_url, from_url', [crawlId]);
  assert.deepEqual(nf.map((r) => [r.to_url, Number(r.nofollow)]), [['https://partner.org/page', 1], ['https://partner.org/page', 0], ['https://partner.org/page2', 0]]);
  const css = await q('SELECT resource_url, internal FROM crawl_resources WHERE crawl_id = ? ORDER BY resource_url, page_url', [crawlId]);
  assert.deepEqual(css.map((r) => [r.resource_url, Number(r.internal)]), [['http://insecure.example/x.css', 0], ['https://cdn.other.com/lib.css', 0], ['https://crawl.example/static/site.css', 1], ['https://crawl.example/static/site.css', 1]]);
});

test('Crawl log, External pages and CSS tabs read the stored crawl ($0)', async () => {
  const { b, p } = await tenant();
  await crawlFixture(p.id, p.workspace_id);
  const log = (await b.get(`/seo/site-audit?project=${p.id}&tab=crawllog&format=json`)).json();
  assert.equal(log.state, 'ok');
  const rows = log.tables[0].rows;
  const moved = rows.find((r) => r.url === 'https://crawl.example/moved');
  assert.equal(moved.redirects, '301 → https://crawl.example/services/gutters');
  assert.equal(moved.decision, 'fetched');
  assert.ok(moved.at && moved.bytes > 0);
  const secret = rows.find((r) => r.url === 'https://crawl.example/private/secret');
  assert.equal(secret.decision, 'not fetched: blocked by robots.txt');
  assert.equal(secret.robots, 'Disallow: /private/');
  assert.equal(secret.foundOn, 'sitemap.xml');
  assert.equal(log.kpis.find((k) => k.label === 'Blocked by robots.txt').value, 1);
  const ext = (await b.get(`/seo/site-audit?project=${p.id}&tab=external&format=json`)).json();
  assert.deepEqual(ext.tables[0].rows.map((r) => [r.url, r.pages, r.nofollow]), [['https://partner.org/page', 2, 1], ['https://partner.org/page2', 1, 0]]);
  const css = (await b.get(`/seo/site-audit?project=${p.id}&tab=css&format=json`)).json();
  const site = css.tables[0].rows.find((r) => r.url === 'https://crawl.example/static/site.css');
  assert.equal(site.pages, 2);
  assert.equal(site.where, 'own site');
  assert.equal(css.tables[0].rows.find((r) => r.url === 'http://insecure.example/x.css').flag, 'http on an https page (mixed content)');
  assert.equal(css.kpis[1].value, 1);
  assert.deepEqual(outside, []);
});

test('parseRobots.decide names the rule; parsePage lists stylesheets', () => {
  const r = parseRobots('User-agent: *\nDisallow: /a/\nAllow: /a/b\n');
  assert.deepEqual(r.decide('/a/x'), { allowed: false, rule: 'Disallow: /a/' });
  assert.deepEqual(r.decide('/a/b'), { allowed: true, rule: 'Allow: /a/b' });
  assert.deepEqual(r.decide('/z'), { allowed: true, rule: 'no rule matched (allowed)' });
  assert.equal(r.isAllowed('/a/x'), false);
  const pp = parsePage('<html><head><link rel="stylesheet" href="/s.css"><link rel="preload stylesheet" href="https://x.com/y.css"><link rel="icon" href="/f.ico"></head><body></body></html>', 'https://a.com/p');
  assert.deepEqual(pp.stylesheets, ['https://a.com/s.css', 'https://x.com/y.css']);
});
