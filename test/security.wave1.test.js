import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPrivateIpv4,
  isPrivateIpv6,
  isPrivateIp,
  assertSafeOutboundUrl,
  safeFetchBuffer,
} from '../src/security/ssrf-guard.js';
import {
  safeRelativeRedirect,
  safeExternalRedirect,
  sanitizeHexColor,
  buildSafeBrandStyle,
  sanitizePublicHtmlFragment,
  canRenderTenantHeadCode,
  applyStrictDocumentHeaders,
} from '../src/security/redirect-and-headers.js';

test('SSRF guard blocks RFC1918, loopback, link-local, metadata, CGNAT, and IPv4-mapped IPv6', () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.5',
  ]) {
    assert.equal(isPrivateIp(ip), true, `Expected ${ip} to be blocked`);
  }

  for (const pub of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateIp(pub), false, `Expected ${pub} to be allowed`);
  }
  assert.equal(isPrivateIpv4('0177.0.0.1'), true);
  assert.equal(isPrivateIpv6('::ffff:7f00:1'), true);
});

test('assertSafeOutboundUrl blocks DNS rebinding to internal IPs and non-HTTPS schemes', async () => {
  await assert.rejects(
    () => assertSafeOutboundUrl('http://example.com/a.png'),
    { code: 'SSRF_BLOCKED_PROTOCOL' }
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('https://user:pass@example.com/a.png'),
    { code: 'SSRF_CREDENTIALS_FORBIDDEN' }
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('https://metadata.google.internal/computeMetadata/v1/'),
    { code: 'SSRF_BLOCKED_HOST' }
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('https://evil.example/img.png', {
      lookup: async () => [{ address: '169.254.169.254', family: 4 }],
    }),
    { code: 'SSRF_BLOCKED_RESOLVED_IP' }
  );

  const ok = await assertSafeOutboundUrl('https://cdn.example.com/logo.png', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(ok.hostname, 'cdn.example.com');
});

test('safeFetchBuffer blocks 302 redirect to cloud metadata and enforces byte limits', async () => {
  const fakeLookup = async (host) => {
    if (host === 'public.example') return [{ address: '93.184.216.34', family: 4 }];
    return [{ address: '169.254.169.254', family: 4 }];
  };

  await assert.rejects(
    () => safeFetchBuffer('https://public.example/start', {
      lookup: fakeLookup,
      fetchImpl: async () => ({
        status: 302,
        ok: false,
        headers: new Headers({ location: 'https://169.254.169.254/latest/meta-data/' }),
      }),
    }),
    { code: 'SSRF_BLOCKED_IP' }
  );

  await assert.rejects(
    () => safeFetchBuffer('https://public.example/huge.png', {
      lookup: fakeLookup,
      maxBytes: 16,
      allowedContentTypes: /^image\/png/i,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () => Buffer.alloc(64, 1),
      }),
    }),
    { code: 'SSRF_SIZE_EXCEEDED' }
  );

  const res = await safeFetchBuffer('https://public.example/ok.png', {
    lookup: fakeLookup,
    maxBytes: 1024,
    allowedContentTypes: /^image\/(png|jpeg)/i,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      arrayBuffer: async () => Buffer.from([137, 80, 78, 71]),
    }),
  });
  assert.equal(res.buffer.length, 4);
});

test('safeRelativeRedirect and safeExternalRedirect prevent open redirects and javascript: URIs', () => {
  assert.equal(safeRelativeRedirect('/crm/contacts?page=2'), '/crm/contacts?page=2');
  assert.equal(safeRelativeRedirect('//evil.com/phish'), '/overview');
  assert.equal(safeRelativeRedirect('/\\evil.com'), '/overview');
  assert.equal(safeRelativeRedirect('https://evil.com'), '/overview');
  assert.equal(safeRelativeRedirect('/ok\r\nSet-Cookie: pwn=1'), '/overview');

  assert.equal(safeExternalRedirect('https://example.com/path'), 'https://example.com/path');
  assert.equal(safeExternalRedirect('javascript:alert(1)'), null);
  assert.equal(safeExternalRedirect('data:text/html,<script>alert(1)</script>'), null);
});

test('CSS and HTML sanitizers strip XSS and </style> breakouts', () => {
  assert.equal(sanitizeHexColor('#1a2b3c'), '#1a2b3c');
  assert.equal(sanitizeHexColor('#fff;}</style><script>alert(1)</script>'), null);

  const css = buildSafeBrandStyle({
    primary: '#0f172a',
    accent: 'red; background:url(javascript:alert(1))',
    font: 'Inter, sans-serif',
  });
  assert.equal(css, ':root{--brand-primary:#0f172a;--brand-font:Inter, sans-serif;}');

  const dirty = '<p>Book <strong>now</strong>!</p><script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">bad</a><a href="https://example.com">good</a>';
  const clean = sanitizePublicHtmlFragment(dirty);
  assert.ok(!clean.includes('<script'));
  assert.ok(!clean.includes('onerror'));
  assert.ok(!clean.includes('javascript:'));
  assert.ok(clean.includes('<strong>now</strong>'));
  assert.ok(clean.includes('href="https://example.com/"'));
});

test('canRenderTenantHeadCode blocks untrusted tenant scripts on primary SaaS origins', () => {
  assert.equal(canRenderTenantHeadCode('ops.example.com'), false);
  assert.equal(canRenderTenantHeadCode('www.ops.example.com'), false);
  assert.equal(canRenderTenantHeadCode('verticalagent.app:443'), false);
  assert.equal(canRenderTenantHeadCode('localhost:3000'), false);
  assert.equal(canRenderTenantHeadCode('custom-roofer.com'), true);
  assert.equal(canRenderTenantHeadCode('facility.example.com'), true);
});

test('applyStrictDocumentHeaders sets frame-ancestors none and nosniff', () => {
  const hdrs = {};
  const reply = { header(k, v) { hdrs[k] = v; return this; } };
  applyStrictDocumentHeaders(reply);
  assert.equal(hdrs['X-Frame-Options'], 'DENY');
  assert.equal(hdrs['X-Content-Type-Options'], 'nosniff');
  assert.ok(hdrs['Content-Security-Policy'].includes("frame-ancestors 'none'"));
  assert.ok(hdrs['Content-Security-Policy'].includes("script-src 'none'"));
});
