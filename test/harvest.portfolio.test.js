// Portfolio fetcher with a mocked fetch: no network, deterministic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditSite, auditAll, readPage, scoreRow, WEIGHTS } from '../src/harvest/portfolio.js';
import { getPage, pool, titleOf } from '../src/harvest/fetcher.js';

const GOOD = `<!doctype html><html lang="en"><head><title>Acme Property Group | Beattyville KY</title>
<meta name="description" content="Homes for sale in the Red River Gorge.">
<link rel="canonical" href="https://acmeproperty.example/">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"RealEstateAgent","name":"Acme Property Group"},{"@type":"Organization","sameAs":["https://facebook.com/x"]}]}</script>
</head><body><h1>Homes</h1><p>Call <a href="tel:5550100100">(555) 010-0100</a> - 100 Main St, Sampletown, KY 40001</p></body></html>`;

function mockFetch(routes) {
  const calls = [];
  const f = async (url, opts) => {
    calls.push({ url, method: opts?.method, ua: opts?.headers?.['user-agent'] });
    const r = routes[url];
    if (r instanceof Error) throw r;
    if (!r) return { status: 404, url, redirected: false, headers: new Map(), text: async () => 'not found' };
    return { status: r.status ?? 200, url: r.finalUrl || url, redirected: !!r.finalUrl, headers: new Map(Object.entries(r.headers || {})), text: async () => r.body ?? '' };
  };
  f.calls = calls;
  return f;
}

test('readPage extracts title, description, canonical, JSON-LD types and NAP', () => {
  const r = readPage(GOOD, { finalUrl: 'https://acmeproperty.example/', facts: { phones: ['555-010-0100'] } });
  assert.equal(r.title, 'Acme Property Group | Beattyville KY');
  assert.equal(r.hasDescription, true);
  assert.equal(r.canonicalSelf, true);
  assert.deepEqual(r.jsonLd, ['Organization', 'RealEstateAgent']);
  assert.equal(r.nap, 'yes');
  assert.equal(r.factPhone, true);
  assert.equal(r.noindex, false);
});

test('a healthy site scores 100 with sitemap and robots found', async () => {
  const f = mockFetch({
    'https://acmeproperty.example': { body: GOOD, finalUrl: 'https://acmeproperty.example/' },
    'https://acmeproperty.example/robots.txt': { body: 'User-agent: *\nAllow: /\nSitemap: https://acmeproperty.example/sitemap.xml\n' },
    'https://acmeproperty.example/sitemap.xml': { body: '<?xml version="1.0"?><urlset><url><loc>https://acmeproperty.example/</loc></url></urlset>' },
  });
  const r = await auditSite({ url: 'https://acmeproperty.example' }, { fetch: f, facts: { phones: ['555-010-0100'] } });
  assert.equal(r.status, 200);
  assert.equal(r.robotsTxt, 'present');
  assert.equal(r.sitemap, 'present');
  assert.equal(r.https, true);
  assert.equal(r.score, Object.values(WEIGHTS).reduce((a, b) => a + b, 0));
  assert.ok(f.calls.every((c) => c.method === 'GET'), 'always GET, never HEAD');
  assert.equal(f.calls.length, 3, 'page + robots + sitemap');
});

test('noindex, a blocking robots.txt, no sitemap and a redirect to http lower the score', async () => {
  const page = '<html><head><title>Old</title><meta name="robots" content="noindex,nofollow"></head><body>hi</body></html>';
  const f = mockFetch({
    'https://old.example': { body: page, finalUrl: 'http://old.example/' },
    'https://old.example/robots.txt': { body: 'User-agent: *\nDisallow: /\n' },
  });
  const r = await auditSite({ url: 'https://old.example' }, { fetch: f });
  assert.equal(r.noindex, true);
  assert.equal(r.robotsBlocksAll, true);
  assert.equal(r.sitemap, 'missing');
  assert.equal(r.https, false);
  assert.equal(r.hasDescription, false);
  assert.ok(r.score < 40, `score ${r.score}`);
});

test('a network failure and a 500 score 0 and never throw', async () => {
  const err = new Error('boom'); err.cause = { code: 'ENOTFOUND' };
  const f = mockFetch({ 'https://gone.example': err, 'https://down.example': { status: 503, body: 'x' } });
  const a = await auditSite({ url: 'https://gone.example' }, { fetch: f });
  assert.equal(a.score, 0);
  assert.equal(a.error, 'ENOTFOUND');
  const b = await auditSite({ url: 'https://down.example' }, { fetch: f });
  assert.equal(b.score, 0);
  assert.equal(b.status, 503);
  assert.equal(b.title, null);
});

test('a timeout aborts the request', async () => {
  const slow = (url, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }));
  const r = await getPage('https://slow.example', { fetch: slow, timeoutMs: 20 });
  assert.match(r.error, /timeout/);
});

test('auditAll keeps order and limits concurrency', async () => {
  let inflight = 0; let peak = 0;
  const f = async (url) => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 5)); inflight--; return { status: 200, url, redirected: false, headers: new Map(), text: async () => '<html><head><title>T</title></head><body></body></html>' }; };
  const assets = Array.from({ length: 12 }, (_, i) => ({ slug: `s${i}`, url: `https://s${i}.example` }));
  const out = await auditAll(assets, { fetch: f, concurrency: 2 });
  assert.deepEqual(out.map((o) => o.asset.slug), assets.map((a) => a.slug));
  assert.ok(peak <= 2 * 3, `peak ${peak}`); // 2 sites in flight, up to 3 fetches each
});

test('scoreRow and helpers', () => {
  assert.equal(scoreRow({ error: 'x' }), 0);
  assert.equal(titleOf('<title> A &amp; B </title>'), 'A & B');
  return pool([1, 2, 3], 2, async (x) => x * 2).then((r) => assert.deepEqual(r, [2, 4, 6]));
});
