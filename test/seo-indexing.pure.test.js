// SEO indexing (IndexNow and URL Inspection): pure rules, no database and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as IN from '../src/engines/indexnow.js';
import * as UI from '../src/engines/url-inspection.js';
import { config } from '../src/config.js';

test('IndexNow key: 8 to 128 letters, digits or dashes; a new key always fits', () => {
  assert.ok(IN.KEY_RX.test(IN.newKey()));
  assert.equal(IN.newKey().length, 32);
  assert.equal(IN.KEY_RX.test('short'), false);
  assert.equal(IN.KEY_RX.test('bad_underscore_key'), false);
  assert.equal(IN.KEY_RX.test('x'.repeat(129)), false);
  assert.equal(IN.keyFileUrl('crr.test', 'abcd1234'), 'https://crr.test/abcd1234.txt');
});

test('IndexNow parseUrls: own domain and subdomains only, default ports, no credentials, fragments dropped, duplicates merged', () => {
  const p = IN.parseUrls('https://www.CRR.test/', [
    'https://crr.test/roof#top',
    'https://crr.test/roof',
    'https://www.crr.test/gutters',
    'https://blog.crr.test/post',
    'https://other.com/page',
    'ftp://crr.test/file',
    'https://user:pw@crr.test/secret',
    'https://crr.test:8443/port',
    'notaurl',
    '',
  ]);
  assert.equal(p.accepted, 3);
  assert.deepEqual([...p.hosts.keys()].sort(), ['blog.crr.test', 'crr.test', 'www.crr.test']);
  assert.deepEqual(p.hosts.get('crr.test'), ['https://crr.test/roof']);
  const reasons = p.rejected.map((r) => r.reason);
  assert.ok(reasons.includes('not on crr.test'));
  assert.ok(reasons.includes('not an http or https URL'));
  assert.ok(reasons.includes('contains credentials'));
  assert.ok(reasons.includes('uses a port other than the default'));
});

test('IndexNow parseUrls: a line too long is refused, and a list is accepted as given', () => {
  const long = `https://crr.test/${'a'.repeat(2100)}`;
  const p = IN.parseUrls('crr.test', [long, 'https://crr.test/ok']);
  assert.equal(p.accepted, 1);
  assert.equal(p.rejected[0].reason, 'too long');
});

test('IndexNow describeStatus: each engine answer maps to one outcome and one sentence', () => {
  assert.equal(IN.describeStatus(200, 2).outcome, 'submitted');
  assert.equal(IN.describeStatus(202, 1).outcome, 'submitted');
  assert.match(IN.describeStatus(202, 1).message, /checks the key file/);
  assert.equal(IN.describeStatus(403, 1).outcome, 'failed');
  assert.match(IN.describeStatus(403, 1).message, /key/);
  assert.match(IN.describeStatus(422, 1).message, /URLs or the key file/);
  assert.match(IN.describeStatus(429, 1).message, /rate limiting/);
  assert.match(IN.describeStatus(null, 1).message, /No engine answered/);
  assert.equal(IN.describeStatus(503, 1).outcome, 'failed');
});

test('IndexNow engines: the three vendor-confirmed endpoints, in order', () => {
  assert.deepEqual(IN.ENDPOINTS, ['https://www.bing.com/indexnow', 'https://yandex.com/indexnow', 'https://indexnow.yep.com/indexnow']);
  assert.equal(IN.MAX_URLS, 500);
});

test('URL Inspection: a URL must be on the domain and inside the property the project picked', () => {
  assert.equal(UI.onProperty('sc-domain:crr.test', 'https://crr.test/a', 'crr.test').ok, true);
  assert.equal(UI.onProperty('sc-domain:crr.test', 'https://blog.crr.test/a', 'crr.test').ok, true);
  assert.equal(UI.onProperty('sc-domain:crr.test', 'https://other.com/a', 'crr.test').ok, false);
  assert.equal(UI.onProperty('https://www.crr.test/', 'https://www.crr.test/roof', 'crr.test').ok, true);
  const under = UI.onProperty('https://www.crr.test/', 'https://crr.test/roof', 'crr.test');
  assert.equal(under.ok, false);
  assert.equal(under.code, 'off_property');
  assert.equal(UI.onProperty('sc-domain:crr.test', 'ftp://crr.test/x', 'crr.test').ok, false);
  assert.equal(UI.onProperty('sc-domain:crr.test', 'https://crr.test/a#frag', 'crr.test').url, 'https://crr.test/a');
});

test('URL Inspection propertyOf: a verified property is the only one that passes', () => {
  assert.equal(UI.propertyOf(null).state, 'needs_site');
  assert.equal(UI.propertyOf({ siteUrl: 'sc-domain:crr.test', sites: [] }).state, 'unlisted');
  assert.equal(UI.propertyOf({ siteUrl: 'sc-domain:crr.test', sites: [{ url: 'sc-domain:crr.test', permission: 'siteUnverifiedUser' }] }).state, 'unverified');
  const ok = UI.propertyOf({ siteUrl: 'sc-domain:crr.test', sites: [{ url: 'sc-domain:crr.test', permission: 'siteOwner' }] });
  assert.equal(ok.state, 'ok');
  assert.equal(ok.siteUrl, 'sc-domain:crr.test');
});

test('URL Inspection summarize: keeps the fields the page shows, drops the rest', () => {
  const s = UI.summarize({
    inspectionResultLink: 'https://search.google.com/x',
    indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', lastCrawlTime: '2026-11-10T08:00:00Z', googleCanonical: 'https://crr.test/a', userCanonical: 'https://crr.test/a', crawledAs: 'MOBILE', referringUrls: ['x'] },
    mobileUsabilityResult: { verdict: 'PASS', issues: [] },
  });
  assert.equal(s.verdict, 'PASS');
  assert.equal(s.coverage, 'Submitted and indexed');
  assert.equal(s.crawledAs, 'MOBILE');
  assert.deepEqual(s.mobileIssues, []);
  assert.equal('referringUrls' in s, false);
  assert.equal(UI.summarize({}).verdict, 'UNKNOWN');
});

test('URL Inspection: quota cap comes from config, default 400 per project per day', () => {
  const saved = config.seo.urlInspectionDaily;
  try {
    config.seo.urlInspectionDaily = undefined;
    assert.equal(UI.dailyCap(), 400);
    config.seo.urlInspectionDaily = 1200;
    assert.equal(UI.dailyCap(), 1200);
  } finally {
    config.seo.urlInspectionDaily = saved;
  }
});

test('URL Inspection errors: a fixed code and a fixed sentence; Google own text is never shown', () => {
  assert.equal(UI.errorCode({ statusCode: 403 }), 'denied');
  assert.equal(UI.errorCode({ statusCode: 429 }), 'rate_limit');
  assert.equal(UI.errorCode({ statusCode: 404 }), 'not_found');
  assert.equal(UI.errorCode({ code: 'needs_connect' }), 'not_connected');
  assert.equal(UI.errorCode({ message: 'boom <script>' }), 'error');
  assert.equal(UI.MESSAGES[UI.errorCode({ message: 'boom <script>' })].includes('boom'), false);
  assert.match(UI.MESSAGES.not_connected, /Connect Google/);
});

test('URL Inspection: a URL over 2048 characters is refused, never sent or echoed', () => {
  const long = `https://crr.test/${'a'.repeat(2100)}`;
  assert.equal(UI.normalizeUrl(long), null);
  assert.equal(UI.onProperty('sc-domain:crr.test', long, 'crr.test').code, 'bad_url');
  assert.equal(UI.MAX_URL_LENGTH, 2048);
});

test('normDomain: a bare host name only; query, fragment, credentials, backslash, port and trailing dot are refused', () => {
  assert.equal(IN.normDomain('https://www.CRR.test/roof'), 'crr.test');
  assert.equal(IN.normDomain('crr.test'), 'crr.test');
  assert.equal(IN.normDomain('bücher.de'), 'xn--bcher-kva.de');
  for (const bad of ['crr.test?x=1', 'crr.test#frag', 'user@crr.test', 'crr.test\\evil.com', 'crr.test.', 'crr.test:8443', 'bad_host.com', 'localhost', 'a..b.com', '', '   ', null, undefined]) {
    assert.equal(IN.normDomain(bad), '', `refused: ${String(bad)}`);
  }
});

test('flags default off: with no SEO_* env, both tools answer as off and nothing is in the menu', async () => {
  const { getTool } = await import('../src/tools/registry.js');
  await import('../src/tools/seo-indexnow.js');
  await import('../src/tools/seo-url-inspection.js');
  const { findTool } = await import('../src/ia.js');
  assert.equal(config.seo.indexnow, false);
  assert.equal(config.seo.urlInspection, false);
  const off = await getTool('seo/indexnow').handler({ req: { method: 'GET', query: {} }, workspace: { id: 1 }, project: { id: 1, domain: 'crr.test' } });
  assert.equal(off.state, 'empty');
  assert.match(off.message, /off on this server/);
  const off2 = await getTool('seo/url-inspection').handler({ req: { method: 'GET', query: {} }, workspace: { id: 1 }, project: { id: 1, domain: 'crr.test' } });
  assert.equal(off2.state, 'empty');
  assert.equal(findTool('seo', 'indexnow'), null);
  assert.equal(findTool('seo', 'url-inspection'), null);
});
