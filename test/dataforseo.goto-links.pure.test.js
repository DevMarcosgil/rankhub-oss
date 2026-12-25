// D-473 (2026-11-14): Google wraps every organic and local-pack link in https://google.com/goto?url=<opaque>, and
// DataForSEO reports domain "google.com" for them. These tests use trimmed real responses from 2026-11-14
// (test/fixtures/dfs/goto-*.json) and check that every reader gets the real site, never google.com, and that no
// goto link is kept as a result's url. No network, no DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extractResult, breadcrumbHost, websiteNameHost, resolveGotoItem, isGotoUrl } from '../src/data/dataforseo.js';
import { parsePositions, competitors, shareOfVoice, cannibalization } from '../src/engines/ranktrack.js';

const fx = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/dfs/${name}`, import.meta.url), 'utf8'));
const ADV = () => extractResult(fx('goto-organic-advanced-2026-11-14.json'))[0];
const REG = () => extractResult(fx('goto-organic-regular-2026-11-14.json'))[0];
const GOTO = 'https://google.com/goto?url=CAESXQHEIkXX&gsessionid=abc';

test('breadcrumbHost reads a dated breadcrumb and a bare host', () => {
  assert.equal(breadcrumbHost('https://www.legacyservices.example · Oct 19, 2025'), 'legacyservices.example');
  assert.equal(breadcrumbHost('https://roofcat.com'), 'roofcat.com');
  assert.equal(breadcrumbHost('https://m.yelp.com › biz › platinum-roofing-and-renov...'), 'm.yelp.com');
  assert.equal(breadcrumbHost('170+ followers'), null);
  assert.equal(breadcrumbHost('Facebook · Across the Board Roofing'), null);
});

test('websiteNameHost maps social and marketplace names, keeps a host-looking name, and gives up otherwise', () => {
  assert.equal(websiteNameHost('Facebook · Across the Board Roofing'), 'facebook.com');
  assert.equal(websiteNameHost('Instagram · Acme Roofing'), 'instagram.com');
  assert.equal(websiteNameHost('Yelp'), 'yelp.com');
  assert.equal(websiteNameHost('roofcat.com'), 'roofcat.com');
  assert.equal(websiteNameHost('www.IdealRestorationKY.com'), 'idealrestorationky.com');
  assert.equal(websiteNameHost('Legacy Services Group'), null);
  assert.equal(websiteNameHost('Google'), null);
  assert.equal(websiteNameHost(''), null);
  assert.equal(websiteNameHost(null), null);
});

test('isGotoUrl knows both goto hosts and nothing else', () => {
  assert.equal(isGotoUrl(GOTO), true);
  assert.equal(isGotoUrl('https://www.google.com/goto?url=X'), true);
  assert.equal(isGotoUrl('https://google.com/search?q=x'), false);
  assert.equal(isGotoUrl('https://legacyservices.example/goto?url=x'), false);
  assert.equal(isGotoUrl(null), false);
});

test('real organic items: domain from the breadcrumb, url is the site root (not exact), the goto link kept aside', () => {
  const organic = ADV().items.filter((i) => i.type === 'organic');
  for (const it of organic) {
    assert.notEqual(it.domain, 'google.com', `rank ${it.rank_group} still reads google.com`);
    assert.equal(isGotoUrl(it.url), false, `rank ${it.rank_group} keeps a goto link as url`);
    assert.match(it.goto_url, /^https:\/\/google\.com\/goto\?url=/);
    assert.equal(it.goto_domain, 'google.com');
    assert.equal(it.url_exact, false);
  }
  const by = Object.fromEntries(organic.map((i) => [i.rank_group, i]));
  assert.equal(by[1].domain, 'homeadvisor.com');
  assert.equal(by[1].url, 'https://www.homeadvisor.com/');
  assert.equal(by[5].domain, 'legacyservices.example');
  assert.equal(by[5].url, 'https://legacyservices.example/');
  // Social results: the breadcrumb is a follower count, the site is in website_name.
  assert.equal(by[3].domain, 'facebook.com');
  assert.equal(by[3].url, 'https://facebook.com/');
  assert.equal(by[7].domain, 'facebook.com');
});

test('local-pack items have no breadcrumb: domain null (never google.com), url null, goto link kept', () => {
  const pack = ADV().items.filter((i) => i.type === 'local_pack');
  assert.equal(pack.length, 3);
  for (const it of pack) {
    assert.equal(it.domain, null);
    assert.equal(it.url, null);
    assert.equal(it.url_exact, false);
    assert.match(it.goto_url, /google\.com\/goto/);
  }
});

test('unwrapped items pass through untouched, and resolving twice changes nothing', () => {
  const plain = { type: 'organic', domain: 'aleroofingky.com', url: 'https://aleroofingky.com/roof-repair', breadcrumb: 'https://other.com' };
  assert.deepEqual(resolveGotoItem({ ...plain }), plain);
  const once = resolveGotoItem({ type: 'organic', domain: 'google.com', url: GOTO, breadcrumb: 'https://legacyservices.example › a' });
  const twice = resolveGotoItem({ ...once });
  assert.deepEqual(twice, once);
});

test('parsePositions on a real wrapped SERP: no google.com row, our site found, no page claimed (site root only in siteUrl)', () => {
  const p = parsePositions(REG(), 'mapquest.com');
  assert.equal(p.position, 3);
  assert.equal(p.url, null, 'the site root is a stand-in, never our ranking page');
  assert.equal(p.siteUrl, 'https://www.mapquest.com/');
  assert.equal(p.urlExact, false);
  assert.ok(p.rows.every((r) => r.url === null && r.exact === false), 'stored SERP rows hold no stand-in url');
  assert.equal(p.top10[2].url, 'https://www.mapquest.com/');
  assert.ok(p.top10[2].title, 'a stand-in keeps its title for SERP clusters');
  assert.match(p.gotoUrl, /google\.com\/goto/);
  assert.deepEqual(p.top10.map((t) => t.domain), ['affirmedroofingky.com', 'roofing-directory.com', 'mapquest.com', 'facebook.com', 'modernize.com', 'richmond-ky.famesroofing.com', 'm.yelp.com', 'todayshomeowner.com', 'facebook.com']);
  assert.ok(p.top10.every((t) => !isGotoUrl(t.url)));
  assert.ok(p.top10.every((t) => t.exact === false), 'top-10 urls that are only a site root say so');
  assert.ok(p.rows.every((r) => r.domain !== 'google.com'));
});

test('parsePositions on an unwrapped SERP keeps exact urls and adds no exact flag to top10', () => {
  const p = parsePositions({ items: [{ type: 'organic', rank_group: 1, domain: 'acmeroofing.example', url: 'https://acmeroofing.example/a' }] }, 'acmeroofing.example');
  assert.equal(p.url, 'https://acmeroofing.example/a');
  assert.equal(p.urlExact, true);
  assert.equal(p.gotoUrl, null);
  assert.deepEqual(p.top10, [{ rank: 1, domain: 'acmeroofing.example', url: 'https://acmeroofing.example/a' }]);
});

test('an organic item with no known site is left out of rows and top10 instead of counting as google.com', () => {
  const raw = { tasks: [{ result: [{ items: [
    { type: 'organic', rank_group: 1, domain: 'google.com', url: GOTO, breadcrumb: '12 followers', website_name: 'Some Unknown Network · Name' },
    { type: 'organic', rank_group: 2, domain: 'google.com', url: GOTO, breadcrumb: 'https://legacyservices.example › x' },
  ] }] }] };
  const p = parsePositions(extractResult(raw)[0], 'acmeroofing.example');
  assert.deepEqual(p.rows.map((r) => r.domain), ['legacyservices.example']);
  assert.deepEqual(p.top10.map((r) => r.domain), ['legacyservices.example']);
});

test('competitors and share of voice skip old stored google.com goto entries and null domains', () => {
  const runs = [
    { keyword_id: 1, top10: JSON.stringify([{ rank: 1, domain: 'google.com', url: GOTO }, { rank: 2, domain: 'legacyservices.example', url: 'https://legacyservices.example/' }, { rank: 3, domain: null, url: null }]) },
    { keyword_id: 2, top10: [{ rank: 1, domain: 'google.com', url: 'https://www.google.com/goto?url=Y' }, { rank: 4, domain: 'roofcat.com', url: 'https://roofcat.com/' }] },
  ];
  assert.deepEqual(competitors(runs, 'acmeroofing.example').map((c) => c.domain), ['legacyservices.example', 'roofcat.com']);
  const sov = shareOfVoice(runs, new Map([[1, 100], [2, 100]]));
  assert.deepEqual([...sov.byDomain.keys()].sort(), ['roofcat.com', 'legacyservices.example']);
});

test('cannibalization ignores stored goto links (new every call) instead of counting each as a page', () => {
  const base = { keyword: 'roof repair', location_code: 2840, device: 'desktop' };
  const runs = [
    { ...base, run_date: '2026-11-10', url: 'https://google.com/goto?url=AAA&gsessionid=1' },
    { ...base, run_date: '2026-11-11', url: 'https://google.com/goto?url=BBB&gsessionid=2' },
    { ...base, run_date: '2026-11-12', url: 'https://www.google.com/goto?url=CCC' },
    { ...base, run_date: '2026-11-13', url: 'https://acmeroofing.example/roof-repair/' },
  ];
  assert.deepEqual(cannibalization(runs), []);
});

test('cannibalization: a site-root fallback next to an exact page of the same site is not two pages', () => {
  const base = { keyword: 'roof repair', location_code: 2840, device: 'desktop' };
  const runs = [
    { ...base, run_date: '2026-11-13', url: 'https://acmeroofing.example/', serp_features: JSON.stringify({ url_exact: false }) },
    { ...base, run_date: '2026-11-14', url: 'https://acmeroofing.example/roof-repair/', serp_features: { url_exact: true } },
  ];
  assert.deepEqual(cannibalization(runs), []);
  // Two exact pages still count, and a fallback root alone (no exact page that keyword) is still one URL.
  const two = cannibalization([...runs, { ...base, run_date: '2026-11-15', url: 'https://acmeroofing.example/flat-roof/', serp_features: '{"url_exact":true}' }]);
  assert.equal(two.length, 1);
  assert.deepEqual(two[0].urls.map((u) => u.url).sort(), ['acmeroofing.example/flat-roof', 'acmeroofing.example/roof-repair']);
  // A real homepage that ranked (exact) is a page like any other.
  const home = cannibalization([{ ...base, run_date: '2026-11-13', url: 'https://acmeroofing.example/', serp_features: { url_exact: true } }, runs[1]]);
  assert.equal(home.length, 1);
});

test('SERP clusters never match on goto links or site-root stand-ins (they would merge every SERP that shows yelp.com)', async () => {
  const { clusterBySerp } = await import('../src/engines/serp-cluster.js');
  const t = (entries) => JSON.stringify(entries.map((e, i) => ({ rank: i + 1, ...e })));
  const roots = [{ domain: 'yelp.com', url: 'https://www.yelp.com/', exact: false }, { domain: 'bbb.org', url: 'https://www.bbb.org/', exact: false }, { domain: 'facebook.com', url: 'https://facebook.com/', exact: false }];
  const gotos = [{ domain: 'google.com', url: 'https://google.com/goto?url=A' }, { domain: 'google.com', url: 'https://google.com/goto?url=A' }, { domain: 'google.com', url: 'https://google.com/goto?url=A' }];
  const rows = [
    { keyword_id: 1, keyword: 'roof repair', location_code: 1, device: 'desktop', top10: t(roots) },
    { keyword_id: 2, keyword: 'realtor richmond', location_code: 1, device: 'desktop', top10: t(roots) },
    { keyword_id: 3, keyword: 'gutters', location_code: 1, device: 'desktop', top10: t(gotos) },
    { keyword_id: 4, keyword: 'siding', location_code: 1, device: 'desktop', top10: t(gotos) },
  ];
  const res = clusterBySerp(rows, {});
  assert.equal(res.clusters.length, 0);
  assert.equal(res.withoutSerp, 4, 'no comparable urls: counted, not guessed');
  assert.equal(res.hidden, 4, 'each has a stored top 10 whose page links Google hid');
});
