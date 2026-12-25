// GTM Executors Phase 2, Lane A — foundation probes, pure half.
// Fixture-driven only: no DNS, no network, no DB. Each probe returns
// { status:'pass'|'fail', checks:[{name, expected, found, ok}], summary }
// in the Site Harness canary evidence style (check name, expected, found).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const probes = await import('../src/gtm/probes.js');

const GOOD_TXT = [
  'v=spf1 include:_spf.google.com ~all',
  'v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC7',
  'v=DMARC1; p=none; rua=mailto:dmarc@example.com',
];

test('dns-auth: good fixture passes, each mechanism named in evidence', () => {
  const out = probes.probeDnsAuth({ domain: 'example.com', txtRecords: GOOD_TXT });
  assert.equal(out.status, 'pass');
  assert.deepEqual(out.checks.map((c) => c.name), ['SPF', 'DKIM', 'DMARC']);
  for (const c of out.checks) {
    assert.equal(c.ok, true, c.name);
    assert.ok(c.expected, `${c.name} names what was expected`);
    assert.ok(c.found && c.found !== 'missing', `${c.name} shows what was found`);
  }
  assert.match(out.summary, /pass/i);
});

test('dns-auth: missing DMARC fails and names DMARC as the missing piece', () => {
  const out = probes.probeDnsAuth({ domain: 'example.com', txtRecords: GOOD_TXT.slice(0, 2) });
  assert.equal(out.status, 'fail');
  const dmarc = out.checks.find((c) => c.name === 'DMARC');
  assert.equal(dmarc.ok, false);
  assert.match(String(dmarc.found), /missing/i);
  assert.match(out.summary, /DMARC/);
  assert.equal(out.checks.find((c) => c.name === 'SPF').ok, true);
  assert.equal(out.checks.find((c) => c.name === 'DKIM').ok, true);
});

test('dns-auth: empty record set fails all three, each named', () => {
  const out = probes.probeDnsAuth({ domain: 'example.com', txtRecords: [] });
  assert.equal(out.status, 'fail');
  assert.deepEqual(out.checks.filter((c) => !c.ok).map((c) => c.name), ['SPF', 'DKIM', 'DMARC']);
});

test('dns-auth: host-tagged records ({host, txt}) are read too', () => {
  const out = probes.probeDnsAuth({
    domain: 'example.com',
    txtRecords: [
      { host: 'example.com', txt: 'v=spf1 -all' },
      { host: 'google._domainkey.example.com', txt: 'v=DKIM1; k=rsa; p=abc' },
      { host: '_dmarc.example.com', txt: 'v=DMARC1; p=reject' },
    ],
  });
  assert.equal(out.status, 'pass');
});

test('tracking-config: links carrying every expected param pass', () => {
  const out = probes.probeTrackingConfig({
    links: [
      'https://example.com/landing?utm_source=google&utm_medium=cpc&utm_campaign=roofing',
      'https://example.com/other?utm_source=bing&utm_medium=cpc&utm_campaign=roofing',
    ],
  });
  assert.equal(out.status, 'pass');
  assert.ok(out.checks.length >= 3);
  assert.ok(out.checks.every((c) => c.ok));
});

test('tracking-config: a param missing from one link fails and names the param + link', () => {
  const out = probes.probeTrackingConfig({
    links: [
      'https://example.com/landing?utm_source=google&utm_medium=cpc&utm_campaign=roofing',
      'https://example.com/bare?utm_source=bing&utm_medium=cpc',
    ],
  });
  assert.equal(out.status, 'fail');
  const bad = out.checks.find((c) => !c.ok);
  assert.match(bad.name, /utm_campaign/);
  assert.match(String(bad.found), /bare/);
  assert.match(out.summary, /utm_campaign/);
});

test('tracking-config: custom expected params are honoured; no links fails', () => {
  const custom = probes.probeTrackingConfig({ links: ['https://example.com/?gclid=abc'], expectedParams: ['gclid'] });
  assert.equal(custom.status, 'pass');
  const none = probes.probeTrackingConfig({ links: [] });
  assert.equal(none.status, 'fail');
  assert.ok(none.checks.some((c) => !c.ok));
});

test('from-domain: a from-address on a verified domain passes', () => {
  const out = probes.probeFromDomain({ from: 'Roofing Team <hello@acmeroofing.example>', verifiedDomains: ['acmeroofing.example'] });
  assert.equal(out.status, 'pass');
  const c = out.checks.find((x) => /verified/i.test(x.name));
  assert.equal(c.ok, true);
  assert.match(String(c.found), /acmeroofing.example/);
});

test('from-domain: an unverified domain fails and names the domain found', () => {
  const out = probes.probeFromDomain({ from: 'hello@lookalike.example', verifiedDomains: ['acmeroofing.example'] });
  assert.equal(out.status, 'fail');
  const c = out.checks.find((x) => /verified/i.test(x.name));
  assert.equal(c.ok, false);
  assert.match(String(c.found), /lookalike\.example/);
  assert.match(out.summary, /lookalike\.example/);
});

test('from-domain: case and whitespace do not matter; a bare string with no @ fails', () => {
  assert.equal(probes.probeFromDomain({ from: ' HELLO@acmeroofing.example ', verifiedDomains: ['acmeroofing.example'] }).status, 'pass');
  assert.equal(probes.probeFromDomain({ from: 'not-an-address', verifiedDomains: ['acmeroofing.example'] }).status, 'fail');
});

test('runProbe dispatches by type and rejects an unknown type', () => {
  assert.equal(probes.runProbe('dns-auth', { txtRecords: GOOD_TXT }).status, 'pass');
  assert.equal(probes.runProbe('tracking-config', { links: ['https://e.com/?utm_source=a&utm_medium=b&utm_campaign=c'] }).status, 'pass');
  assert.equal(probes.runProbe('from-domain', { from: 'a@b.com', verifiedDomains: ['b.com'] }).status, 'pass');
  assert.throws(() => probes.runProbe('nope', {}), /Unknown probe type/);
  assert.deepEqual([...probes.PROBE_TYPES].sort(), ['dns-auth', 'from-domain', 'tracking-config']);
});
