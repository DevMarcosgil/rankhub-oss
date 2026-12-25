// r13 track 2 acceptance: the pages this track touched work at 390px (no page-level sideways scroll, bottom tabs) and
// desktop is unchanged (rail, no phone tabs). Real headless Chrome render; skipped when Chrome is not installed.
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

import fs from 'node:fs';
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const hasChrome = fs.existsSync(DEFAULT_CHROME);

test('390px phone: no sideways scroll on Backlinks, Backlink Audit and every new Site Audit tab; desktop keeps the rail', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const email = 'phone13@example.com';
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'T', workspace: 'Phone Co' } });
  const cookie = cookieFrom(res);
  const session = /rh_session=([^;]+)/.exec(cookie)[1];
  const ws = (await one('SELECT workspace_id FROM users WHERE email = ?', [email])).workspace_id;
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  const site = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Crawl", "crawl.example", 1017874)', [ws])).insertId;
  const crr = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 1017874)', [ws])).insertId;
  await crawlFixture(site, ws);
  const b = createBrowser(app, { cookie });
  const longCsv = ['Linking page,Last crawled', ...Array.from({ length: 40 }, (_, i) => `https://a-very-long-linking-domain-name-for-phones-${i}.example.org/some/really/long/path/that/keeps/going/${i}/,2026-09-0${1 + (i % 9)}`)].join('\n');
  await b.post(`/seo/backlink-audit?project=${crr}&domain=acmeroofing.example`, { action: 'gsc_import', gsc_text: longCsv });
  await q('INSERT INTO crawl_saved_filters (workspace_id, project_id, kind, name, filters) VALUES (?, ?, "pages", "Errors", ?)', [ws, site, JSON.stringify([{ field: 'status', op: 'gte', value: 400 }])]);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const urls = [
    `/seo/backlinks?project=${crr}&domain=acmeroofing.example&tab=backlinks`,
    `/seo/backlinks?project=${crr}&domain=acmeroofing.example&tab=calendar`,
    `/seo/backlink-audit?project=${crr}&domain=acmeroofing.example`,
    `/seo/referring-domains?project=${crr}&domain=acmeroofing.example`,
    ...['explorer', 'linkx', 'structure', 'crawllog', 'external', 'css', 'patches'].map((t) => `/seo/site-audit?project=${site}&tab=${t}${t === 'explorer' ? '&ff=status&fo=gte&fv=200' : ''}`),
  ];
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: session, rh_project: crr });
    for (const url of urls) {
      const m = await phone.open(base + url);
      assert.equal(m.overflow, false, `${url}: page scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      assert.ok(m.tabsVisible, `${url}: bottom tabs visible`);
    }
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const url of [urls[2], urls[4]]) {
      const d = await phone.open(base + url);
      assert.equal(d.tabsVisible, false, `${url}: no bottom tabs on desktop`);
      assert.equal(await phone.evaluate("getComputedStyle(document.querySelector('.rail')).display"), 'grid', `${url}: rail on desktop`);
    }
  } finally { await phone.close(); }
});
