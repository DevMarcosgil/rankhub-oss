import { browserRequest } from './helpers.js';
// Gap lane 6: Quick checks. SEO Checker (41 checks in 8 areas, n/a handling, Run-only PSI + broken links,
// cached-only authority, score history) and AI Agent Readiness (bot access, llms.txt, raw-HTML text, walls).
// Every request goes through an injected fetch; nothing touches the network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.PSI_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q } = await import('../src/db.js');
const qa = await import('../src/tools/quick-audit.js');
const { getTool } = await import('../src/tools/registry.js');

const GOOD = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Roof Repair in Lexington KY | Acme Roofing</title>
<meta name="description" content="Flat and shingle roof repair across Lexington and Richmond, Kentucky. Free inspections, written estimates, local crews.">
<link rel="canonical" href="https://shop.test/roof-repair">
<link rel="icon" href="/favicon.png">
<meta property="og:title" content="Roof Repair"><meta property="og:description" content="Repairs"><meta property="og:image" content="https://shop.test/og.jpg">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"RoofingContractor","name":"Acme Roofing","telephone":"+18595550100","address":{"@type":"PostalAddress","streetAddress":"100 Main St","addressLocality":"Lexington","addressRegion":"KY","postalCode":"40507"},"sameAs":["https://www.facebook.com/centralroof"]}</script>
</head><body>
<a href="#main" class="skip">Skip to content</a>
<header><nav><a href="/">Home</a> <a href="/services">Services</a> <a href="/contact">Contact</a> <a href="/broken">Old page</a></nav></header>
<main id="main"><h1>Roof repair in Lexington</h1>
<h2>What we fix</h2><p>${'Leaks, flashing, storm damage and worn membranes on flat and shingle roofs across central Kentucky homes and businesses. '.repeat(20)}</p>
<h3>Flat roofs</h3><p>TPO, EPDM and PVC repairs.</p>
<h2>Contact</h2>
<form><label for="n">Name</label><input id="n" name="name"><label>Phone <input name="phone" type="tel"></label><button type="submit">Request inspection</button></form>
<img src="/a.jpg" alt="crew on a roof"><img src="/b.jpg" alt="flashing repair">
<a href="tel:+18595550100">Call</a> <a href="https://external.test/ok" rel="nofollow">Supplier</a>
<iframe src="https://www.google.com/maps/embed?pb=x"></iframe>
</main><footer><address>100 Main St, Lexington, KY 40507</address></footer></body></html>`;

const BAD = `<html><head><title>Hi</title><meta name="robots" content="noindex, nosnippet, noai"></head><body>
<div id="root"></div><div onclick="go()">Menu</div><input name="email" placeholder="Email"><button><svg></svg></button>
<img src="/x.png"><script>${'var a=1;'.repeat(400)}</script></body></html>`;

const ROBOTS = 'User-agent: *\nDisallow: /private/\n\nUser-agent: GPTBot\nDisallow: /\n\nUser-agent: PerplexityBot\nDisallow: /\n\nSitemap: https://shop.test/sitemap.xml\n';
const SITEMAP = '<?xml version="1.0"?><urlset><url><loc>https://shop.test/roof-repair</loc></url><url><loc>https://shop.test/</loc></url></urlset>';
const LLMS = '# Acme Roofing\n\n> Roof repair in central Kentucky.\n\n## Services\n\n- [Roof repair](https://shop.test/roof-repair): leaks and storm damage\n';

function fakeFetch(routes, log = []) {
  return async (url, opts = {}) => {
    log.push({ url, method: opts.method || 'GET', ua: opts.headers?.['User-Agent'] });
    const r = typeof routes === 'function' ? routes(url, opts) : routes[url];
    if (!r) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    if (r.throw) throw new Error(r.throw);
    return new Response(opts.method === 'HEAD' ? null : r.body ?? '', { status: r.status || 200, headers: r.headers || { 'content-type': 'text/html; charset=utf-8' } });
  };
}

const goodRoutes = {
  'http://shop.test/roof-repair': { status: 301, headers: { location: 'https://shop.test/roof-repair' } },
  'https://shop.test/roof-repair': { body: GOOD, headers: { 'content-type': 'text/html; charset=utf-8', 'strict-transport-security': 'max-age=31536000' } },
  'https://shop.test/robots.txt': { body: ROBOTS, headers: { 'content-type': 'text/plain' } },
  'https://shop.test/sitemap.xml': { body: SITEMAP, headers: { 'content-type': 'application/xml' } },
  'https://shop.test/llms.txt': { body: LLMS, headers: { 'content-type': 'text/plain' } },
  'https://shop.test/': { body: 'ok' }, 'https://shop.test/services': { body: 'ok' }, 'https://shop.test/contact': { body: 'ok' },
  'https://external.test/ok': { body: 'ok' },
};

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { qa.quickDeps.fetchImpl = undefined; await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); qa.quickDeps.fetchImpl = undefined; delete process.env.PSI_API_KEY; });

// ---------- pure ----------
test('scoreChecks: weighted pass share, warn = half credit, n/a left out of both sums', () => {
  const c = (status, weight) => ({ status, weight });
  assert.equal(qa.scoreChecks([c('pass', 3), c('fail', 1)]).score, 75);
  assert.equal(qa.scoreChecks([c('pass', 2), c('warn', 2)]).score, 75);
  const s = qa.scoreChecks([c('pass', 1), c('n/a', 3), c('n/a', 2)]);
  assert.equal(s.score, 100); assert.equal(s.na, 2); assert.equal(s.evaluable, 1);
  assert.equal(qa.scoreChecks([c('n/a', 1)]).score, null);
  assert.match(qa.SCORE_TEXT, /n\/a checks are left out/);
});

test('robots: exact user-agent group beats *, longest match wins, missing robots allows', () => {
  assert.equal(qa.allowedFor(ROBOTS, 'GPTBot', '/x').allowed, false);
  assert.match(qa.allowedFor(ROBOTS, 'GPTBot', '/x').via, /named rule/);
  assert.equal(qa.allowedFor(ROBOTS, 'ClaudeBot', '/x').allowed, true);
  assert.equal(qa.allowedFor(ROBOTS, 'ClaudeBot', '/private/a').allowed, false);
  assert.equal(qa.allowedFor('User-agent: googlebot-image\nDisallow: /\n', 'Googlebot', '/').allowed, true, 'googlebot-image is not googlebot');
  assert.equal(qa.allowedFor('User-agent: *\nDisallow: /\nAllow: /public\n', 'Bingbot', '/public/x').allowed, true);
  assert.equal(qa.allowedFor(null, 'GPTBot', '/').allowed, true);
  const bots = qa.botAccess(ROBOTS, '/roof-repair');
  assert.ok(bots.length >= 12);
  for (const a of ['GPTBot', 'ChatGPT-User', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended', 'Googlebot']) assert.ok(bots.find((b) => b.agent === a), a);
  assert.deepEqual(bots.filter((b) => !b.allowed).map((b) => b.agent).sort(), ['GPTBot', 'PerplexityBot']);
});

test('llms.txt: well-formed, malformed, HTML catch-all, missing', () => {
  const good = qa.parseLlmsTxt({ status: 200, body: LLMS, contentType: 'text/plain' });
  assert.equal(good.present, true); assert.equal(good.wellFormed, true); assert.equal(good.links, 1); assert.equal(good.title, 'Acme Roofing'); assert.equal(good.summary, true);
  const bad = qa.parseLlmsTxt({ status: 200, body: 'just some words', contentType: 'text/plain' });
  assert.equal(bad.present, true); assert.equal(bad.wellFormed, false); assert.equal(bad.problems.length, 2);
  const html = qa.parseLlmsTxt({ status: 200, body: '<!doctype html><html></html>', contentType: 'text/html' });
  assert.equal(html.present, false); assert.match(html.measured, /HTML page/);
  assert.equal(qa.parseLlmsTxt({ status: 404, body: 'nf' }).present, false);
});

test('SEO checks on a good page: 41 checks in 8 areas, PSI and broken links n/a without Run', async () => {
  const data = await qa.collect('http://shop.test/roof-repair', { fetchImpl: fakeFetch(goodRoutes) });
  assert.equal(data.finalUrl, 'https://shop.test/roof-repair');
  assert.equal(data.sitemap.listsPage, true);
  const checks = qa.seoChecks(data, { psi: { ran: false, keySet: false }, broken: { ran: false }, authority: null });
  assert.equal(checks.length, 41);
  assert.deepEqual([...new Set(checks.map((c) => c.area))], qa.SEO_AREAS);
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  for (const id of ['psi_mobile', 'psi_desktop', 'font_size', 'tap_targets', 'contrast', 'broken_links', 'authority']) assert.equal(by[id].status, 'n/a', id);
  assert.match(by.psi_mobile.measured, /PSI_API_KEY/);
  assert.match(by.authority.measured, /never makes that call/);
  for (const id of ['title', 'meta_description', 'robots', 'sitemap', 'indexable', 'canonical', 'h1', 'heading_order', 'img_alt', 'viewport', 'lang', 'form_labels', 'button_names', 'landmarks', 'skip_link', 'https', 'mixed_content', 'charset', 'doctype', 'favicon', 'hsts', 'open_graph', 'twitter_card', 'social_profiles', 'local_schema', 'tel_link', 'address', 'map', 'internal_links']) assert.equal(by[id].status, 'pass', `${id}: ${by[id].measured}`);
  assert.match(by.https.measured, /http redirects to https/);
  for (const c of checks) { assert.ok(c.measured && c.why && c.fix, c.id); assert.ok([1, 2, 3].includes(c.weight)); }
  const sc = qa.scoreChecks(checks);
  assert.equal(sc.na, 7);
  assert.ok(sc.score >= 90, `score ${sc.score}`);
});

test('SEO checks on a bad page: fails, n/a for no headings, and a low score', async () => {
  const routes = { 'https://bad.test/': { body: BAD, headers: { 'content-type': 'text/html' } } };
  const data = await qa.collect('https://bad.test/', { fetchImpl: fakeFetch(routes) });
  const by = Object.fromEntries(qa.seoChecks(data, {}).map((c) => [c.id, c]));
  assert.equal(by.indexable.status, 'fail');
  assert.equal(by.h1.status, 'fail');
  assert.equal(by.heading_order.status, 'n/a');
  assert.equal(by.viewport.status, 'fail');
  assert.equal(by.form_labels.status, 'fail');
  assert.equal(by.button_names.status, 'fail');
  assert.equal(by.doctype.status, 'fail');
  assert.equal(by.img_alt.status, 'fail');
  assert.equal(by.sitemap.status, 'warn');
  assert.match(by.robots.measured, /no robots.txt/);
  assert.equal(by.favicon.status, 'fail');
  assert.ok(qa.scoreChecks(Object.values(by)).score < 50);
});

test('Run: PSI (mobile + accessibility audits) and broken links feed the checks', async () => {
  const data = await qa.collect('https://shop.test/roof-repair', { fetchImpl: fakeFetch(goodRoutes) });
  const broken = await qa.checkLinks(data.facts.links, { fetchImpl: fakeFetch(goodRoutes) });
  assert.equal(broken.ran, true);
  assert.deepEqual(broken.broken.map((b) => b.href), ['https://shop.test/broken']);
  const mobile = { lab: { score: 42, lcpMs: 5100, tbtMs: 900 }, fieldData: false, audits: { 'color-contrast': { score: 0, title: 'Contrast' }, 'target-size': { score: 1, title: 'Targets' }, 'font-size': { score: null, title: 'Font' } } };
  const checks = qa.seoChecks(data, { psi: { ran: true, keySet: true, mobile, desktop: { lab: { score: 95 } } }, broken });
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by.psi_mobile.status, 'fail'); assert.match(by.psi_mobile.measured, /42 \/ 100/);
  assert.equal(by.psi_desktop.status, 'pass');
  assert.equal(by.contrast.status, 'fail'); assert.equal(by.tap_targets.status, 'pass'); assert.equal(by.font_size.status, 'n/a');
  assert.equal(by.broken_links.status, 'fail'); assert.match(by.broken_links.measured, /1 of 5/);
});

test('Agent readiness: sub-scores, bot blocks, llms.txt, raw-HTML text, walls', async () => {
  const data = await qa.collect('https://shop.test/roof-repair', { fetchImpl: fakeFetch(goodRoutes), llms: true });
  const { checks, bots } = qa.agentChecks(data);
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by.ai_search_bots.status, 'warn'); assert.match(by.ai_search_bots.measured, /PerplexityBot/);
  assert.equal(by.ai_training_bots.status, 'warn');
  assert.equal(by.llms_txt.status, 'pass');
  assert.equal(by.raw_html_text.status, 'pass');
  assert.equal(by.no_wall.status, 'pass');
  assert.equal(by.real_links.status, 'pass');
  assert.equal(bots.find((b) => b.agent === 'GPTBot').allowed, false);
  assert.deepEqual([...new Set(checks.map((c) => c.area))], Object.values(qa.AGENT_GROUPS));

  // Bad page behind a bot block with a client-rendered shell.
  const log = [];
  const routes = (url, opts) => {
    if (url === 'https://bad.test/') return opts.headers['User-Agent'].includes('RankHubBot') ? { status: 403, body: 'no bots' } : { body: BAD };
    return null;
  };
  const bad = await qa.collect('https://bad.test/', { fetchImpl: fakeFetch(routes, log), llms: true });
  assert.equal(bad.page.usedFallback, true); assert.equal(bad.page.botStatus, 403);
  const b = Object.fromEntries(qa.agentChecks(bad).checks.map((c) => [c.id, c]));
  assert.equal(b.raw_html_text.status, 'fail'); assert.match(b.raw_html_text.measured, /empty app root/);
  assert.equal(b.ai_optout.status, 'fail'); assert.match(b.ai_optout.measured, /noai/);
  assert.equal(b.no_wall.status, 'warn'); assert.match(b.no_wall.measured, /bot user-agent refused/);
  assert.equal(b.real_links.status, 'warn');
  assert.equal(b.llms_txt.status, 'warn');
  assert.equal(b.structured_data.status, 'fail');
});

// ---------- through the app ----------
async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'q6@example.com', password: 'longenough123', name: 'Q', workspace: 'Q Co' } });
  return cookieFrom(res);
}

test('SEO Checker page: renders 200, stores runs, shows previous score; cached authority is read, never fetched', async () => {
  const cookie = await signup();
  const log = [];
  qa.quickDeps.fetchImpl = fakeFetch(goodRoutes, log);
  const empty = await app.inject({ method: 'GET', url: '/seo/seo-checker', headers: { cookie } });
  assert.equal(empty.statusCode, 200);
  assert.equal(log.length, 0);

  const ws = (await q('SELECT id FROM workspaces LIMIT 1'))[0];
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0, NOW(), 7)', ['k'.repeat(64), 'backlinks/summary/live', JSON.stringify({ target: 'shop.test', include_subdomains: true }), JSON.stringify({ tasks: [{ result: [{ referring_domains: 42, backlinks: 900, rank: 210 }] }] })]);

  const r1 = await app.inject({ method: 'GET', url: '/seo/seo-checker?url=shop.test/roof-repair', headers: { cookie } });
  assert.equal(r1.statusCode, 200);
  assert.match(r1.body, /To-do, highest impact first/);
  assert.match(r1.body, /42 referring domains/);
  assert.ok(!log.some((l) => /dataforseo|googleapis/.test(l.url)), 'no paid or PSI call without Run');
  assert.ok(!log.some((l) => l.method === 'HEAD'), 'no broken-link sweep without Run');

  const json = await app.inject({ method: 'GET', url: '/seo/seo-checker?url=shop.test/roof-repair&format=json', headers: { cookie } });
  const vm = JSON.parse(json.body);
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].label, 'SEO score');
  assert.match(vm.kpis[0].sub, /previous \d+ on/);
  assert.equal(vm.tables.at(-1).rows.length, 2);
  assert.match(vm.computed, /n\/a checks are left out/);
  const runs = await q('SELECT tool, url, score, workspace_id FROM quick_check_runs ORDER BY id');
  assert.equal(runs.length, 2);
  assert.equal(runs[0].url, 'https://shop.test/roof-repair');
  assert.equal(runs[0].workspace_id, ws.id);

  // Run without a PSI key: broken links are swept, PSI stays n/a with the needs note.
  log.length = 0;
  const run = JSON.parse((await browserRequest(app, { method: 'POST', url: '/seo/seo-checker?url=https://shop.test/roof-repair&run=1&format=json', headers: { cookie } })).body);
  assert.ok(log.some((l) => l.method === 'HEAD'));
  const all = run.tables[2].rows;
  assert.equal(all.find((c) => c.id === 'psi_mobile').status, 'n/a');
  assert.equal(all.find((c) => c.id === 'broken_links').status, 'fail');

  // Run with a key: PSI is called through the same injected fetch.
  process.env.PSI_API_KEY = 'K';
  const psiJson = { lighthouseResult: { categories: { performance: { score: 0.97 }, accessibility: { score: 0.9 } }, audits: { 'color-contrast': { score: 1, title: 'Contrast' } } } };
  qa.quickDeps.fetchImpl = async (url, opts) => (String(url).startsWith('https://www.googleapis.com/pagespeedonline') ? { ok: true, status: 200, json: async () => psiJson } : fakeFetch(goodRoutes)(url, opts));
  const withPsi = JSON.parse((await browserRequest(app, { method: 'POST', url: '/seo/seo-checker?url=https://shop.test/roof-repair&run=1&format=json', headers: { cookie } })).body);
  const rows = withPsi.tables[2].rows;
  assert.equal(rows.find((c) => c.id === 'psi_mobile').status, 'pass');
  assert.equal(rows.find((c) => c.id === 'contrast').status, 'pass');
});

test('SEO Checker: unreachable page is an honest error, not a score', async () => {
  const cookie = await signup();
  qa.quickDeps.fetchImpl = fakeFetch({ 'https://down.test/': { throw: 'ECONNREFUSED' } });
  const vm = JSON.parse((await app.inject({ method: 'GET', url: '/seo/seo-checker?url=down.test&format=json', headers: { cookie } })).body);
  assert.equal(vm.state, 'error');
  assert.match(vm.message, /Could not fetch/);
  assert.equal((await q('SELECT COUNT(*) AS n FROM quick_check_runs'))[0].n, 0);
});

test('AI Agent Readiness page: renders 200 with sub-scores and stores runs', async () => {
  const cookie = await signup();
  qa.quickDeps.fetchImpl = fakeFetch(goodRoutes);
  const page = await app.inject({ method: 'GET', url: '/seo/agent-readiness?url=https://shop.test/roof-repair', headers: { cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /AI crawler access for this page/);
  const vm = JSON.parse((await app.inject({ method: 'GET', url: '/seo/agent-readiness?url=https://shop.test/roof-repair&format=json', headers: { cookie } })).body);
  assert.equal(vm.kpis[1].label, 'AI search (crawl + cite)');
  assert.equal(vm.kpis[2].label, 'Agentic browsing (read + act)');
  assert.ok(Number.isFinite(vm.kpis[1].value) && Number.isFinite(vm.kpis[2].value));
  assert.match(vm.kpis[0].sub, /previous/);
  const runs = await q('SELECT tool, result_json FROM quick_check_runs');
  assert.equal(runs.length, 2);
  assert.ok(runs.every((r) => r.tool === 'agent-readiness'));
  assert.ok(getTool('seo/agent-readiness') && getTool('seo/seo-checker'));
});
