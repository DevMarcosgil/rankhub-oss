// Verifier crawler with a fake network: link found, rel, mention-only, lost, robots, blocked, retries,
// redirects, JS-light fallback, per-host spacing and the 4-host cap. No real network, no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCandidates, fetchOnce, HostGate, LIMITS } from '../src/backlinks/verify.js';
import { parsePage, phoneInText, findMention, lightVariants, blockedReason, relSummary } from '../src/backlinks/extract.js';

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

test('live link: href, anchor, rel=follow, status live', async () => {
  const net = fakeNet({ 'https://a.org/list': res(200, page('<a href="https://www.acmeroofing.example/">Acme Roofing</a>')) });
  const [r] = await verifyCandidates([{ sourceUrl: 'https://a.org/list' }], { target: T, fetchImpl: net, wait: noWait });
  assert.equal(r.status, 'live');
  assert.equal(r.href, 'https://www.acmeroofing.example/');
  assert.equal(r.anchor, 'Acme Roofing');
  assert.equal(r.rel, 'follow');
  assert.equal(r.httpStatus, 200);
});

test('rel tokens: nofollow + ugc recorded; a followed link wins', async () => {
  const net = fakeNet({
    'https://b.org/x': res(200, page('<a rel="nofollow ugc" href="https://acmeroofing.example/roof">roof</a>')),
    'https://c.org/x': res(200, page('<a rel="sponsored" href="https://acmeroofing.example/">a</a><a href="https://acmeroofing.example/b">b</a>')),
  });
  const rs = await verifyCandidates([{ sourceUrl: 'https://b.org/x' }, { sourceUrl: 'https://c.org/x' }], { target: T, fetchImpl: net, wait: noWait });
  assert.equal(rs[0].rel, 'nofollow,ugc');
  assert.equal(rs[1].rel, 'follow');
  assert.equal(rs[1].anchor, 'b');
});

test('mention-only: domain, brand or phone in text without a link', async () => {
  const net = fakeNet({
    'https://d.org/1': res(200, page('<p>Call Acme Roofing today.</p>')),
    'https://d.org/2': res(200, page('<p>Phone 859.555.0100</p>')),
    'https://d.org/3': res(200, page('<p>nothing here</p>')),
  });
  const profile = { domain: T, brands: ['Acme Roofing'], phones: ['(859) 555-0100'] };
  const rs = await verifyCandidates([{ sourceUrl: 'https://d.org/1' }, { sourceUrl: 'https://d.org/2' }, { sourceUrl: 'https://d.org/3' }], { target: T, profile, fetchImpl: net, wait: noWait });
  assert.deepEqual(rs.map((r) => r.status), ['mention-only', 'mention-only', 'absent']);
  assert.match(rs[0].note, /brand/);
  assert.match(rs[1].note, /phone/);
});

test('lost: previously live page without the link, or now 404', async () => {
  const net = fakeNet({ 'https://e.org/a': res(200, page('<p>gone</p>')), 'https://e.org/b': res(404, 'nope') });
  const rs = await verifyCandidates([{ sourceUrl: 'https://e.org/a', prevStatus: 'live' }, { sourceUrl: 'https://e.org/b', prevStatus: 'live' }], { target: T, fetchImpl: net, wait: noWait });
  assert.deepEqual(rs.map((r) => r.status), ['lost', 'lost']);
});

test('robots.txt Disallow is honored: blocked, page never fetched', async () => {
  const calls = [];
  const net = fakeNet({ 'https://f.org/robots.txt': res(200, 'User-agent: *\nDisallow: /private/'), 'https://f.org/private/x': res(200, page('<a href="https://acmeroofing.example">x</a>')) }, calls);
  const [r] = await verifyCandidates([{ sourceUrl: 'https://f.org/private/x' }], { target: T, fetchImpl: net, wait: noWait });
  assert.equal(r.status, 'blocked');
  assert.match(r.note, /robots/);
  assert.ok(!calls.some((c) => c.url === 'https://f.org/private/x'));
});

test('honest User-Agent on every request, no cookies', async () => {
  const calls = [];
  const net = fakeNet({ 'https://g.org/x': res(200, page('')) }, calls);
  await verifyCandidates([{ sourceUrl: 'https://g.org/x' }], { target: T, fetchImpl: net, wait: noWait });
  for (const c of calls) {
    assert.match(c.init.headers['User-Agent'], /RankHubBot\/1\.0; \+https:\/\/centraltree\.pro\/bot/);
    assert.equal(c.init.headers.Cookie, undefined);
  }
});

test('login / CAPTCHA / paywall pages are blocked, not bypassed', async () => {
  const net = fakeNet({
    'https://h.org/1': res(403, 'Forbidden'),
    'https://h.org/2': res(200, '<html><head><title>Just a moment...</title></head><body>cf-challenge</body></html>'),
    'https://h.org/3': res(200, page('<div class="paywall">Subscribe to continue reading</div>')),
  });
  const rs = await verifyCandidates(['1', '2', '3'].map((n) => ({ sourceUrl: `https://h.org/${n}` })), { target: T, fetchImpl: net, wait: noWait });
  assert.deepEqual(rs.map((r) => r.status), ['blocked', 'blocked', 'blocked']);
  assert.match(rs[1].note, /CAPTCHA/);
  assert.match(rs[2].note, /paywall/);
});

test('2 retries on 5xx / network error, then error', async () => {
  let n = 0;
  const net = fakeNet({ 'https://i.org/x': () => { n++; return res(503, 'down'); } });
  const [r] = await verifyCandidates([{ sourceUrl: 'https://i.org/x' }], { target: T, fetchImpl: net, wait: noWait });
  assert.equal(n, 1 + LIMITS.retries);
  assert.equal(r.status, 'error');
  let m = 0;
  const net2 = fakeNet({ 'https://j.org/x': () => { m++; if (m < 3) throw Object.assign(new Error('reset'), { cause: { code: 'ECONNRESET' } }); return res(200, page('<a href="https://acmeroofing.example">ok</a>')); } });
  const [r2] = await verifyCandidates([{ sourceUrl: 'https://j.org/x' }], { target: T, fetchImpl: net2, wait: noWait });
  assert.equal(r2.status, 'live');
});

test('follows up to 5 redirects, not 6', async () => {
  const routes = {};
  for (let i = 0; i < 5; i++) routes[`https://k.org/${i}`] = res(301, '', { location: `/${i + 1}` });
  routes['https://k.org/5'] = res(200, page('<a href="https://acmeroofing.example">k</a>'));
  const r = await fetchOnce('https://k.org/0', { fetchImpl: fakeNet(routes) });
  assert.equal(r.status, 200);
  assert.equal(r.redirects, 5);
  routes['https://k.org/5'] = res(301, '', { location: '/6' });
  const r2 = await fetchOnce('https://k.org/0', { fetchImpl: fakeNet(routes) });
  assert.match(r2.error, /more than 5 redirects/);
});

test('JS-light fallback: thin page, link found on the AMP variant', async () => {
  const thin = '<html><head><title>App</title></head><body><div id="root"></div><script src="a.js"></script></body></html>';
  const net = fakeNet({ 'https://l.org/post': res(200, thin), 'https://l.org/post/amp/': res(200, page('<a href="https://acmeroofing.example/">CRR</a>')) });
  const [r] = await verifyCandidates([{ sourceUrl: 'https://l.org/post' }], { target: T, fetchImpl: net, wait: noWait });
  assert.equal(r.status, 'live');
  assert.equal(r.via, 'https://l.org/post/amp/');
});

test('per-host spacing is 500 ms (2 req/s) and at most 4 hosts run at once', async () => {
  let clock = 0;
  const gate = new HostGate({ now: () => clock, wait: async (ms) => { clock += ms; } });
  await gate.take('a'); await gate.take('a'); await gate.take('a');
  const at = gate.log.map((x) => x.at);
  assert.deepEqual(at, [0, 500, 1000]);
  const cands = Array.from({ length: 10 }, (_, i) => ({ sourceUrl: `https://h${i}.org/p` }));
  let inFlight = 0; let peak = 0;
  const net = async (url) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--; return url.endsWith('robots.txt') ? res(404) : res(200, page('')); };
  const rs = await verifyCandidates(cands, { target: T, fetchImpl: net, wait: noWait });
  assert.ok(rs.maxActiveHosts <= 4);
  assert.ok(peak <= 4);
});

test('extract helpers', () => {
  const p = parsePage('<base href="https://x.org/dir/"><a href="../a">A</a><a href="https://y.org">Y</a><a href="mailto:a@b">m</a>', 'https://x.org/dir/page');
  assert.equal(p.links[0].href, 'https://x.org/a');
  assert.equal(p.externalLinks, 1);
  assert.ok(phoneInText('Call 1 (859) 555-0100 now', '859-555-0100'));
  assert.ok(!phoneInText('Call 859-555-01001', '859-555-0100'));
  assert.equal(findMention('see acmeroofing.example for more', { domain: 'acmeroofing.example' }).kind, 'domain');
  assert.ok(lightVariants('https://a.org/p?x=1').includes('https://a.org/p?x=1&amp=1'));
  assert.equal(blockedReason(200, '<input type="password">', 'Sign in'), 'login wall');
  assert.equal(relSummary([]), null);
});

test('brand mention needs a local word when localWords is set; domain and phone do not', () => {
  const prof = { domain: 'acmefacilities.example', brands: ['Acme Property Services'], phones: [], localWords: ['kentucky', 'ky', 'lexington'] };
  assert.equal(findMention('Acme Property Services Ltd, London', prof), null);
  assert.equal(findMention('Acme Property Services, Lexington KY', prof).kind, 'brand');
  assert.equal(findMention('see acmefacilities.example', prof).kind, 'domain');
});
