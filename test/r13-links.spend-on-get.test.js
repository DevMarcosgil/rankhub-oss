// r13 track 2 acceptance: no page this track added or changed spends DataForSEO money, calls out (Bing included), writes
// or queues work on a GET, whatever the query string says (run=1, confirm=1, import / save / watch action fields).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';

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

const bing = await import('../src/backlinks/bing-wmt.js');

async function counts() {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND (table_name LIKE 'spend%' OR table_name IN ('usage_ledger', 'jobs', 'api_cache', 'backlink_imports', 'backlink_import_batches', 'crawl_saved_filters', 'crawl_blocked', 'crawl_resources', 'competitor_watch', 'link_rows', 'backlink_snapshots', 'link_alerts', 'disavow_lists', 'crawls', 'crawl_pages'))")).map((r) => r.t || r.TABLE_NAME);
  const out = {};
  for (const t of tables) out[t] = Number((await one(`SELECT COUNT(*) AS n FROM \`${t}\``)).n);
  return out;
}

test('GET never spends, calls out, writes or queues on any page this track touched', async (ctx) => {
  process.env.BING_WEBMASTER_API_KEY = 'spend-test-key';
  const bingCalls = [];
  bing.bingDeps.http = async (u) => { bingCalls.push(u); throw new Error('Bing on GET'); };
  try {
    const { b, p } = await tenant('spend13@example.com');
    await crawlFixture(p.id, p.workspace_id);
    const crr = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 1017874)', [p.workspace_id])).insertId;
    await b.post(`/seo/backlink-audit?project=${crr}&domain=acmeroofing.example`, { action: 'gsc_import', gsc_text: 'Linking page\nhttps://a.org/x\n' });
    globalThis.fetch = async (u) => { const url = String(u?.url || u); outside.push(url); throw new Error(`call on GET: ${url}`); };
    // safeFetch validates DNS before opening a socket and does not use global fetch.
    ctx.mock.method(dns, 'lookup', async host => { outside.push(host); throw new Error('DNS lookup on GET'); });
    const before = await counts();
    const R = 'run=1&confirm=1';
    const D = `project=${crr}&domain=acmeroofing.example&${R}`;
    const A = `project=${p.id}&${R}`;
    const pages = [
      `/seo/backlinks?${D}`,
      `/seo/backlinks?${D}&tab=backlinks`,
      `/seo/backlinks?${D}&tab=backlinks&src=gsc`,
      `/seo/backlinks?${D}&tab=tld`,
      `/seo/backlinks?${D}&tab=geo`,
      `/seo/backlinks?${D}&tab=calendar`,
      `/seo/backlinks?${D}&tab=backlinks&action=gsc_import&gsc_text=${encodeURIComponent('Linking page\nhttps://b.org/x\n')}`,
      `/seo/referring-domains?${D}`,
      `/seo/referring-domains?${D}&tab=ips`,
      `/seo/referring-domains?${D}&tab=subnets`,
      `/seo/backlink-audit?${D}`,
      `/seo/backlink-audit?${D}&src=gsc`,
      `/seo/backlink-audit?${D}&action=gsc_import&gsc_text=${encodeURIComponent('Linking page\nhttps://c.org/x\n')}`,
      `/seo/backlink-audit?${D}&action=bing_import`,
      `/seo/backlink-audit?${D}&action=gsc_clear`,
      `/seo/site-audit?${A}&tab=explorer&ff=status&fo=gte&fv=400`,
      `/seo/site-audit?${A}&tab=explorer&action=save_filter&filter_name=x&ff=status&fo=gte&fv=400`,
      `/seo/site-audit?${A}&tab=linkx&action=delete_filter&sf_id=1`,
      `/seo/site-audit?${A}&action=check-readiness`,
      `/seo/site-audit?${A}&action=set-drift-baseline`,
      `/seo/site-audit?${A}&tab=structure`,
      `/seo/site-audit?${A}&tab=crawllog`,
      `/seo/site-audit?${A}&tab=external`,
      `/seo/site-audit?${A}&tab=css`,
      `/seo/site-audit?${A}&tab=patches`,
      `/seo/site-audit?${A}&tab=patches&format=csv&table=1`,
      `/ai/competitor-research?project=${crr}&${R}&action=watch_add&watch=rival.com`,
    ];
    for (const url of pages) {
      const r = await b.get(url);
      assert.ok(r.statusCode < 500, `${url} -> ${r.statusCode} ${String(r.body).slice(0, 200)}`);
    }
    globalThis.fetch = realFetch;
    assert.deepEqual(outside, [], 'no paid or outside call on GET');
    assert.deepEqual(bingCalls, [], 'no Bing call on GET');
    const after = await counts();
    for (const [t, n] of Object.entries(after)) assert.equal(n, before[t], `${t} changed on GET (${before[t]} -> ${n})`);
  } finally { globalThis.fetch = realFetch; bing.bingDeps.http = null; delete process.env.BING_WEBMASTER_API_KEY; }
});

test('Site Audit live checks require an explicit owner action and stay on the project domain', async (ctx) => {
  const { b, p } = await tenant('readiness@example.com');
  await crawlFixture(p.id, p.workspace_id);
  const lookups = [];
  ctx.mock.method(dns, 'lookup', async host => { lookups.push(host); throw new Error('offline fixture'); });
  const url = `/seo/site-audit?project=${p.id}`;
  const page = await b.get(url);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /action=check-readiness(?:&amp;|&)run=1/);
  assert.match(page.body, /action=set-drift-baseline(?:&amp;|&)run=1/);
  assert.deepEqual(lookups, []);
  const check = await b.post(url + '&action=check-readiness&run=1', {});
  assert.equal(check.statusCode, 200);
  assert.deepEqual(lookups, ['crawl.example', 'crawl.example']);
  lookups.length = 0;
  await q("UPDATE users SET role = 'viewer' WHERE workspace_id = ?", [p.workspace_id]);
  const viewer = await b.get(url);
  assert.equal(viewer.statusCode, 200);
  assert.doesNotMatch(viewer.body, /action=(check-readiness|set-drift-baseline)/);
  for (const action of ['check-readiness', 'set-drift-baseline']) {
    const denied = await b.post(url + '&action=' + action + '&run=1', {});
    assert.equal(denied.statusCode, 403);
  }
  assert.deepEqual(lookups, []);
});
