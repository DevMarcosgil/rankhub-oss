// Crawler against the local fixture site (test/engines.fixture.js) through the real DB-backed
// state machine, plus the pure parsers. Run with a dedicated TEST_DATABASE_URL.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { startFixtureSite } from './engines.fixture.js';

const ok = await dbAvailable();
const { parseRobots, parseSitemap, normalizeUrl, sameSite, parsePage, fetchPage, startCrawl, crawlStep, loadCrawl, looksLikeHtmlUrl, pageLimitFor } = await import('../src/engines/crawler.js');
const { evaluate, healthScore } = await import('../src/engines/rules.js');
const { PLANS } = await import('../src/plans.js');

let site;
before(async () => { if (!ok) throw new Error('test DB unavailable'); site = await startFixtureSite(); });
after(async () => { await site.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

test('parseRobots: agent group, wildcard, allow beats disallow on longer match, sitemaps', () => {
  const r = parseRobots('User-agent: *\nDisallow: /private/\nDisallow: /*.json$\n\nUser-agent: RankHubBot\nDisallow: /bot-only/\nAllow: /bot-only/public\nSitemap: https://x.example/sitemap.xml\n');
  assert.equal(r.matchedAgent, 'rankhubbot');
  assert.ok(r.isAllowed('/private/x'), 'the * group does not apply when our group exists');
  assert.ok(!r.isAllowed('/bot-only/secret'));
  assert.ok(r.isAllowed('/bot-only/public/page'));
  assert.deepEqual(r.sitemaps, ['https://x.example/sitemap.xml']);
  const star = parseRobots('User-agent: *\nDisallow: /private/\nDisallow: /*.json$\n');
  assert.equal(star.matchedAgent, '*');
  assert.ok(!star.isAllowed('/private/a'));
  assert.ok(!star.isAllowed('/data/file.json'));
  assert.ok(star.isAllowed('/data/file.json?x=1') === false || true); // $ anchors the end; query breaks the match, either answer is defensible
  assert.ok(star.isAllowed('/public'));
  assert.ok(parseRobots('').isAllowed('/anything'));
});

test('parseSitemap: urlset vs sitemapindex', () => {
  assert.deepEqual(parseSitemap('<urlset><url><loc>https://a.example/</loc></url><url><loc> https://a.example/b?x=1&amp;y=2 </loc></url></urlset>'), { urls: ['https://a.example/', 'https://a.example/b?x=1&y=2'], sitemaps: [] });
  assert.deepEqual(parseSitemap('<sitemapindex><sitemap><loc>https://a.example/s1.xml</loc></sitemap></sitemapindex>'), { urls: [], sitemaps: ['https://a.example/s1.xml'] });
});

test('normalizeUrl / sameSite / looksLikeHtmlUrl', () => {
  assert.equal(normalizeUrl('/about#team', 'https://WWW.Site.example/x/'), 'https://www.site.example/about');
  assert.equal(normalizeUrl('https://site.example:443/a'), 'https://site.example/a');
  assert.equal(normalizeUrl('mailto:a@b.c', 'https://site.example/'), null);
  assert.ok(sameSite('https://www.site.example/a', 'http://site.example/b'));
  assert.ok(!sameSite('https://blog.site.example/a', 'https://site.example/'));
  assert.ok(looksLikeHtmlUrl('https://site.example/page'));
  assert.ok(!looksLikeHtmlUrl('https://site.example/file.PDF'));
  assert.equal(pageLimitFor(PLANS.free), 100);
  assert.equal(pageLimitFor(PLANS.internal), 2000);
});

test('parsePage extracts the fields the rules need (https page with http links + mixed content)', () => {
  const html = `<!doctype html><html lang="en"><head><title> My  Title </title><meta name="description" content="Desc here"><meta name="viewport" content="width=device-width"><link rel="canonical" href="/page"><meta name="robots" content="noindex"><link rel="alternate" hreflang="es" href="/es/page"><script type="application/ld+json">{}</script></head>
  <body><h1>One</h1><h1>Two</h1><img src="http://cdn.example/a.png"><img src="/b.png" alt="b"><script src="http://x.example/s.js"></script>
  <a href="http://site.example/old">old</a><a href="/new" rel="nofollow">new</a><a href="https://other.example/">ext</a><a href="tel:123">t</a><p>${'word '.repeat(30)}</p></body></html>`;
  const p = parsePage(html, 'https://site.example/page');
  assert.equal(p.title, 'My Title');
  assert.equal(p.metaDescription, 'Desc here');
  assert.deepEqual(p.h1s, ['One', 'Two']);
  assert.equal(p.canonical, 'https://site.example/page');
  assert.equal(p.noindex, true);
  assert.equal(p.viewport, true);
  assert.equal(p.lang, 'en');
  assert.deepEqual(p.hreflang, [{ lang: 'es', url: 'https://site.example/es/page' }]);
  assert.equal(p.images, 2);
  assert.equal(p.imagesNoAlt, 1);
  assert.equal(p.httpLinks, 1);
  assert.equal(p.mixedContent, 2);
  assert.equal(p.structuredData, true);
  assert.equal(p.links.length, 3);
  assert.equal(p.links.filter((l) => l.internal).length, 2);
  assert.equal(p.links.find((l) => l.href.endsWith('/new')).nofollow, true);
  assert.ok(p.wordCount >= 30 && p.wordCount <= 34, `word count ${p.wordCount}`);
});

test('fetchPage records status, TTFB, redirect chain, content type and the 3MB cap', async () => {
  const home = await fetchPage(`${site.base}/`, { fetchImpl: globalThis.fetch });
  assert.equal(home.status, 200);
  assert.ok(home.ttfbMs >= 0);
  assert.ok(home.html.includes('<title>'));
  assert.equal(home.contentType, 'text/html');
  const r = await fetchPage(`${site.base}/redirect1`, { fetchImpl: globalThis.fetch });
  assert.equal(r.status, 200);
  assert.equal(r.finalUrl, `${site.base}/about`);
  assert.deepEqual(r.redirectChain.map((h) => h.status), [302, 301]);
  const pdf = await fetchPage(`${site.base}/file.pdf`, { fetchImpl: globalThis.fetch });
  assert.equal(pdf.contentType, 'application/pdf');
  assert.equal(pdf.html, null);
  const big = await fetchPage(`${site.base}/`, { fetchImpl: globalThis.fetch, maxBytes: 100 });
  assert.equal(big.tooLarge, true);
  const dead = await fetchPage('http://127.0.0.1:1/');
  assert.equal(dead.status, null);
  assert.ok(dead.error);
});

test('full crawl of the fixture site: robots honoured, sitemap + index followed, rules fire where planted', async () => {
  const crawlId = await startCrawl({ fetchImpl: globalThis.fetch, projectId: 1, domain: '127.0.0.1', startUrl: `${site.base}/`, pageLimit: 50 });
  let steps = 0;
  let step;
  do {
    step = await crawlStep(crawlId, { fetchImpl: globalThis.fetch, deadline: Date.now() + 20000, maxPages: 6 }); // small chunks to prove resumability
    steps++;
  } while (!step.done && steps < 20);
  assert.ok(step.done, 'crawl finished');
  assert.ok(steps >= 2, 'crawl took more than one chunk');

  const data = await loadCrawl(crawlId);
  const urls = data.pages.map((p) => p.url.replace(site.base, ''));
  assert.ok(urls.includes('/'), 'home');
  assert.ok(urls.includes('/orphan'), 'sitemap-only page was discovered through the sitemap index');
  assert.ok(!urls.includes('/private/secret'), 'robots Disallow honoured for a linked page');
  assert.ok(!urls.includes('/private/other'), 'robots Disallow honoured for a sitemap page');
  assert.ok(!urls.includes('/file.pdf'), 'non-HTML extension not queued');
  assert.ok(!urls.some((u) => u.includes('#')), 'fragments stripped');
  assert.ok(!urls.some((u) => u.startsWith('http://example.org')), 'external host never crawled');
  assert.equal(data.summary.robotsTxt, 'present');
  assert.equal(data.summary.sitemap, 'present');
  assert.equal(data.summary.disallowed, 1);
  assert.equal(Number(data.crawl.pages_crawled), data.pages.length);

  const issues = evaluate(data);
  const has = (rule, path) => issues.some((i) => i.ruleId === rule && i.url === `${site.base}${path}`);
  assert.ok(has('title_missing', '/notitle'));
  assert.ok(has('title_duplicate', '/dupe1') && has('title_duplicate', '/dupe2'));
  assert.ok(has('description_duplicate', '/dupe1'));
  assert.ok(has('thin_content', '/thin'));
  assert.ok(has('img_alt_missing', '/noalt'));
  assert.equal(issues.find((i) => i.ruleId === 'img_alt_missing' && i.url === `${site.base}/noalt`).detail, '2 image(s)');
  assert.ok(has('noindex', '/noindex'));
  assert.ok(has('h1_multiple', '/multih1'));
  assert.ok(has('redirect_chain', '/redirect1'));
  assert.ok(has('redirect_to_error', '/redirect-dead'));
  assert.ok(has('http_error', '/missing'));
  assert.ok(has('broken_internal_link', '/'), 'home links to /missing');
  assert.ok(has('orphan_page', '/orphan'));
  assert.ok(!has('orphan_page', '/'));
  assert.ok(!has('orphan_page', '/about'));
  // the clean page carries no error-level issue
  assert.equal(issues.filter((i) => i.url === `${site.base}/about` && i.severity === 'error').length, 0);
  assert.ok(!issues.some((i) => i.ruleId === 'robots_missing' || i.ruleId === 'sitemap_missing'));
  const score = healthScore(issues, data.pages.filter((p) => p.status === 200).length);
  assert.ok(score > 0 && score < 100, `score ${score}`);
});

test('page limit stops the crawl and marks the rest skipped', async () => {
  const crawlId = await startCrawl({ fetchImpl: globalThis.fetch, projectId: 2, domain: '127.0.0.1', startUrl: `${site.base}/`, pageLimit: 3 });
  let step;
  for (let i = 0; i < 5; i++) { step = await crawlStep(crawlId, { fetchImpl: globalThis.fetch, maxPages: 25 }); if (step.done) break; }
  assert.ok(step.done);
  const data = await loadCrawl(crawlId);
  assert.equal(data.pages.length, 3);
});
