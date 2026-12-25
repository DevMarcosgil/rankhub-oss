// Pure rule tests: no DB, no network. Includes the fixture that MUST fail if a rule breaks
// (a page with no title must produce title_missing) and the clean-page sanity check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, healthScore, diffIssues, countBySeverity, RULES, WEIGHTS, SCALE } from '../src/engines/rules.js';

function cleanPage(url, over = {}) {
  return {
    url, finalUrl: url, status: 200, error: null, ttfbMs: 120, bytes: 20000, redirectChain: [],
    title: 'A Perfectly Fine Page Title', metaDescription: 'A meta description that is long enough to be useful and short enough to fit in the result snippet.',
    h1Count: 1, wordCount: 400, canonical: url, noindex: false, viewport: true, lang: 'en', hreflang: [],
    images: 2, imagesNoAlt: 0, httpLinks: 0, mixedContent: 0, structuredData: true, tooLarge: false, depth: 0,
    ...over,
  };
}
const HOME = 'https://site.example/';
const summaryOk = { home: HOME, robotsTxt: 'present', sitemap: 'present' };
const ids = (issues) => issues.map((i) => i.ruleId);

test('MUST FAIL if broken: a page without a title produces title_missing', () => {
  const issues = evaluate({ pages: [cleanPage(HOME, { title: null })], links: [], summary: summaryOk });
  assert.ok(ids(issues).includes('title_missing'), `expected title_missing, got ${ids(issues).join(',')}`);
  assert.equal(issues.find((i) => i.ruleId === 'title_missing').severity, 'error');
});

test('sanity: a clean single-page site produces zero issues and health 100', () => {
  const issues = evaluate({ pages: [cleanPage(HOME)], links: [], summary: summaryOk });
  assert.deepEqual(issues, []);
  assert.equal(healthScore(issues, 1), 100);
});

test('every rule id in RULES is unique and has why + fix', () => {
  const seen = new Set();
  for (const r of RULES) {
    assert.ok(!seen.has(r.id), `duplicate rule ${r.id}`);
    seen.add(r.id);
    assert.ok(['error', 'warning', 'notice'].includes(r.severity));
    assert.ok(r.title && r.why && r.fix, `rule ${r.id} incomplete`);
  }
});

test('page-level rules fire on the right pages', () => {
  const pages = [
    cleanPage(HOME, { title: 'x'.repeat(61), metaDescription: 'y'.repeat(161), h1Count: 2, imagesNoAlt: 3, wordCount: 50, httpLinks: 2, mixedContent: 1, canonical: null, viewport: false, lang: null, structuredData: false, ttfbMs: 1600 }),
    cleanPage('https://site.example/short', { title: 'Tiny', metaDescription: null, h1Count: 0, noindex: true, canonical: 'https://site.example/other' }),
    cleanPage('https://site.example/big', { tooLarge: true, bytes: 4 * 1048576 }),
  ];
  const links = [{ from_url: HOME, to_url: 'https://site.example/short', internal: 1 }, { from_url: HOME, to_url: 'https://site.example/big', internal: 1 }];
  const issues = evaluate({ pages, links, summary: summaryOk });
  const at = (url) => ids(issues.filter((i) => i.url === url)).sort();
  assert.deepEqual(at(HOME), ['canonical_missing', 'description_long', 'h1_multiple', 'http_links', 'img_alt_missing', 'lang_missing', 'link_to_noindex', 'mixed_content', 'slow_ttfb', 'structured_data_missing', 'thin_content', 'title_long', 'viewport_missing']);
  assert.deepEqual(at('https://site.example/short'), ['canonical_other', 'description_missing', 'h1_missing', 'noindex', 'title_short']);
  assert.deepEqual(at('https://site.example/big'), ['page_too_large']);
});

test('duplicates, redirects, broken links, orphans, site-level rules, hreflang', () => {
  const a = cleanPage('https://site.example/a', { title: 'Same Title On Two Pages Here', metaDescription: 'Same description text on two pages, long enough to pass the length checks easily.' });
  const b = cleanPage('https://site.example/b', { title: 'Same Title On Two Pages Here', metaDescription: 'Same description text on two pages, long enough to pass the length checks easily.' });
  const chain = cleanPage('https://site.example/r1', { finalUrl: 'https://site.example/a', canonical: 'https://site.example/a', redirectChain: [{ url: 'https://site.example/r1', status: 302, to: 'https://site.example/r2' }, { url: 'https://site.example/r2', status: 301, to: 'https://site.example/a' }] });
  const dead = { ...cleanPage('https://site.example/rdead'), finalUrl: 'https://site.example/gone', status: 404, redirectChain: [{ url: 'https://site.example/rdead', status: 301, to: 'https://site.example/gone' }] };
  const missing = { ...cleanPage('https://site.example/missing'), status: 404 };
  const failed = { ...cleanPage('https://site.example/timeout'), status: null, error: 'timeout after 15000ms' };
  const orphan = cleanPage('https://site.example/orphan');
  const en = cleanPage('https://site.example/en', { hreflang: [{ lang: 'en', url: 'https://site.example/en' }, { lang: 'es', url: 'https://site.example/es' }, { lang: 'english', url: 'https://site.example/xx' }] });
  const es = cleanPage('https://site.example/es', { hreflang: [{ lang: 'es', url: 'https://site.example/es' }] });
  const home = cleanPage(HOME);
  const links = ['a', 'b', 'r1', 'rdead', 'missing', 'timeout', 'en', 'es'].map((p) => ({ from_url: HOME, to_url: `https://site.example/${p}`, internal: 1 }));
  const issues = evaluate({ pages: [home, a, b, chain, dead, missing, failed, orphan, en, es], links, summary: { home: HOME, robotsTxt: 'missing', sitemap: 'missing' } });
  const has = (rule, url) => issues.some((i) => i.ruleId === rule && i.url === url);
  assert.ok(has('title_duplicate', 'https://site.example/a') && has('title_duplicate', 'https://site.example/b'));
  assert.ok(has('description_duplicate', 'https://site.example/a'));
  assert.ok(has('redirect_chain', 'https://site.example/r1'));
  assert.ok(has('redirect_to_error', 'https://site.example/rdead'));
  assert.ok(has('http_error', 'https://site.example/missing'));
  assert.ok(has('fetch_failed', 'https://site.example/timeout'));
  assert.ok(has('broken_internal_link', HOME), 'home links to /missing');
  assert.equal(issues.filter((i) => i.ruleId === 'broken_internal_link').length, 3, 'missing, rdead (404 after redirect) and timeout');
  assert.ok(has('orphan_page', 'https://site.example/orphan'));
  assert.ok(!has('orphan_page', HOME), 'home is never an orphan');
  assert.ok(has('robots_missing', HOME) && has('sitemap_missing', HOME));
  assert.ok(has('hreflang_invalid', 'https://site.example/en'));
  assert.ok(has('hreflang_no_return', 'https://site.example/en'), 'es does not link back to en');
  assert.ok(!has('hreflang_no_return', 'https://site.example/es'));
});

test('health score formula: weights, per-rule cap at N distinct URLs, clamp', () => {
  assert.equal(WEIGHTS.error, 3);
  assert.equal(WEIGHTS.warning, 1);
  assert.equal(WEIGHTS.notice, 0.25);
  const issues = [];
  for (let i = 0; i < 2; i++) issues.push({ ruleId: 'title_missing', severity: 'error', url: `u${i}` });
  for (let i = 0; i < 3; i++) issues.push({ ruleId: 'h1_missing', severity: 'warning', url: `u${i}` });
  for (let i = 0; i < 40; i++) issues.push({ ruleId: 'lang_missing', severity: 'notice', url: `u${i}` });
  // P = 2x3 + 3x1 + min(40,10)x0.25 = 11.5 ; score = 100 - 8.333 x 1.15 = 90.4
  assert.equal(healthScore(issues, 10), 90.4);
  assert.equal(Math.round(SCALE * 100) / 100, 8.33);
  // same rule on the same URL twice counts once
  assert.equal(healthScore([{ ruleId: 'title_missing', url: 'u' }, { ruleId: 'title_missing', url: 'u' }], 1), 75);
  // one error on every page -> 75; four errors on every page -> 0 (clamped)
  const four = ['title_missing', 'http_error', 'mixed_content', 'broken_internal_link'].map((r) => ({ ruleId: r, url: 'u' }));
  assert.equal(healthScore(four, 1), 0);
  assert.equal(healthScore([], 0), 100);
});

test('diff and counts', () => {
  const prev = [{ ruleId: 'title_missing', url: 'a' }, { ruleId: 'h1_missing', url: 'b' }];
  const cur = [{ ruleId: 'title_missing', url: 'a' }, { ruleId: 'thin_content', url: 'c' }];
  const d = diffIssues(prev, cur);
  assert.deepEqual(d.added.map((i) => i.url), ['c']);
  assert.deepEqual(d.fixed.map((i) => i.url), ['b']);
  assert.deepEqual(countBySeverity([{ severity: 'error' }, { severity: 'error' }, { severity: 'notice' }]), { error: 2, warning: 0, notice: 1 });
});
