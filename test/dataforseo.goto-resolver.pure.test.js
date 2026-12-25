// D-473: a goto link answers 302 with the exact page. resolveGotoUrl reads that Location with one request (no redirect
// followed) and never throws; resolveGotoUrlsFor applies it to items, bounded. Every test injects a fake fetch: no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveGotoUrl, resolveGotoUrlsFor, resolveGotoItem, clearGotoCache, gotoParam } from '../src/data/dataforseo.js';

const link = (p = 'CAESdwHEIkXXQag3TeQY', s = 'bNw96Ig5') => `https://google.com/goto?url=${p}&gsessionid=${s}`;
const reply = (status, location) => ({ status, headers: new Headers(location ? { location } : {}) });
const fakeFetch = (fn) => {
  const calls = [];
  const f = async (url, opts) => { calls.push({ url, opts }); return fn(url, opts); };
  f.calls = calls;
  return f;
};

test.beforeEach(() => { clearGotoCache(); process.env.GOTO_RESOLVE = 'on'; });

test('unset GOTO_RESOLVE sends nothing (opt-in, default off)', async () => {
  delete process.env.GOTO_RESOLVE;
  let calls = 0;
  const r = await resolveGotoLink('https://google.com/goto?url=CAESabc&gsessionid=x', { fetchImpl: async () => { calls++; return { status: 302, headers: new Headers({ location: 'https://example.com/page' }) }; } });
  assert.deepStrictEqual(r, { url: null, fetched: false });
  assert.strictEqual(calls, 0);
});

test('302 with a Location off Google: the exact page, from one request to www.google.com without following redirects', async () => {
  const f = fakeFetch(() => reply(302, 'https://legacyservices.example/commercial-roofing-services-richmond-ky/'));
  const url = await resolveGotoUrl(link(), { fetchImpl: f });
  assert.equal(url, 'https://legacyservices.example/commercial-roofing-services-richmond-ky/');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://www.google.com/goto?url=CAESdwHEIkXXQag3TeQY');
  assert.equal(f.calls[0].opts.redirect, 'manual');
  assert.equal(f.calls[0].opts.headers['user-agent'], 'Mozilla/5.0 (compatible; RankHubBot/1.0; +https://ops.example.com/bot)', 'honest bot user agent, no browser disguise');
});

test('the url param is cached: the same link with a new gsessionid is not asked again', async () => {
  const f = fakeFetch(() => reply(302, 'https://legacyservices.example/a'));
  assert.equal(await resolveGotoUrl(link('P1', 's1'), { fetchImpl: f }), 'https://legacyservices.example/a');
  assert.equal(await resolveGotoUrl(link('P1', 's2'), { fetchImpl: f }), 'https://legacyservices.example/a');
  assert.equal(f.calls.length, 1);
});

test('no answer worth keeping gives null: 200 without Location, a Google Location, a non-http Location, a bad link', async () => {
  assert.equal(await resolveGotoUrl(link('A'), { fetchImpl: fakeFetch(() => reply(200)) }), null);
  assert.equal(await resolveGotoUrl(link('B'), { fetchImpl: fakeFetch(() => reply(302)) }), null);
  assert.equal(await resolveGotoUrl(link('C'), { fetchImpl: fakeFetch(() => reply(302, 'https://www.google.com/sorry/index?continue=x')) }), null);
  assert.equal(await resolveGotoUrl(link('D'), { fetchImpl: fakeFetch(() => reply(302, '/sorry/index')) }), null);
  assert.equal(await resolveGotoUrl(link('E'), { fetchImpl: fakeFetch(() => reply(302, 'javascript:alert(1)')) }), null);
  assert.equal(await resolveGotoUrl(link('F'), { fetchImpl: fakeFetch(() => reply(302, 'ftp://legacyservices.example/a')) }), null);
  assert.equal(await resolveGotoUrl(link('G'), { fetchImpl: fakeFetch(() => reply(302, 'https://user:pw@legacyservices.example/a')) }), null);
  assert.equal(await resolveGotoUrl(link('H'), { fetchImpl: fakeFetch(() => reply(429)) }), null);
  assert.equal(await resolveGotoUrl('https://legacyservices.example/a', { fetchImpl: fakeFetch(() => reply(302, 'https://x.com/')) }), null);
  assert.equal(await resolveGotoUrl('https://google.com/goto?gsessionid=only', { fetchImpl: fakeFetch(() => reply(302, 'https://x.com/')) }), null);
});

test('a fetch that throws or hangs past the timeout gives null and never throws', async () => {
  assert.equal(await resolveGotoUrl(link('T1'), { fetchImpl: async () => { throw new Error('ECONNRESET'); } }), null);
  const hang = (url, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const t0 = Date.now();
  assert.equal(await resolveGotoUrl(link('T2'), { fetchImpl: hang, timeoutMs: 50 }), null);
  assert.ok(Date.now() - t0 < 2000);
});

test('a failure is not cached (a block may pass), and GOTO_RESOLVE=off sends nothing', async () => {
  let n = 0;
  const flaky = fakeFetch(() => (++n === 1 ? reply(503) : reply(302, 'https://roofcat.com/')));
  assert.equal(await resolveGotoUrl(link('R'), { fetchImpl: flaky }), null);
  assert.equal(await resolveGotoUrl(link('R'), { fetchImpl: flaky }), 'https://roofcat.com/');
  process.env.GOTO_RESOLVE = 'off';
  const f = fakeFetch(() => reply(302, 'https://roofcat.com/'));
  assert.equal(await resolveGotoUrl(link('S'), { fetchImpl: f }), null);
  assert.equal(f.calls.length, 0);
});

test('gotoParam reads the url param of either goto host', () => {
  assert.equal(gotoParam(link('XYZ')), 'XYZ');
  assert.equal(gotoParam('https://www.google.com/goto?url=a%2Bb'), 'a+b');
  assert.equal(gotoParam('https://legacyservices.example/'), null);
});

test('resolveGotoUrlsFor: success makes the item exact, failure keeps the site root, the limit and concurrency hold', async () => {
  const items = ['A', 'B', 'C', 'D', 'E'].map((p) => resolveGotoItem({ type: 'organic', domain: 'google.com', url: link(p), breadcrumb: `https://www.site${p.toLowerCase()}.com › page` }));
  items.push({ type: 'organic', domain: 'plain.com', url: 'https://plain.com/x' });
  let inFlight = 0; let peak = 0;
  const f = fakeFetch(async (url) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight--;
    const p = new URL(url).searchParams.get('url');
    return p === 'B' ? reply(200) : reply(302, `https://www.site${p.toLowerCase()}.com/exact-${p}/`);
  });
  const r = await resolveGotoUrlsFor(items, { limit: 4, concurrency: 2, fetchImpl: f });
  assert.deepEqual(r, { tried: 4, resolved: 3, failed: 1, skipped: 1, mismatched: 0, requests: 4 });
  assert.ok(peak <= 2, `peak concurrency ${peak}`);
  assert.equal(items[0].url, 'https://www.sitea.com/exact-A/');
  assert.equal(items[0].url_exact, true);
  assert.equal(items[0].domain, 'sitea.com');
  assert.equal(items[1].url, 'https://www.siteb.com/');
  assert.equal(items[1].url_exact, false);
  assert.equal(items[4].url, 'https://www.sitee.com/', 'over the limit: untouched');
  assert.equal(items[5].url, 'https://plain.com/x');
  assert.equal(f.calls.length, 4);
  // A second pass only tries what is still a site root.
  const again = await resolveGotoUrlsFor(items, { limit: 10, fetchImpl: f });
  assert.equal(again.tried, 2);
});

test('resolveGotoUrlsFor resolves an item with no known site (local pack) too, and never throws on junk', async () => {
  const pack = resolveGotoItem({ type: 'local_pack', domain: 'google.com', url: link('PK'), title: 'Roof Cat' });
  assert.equal(pack.domain, null);
  await resolveGotoUrlsFor([pack, null, 7, {}], { fetchImpl: fakeFetch(() => reply(302, 'https://roofcat.com/')) });
  assert.equal(pack.url, 'https://roofcat.com/');
  assert.equal(pack.domain, 'roofcat.com');
  assert.deepEqual(await resolveGotoUrlsFor(null), { tried: 0, resolved: 0, failed: 0, skipped: 0, mismatched: 0, requests: 0 });
});

// ---------- review fixes: network safety ----------
import { resolveGotoLink, gotoPaused, BREAKER_FAILS, sameSite, exactPageUrl, shownPageUrl } from '../src/data/goto-links.js';

test('a Location to an internal address, an IP, a non-default port or any Google country site is refused', async () => {
  const bad = [
    'http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/admin', 'http://2130706433/', 'http://0x7f.1/',
    'http://[::1]/', 'http://metadata.google.internal/computeMetadata/v1/', 'http://printer.local/', 'http://localhost/x',
    'http://example.com:8080/x', 'https://example.com:8443/x', 'https://www.google.co.uk/sorry/index', 'https://consent.google.de/ml', 'https://google.com.br/x',
  ];
  let i = 0;
  for (const loc of bad) {
    clearGotoCache(); // the Google pages count toward the breaker; keep each case on its own
    assert.equal(await resolveGotoUrl(link(`BAD${i++}`), { fetchImpl: fakeFetch(() => reply(302, loc)) }), null, loc);
  }
  for (const loc of ['https://example.com:443/ok', 'http://example.com:80/ok', 'https://sub.example.co.uk/a']) {
    assert.ok(await resolveGotoUrl(link(`OK${i++}`), { fetchImpl: fakeFetch(() => reply(302, loc)) }), loc);
  }
});

test('the body is never read and always cancelled, whatever the answer', async () => {
  for (const [status, location] of [[302, 'https://legacyservices.example/a'], [200, null], [429, null], [302, 'http://127.0.0.1/']]) {
    clearGotoCache();
    let cancelled = 0;
    const body = { cancel: async () => { cancelled++; } };
    await resolveGotoUrl(link(`B${status}${location}`), { fetchImpl: async () => ({ status, headers: new Headers(location ? { location } : {}), body }) });
    assert.equal(cancelled, 1, `${status} ${location}`);
  }
});

test('breaker: after 3 push-backs in a row (429, Google sorry page, timeout) no request is sent until it closes', async () => {
  const f = fakeFetch((url) => (new URL(url).searchParams.get('url') === 'K2' ? reply(302, 'https://www.google.com/sorry/index') : reply(429)));
  const r = await resolveGotoUrlsFor(['K1', 'K2', 'K3', 'K4', 'K5', 'K6'].map((p) => ({ goto_url: link(p), url_exact: false })), { limit: 10, concurrency: 1, fetchImpl: f });
  assert.equal(BREAKER_FAILS, 3);
  assert.equal(f.calls.length, 3, 'three requests, then the pause');
  assert.equal(r.requests, 3);
  assert.equal(r.failed, 6);
  assert.ok(gotoPaused());
  const later = fakeFetch(() => reply(302, 'https://legacyservices.example/a'));
  assert.equal(await resolveGotoUrl(link('K7'), { fetchImpl: later }), null);
  assert.equal(later.calls.length, 0, 'paused: nothing sent');
  clearGotoCache();
  assert.equal(gotoPaused(), false);
  assert.equal(await resolveGotoUrl(link('K7'), { fetchImpl: later }), 'https://legacyservices.example/a');
});

test('breaker: an ordinary answer between push-backs resets the count', async () => {
  let n = 0;
  const f = fakeFetch(() => (++n % 3 === 0 ? reply(200) : reply(429)));
  await resolveGotoUrlsFor(['L1', 'L2', 'L3', 'L4', 'L5', 'L6'].map((p) => ({ goto_url: link(p), url_exact: false })), { limit: 10, concurrency: 1, fetchImpl: f });
  assert.equal(f.calls.length, 6, 'never three in a row');
  assert.equal(gotoPaused(), false);
});

test('resolveGotoUrlsFor refuses a page on another site than the breadcrumb said; www, m. and subdomains match', async () => {
  const items = [
    resolveGotoItem({ type: 'organic', domain: 'google.com', url: link('M1'), breadcrumb: 'https://legacyservices.example › roofing' }),
    resolveGotoItem({ type: 'organic', domain: 'google.com', url: link('M2'), breadcrumb: 'https://www.yelp.com › biz' }),
    resolveGotoItem({ type: 'organic', domain: 'google.com', url: link('M3'), breadcrumb: 'https://en.wikipedia.org › wiki' }),
  ];
  const map = { M1: 'https://evil-roofer.com/a', M2: 'https://m.yelp.com/biz/x', M3: 'https://en.m.wikipedia.org/wiki/Roof' };
  const r = await resolveGotoUrlsFor(items, { fetchImpl: fakeFetch((url) => reply(302, map[new URL(url).searchParams.get('url')])) });
  assert.equal(r.resolved, 2);
  assert.equal(r.mismatched, 1);
  assert.equal(items[0].url, 'https://legacyservices.example/');
  assert.equal(items[0].url_exact, false);
  assert.equal(items[0].domain, 'legacyservices.example', 'the breadcrumb site stays');
  assert.equal(items[1].url, 'https://m.yelp.com/biz/x');
  assert.equal(items[2].url_exact, true);
  assert.ok(sameSite('www.bbc.co.uk', 'bbc.co.uk'));
  assert.ok(!sameSite('legacyservices.example', 'google.co.uk'));
});

test('spacingMs spaces requests; cacheOnly sends nothing; resolveGotoLink says whether a request went out', async () => {
  const f = fakeFetch(() => reply(302, 'https://sitea.com/x'));
  const t0 = Date.now();
  await resolveGotoUrlsFor(['S1', 'S2', 'S3'].map((p) => ({ goto_url: link(p), url_exact: false })), { concurrency: 3, spacingMs: 60, fetchImpl: f });
  assert.ok(Date.now() - t0 >= 110, `three requests 60 ms apart took ${Date.now() - t0} ms`);
  assert.deepEqual(await resolveGotoLink(link('S1'), { fetchImpl: f }), { url: 'https://sitea.com/x', fetched: false });
  const g = fakeFetch(() => reply(302, 'https://sitea.com/y'));
  const it = { goto_url: link('S9'), url_exact: false, url: 'https://sitea.com/' };
  const r = await resolveGotoUrlsFor([it], { cacheOnly: true, fetchImpl: g });
  assert.equal(g.calls.length, 0);
  assert.equal(r.requests, 0);
  assert.equal(it.url_exact, false);
  assert.deepEqual(await resolveGotoLink(link('S9'), { fetchImpl: g }), { url: 'https://sitea.com/y', fetched: true });
});

test('exactPageUrl and shownPageUrl never present a site root or a goto link as the page', () => {
  const stand = { url: 'https://www.yelp.com/', url_exact: false, domain: 'yelp.com', goto_url: link('X') };
  assert.equal(exactPageUrl(stand), null);
  assert.equal(shownPageUrl(stand), 'yelp.com · page hidden by Google');
  assert.equal(exactPageUrl({ url: link('Y'), domain: 'google.com' }), null);
  assert.equal(exactPageUrl({ url: 'https://x.com/', exact: false }), null, 'stored top-10 flag');
  assert.equal(exactPageUrl({ url: 'https://x.com/a' }), 'https://x.com/a');
  assert.equal(shownPageUrl({ url: 'https://x.com/a', url_exact: true }), 'https://x.com/a');
  assert.equal(shownPageUrl({ type: 'people_also_ask' }), null);
  assert.equal(shownPageUrl({ url: null, goto_url: link('Z'), domain: null, url_exact: false }), 'page hidden by Google');
});
