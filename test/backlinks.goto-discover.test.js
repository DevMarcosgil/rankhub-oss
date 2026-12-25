process.env.GOTO_RESOLVE = 'on'; // goto lookups are opt-in (default off, PENDING-MARCOS #31); these tests use a fake fetch
// D-473: backlink discovery on a Google SERP whose links are goto-wrapped. A candidate's sourceUrl must be the real
// page (resolved from the goto link), never the goto link; the target's own results are skipped by their real host
// before any request; an unresolved result with a known site becomes a domain-level seed. Fake DataForSEO and a fake
// fetch for Google: no DB, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runSearch, serpUrls, discoverDeps } from '../src/backlinks/discover.js';
import { extractResult, clearGotoCache } from '../src/data/dataforseo.js';

const link = (p) => `https://google.com/goto?url=${p}&gsessionid=s1`;
const wrapped = (p, crumb, extra = {}) => ({ type: 'organic', domain: 'google.com', url: link(p), breadcrumb: crumb, rank_absolute: extra.rank ?? 1, title: extra.title ?? p, ...extra });
const dfsWith = (items) => ({ call: async () => ({ cost: 0.002, cached: false, result: extractResult({ tasks: [{ result: [{ items: JSON.parse(JSON.stringify(items)) }] }] }) }) });
const google = (map) => {
  const f = async (url) => {
    f.calls.push(url);
    const loc = map[new URL(url).searchParams.get('url')];
    return loc ? { status: 302, headers: new Headers({ location: loc }) } : { status: 200, headers: new Headers() };
  };
  f.calls = [];
  return f;
};

test.beforeEach(() => { clearGotoCache(); discoverDeps.gotoFetch = undefined; });

test('serpUrls keeps wrapped results with their goto link and marks the site-root url as not exact', () => {
  const r = { result: extractResult({ tasks: [{ result: [{ items: [wrapped('A', 'https://kyroofers.org › list'), { type: 'organic', url: 'https://plain.org/p', rank_absolute: 2 }, wrapped('P', undefined, { type: 'local_pack' })] }] }] }) };
  assert.deepEqual(serpUrls(r), [
    { url: 'https://kyroofers.org/', rank: 1, title: 'A', gotoUrl: link('A'), exact: false },
    { url: 'https://plain.org/p', rank: 2, title: null, gotoUrl: null, exact: true },
  ]);
});

test('runSearch: sourceUrl is the resolved page; our own wrapped result is skipped by its breadcrumb host without a request', async () => {
  const dfs = dfsWith([
    wrapped('A', 'https://kyroofers.org › list', { rank: 1 }),
    wrapped('OWN', 'https://www.acmeroofing.example › roof-repair', { rank: 2 }),
    wrapped('B', 'https://bbb.org › ky › richmond', { rank: 3 }),
    wrapped('FB', '170+ followers', { rank: 4, website_name: 'Facebook · Acme Roofing' }),
    wrapped('NOSITE', '12 followers', { rank: 5, website_name: 'Unknown Network · X' }),
    { type: 'organic', url: 'https://plain.org/p', domain: 'plain.org', rank_absolute: 6 },
  ]);
  const g = google({ A: 'https://kyroofers.org/roofers/richmond-ky/', FB: 'https://www.facebook.com/Acme Roofing/', NOSITE: 'https://example.net/page' });
  discoverDeps.gotoFetch = g;
  const out = await runSearch(dfs, [{ q: '"acmeroofing.example" -site:acmeroofing.example', kind: 'domain' }], { target: 'acmeroofing.example', engines: ['google'], depth: 10 });
  const urls = out.candidates.map((c) => c.sourceUrl);
  assert.deepEqual(urls, ['https://kyroofers.org/roofers/richmond-ky/', 'domain:bbb.org', 'https://www.facebook.com/Acme Roofing/', 'https://example.net/page', 'https://plain.org/p']);
  assert.ok(urls.every((u) => !/google\.com/.test(u)));
  assert.ok(!g.calls.some((u) => u.includes('url=OWN')), 'no request for our own result');
  assert.deepEqual(out.goto, { resolved: 3, failed: 1, seeded: 1, dropped: 0 });
});

test('runSearch: a goto link that resolves to the target itself is skipped; one with no site and no answer is dropped and counted', async () => {
  const dfs = dfsWith([
    wrapped('T', '170+ followers', { website_name: 'Odd Name' }),
    wrapped('N', '9 followers', { website_name: 'Other Odd Name' }),
  ]);
  discoverDeps.gotoFetch = google({ T: 'https://acmeroofing.example/about/' });
  const out = await runSearch(dfs, [{ q: 'x', kind: 'domain' }], { target: 'acmeroofing.example', engines: ['google'], depth: 10 });
  assert.deepEqual(out.candidates, []);
  assert.deepEqual(out.goto, { resolved: 1, failed: 1, seeded: 0, dropped: 1 });
});

test('runSearch: resolves at most resolveLimit goto links per run; the rest become domain seeds', async () => {
  const dfs = dfsWith(['A', 'B', 'C'].map((p, i) => wrapped(p, `https://site${p.toLowerCase()}.org`, { rank: i + 1 })));
  const g = google({ A: 'https://sitea.org/a', B: 'https://siteb.org/b', C: 'https://sitec.org/c' });
  discoverDeps.gotoFetch = g;
  const out = await runSearch(dfs, [{ q: 'x', kind: 'domain' }], { target: 'acmeroofing.example', engines: ['google'], depth: 10, resolveLimit: 2 });
  assert.equal(g.calls.length, 2);
  assert.deepEqual(out.candidates.map((c) => c.sourceUrl), ['https://sitea.org/a', 'https://siteb.org/b', 'domain:sitec.org']);
});

test('runSearch: a goto link answering with a page on another site than its breadcrumb is refused and kept as a domain seed', async () => {
  const dfs = dfsWith([wrapped('X', 'https://kyroofers.org › list', { rank: 1 })]);
  discoverDeps.gotoFetch = google({ X: 'https://unrelated-site.com/page' });
  const out = await runSearch(dfs, [{ q: 'x', kind: 'domain' }], { target: 'acmeroofing.example', engines: ['google'], depth: 10, gotoSpacingMs: 0 });
  assert.deepEqual(out.candidates.map((c) => c.sourceUrl), ['domain:kyroofers.org']);
  assert.deepEqual(out.goto, { resolved: 0, failed: 1, seeded: 1, dropped: 0 });
});

test('runSearch spaces goto requests (GOTO_SPACING_MS by default)', async () => {
  const dfs = dfsWith(['A', 'B', 'C'].map((p, i) => wrapped(p, `https://site${p.toLowerCase()}.org`, { rank: i + 1 })));
  const times = [];
  const g = async (url) => { times.push(Date.now()); return { status: 302, headers: new Headers({ location: `https://site${new URL(url).searchParams.get('url').toLowerCase()}.org/p` }) }; };
  discoverDeps.gotoFetch = g;
  await runSearch(dfs, [{ q: 'x', kind: 'domain' }], { target: 'acmeroofing.example', engines: ['google'], depth: 10, gotoSpacingMs: 80 });
  assert.equal(times.length, 3);
  assert.ok(times[2] - times[0] >= 150, `requests ${times[1] - times[0]} and ${times[2] - times[1]} ms apart`);
});
