process.env.GOTO_RESOLVE = 'on'; // goto lookups are opt-in (default off, PENDING-MARCOS #31); these tests use a fake fetch
// D-473: tools that read competitor pages from a Google SERP (content optimizer, content editor structure, originality
// check, on-page checker) used to fetch the goto link, which redirected to the page. Wrapped results now carry only the
// site root, so each tool resolves the goto links of the pages it is about to fetch, and never fetches a site root as if
// it were the page that ranks. Fakes for DataForSEO, Google and the page fetch: no network, no DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractResult, clearGotoCache } from '../src/data/dataforseo.js';

const content = await import('../src/tools/content.js');
const seoEngines = await import('../src/tools/seo-engines.js');
const { fetchCompetitorPages, originalityCheck, deps } = content;
const { analyzeOnPage, onPageDeps } = seoEngines;

const link = (p) => `https://google.com/goto?url=${p}&gsessionid=s1`;
const wrappedItem = (p, host, rank) => ({ type: 'organic', rank_group: rank, rank_absolute: rank, domain: 'google.com', url: link(p), breadcrumb: `https://${host} › page`, title: `T${p}` });
const ITEMS = () => [wrappedItem('A', 'a-roofing.com', 1), wrappedItem('B', 'b-roofing.com', 2), wrappedItem('C', 'c-roofing.com', 3)];
const RESULT = () => extractResult({ tasks: [{ result: [{ keyword: 'roof repair', items: ITEMS() }] }] });
const google = (map) => {
  const f = async (url) => {
    f.calls.push(url);
    const loc = map[new URL(url).searchParams.get('url')];
    return loc ? { status: 302, headers: new Headers({ location: loc }) } : { status: 200, headers: new Headers() };
  };
  f.calls = [];
  return f;
};
const EXACT = { A: 'https://a-roofing.com/roof-repair-richmond/', B: 'https://b-roofing.com/services/roof-repair/' };
const HTML = '<html><head><title>Roof repair</title></head><body><h1>Roof repair</h1><p>Roof repair in Richmond KY. We fix leaks.</p></body></html>';

const realGoto = deps.gotoFetch;
const realFetchPage = deps.fetchPage;
test.beforeEach(() => { clearGotoCache(); });
test.afterEach(() => { deps.gotoFetch = realGoto; deps.fetchPage = realFetchPage; onPageDeps.fetchImpl = null; onPageDeps.gotoFetch = undefined; });

const organicOf = () => RESULT()[0].items.map((it) => ({ rank: it.rank_group, domain: it.domain, title: it.title, url: it.url, description: '', goto_url: it.goto_url, url_exact: it.url_exact }));

test('content optimizer: competitor pages are fetched at their exact url; an unresolved one is not fetched as its home page', async () => {
  deps.gotoFetch = google(EXACT);
  const fetched = [];
  deps.fetchPage = async (url) => { fetched.push(url); return { html: HTML, finalUrl: url }; };
  const pages = await fetchCompetitorPages(organicOf(), { want: 3, first: 3 });
  assert.deepEqual(fetched.sort(), [EXACT.A, EXACT.B]);
  const c = pages.find((p) => p.rank === 3);
  assert.match(c.error, /Google hid/);
  assert.equal(c.url, 'https://c-roofing.com/');
  assert.equal(pages.find((p) => p.rank === 1).url, EXACT.A);
});

test('serpTop10 keeps the goto link beside the site root so the tools can resolve it', async () => {
  const dfs = { call: async () => ({ result: RESULT(), cost: 0.003, cached: false, fetchedAt: new Date() }) };
  const sp = await content.serpTop10(dfs, 'roof repair', 2840);
  assert.equal(sp.organic[0].url, 'https://a-roofing.com/');
  assert.equal(sp.organic[0].url_exact, false);
  assert.equal(sp.organic[0].goto_url, link('A'));
});

test('originality check reads the exact pages of the scored top 10', async () => {
  deps.gotoFetch = google(EXACT);
  const fetched = [];
  deps.fetchPage = async (url) => { fetched.push(url); return { html: HTML, finalUrl: url }; };
  const serpUrls = organicOf().map((o) => ({ url: o.url, domain: o.domain, rank: o.rank, goto_url: o.goto_url, url_exact: o.url_exact }));
  const r = await originalityCheck('Roof repair in Richmond KY. We fix leaks fast and well.', serpUrls);
  assert.deepEqual(fetched.sort(), [EXACT.A, EXACT.B]);
  assert.equal(r.fetched, 2);
});

test('on-page checker: the top-10 pages it fetches are the resolved pages, never goto links or site roots', async () => {
  const dfs = { call: async () => ({ result: RESULT(), cost: 0.002, cached: false, fetchedAt: new Date() }) };
  onPageDeps.gotoFetch = google(EXACT);
  const fetched = [];
  onPageDeps.fetchImpl = async (url) => { fetched.push(url); return new Response(HTML, { status: 200, headers: { 'content-type': 'text/html' } }); };
  const a = await analyzeOnPage({ dfs, url: 'https://acmeroofing.example/roof-repair/', keyword: 'roof repair', location: 2840 });
  assert.ok(fetched.includes(EXACT.A) && fetched.includes(EXACT.B), fetched.join(', '));
  assert.ok(!fetched.some((u) => /google\.com\/goto/.test(u) || u === 'https://c-roofing.com/'), fetched.join(', '));
  assert.deepEqual(a.top.map((t) => t.url), [EXACT.A, EXACT.B]);
});
