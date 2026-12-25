// Lane S1 pure tests: the extra Site Audit rules and the page extras. No DB, no network.
// Every "MUST FAIL" test builds a page that breaks exactly one rule and asserts that rule fires; the clean page asserts
// none of the 87 extra rules fires, so a rule that always fires cannot pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePage } from '../src/engines/crawler.js';
import { evaluate, RULES, RULE_THEME, THEMES, themeOf, healthScore } from '../src/engines/rules.js';
import { issueSentence, SENTENCE_RULE_IDS } from '../src/engines/audit-copy.js';
import { EXTRA_RULES, evaluateExtra, schemaProblems, clickDepths } from '../src/engines/rules-extra.js';
import { simhash, hamming } from '../src/engines/page-extras.js';

const HOME = 'https://site.example/';
const LOREM = 'Our roofing crew repairs leaks, replaces shingles and installs metal roofs across Richmond and Lexington Kentucky every week of the year. ';
const body = (n = 40) => Array.from({ length: n }, (_, i) => `<p>${LOREM}Detail number ${i} covers flashing, gutters and ventilation.</p>`).join('\n');
const html = ({ title = 'Roof Repair in Richmond KY | Site Example', desc = 'Fast, honest roof repair for homeowners in Richmond and Lexington Kentucky, with a written quote before any work starts.', h1 = 'Roof Repair in Richmond', head = '', inner = '', lang = 'en' } = {}) => `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title>
<meta name="description" content="${desc}"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="canonical" href="HOMEURL"><link rel="icon" href="/f.ico">
<meta property="og:title" content="t"><meta property="og:image" content="https://site.example/i.webp"><meta name="twitter:card" content="summary">
${head}</head><body><nav><a href="/a/">Services</a></nav><main><h1>${h1}</h1>${body()}<a href="/b/">Our work</a>${inner}</main></body></html>`;

function pageFrom(url, markup, over = {}) {
  const src = markup.replace('HOMEURL', url);
  const p = parsePage(src, url, { headers: {}, bytes: src.length });
  return {
    url, finalUrl: url, status: 200, error: null, ttfbMs: 100, loadMs: 200, bytes: src.length, redirectChain: [],
    title: p.title, metaDescription: p.metaDescription, h1Count: p.h1s.length, h1: p.h1s.join(' | '), wordCount: p.wordCount,
    canonical: p.canonical, noindex: p.noindex, viewport: p.viewport, lang: p.lang, hreflang: p.hreflang, images: p.images,
    imagesNoAlt: p.imagesNoAlt, httpLinks: p.httpLinks, mixedContent: p.mixedContent, structuredData: p.structuredData, tooLarge: false,
    depth: 0, jsonldTypes: p.jsonldTypes, jsonldInvalid: p.jsonldInvalid, extra: p.extra, contentType: 'text/html', ...over,
  };
}
const extraIds = new Set(EXTRA_RULES.map((r) => r.id));
const fired = (pages, { links = [], summary = {}, external = [] } = {}) => evaluateExtra({ pages, links, summary: { home: HOME, ...summary }, external }).map((i) => i.ruleId);
const links = (...pairs) => pairs.map(([f, t, o = {}]) => ({ from_url: f, to_url: t, internal: 1, nofollow: 0, ...o }));

test('catalogue: 124 rules, 87 new, unique ids, every one has why + fix + a theme', () => {
  assert.equal(RULES.length, 124);
  assert.equal(EXTRA_RULES.length, 87);
  const seen = new Set();
  const themes = new Set(THEMES.map((t) => t.key));
  for (const r of RULES) {
    assert.ok(!seen.has(r.id), `duplicate ${r.id}`);
    seen.add(r.id);
    assert.ok(r.title && r.why && r.fix && ['error', 'warning', 'notice'].includes(r.severity), r.id);
    assert.ok(themes.has(themeOf(r.id)), `${r.id} has no theme`);
  }
  for (const id of extraIds) assert.equal(RULE_THEME[id], EXTRA_RULES.find((r) => r.id === id).theme);
});

test('clean page with full head and a self canonical fires none of the extra rules', () => {
  const home = pageFrom(HOME, html({ head: '<script type="application/ld+json">{"@context":"https://schema.org","@type":"RoofingContractor","name":"Site","address":"1 Main St","telephone":"1","openingHours":"Mo-Fr","geo":{"@type":"GeoCoordinates"},"image":"x","url":"https://site.example/","priceRange":"$$"}</script>', inner: '<a href="/a/">Services</a>' }));
  const out = fired([home], { links: links([HOME, 'https://site.example/a/'], [HOME, 'https://site.example/b/']) });
  assert.deepEqual(out.filter((i) => extraIds.has(i)), [], `unexpected: ${out.join(',')}`);
});

test('a page recorded before migration 249 (no extra) produces no page-level extra issues', () => {
  const p = pageFrom(HOME, html());
  delete p.extra;
  assert.deepEqual(fired([p]), []);
});

test('MUST FAIL if broken: title / description / heading rules', () => {
  const dup = (markup) => fired([pageFrom(HOME, markup)]);
  assert.ok(dup(html({ title: 'Just another WordPress site' })).includes('title_generic'));
  assert.ok(dup(html({ title: 'ROOF REPAIR RICHMOND KENTUCKY' })).includes('title_all_caps'));
  assert.ok(dup(html({ title: 'Roof roof roof repair Richmond' })).includes('title_repetition'));
  assert.ok(dup(html({ title: 'Plumbing supplies wholesale warehouse', h1: 'Roof Repair' })).includes('title_h1_mismatch'));
  assert.ok(dup(html({ desc: 'Short one.' })).includes('description_short'));
  assert.ok(dup(html({ head: '<title>Second</title>' })).includes('title_multiple'));
  assert.ok(dup(html({ head: '<meta name="description" content="Another description here">' })).includes('description_multiple'));
  assert.ok(dup(html({ h1: 'A'.repeat(90) })).includes('h1_long'));
  assert.ok(dup(html({ inner: '<h4>Skipped</h4>' })).includes('heading_skip'));
  assert.ok(dup(html({ inner: '<p>lorem ipsum dolor sit amet</p>' })).includes('lorem_ipsum'));
  assert.ok(dup(html({ h1: '' })).includes('h1_empty'));
});

test('MUST FAIL if broken: head hygiene', () => {
  const run = (markup) => fired([pageFrom(HOME, markup)]);
  const noHead = html().replace('<meta property="og:title" content="t"><meta property="og:image" content="https://site.example/i.webp"><meta name="twitter:card" content="summary">', '').replace('<link rel="icon" href="/f.ico">', '').replace('<meta charset="utf-8">', '').replace('<!DOCTYPE html>', '');
  const ids = run(noHead);
  for (const id of ['og_missing', 'twitter_card_missing', 'favicon_missing', 'charset_missing', 'doctype_missing']) assert.ok(ids.includes(id), `${id} not in ${ids}`);
  assert.ok(run(html({ head: '<meta http-equiv="refresh" content="0; url=https://site.example/x">' })).includes('meta_refresh'));
  assert.ok(run(html({ head: '<meta name="robots" content="nofollow">' })).includes('nofollow_page'));
  assert.ok(run(html({ head: '<meta name="robots" content="max-snippet:0">' })).includes('snippet_blocked'));
  assert.ok(run(html().replace('initial-scale=1', 'initial-scale=1, user-scalable=no')).includes('viewport_not_responsive'));
  assert.ok(run(html({ inner: '<form action="http://site.example/send"></form>' })).includes('insecure_form'));
});

test('MUST FAIL if broken: images', () => {
  const imgs = '<img src="/a.jpg" alt="IMG_2031.jpg"><img src="/b.png" alt="' + 'x'.repeat(130) + '"><img src="/c.gif" alt="c"><img src="/d.jpg" alt="d"><img src="/e.jpg" alt="e">';
  const ids = fired([pageFrom(HOME, html({ inner: imgs }))]);
  for (const id of ['img_alt_filename', 'img_alt_long', 'img_dimensions_missing', 'img_legacy_format', 'img_not_lazy']) assert.ok(ids.includes(id), `${id} not in ${ids}`);
  const good = '<img src="/a.webp" width="10" height="10" alt="roof" loading="lazy"><picture><source type="image/webp" srcset="/x.webp"><img src="/x.jpg" width="1" height="1" alt="x" loading="lazy"></picture>';
  const ids2 = fired([pageFrom(HOME, html({ inner: good }))]);
  for (const id of ['img_dimensions_missing', 'img_legacy_format', 'img_not_lazy']) assert.ok(!ids2.includes(id), `${id} false positive`);
});

test('MUST FAIL if broken: performance counters', () => {
  const heavy = '<script src="/1.js"></script><script src="/2.js"></script><script src="/3.js"></script>' + Array.from({ length: 11 }, (_, i) => `<link rel="stylesheet" href="/s${i}.css">`).join('');
  const p = pageFrom(HOME, html({ head: heavy, inner: '<div></div>'.repeat(1500) }), { loadMs: 3500, bytes: 1.5 * 1048576 });
  const ids = fired([p]);
  for (const id of ['render_blocking_scripts', 'many_stylesheets', 'dom_too_large', 'slow_load', 'html_large']) assert.ok(ids.includes(id), `${id} not in ${ids}`);
});

test('MUST FAIL if broken: links on the page', () => {
  const inner = '<a href="/x/"></a><a href="/y/">click here</a><a href="https://other.example/" target="_blank">out</a>';
  const ids = fired([pageFrom(HOME, html({ inner }))]);
  for (const id of ['empty_anchor', 'generic_anchor', 'unsafe_blank_links']) assert.ok(ids.includes(id), `${id} not in ${ids}`);
  const dead = pageFrom('https://site.example/dead/', '<!DOCTYPE html><html lang="en"><head><title>Dead end page for testing</title></head><body><main><h1>Dead</h1>' + body() + '</main></body></html>');
  assert.ok(fired([dead]).includes('dead_end_page'));
});

test('canonical rules: chain, conflict, error, noindex, redirect, http, offsite', () => {
  const A = 'https://site.example/a/'; const B = 'https://site.example/b/'; const C = 'https://site.example/c/';
  const mk = (url, canonical, over = {}) => pageFrom(url, html().replace('HOMEURL', canonical || url), over);
  const chain = fired([mk(A, B), mk(B, C), mk(C, C)]);
  assert.ok(chain.includes('canonical_chain'));
  assert.ok(fired([mk(A, B), mk(B, B, { status: 404 })]).includes('canonical_to_error'));
  assert.ok(fired([mk(A, B), mk(B, B, { noindex: true })]).includes('canonical_to_noindex'));
  assert.ok(fired([mk(A, B), mk(B, B, { finalUrl: C, redirectChain: [{ url: B, status: 301, to: C }] })]).includes('canonical_to_redirect'));
  assert.ok(fired([mk(A, 'http://site.example/a/')]).includes('canonical_http_on_https'));
  assert.ok(fired([mk(A, 'https://other.example/a/')]).includes('canonical_offsite'));
  const two = pageFrom(A, html({ head: '<link rel="canonical" href="https://site.example/zzz/">' }).replace('HOMEURL', A));
  assert.ok(fired([two]).includes('canonical_conflict'));
  assert.ok(!fired([mk(A, A)]).some((i) => i.startsWith('canonical_')));
});

test('redirects: many hops, temporary, to noindex', () => {
  const hop = (n, st = 301) => Array.from({ length: n }, (_, i) => ({ url: `https://site.example/r${i}`, status: st, to: `https://site.example/r${i + 1}` }));
  assert.ok(fired([pageFrom('https://site.example/r0', html(), { finalUrl: 'https://site.example/r4', redirectChain: hop(4) })]).includes('redirect_many_hops'));
  assert.ok(fired([pageFrom('https://site.example/r0', html(), { finalUrl: 'https://site.example/r1', redirectChain: hop(1, 302) })]).includes('redirect_temporary'));
  assert.ok(!fired([pageFrom('https://site.example/r0', html(), { finalUrl: 'https://site.example/r1', redirectChain: hop(1, 301) })]).includes('redirect_temporary'));
  assert.ok(fired([pageFrom('https://site.example/r0', html(), { finalUrl: 'https://site.example/r1', redirectChain: hop(1), noindex: true })]).includes('redirect_to_noindex'));
});

test('link graph: internal link to redirect, to noindex, nofollow, depth', () => {
  const A = pageFrom('https://site.example/a/', html());
  const R = pageFrom('https://site.example/old/', html(), { finalUrl: 'https://site.example/new/', redirectChain: [{ url: 'https://site.example/old/', status: 301, to: 'https://site.example/new/' }] });
  const N = pageFrom('https://site.example/n/', html(), { noindex: true });
  const l = links([A.url, R.url], [A.url, N.url], [A.url, 'https://site.example/b/', { nofollow: 1 }]);
  const ids = fired([A, R, N], { links: l });
  for (const id of ['internal_link_redirect', 'link_to_noindex', 'internal_nofollow']) assert.ok(ids.includes(id), `${id} not in ${ids}`);
  // depth: home -> 1 -> 2 -> 3 -> 4 ; the fifth page sits 4 clicks deep
  const chain = ['', 'p1/', 'p2/', 'p3/', 'p4/'].map((s) => `https://site.example/${s}`);
  const pages = chain.map((u) => pageFrom(u, html()));
  const ls = links(...chain.slice(0, -1).map((u, i) => [u, chain[i + 1]]));
  const d = clickDepths(pages, ls, HOME);
  assert.equal(d.get('site.example'), 0);
  assert.equal(d.get('site.example/p4'), 4);
  assert.ok(fired(pages, { links: ls }).includes('deep_page'));
  // a nofollow link does not count toward depth
  assert.equal(clickDepths(pages, links([chain[0], chain[1], { nofollow: 1 }]), HOME).has('site.example/p1'), false);
});

test('duplicate and near-duplicate text', () => {
  const text = (extra = '') => `<h2>Services</h2>${Array.from({ length: 60 }, (_, i) => `<p>Section ${i} explains how the crew inspects ${i} flashing joints, valleys, ridge caps and vents before writing a quote. ${extra}</p>`).join('')}`;
  const a = pageFrom('https://site.example/a/', html({ inner: text() }));
  const b = pageFrom('https://site.example/b/', html({ inner: text() }));
  assert.ok(fired([a, b]).filter((i) => i === 'duplicate_content').length === 2);
  // canonicalised duplicate is not reported
  const bCanon = pageFrom('https://site.example/b/', html({ inner: text() }).replace('HOMEURL', 'https://site.example/a/'));
  assert.ok(!fired([a, bCanon]).includes('duplicate_content'));
  // one changed paragraph out of sixty: near duplicate, not exact
  const c = pageFrom('https://site.example/c/', html({ inner: text() + '<p>One extra sentence only on this page about Berea.</p>' }));
  const ids = fired([a, c]);
  assert.ok(ids.includes('near_duplicate_content'), ids.join(','));
  assert.ok(!ids.includes('duplicate_content'));
  // clearly different pages: neither
  const d = pageFrom('https://site.example/d/', html({ inner: Array.from({ length: 60 }, (_, i) => `<p>Totally different topic ${i}: kitchen remodeling cabinets countertops tile backsplash lighting plan ${i * 7}.</p>`).join('') }));
  assert.ok(!fired([a, d]).some((i) => i === 'duplicate_content' || i === 'near_duplicate_content'));
  assert.ok(hamming(simhash('a b c d e f'), simhash('a b c d e f')) === 0);
  assert.equal(hamming(null, 'x'), 64);
});

test('same H1 on two pages', () => {
  const a = pageFrom('https://site.example/a/', html({ h1: 'Roof repair' }));
  const b = pageFrom('https://site.example/b/', html({ h1: 'Roof repair' }));
  assert.equal(fired([a, b]).filter((i) => i === 'h1_duplicate').length, 2);
});

test('sitemap and robots rules', () => {
  const ok = pageFrom(HOME, html());
  const gone = pageFrom('https://site.example/gone/', html(), { status: 404 });
  const moved = pageFrom('https://site.example/moved/', html(), { finalUrl: 'https://site.example/new/', redirectChain: [{ url: 'https://site.example/moved/', status: 301, to: 'https://site.example/new/' }] });
  const hidden = pageFrom('https://site.example/hidden/', html(), { noindex: true });
  const other = pageFrom('https://site.example/other/', html().replace('HOMEURL', 'https://site.example/real/'));
  const listed = [HOME, gone.url, moved.url, hidden.url, other.url, 'https://site.example/blocked/'];
  const ids = fired([ok, gone, moved, hidden, other], { summary: { sitemapList: listed, sitemapBlocked: ['https://site.example/blocked/'], robotsTxt: 'present', robotsSitemaps: [], robotsStar: { allow: [], disallow: ['/', '/wp-includes/'] }, sitemapUrls: 60000 } });
  for (const id of ['sitemap_url_error', 'sitemap_url_redirect', 'noindex_in_sitemap', 'sitemap_non_canonical', 'sitemap_url_blocked', 'robots_blocks_all', 'robots_blocks_assets', 'robots_no_sitemap_line', 'sitemap_too_large']) assert.ok(ids.includes(id), `${id} not in ${ids}`);
  const extra = pageFrom('https://site.example/extra/', html());
  assert.ok(fired([ok, extra], { summary: { sitemapList: [HOME] } }).includes('indexable_not_in_sitemap'));
  assert.ok(!fired([ok, extra], { summary: { sitemapList: [HOME, extra.url] } }).includes('indexable_not_in_sitemap'));
  assert.ok(!fired([ok, extra], { summary: { sitemapList: [HOME], crawlCapped: true } }).includes('indexable_not_in_sitemap'));
  assert.ok(!fired([ok], { summary: { robotsStar: { allow: ['/'], disallow: ['/'] } } }).includes('robots_blocks_all'));
});

test('host probes: http not redirected, www and non-www both serve', () => {
  const p = [pageFrom(HOME, html())];
  assert.ok(fired(p, { summary: { httpHome: { status: 200, finalUrl: 'http://site.example/' } } }).includes('http_not_redirected'));
  assert.ok(!fired(p, { summary: { httpHome: { status: 200, finalUrl: 'https://site.example/' } } }).includes('http_not_redirected'));
  assert.ok(fired(p, { summary: { altHost: { url: 'https://www.site.example/', status: 200, finalUrl: 'https://www.site.example/' } } }).includes('www_inconsistent'));
  assert.ok(!fired(p, { summary: { altHost: { url: 'https://www.site.example/', status: 200, finalUrl: 'https://site.example/' } } }).includes('www_inconsistent'));
});

test('hreflang rules', () => {
  const en = pageFrom('https://site.example/en/', html({ head: '<link rel="alternate" hreflang="en" href="https://site.example/en/"><link rel="alternate" hreflang="es" href="https://site.example/es/">' }));
  const es = pageFrom('https://site.example/es/', html({ head: '<link rel="alternate" hreflang="es" href="https://site.example/es/">' }), { status: 404 });
  const ids = fired([en, es]);
  assert.ok(ids.includes('hreflang_to_error'));
  assert.ok(ids.includes('hreflang_no_xdefault'));
  const noSelf = pageFrom('https://site.example/fr/', html({ head: '<link rel="alternate" hreflang="en" href="https://site.example/en/">' }));
  assert.ok(fired([noSelf]).includes('hreflang_missing_self'));
  const esNoindex = pageFrom('https://site.example/es/', html(), { noindex: true });
  assert.ok(fired([en, esNoindex]).includes('hreflang_to_noindex'));
});

test('schema: required and recommended fields, missing @context, missing organization on home', () => {
  const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
  const r = (markup, url = HOME) => fired([pageFrom(url, markup)]);
  const lbBad = r(html({ head: ld({ '@context': 'https://schema.org', '@type': 'RoofingContractor', name: 'X' }) }));
  assert.ok(lbBad.includes('schema_required_missing'), lbBad.join(','));
  assert.ok(lbBad.includes('schema_recommended_missing'));
  const faqBad = fired([pageFrom('https://site.example/faq/', html({ head: ld({ '@context': 'https://schema.org', '@type': 'FAQPage' }) }))]);
  assert.ok(faqBad.includes('schema_required_missing'));
  assert.ok(r(html({ head: ld({ '@type': 'Organization', name: 'X' }) })).includes('jsonld_no_context'));
  assert.ok(r(html()).includes('schema_organization_missing'));
  assert.ok(!r(html({ head: ld({ '@context': 'https://schema.org', '@type': 'Organization', name: 'X', url: 'u', logo: 'l', sameAs: ['a'] }) })).includes('schema_organization_missing'));
  const sp = schemaProblems([{ t: ['Product'], keys: ['name', 'offers'] }, { t: ['Offer'], keys: ['priceSpecification'] }, { t: ['Review'], keys: ['reviewRating', 'author'] }]);
  assert.deepEqual(sp.req, []);
  assert.deepEqual(schemaProblems([{ t: ['Event'], keys: ['name'] }]).req, ['Event: startDate, location']);
});

test('x-robots header noindex is reported separately and counts as noindex', () => {
  const src = html();
  const p = parsePage(src.replace('HOMEURL', HOME), HOME, { headers: { xRobots: 'noindex, nofollow' } });
  assert.equal(p.noindex, true);
  assert.equal(p.extra.noindexHeader, true);
});

test('soft 404, blank page, url shape, thin text ratio', () => {
  const soft = pageFrom('https://site.example/gone/', html({ title: 'Page not found | Site' }).replace(body(), '<p>Sorry.</p>'));
  assert.ok(fired([soft]).includes('soft_404'));
  const shape = pageFrom('https://site.example/Roof_Repair/' + 'x'.repeat(120) + '?utm=1', html());
  const ids = fired([shape]);
  for (const id of ['url_too_long', 'url_underscores', 'url_uppercase', 'url_parameters']) assert.ok(ids.includes(id), `${id} not in ${ids}`);
  const blank = pageFrom('https://site.example/blank/', html(), { wordCount: 0 });
  assert.ok(fired([blank]).includes('page_blank'));
});

test('external probes: broken outside link, broken image, large image', () => {
  const p = pageFrom(HOME, html({ inner: '<a href="https://dead.example/x">x</a><img src="https://site.example/big.jpg" alt="big" width="1" height="1" loading="lazy"><img src="https://site.example/gone.jpg" alt="g" width="1" height="1" loading="lazy">' }));
  const l = [{ from_url: HOME, to_url: 'https://dead.example/x', internal: 0, nofollow: 0 }, { from_url: HOME, to_url: 'https://fine.example/', internal: 0, nofollow: 0 }, { from_url: HOME, to_url: 'https://blocks-bots.example/', internal: 0, nofollow: 0 }];
  const external = [
    { kind: 'link', url: 'https://dead.example/x', status: 404, error: null },
    { kind: 'link', url: 'https://fine.example/', status: 200, error: null },
    { kind: 'link', url: 'https://blocks-bots.example/', status: 403, error: null },
    { kind: 'image', url: 'https://site.example/big.jpg', status: 200, bytes: 500000 },
    { kind: 'image', url: 'https://site.example/gone.jpg', status: 404, bytes: null },
  ];
  const out = evaluateExtra({ pages: [p], links: l, summary: { home: HOME }, external });
  const by = (id) => out.filter((i) => i.ruleId === id);
  assert.equal(by('broken_external_link').length, 1);
  assert.equal(by('broken_external_link')[0].url, HOME);
  assert.equal(by('broken_image').length, 1);
  assert.equal(by('img_large_file').length, 1);
});

test('evaluate() merges base and extra rules and keeps health score in range', () => {
  const p = pageFrom(HOME, html({ title: 'Home' }));
  const issues = evaluate({ pages: [p], links: [], summary: { home: HOME, robotsTxt: 'present', sitemap: 'present' } });
  assert.ok(issues.some((i) => i.ruleId === 'title_generic' && i.severity === 'warning'));
  const score = healthScore(issues, 1);
  assert.ok(score >= 0 && score <= 100);
});

test('every extra rule has an issue sentence that agrees in number', () => {
  for (const r of EXTRA_RULES) {
    assert.ok(SENTENCE_RULE_IDS.includes(r.id), `sentence for ${r.id}`);
    const one = issueSentence(r.id, 1);
    const many = issueSentence(r.id, 7);
    assert.ok(one && many && !one.includes('undefined') && !many.includes('undefined'), r.id);
    assert.ok(!/^1 x /.test(one), `${r.id} fell back to the generic sentence`);
  }
  assert.equal(issueSentence('dead_end_page', 1), '1 page has no internal links out.');
  assert.equal(issueSentence('dead_end_page', 7), '7 pages have no internal links out.');
});

test('a probe the SSRF guard refused is never reported as a broken link or image; a dead host is', () => {
  const p = pageFrom(HOME, html({ inner: '<img src="https://site.example/x.jpg" alt="x" width="1" height="1" loading="lazy">' }));
  const l = [{ from_url: HOME, to_url: 'https://refused.example/', internal: 0, nofollow: 0 }, { from_url: HOME, to_url: 'https://dead.example/', internal: 0, nofollow: 0 }];
  const out = evaluateExtra({ pages: [p], links: l, summary: { home: HOME }, external: [
    { kind: 'link', url: 'https://refused.example/', status: null, error: 'blocked: Private or reserved network address is not allowed' },
    { kind: 'link', url: 'https://dead.example/', status: null, error: 'dns: getaddrinfo ENOTFOUND dead.example' },
    { kind: 'image', url: 'https://site.example/x.jpg', status: null, error: 'blocked: Private or reserved network address is not allowed' },
  ] });
  const broken = out.filter((i) => i.ruleId === 'broken_external_link');
  assert.equal(broken.length, 1);
  assert.match(broken[0].detail, /dead\.example/);
  assert.equal(out.filter((i) => i.ruleId === 'broken_image').length, 0);
});

import { diffPages } from '../src/engines/audit-compare.js';
import { settingsOf, psiSample, canManageAudit } from '../src/tools/seo-audit-extras.js';

test('page-content diff: changed fields, text changes, new and removed pages', () => {
  const pg = (url, over = {}) => ({ url, finalUrl: url, status: 200, title: 'T', metaDescription: 'D', h1: 'H', canonical: url, noindex: false, wordCount: 400, extra: { textHash: 'aaa' }, ...over });
  const prev = [pg('https://s.example/a'), pg('https://s.example/b'), pg('https://s.example/gone'), pg('https://s.example/c')];
  const cur = [pg('https://s.example/a', { title: 'New title', wordCount: 150 }), pg('https://s.example/b'), pg('https://s.example/new'), pg('https://s.example/c', { status: 404 }), ];
  const d = diffPages(prev, cur);
  assert.equal(d.counts.changed, 2);
  const a = d.changed.find((x) => x.url.endsWith('/a'));
  assert.match(a.what, /Title/); assert.match(a.what, /Word count/);
  assert.match(a.detail, /Title: T -> New title/);
  assert.match(d.changed.find((x) => x.url.endsWith('/c')).detail, /Status: 200 -> 404/);
  assert.deepEqual(d.added, ['https://s.example/new']);
  assert.deepEqual(d.removed, ['https://s.example/gone']);
  const same = diffPages(prev, prev);
  assert.equal(same.counts.changed, 0);
  const rewritten = diffPages([pg('https://s.example/x')], [pg('https://s.example/x', { extra: { textHash: 'bbb' } })]);
  assert.equal(rewritten.counts.textChanged, 1);
  assert.match(rewritten.changed[0].what, /Main text/);
  // www / scheme / trailing slash do not count as a different page
  assert.equal(diffPages([pg('http://www.s.example/a/')], [pg('https://s.example/a')]).counts.added, 0);
});

test('audit settings: customers default off, internal weekly, bad values fall back; owners and admins manage', () => {
  assert.deepEqual(settingsOf({ settings: null }, 'free'), { schedule: 'off', email: false, jsRender: false });
  assert.equal(settingsOf({ settings: null }, 'internal').schedule, 'weekly');
  assert.deepEqual(settingsOf({ settings: JSON.stringify({ audit_schedule: 'daily', audit_email: true, audit_js_render: true }) }, 'free'), { schedule: 'daily', email: true, jsRender: true });
  assert.equal(settingsOf({ settings: { audit_schedule: 'hourly' } }, 'free').schedule, 'off');
  assert.equal(settingsOf({ settings: { audit_email: 'yes' } }, 'free').email, false, 'only a real true turns email on');
  assert.ok(canManageAudit({ role: 'owner' }) && canManageAudit({ role: 'admin' }) && canManageAudit(null));
  assert.ok(!canManageAudit({ role: 'member' }));
});

test('PageSpeed sample: indexable 2xx pages, shallow and content-rich first, capped at 10', () => {
  const pages = Array.from({ length: 15 }, (_, i) => ({ url: `https://s.example/p${String(i).padStart(2, '0')}`, status: 200, depth: i % 3, wordCount: 100 + i, noindex: false }));
  pages.push({ url: 'https://s.example/hidden', status: 200, depth: 0, wordCount: 9999, noindex: true }, { url: 'https://s.example/err', status: 500, depth: 0, wordCount: 9999 });
  const s = psiSample(pages, 50);
  assert.equal(s.length, 10);
  assert.ok(!s.includes('https://s.example/hidden') && !s.includes('https://s.example/err'));
  assert.equal(psiSample(pages, 3).length, 3);
  assert.equal(psiSample(pages, 0).length, 1);
});
