// Firecrawl fallback for the backlink verifier: pure response parsing + verifyOne seams with a fake
// network and a stub Firecrawl. No real network, no DB, no real key (a dummy value proves the header
// is sent; the key itself is never printed anywhere).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firecrawlConfigured, parseScrapeResponse, firecrawlScrape } from '../src/backlinks/firecrawl.js';
import { verifyCandidates } from '../src/backlinks/verify.js';

function res(status, body = '', headers = {}) {
  const h = new Map(Object.entries(Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))));
  return { status, headers: { get: (k) => h.get(k.toLowerCase()) ?? null }, text: async () => body, body: { cancel: async () => {} } };
}
function fakeNet(routes, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    const r = routes[url];
    if (typeof r === 'function') return r(url, init, calls);
    if (r) return r;
    if (url.endsWith('/robots.txt')) return res(404);
    return res(404, 'not found');
  };
}
const page = (inner, title = 'Page') => `<html><head><title>${title}</title></head><body><p>${'Kentucky roofing news and local business listings. '.repeat(12)}</p>${inner}</body></html>`;
const noWait = async () => {};
const T = 'acmeroofing.example';
const LINK_PAGE = page('<a href="https://www.acmeroofing.example/">Acme Roofing</a>');

test('firecrawlConfigured reads only the env name', () => {
  assert.equal(firecrawlConfigured({}), false);
  assert.equal(firecrawlConfigured({ FIRECRAWL_API_KEY: 'x' }), true);
});

test('parseScrapeResponse: v1 shape, rawHtml fallback, empty -> null', () => {
  assert.deepEqual(
    parseScrapeResponse({ success: true, data: { html: '<html>x</html>', metadata: { statusCode: 200, sourceURL: 'https://a.org/p' } } }),
    { status: 200, html: '<html>x</html>', finalUrl: 'https://a.org/p' });
  assert.equal(parseScrapeResponse({ data: { rawHtml: '<html>y</html>' } }).html, '<html>y</html>');
  assert.equal(parseScrapeResponse({ data: {} }), null);
  assert.equal(parseScrapeResponse(null), null);
});

test('firecrawlScrape: sends the key as a bearer header, returns the page; errors never throw', async () => {
  let seen = null;
  const http = async (url, init) => { seen = { url, init }; return { ok: true, status: 200, json: async () => ({ success: true, data: { html: LINK_PAGE, metadata: { statusCode: 200, sourceURL: 'https://a.org/list' } } }) }; };
  const out = await firecrawlScrape('https://a.org/list', { http, env: { FIRECRAWL_API_KEY: 'dummy-key-for-test' } });
  assert.equal(out.ok, true);
  assert.equal(out.status, 200);
  assert.match(seen.init.headers.Authorization, /^Bearer /);
  assert.equal(JSON.parse(seen.init.body).url, 'https://a.org/list');

  const bad = await firecrawlScrape('https://a.org/list', { http: async () => ({ ok: false, status: 402, json: async () => ({ success: false, error: 'no credits' }) }), env: { FIRECRAWL_API_KEY: 'dummy-key-for-test' } });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /402/);
  const off = await firecrawlScrape('https://a.org/list', { http, env: {} });
  assert.equal(off.ok, false);
});

test('verify: network-dead page is rescued by the rendered fetch (live, via firecrawl)', async () => {
  const net = fakeNet({ 'https://dead.org/x': async () => { throw new Error('ECONNRESET'); } });
  let fcCalls = 0;
  const firecrawl = async () => { fcCalls++; return { ok: true, status: 200, html: LINK_PAGE, finalUrl: 'https://dead.org/x' }; };
  const [r] = await verifyCandidates([{ sourceUrl: 'https://dead.org/x' }], { target: T, fetchImpl: net, wait: noWait, firecrawl });
  assert.equal(fcCalls, 1);
  assert.equal(r.status, 'live');
  assert.equal(r.via, 'firecrawl');
  assert.equal(r.anchor, 'Acme Roofing');
});

test('verify: an active refusal (403) stays blocked and Firecrawl is never consulted', async () => {
  const net = fakeNet({ 'https://wall.org/x': res(403, '<html><body>Forbidden</body></html>') });
  let fcCalls = 0;
  const firecrawl = async () => { fcCalls++; return { ok: true, status: 200, html: LINK_PAGE, finalUrl: 'https://wall.org/x' }; };
  const [r] = await verifyCandidates([{ sourceUrl: 'https://wall.org/x' }], { target: T, fetchImpl: net, wait: noWait, firecrawl });
  assert.equal(fcCalls, 0);
  assert.equal(r.status, 'blocked');
});

test('verify: a thin JS shell gets one rendered fetch before being called absent', async () => {
  const shell = '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
  const net = fakeNet({ 'https://spa.org/x': res(200, shell) });
  const firecrawl = async () => ({ ok: true, status: 200, html: LINK_PAGE, finalUrl: 'https://spa.org/x' });
  const [r] = await verifyCandidates([{ sourceUrl: 'https://spa.org/x' }], { target: T, fetchImpl: net, wait: noWait, firecrawl });
  assert.equal(r.status, 'live');
  assert.equal(r.via, 'firecrawl');
});

test('verify: firecrawl disabled (null) keeps the old verdicts', async () => {
  const net = fakeNet({ 'https://dead.org/x': async () => { throw new Error('ECONNRESET'); } });
  const [r] = await verifyCandidates([{ sourceUrl: 'https://dead.org/x' }], { target: T, fetchImpl: net, wait: noWait, firecrawl: null });
  assert.equal(r.status, 'error');
});
