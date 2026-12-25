// Lane A: Site Audit depth. Pure report functions, crawler additions (JSON-LD, robots + sitemap storage, TLS probe
// seam), new rules, sentences, PSI + JS Impact adapters, and the wrapped site-audit handler (tabs, Crawl now,
// priced-first paid blocks, needs-key card).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import { dbAvailable, resetTables } from './helpers.js';
import { startFixtureSite } from './engines.fixture.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.PSI_API_KEY;

const ok = await dbAvailable();
await import('../src/jobs/index.js');
const rep = await import('../src/engines/audit-reports.js');
const copy = await import('../src/engines/audit-copy.js');
const jsi = await import('../src/engines/js-impact.js');
const psi = await import('../src/integrations/psi.js');
const tlsProbe = await import('../src/engines/tls-probe.js');
const { extractJsonLd, parsePage, startCrawl, crawlStep, loadCrawl, PAGES_PER_STEP } = await import('../src/engines/crawler.js');
const { RULES, evaluate, THEMES, RULE_THEME } = await import('../src/engines/rules.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { auditDeps } = await import('../src/tools/seo-audit.js');
const { finishCrawl } = await import('../src/jobs/site_audit.js');

let site;
before(async () => { if (!ok) throw new Error('test DB unavailable'); site = await startFixtureSite(); });
after(async () => { await site.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

// ---------- pure ----------
test('percentile and benchmark: refuse below 5 crawls, interpolate the 90th percentile', () => {
  assert.equal(rep.percentile([], 90), null);
  assert.equal(rep.percentile([50], 90), 50);
  assert.equal(rep.percentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(rep.percentile([0, 100], 90), 90);
  const few = rep.benchmark([80, 90], 85);
  assert.equal(few.ok, false);
  assert.match(few.line, /needs at least 5 stored crawls; 2 so far/);
  const b = rep.benchmark([60, 70, 80, 90, 100, 100], 95);
  assert.equal(b.ok, true);
  assert.equal(b.p90, 100);
  assert.match(b.line, /5\.0? points below the top 10%|5 points below/);
  assert.match(rep.benchmark([60, 70, 80, 90, 100, 100], 100).line, /top 10%\.$/);
});

test('themeScores: same formula per theme, scores drop only for their own rules', () => {
  const issues = [{ ruleId: 'title_missing', url: 'a' }, { ruleId: 'title_missing', url: 'b' }, { ruleId: 'mixed_content', url: 'a' }];
  const t = Object.fromEntries(rep.themeScores({ issues, okPages: 10 }).map((x) => [x.key, x]));
  // title_missing is an error (3): 2 urls x 3 = 6 -> 100 - 8.33 x 0.6 = 95
  assert.equal(t.internal_seo.score, 95);
  assert.equal(t.https.score, 97.5); // 1 x 3 / 10
  assert.equal(t.crawlability.score, 100);
  assert.equal(t.internal_seo.failing, 1);
  assert.equal(THEMES.length, 7);
  assert.equal(rep.scoreTone(90), 'good'); assert.equal(rep.scoreTone(70), 'warn'); assert.equal(rep.scoreTone(69), 'bad');
});

test('aiBotAccess: named rule beats *, root block vs partial, no robots is allow', () => {
  const txt = 'User-agent: *\nDisallow: /private/\n\nUser-agent: GPTBot\nDisallow: /\n\nUser-agent: ClaudeBot\nAllow: /\n';
  const by = Object.fromEntries(rep.aiBotAccess(txt).map((b) => [b.agent, b]));
  assert.equal(by.GPTBot.status, 'blocked');
  assert.equal(by.GPTBot.via, 'named rule');
  assert.equal(by.ClaudeBot.status, 'allowed');
  assert.equal(by.PerplexityBot.status, 'partial');
  assert.equal(by.PerplexityBot.via, 'wildcard (*) rule');
  assert.deepEqual(by.PerplexityBot.blocked, ['/private/']);
  assert.equal(Object.keys(by).length, 7);
  assert.ok(rep.aiBotAccess(null).every((b) => b.status === 'allowed' && /no robots.txt/.test(b.via)));
  assert.ok(['GPTBot', 'ChatGPT-User', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended', 'Googlebot'].every((a) => by[a]));
});

const P = (o) => ({ url: 'https://x.test/', finalUrl: 'https://x.test/', status: 200, error: null, redirectChain: [], noindex: false, canonical: null, depth: 0, wordCount: 300, h2Count: 0, questionHeadings: 0, jsonldTypes: [], jsonldInvalid: 0, ttfbMs: 100, loadMs: 120, ...o });

test('aiContentReadiness heuristic and crawl budget waste categories', () => {
  const pages = [
    P({ url: 'https://x.test/a', h2Count: 3, jsonldTypes: ['FAQPage'] }),
    P({ url: 'https://x.test/b', h2Count: 1 }),
    P({ url: 'https://x.test/c', h2Count: 4, questionHeadings: 1 }),
    P({ url: 'https://x.test/thin', wordCount: 40 }),
    P({ url: 'https://x.test/n', noindex: true, h2Count: 5 }),
  ];
  const r = rep.aiContentReadiness(pages);
  assert.equal(r.eligible, 3);
  assert.equal(r.ready, 2);
  assert.equal(r.share, 67);
  assert.deepEqual(r.notReady[0].gaps, ['fewer than 2 H2 sections', 'no FAQ, question heading or article markup']);

  const w = rep.crawlBudgetWaste([
    P({ url: 'https://x.test/1' }),
    P({ url: 'https://x.test/r', redirectChain: [{ url: 'a', status: 301, to: 'b' }] }),
    P({ url: 'https://x.test/e', status: 404 }),
    P({ url: 'https://x.test/n', noindex: true }),
    P({ url: 'https://x.test/c', canonical: 'https://x.test/other' }),
    P({ url: 'https://x.test/p?x=1' }),
    P({ url: 'https://x.test/p2?x=1', status: 500 }),
  ]);
  assert.equal(w.total, 7);
  assert.equal(w.wasted, 6);
  assert.deepEqual(w.rows.map((x) => x.pages), [1, 2, 1, 1, 1], 'each URL counted once, first reason wins');
  assert.equal(w.share, 85.7);
});

test('histograms, sitemap diff, markup summary, robots diff, timing', () => {
  const pages = [P({ url: 'https://x.test/' }), P({ url: 'https://x.test/a', depth: 1 }), P({ url: 'https://x.test/b', depth: 2 }), P({ url: 'https://x.test/c', depth: 2, jsonldTypes: ['Article', 'Person'], jsonldInvalid: 1 })];
  const links = [
    { from_url: 'https://x.test/', to_url: 'https://x.test/a', internal: 1 }, { from_url: 'https://x.test/b', to_url: 'https://x.test/a', internal: 1 }, { from_url: 'https://x.test/a', to_url: 'https://x.test/a', internal: 1 },
    { from_url: 'https://x.test/', to_url: 'https://x.test/b', internal: 1 }, { from_url: 'https://x.test/', to_url: 'https://elsewhere.test/', internal: 0 },
  ];
  const inc = rep.incomingLinkHistogram(pages, links);
  assert.deepEqual(inc.rows.map((r) => r.pages), [2, 1, 1, 0, 0, 0], '/ and /c have none, /b one, /a two (self link ignored)');
  assert.deepEqual(rep.depthHistogram(pages).map((d) => d.pages), [1, 1, 2]);
  const sm = rep.sitemapDiff(['https://x.test/a', 'https://X.test/b/', 'https://x.test/orphan'], pages, { crawlCapped: true });
  assert.deepEqual(sm.notCrawled, ['https://x.test/orphan']);
  assert.equal(sm.notInSitemap.length, 2, '/ and /c are crawled but not listed');
  assert.equal(sm.capped, true);
  const mk = rep.markupSummary(pages);
  assert.equal(mk.withMarkup, 1); assert.equal(mk.invalidBlocks, 1); assert.deepEqual(mk.types.map((t) => t.type), ['Article', 'Person']);
  const rd = rep.robotsDiff('User-agent: *\nDisallow: /a/\n# c\n', 'User-agent: *\nDisallow: /b/\n');
  assert.deepEqual(rd.added, ['Disallow: /b/']); assert.deepEqual(rd.removed, ['Disallow: /a/']); assert.equal(rd.changed, true);
  assert.equal(rep.robotsDiff('x', 'x').changed, false);
  const tm = rep.htmlTimingHistogram([P({ loadMs: 100 }), P({ loadMs: 300 }), P({ loadMs: 2500 }), P({ status: 404, loadMs: 9999 })]);
  assert.deepEqual(tm.rows.map((r) => r.pages), [1, 1, 0, 0, 1]);
  assert.equal(tm.n, 3);
});

test('every rule has a sentence template with singular and plural agreement', () => {
  for (const r of RULES) assert.ok(copy.SENTENCE_RULE_IDS.includes(r.id), `sentence for ${r.id}`);
  assert.equal(copy.issueSentence('description_missing', 1), '1 page has no meta description.');
  assert.equal(copy.issueSentence('description_missing', 12), '12 pages have no meta description.');
  assert.equal(copy.issueSentence('orphan_page', 1), '1 page has no internal links pointing to it.');
  assert.equal(copy.issueSentence('orphan_page', 3), '3 pages have no internal links pointing to them.');
  assert.ok(copy.howToFix('http_error').fix.length > 10);
  for (const r of RULES) assert.ok(THEMES.some((t) => t.key === RULE_THEME[r.id]), r.id);
});

// ---------- crawler additions ----------
test('extractJsonLd handles @graph, arrays, nested types and counts unparseable blocks', () => {
  const $ = cheerio.load(`<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"x"},{"@type":["LocalBusiness","RoofingContractor"],"address":{"@type":"PostalAddress"}}]}</script><script type="application/ld+json">{ broken,, }</script>`);
  const r = extractJsonLd($);
  assert.deepEqual(r.types.sort(), ['LocalBusiness', 'Organization', 'PostalAddress', 'RoofingContractor']);
  assert.equal(r.invalid, 1);
  const pp = parsePage('<html><body><h1>a</h1><h2>Why?</h2><h2>Plain</h2><h3>How much does it cost?</h3></body></html>', 'https://x.test/');
  assert.equal(pp.h2Count, 2); assert.equal(pp.questionHeadings, 2);
});

test('rules: JSON-LD problems and TLS/HSTS findings', () => {
  const pages = [P({ url: 'https://x.test/', structuredData: true, jsonldInvalid: 1, jsonldTypes: ['WebPage', 'MadeUpThing'] })];
  const ids = (summary) => evaluate({ pages, links: [], summary: { home: 'https://x.test/', robotsTxt: 'present', sitemap: 'present', ...summary } }).map((i) => i.ruleId);
  const base = ids({});
  assert.ok(base.includes('jsonld_invalid') && base.includes('jsonld_unknown_type'));
  assert.ok(!base.includes('tls_problem'), 'no probe, no TLS finding');
  assert.ok(ids({ tls: { ok: false, authorized: false, authError: 'CERT_HAS_EXPIRED', hsts: null } }).includes('tls_problem'));
  assert.ok(ids({ tls: { ok: false, authorized: false, authError: 'x', hsts: null } }).includes('hsts_missing'));
  const soon = ids({ tls: { ok: true, authorized: true, daysLeft: 5, hsts: { raw: 'max-age=1' } } });
  assert.ok(soon.includes('tls_expiring') && !soon.includes('hsts_missing'));
  assert.deepEqual(ids({ tls: { ok: true, authorized: true, daysLeft: 200, hsts: { raw: 'max-age=1' } } }).filter((x) => /tls|hsts/.test(x)), []);
});

test('TLS probe: parses HSTS, flags weak protocol and expiry from a fake handshake', async () => {
  assert.deepEqual(tlsProbe.parseHsts('max-age=31536000; includeSubDomains; preload'), { raw: 'max-age=31536000; includeSubDomains; preload', maxAge: 31536000, includeSubDomains: true, preload: true });
  assert.equal(tlsProbe.parseHsts(''), null);
  const fakeTls = (info) => ({ connect: (opts, cb) => { const sock = { authorized: info.authorized, authorizationError: info.err, getProtocol: () => info.protocol, getPeerCertificate: () => ({ valid_to: info.validTo, issuer: { O: 'Test CA' }, subject: { CN: 'x.test' } }), end() {}, on() {} }; setImmediate(cb); return sock; } });
  const fakeHttps = (hsts) => ({ request: (opts, cb) => ({ on() {}, end() { setImmediate(() => cb({ statusCode: 200, headers: hsts ? { 'strict-transport-security': hsts } : {}, resume() {} })); } }) });
  const good = await tlsProbe.probeTls('x.test', { tlsImpl: fakeTls({ authorized: true, protocol: 'TLSv1.3', validTo: new Date(Date.now() + 90 * 86400000).toUTCString() }), httpsImpl: fakeHttps('max-age=63072000') });
  assert.equal(good.ok, true); assert.equal(good.hsts.maxAge, 63072000); assert.ok(good.daysLeft >= 89);
  const bad = await tlsProbe.probeTls('x.test', { tlsImpl: fakeTls({ authorized: false, err: 'CERT_HAS_EXPIRED', protocol: 'TLSv1.1', validTo: new Date(Date.now() - 5 * 86400000).toUTCString() }), httpsImpl: fakeHttps(null) });
  assert.equal(bad.ok, false); assert.equal(bad.weakProtocol, true); assert.equal(bad.hsts, null); assert.ok(bad.daysLeft < 0);
});

test('PSI adapter: parse field + lab data, refuse without a key', async () => {
  const json = { id: 'https://x.test/', analysisUTCTimestamp: '2026-09-29T00:00:00Z', loadingExperience: { overall_category: 'AVERAGE', metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2100, category: 'FAST' }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 12, category: 'AVERAGE' }, INTERACTION_TO_NEXT_PAINT: { percentile: 250, category: 'AVERAGE' } } }, lighthouseResult: { categories: { performance: { score: 0.83 } }, audits: { 'largest-contentful-paint': { numericValue: 2400.6 }, 'cumulative-layout-shift': { numericValue: 0.0123 }, 'total-blocking-time': { numericValue: 180 } } } };
  const p = psi.parsePsi(json);
  assert.deepEqual(p.lcp, { value: 2100, category: 'good' });
  assert.deepEqual(p.cls, { value: 0.12, category: 'needs improvement' });
  assert.equal(p.lab.score, 83); assert.equal(p.lab.lcpMs, 2401); assert.equal(p.fieldOverall, 'needs improvement');
  await assert.rejects(() => psi.runPsi('https://x.test/', { key: null }), (e) => e.code === 'needs_key');
  let seen;
  const out = await psi.runPsi('https://x.test/', { key: 'K', strategy: 'desktop', fetchImpl: async (u) => { seen = u; return { ok: true, status: 200, json: async () => json }; } });
  assert.match(seen, /strategy=desktop/); assert.equal(out.lab.score, 83);
});

test('JS Impact: ceiling price, deterministic sample, verdict rules', () => {
  assert.equal(jsi.estimateJsImpactCost(3), 0.012);
  const pages = [P({ url: 'https://x.test/deep', depth: 3, wordCount: 900 }), P({ url: 'https://x.test/', depth: 0, wordCount: 100 }), P({ url: 'https://x.test/a', depth: 1, wordCount: 500 }), P({ url: 'https://x.test/x', noindex: true })];
  assert.deepEqual(jsi.pickSample(pages, 2), ['https://x.test/', 'https://x.test/a']);
  assert.equal(jsi.pickSample(pages, 99).length, 3, 'noindex pages are never sampled');
  assert.equal(jsi.compare({ words: 20, internalLinks: 2 }, { words: 400, internalLinks: 30 }).verdict, 'needs JavaScript');
  assert.equal(jsi.compare({ words: 300, internalLinks: 10 }, { words: 340, internalLinks: 10 }).verdict, 'partly JavaScript');
  assert.equal(jsi.compare({ words: 300, internalLinks: 10 }, { words: 301, internalLinks: 10 }).verdict, 'same');
  assert.equal(jsi.compare({ words: null }, { words: 5 }).verdict, 'unknown');
});

// ---------- crawl on the fixture site ----------
test('crawl stores robots.txt, sitemap URLs, JSON-LD types and load time; batch is 100', async () => {
  assert.equal(PAGES_PER_STEP, 100);
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "P", "127.0.0.1", 2840)', [ws.insertId]);
  const id = await startCrawl({ fetchImpl: globalThis.fetch, projectId: pr.insertId, workspaceId: ws.insertId, domain: `127.0.0.1:${new URL(site.base).port}`, pageLimit: 60, startUrl: `${site.base}/`, tlsProbe: async () => { throw new Error('must not run for an http home'); } });
  for (let i = 0; i < 4; i++) { const r = await crawlStep(id, { fetchImpl: globalThis.fetch, deadline: Date.now() + 30000 }); if (r.done) break; }
  const row = await one('SELECT robots_txt, sitemap_urls, summary FROM crawls WHERE id = ?', [id]);
  assert.match(row.robots_txt, /Disallow: \/private\//);
  const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const sm = pj(row.sitemap_urls);
  assert.ok(sm.some((u) => u.endsWith('/orphan')));
  assert.equal(pj(row.summary).tls, undefined, 'no TLS probe for an http home');
  const { pages } = await loadCrawl(id);
  const home = pages.find((p) => p.url === `${site.base}/`);
  assert.deepEqual(home.jsonldTypes, ['WebPage']);
  assert.ok(home.loadMs >= 0 && home.loadMs != null);
  const res = await finishCrawl(id);
  assert.ok(res.score > 0);
});

test('an https home runs the TLS probe once and stores it in the summary', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "P", "tls.example", 2840)', [ws.insertId]);
  let probed = 0;
  const fetchImpl = async () => new Response('<html><head><title>x</title></head><body>hi</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  const id = await startCrawl({ projectId: pr.insertId, workspaceId: ws.insertId, domain: 'tls.example', fetchImpl, tlsProbe: async (host) => { probed++; return { host, ok: true, authorized: true, daysLeft: 200, hsts: null }; } });
  assert.equal(probed, 1);
  const raw = (await one('SELECT summary FROM crawls WHERE id = ?', [id])).summary;
  const s = typeof raw === 'string' ? JSON.parse(raw) : raw;
  assert.equal(s.tls.host, 'tls.example');
});

// ---------- handler ----------
async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Acme Roofing", "x.test", 2840)', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
function fakeDfs() {
  const calls = [];
  return { calls, call: async (endpoint, task) => { calls.push({ endpoint, task }); const words = task.enable_javascript ? 500 : 30; return { result: [{ items: [{ meta: { content: { plain_text_word_count: words }, internal_links_count: task.enable_javascript ? 40 : 3, htags: { h1: ['a'] } } }] }], cost: 0.004, cached: false, fetchedAt: new Date() }; }, items: () => [], isConfigured: () => true };
}
const ctx = (s, input = {}, query = {}, dfs = fakeDfs(), user = { id: 1, role: 'owner' }) => ({ req: { query, auth: { user: { ui_mode: 'advanced' } } }, user, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { domain: s.project.domain, keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', tab: '', include: '', run: false, ...input }, dfs, log: { info() {}, error() {} } });

async function seedCrawl(s, { score = 88, robots = 'User-agent: *\nDisallow: /a/\nUser-agent: GPTBot\nDisallow: /\n', at = new Date(), issues = [], tls = null }) {
  const h = 'https://x.test';
  const summary = { home: `${h}/`, robotsTxt: 'present', sitemap: 'present', okPages: 3, counts: { error: 0, warning: 1, notice: 0 }, ...(tls ? { tls } : {}) };
  const c = await q('INSERT INTO crawls (project_id, workspace_id, state, started_at, finished_at, pages_crawled, page_limit, health_score, summary, robots_txt, sitemap_urls) VALUES (?, ?, "done", ?, ?, 4, 100, ?, ?, ?, ?)', [s.project.id, s.workspace.id, at, at, score, JSON.stringify(summary), robots, JSON.stringify([`${h}/`, `${h}/a`, `${h}/missing-from-crawl`])]);
  const rows = [[`${h}/`, 200, 0, 300, 2, '["Organization","WebPage"]', 0, 1], [`${h}/a`, 200, 1, 500, 3, '["FAQPage"]', 0, 0], [`${h}/b`, 200, 1, 400, 0, '[]', 1, 0], [`${h}/old`, 301, 1, 0, 0, '[]', 0, 0]];
  for (const [url, st, depth, words, h2, types, inval, qh] of rows) await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, final_url, status, ttfb_ms, load_ms, bytes, content_type, title, word_count, h1_count, depth, h2_count, jsonld_types, jsonld_invalid, question_headings, redirect_chain) VALUES (?, ?, ?, ?, ?, 120, 180, 1000, "text/html", "A title long enough here", ?, 1, ?, ?, ?, ?, ?, ?)', [c.insertId, url, url, url, st, words, depth, h2, types, inval, qh, st === 301 ? JSON.stringify([{ url, status: 301, to: `${h}/a` }]) : '[]']);
  for (const [f, t] of [[`${h}/`, `${h}/a`], [`${h}/a`, `${h}/`], [`${h}/`, `${h}/b`]]) await q('INSERT INTO crawl_links (crawl_id, from_url, to_url, internal) VALUES (?, ?, ?, 1)', [c.insertId, f, t]);
  for (const [rule, sev, url] of issues) await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url, detail) VALUES (?, ?, ?, ?, NULL)', [c.insertId, rule, sev, url]);
  return c.insertId;
}
const get = (s, input, query, dfs, user) => getTool('seo/site-audit').handler(ctx(s, input, query, dfs, user));

test('overview: report cards, benchmark line, sentences, how-to-fix and the new-since badge', async () => {
  const s = await seed();
  const h = 'https://x.test';
  await seedCrawl(s, { score: 70, at: new Date(Date.now() - 86400000), issues: [['thin_content', 'warning', `${h}/a`]] });
  await seedCrawl(s, { score: 88, issues: [['thin_content', 'warning', `${h}/a`], ['description_missing', 'warning', `${h}/`], ['description_missing', 'warning', `${h}/b`]] });
  const vm = await get(s, {});
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.cards.length, THEMES.length);
  assert.ok(vm.extra.cards.every((c) => typeof c.score === 'number' && c.tone));
  assert.match(vm.extra.benchmarkLine, /needs at least 5 stored crawls; 2 so far/);
  const warn = vm.extra.groups.warning;
  const dm = warn.find((g) => g.id === 'description_missing');
  assert.equal(dm.sentence, '2 pages have no meta description.');
  assert.equal(dm.newCount, 2, 'both are new since the previous crawl');
  assert.equal(warn.find((g) => g.id === 'thin_content').newCount, 0);
  assert.ok(dm.how.fix.length > 10);
  assert.deepEqual(vm.tabs.map((t) => t.key).slice(-5), ['ai', 'budget', 'progress', 'js', 'vitals']);
  assert.ok(vm.actions.some((a) => a.label === 'Rerun'));
  assert.ok(vm.actions.some((a) => a.label === 'Crawl now'));
  assert.equal(vm.source.cost, 0);
});

test('benchmark line appears once 5 crawls exist and uses the 90th percentile of all stored healths', async () => {
  const s = await seed();
  for (const sc of [50, 60, 70, 80]) await seedCrawl(s, { score: sc, at: new Date(Date.now() - (100 - sc) * 3600000) });
  await seedCrawl(s, { score: 96 });
  const vm = await get(s, {});
  assert.match(vm.extra.benchmarkLine, /Top 10% of the 5 crawls stored in RankHub score 89\.6 or better/);
  assert.match(vm.extra.benchmarkLine, /Your site is in the top 10%/);
});

test('thematic tab: cards with scores, HTTPS probe rows, markup types, robots diff, timing + links charts', async () => {
  const s = await seed();
  await seedCrawl(s, { score: 80, at: new Date(Date.now() - 86400000), robots: 'User-agent: *\nDisallow: /old/\n' });
  await seedCrawl(s, { score: 90, tls: { ok: true, authorized: true, issuer: 'Test CA', validTo: '2027-01-01T00:00:00.000Z', daysLeft: 300, protocol: 'TLSv1.3', hsts: { raw: 'max-age=31536000' } } });
  const vm = await get(s, { tab: 'thematic' });
  assert.equal(vm.kpis.length, THEMES.length);
  const https = vm.tables.find((t) => t.title.startsWith('HTTPS'));
  assert.ok(https.rows.some((r) => r.item === 'HSTS' && /max-age/.test(r.value)));
  const mk = vm.tables.find((t) => t.title.startsWith('Markups'));
  assert.deepEqual(mk.rows.map((r) => r.type).sort(), ['FAQPage', 'Organization', 'WebPage']);
  const rd = vm.tables.find((t) => t.title.startsWith('Robots.txt'));
  assert.deepEqual(rd.rows.map((r) => `${r.change}:${r.line}`).sort(), ['added:Disallow: /a/', 'added:Disallow: /', 'added:User-agent: GPTBot', 'removed:Disallow: /old/'].sort());
  assert.equal(vm.charts.length, 2);
  assert.ok(vm.cost === undefined && vm.source.cost === 0);
  assert.match(vm.computed, /No paid call was made/);
});

test('AI Search Health tab: bots from the stored robots.txt and the readiness heuristic', async () => {
  const s = await seed();
  await seedCrawl(s, {});
  const vm = await get(s, { tab: 'ai' });
  const bots = vm.tables[0].rows;
  assert.equal(bots.length, 7);
  assert.equal(bots.find((b) => b.agent === 'GPTBot').status, 'blocked');
  assert.equal(bots.find((b) => b.agent === 'Googlebot').status, 'partial');
  assert.equal(vm.kpis[0].value, '0 of 7', 'the * group disallows /a/ so six bots are partial, GPTBot is blocked');
  assert.match(vm.kpis[1].sub, /indexable pages/);
});

test('Crawl budget tab: waste, incoming links, sitemap diff (cap message), depth', async () => {
  const s = await seed();
  await seedCrawl(s, {});
  const vm = await get(s, { tab: 'budget' });
  assert.equal(vm.kpis[0].value, '25%', '1 redirect of 4 URLs');
  assert.equal(vm.kpis[2].value, 1, 'only /missing-from-crawl was never reached');
  const notCrawled = vm.tables.find((t) => t.title.startsWith('In sitemap.xml but not crawled'));
  assert.equal(notCrawled.rows[0].url, 'https://x.test/missing-from-crawl');
  assert.equal(vm.charts.length, 2);
});

test('Progress tab: health series and benchmark refusal', async () => {
  const s = await seed();
  await seedCrawl(s, { score: 60, at: new Date(Date.now() - 2 * 86400000) });
  await seedCrawl(s, { score: 75, at: new Date(Date.now() - 86400000) });
  await seedCrawl(s, { score: 90 });
  const vm = await get(s, { tab: 'progress' });
  assert.deepEqual(vm.charts[0].datasets[0].data, [60, 75, 90]);
  assert.equal(vm.kpis[1].value, '+30');
  assert.match(vm.kpis[3].sub, /needs at least 5/);
});

test('JS Impact: nothing is fetched or spent until Run; the price is shown first; results are stored and re-read at $0', async () => {
  const s = await seed();
  const crawlId = await seedCrawl(s, {});
  const dfs = fakeDfs();
  const before = await get(s, { tab: 'js' }, {}, dfs);
  assert.equal(dfs.calls.length, 0, 'no paid call on page load');
  assert.equal(before.actions[0].label, 'Run JS Impact (about $0.012)');
  assert.equal(before.kpis[1].value, '$0.012');
  const ran = await get(s, { tab: 'js', run: true }, { action: 'js', run: '1', sample: '3' }, dfs);
  assert.equal(dfs.calls.length, 6, 'two renders per sampled page');
  assert.ok(dfs.calls.every((c) => c.endpoint === 'on_page/instant_pages'));
  assert.equal(dfs.calls.filter((c) => c.task.enable_javascript).length, 3);
  assert.equal(ran.tables[0].rows[0].verdict, 'needs JavaScript');
  assert.equal(ran.source.cost, 0.024);
  const stored = await one('SELECT COUNT(*) AS n FROM audit_probes WHERE crawl_id = ? AND kind = "js_impact"', [crawlId]);
  assert.equal(Number(stored.n), 1);
  const again = await get(s, { tab: 'js' }, {}, dfs);
  assert.equal(dfs.calls.length, 6, 're-reading the stored run costs nothing');
  assert.equal(again.tables[0].rows[0].verdict, 'needs JavaScript');
});

test('Core Web Vitals: needs-key card without PSI_API_KEY; with a key nothing runs until Run', async () => {
  const s = await seed();
  await seedCrawl(s, {});
  const needs = await get(s, { tab: 'vitals' });
  assert.equal(needs.state, 'needs');
  assert.equal(needs.needs.envVar, 'PSI_API_KEY');
  process.env.PSI_API_KEY = 'test-key';
  try {
    let hits = 0;
    auditDeps.fetchImpl = async () => { hits++; return { ok: true, status: 200, json: async () => ({ id: 'https://x.test/', loadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 3000, category: 'AVERAGE' } } }, lighthouseResult: { categories: { performance: { score: 0.7 } }, audits: {} } }) }; };
    const idle = await get(s, { tab: 'vitals' });
    assert.equal(hits, 0);
    assert.equal(idle.tables[0].rows.length, 0);
    const ran = await get(s, { tab: 'vitals', run: true }, { action: 'psi', run: '1' });
    assert.equal(hits, 2, 'mobile and desktop');
    assert.match(ran.tables[0].rows[0].lcp, /3000 ms \(needs improvement\)/);
    assert.equal(ran.source.cost, 0);
  } finally { delete process.env.PSI_API_KEY; auditDeps.fetchImpl = undefined; }
});

test('Crawl now: owner runs one tick and the crawl advances; a non-owner is refused', async () => {
  const s = await seed();
  const site1 = await startFixtureSite();
  try {
    await q('UPDATE projects SET domain = ? WHERE id = ?', [`127.0.0.1:${new URL(site1.base).port}`, s.project.id]);
    s.project = await one('SELECT * FROM projects WHERE id = ?', [s.project.id]);
    const { siteAuditDeps } = await import('../src/jobs/site_audit.js');
    siteAuditDeps.fetchImpl = globalThis.fetch;
    // The base handler enqueues https://<domain>/; point the job at the fixture over http via startUrl.
    const { enqueue } = await import('../src/jobs.js');
    await enqueue('site_audit', { key: `audit:${s.project.id}`, projectId: s.project.id, pageLimit: 30, startUrl: `${site1.base}/` }, { workspaceId: s.workspace.id, dedupe: true });
    const refused = await get(s, { run: true }, { action: 'tick', run: '1' }, undefined, { id: 2, role: 'member' });
    assert.match(refused.flash, /Only the workspace owner/);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crawls')).n), 0, 'nothing ran');
    const vm = await get(s, { run: true }, { action: 'tick', run: '1' });
    assert.match(vm.flash, /Ran one job tick: 1 job\(s\) advanced/);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crawls')).n), 1);
    assert.equal(typeof siteAuditDeps, 'object');
  } finally { (await import('../src/jobs/site_audit.js')).siteAuditDeps.fetchImpl = undefined; await site1.close(); }
});
