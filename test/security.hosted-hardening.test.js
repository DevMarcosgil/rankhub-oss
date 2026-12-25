// Failing-first regression tests for hosted security & CSP hardening:
// 1. SSRF protection on src/routes/member-share.js remote image fetch (private IP, link-local, redirect).
// 2. Cache-Control: private, no-store on all 8 CSV export routes.
// 3. Safe script-embedded JSON escaping in views (no raw </script> breakout).
// 4. Views/flows strict-CSP compliance (no inline <script>).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scanRepository } from '../scripts/security-preflight.mjs';
import { fetchImage } from '../src/routes/member-share.js';

const CSV_ROUTES = [
  'src/routes/crm-calls-export.js',
  'src/routes/email-dashboard-export.js',
  'src/routes/flows-plugin.js',
  'src/routes/invoice-export.js',
  'src/routes/laneb.js',
  'src/routes/pay-staff.js',
  'src/routes/settings-i.js',
  'src/routes/settings-w16.js',
];

test('member-share fetchImage blocks loopback, link-local metadata, private DNS, and redirect-to-private', async () => {
  assert.equal(typeof fetchImage, 'function', 'fetchImage must be exported from src/routes/member-share.js');
  let called = 0;
  const denyFetch = async () => { called++; throw new Error('network should not be called'); };

  assert.equal(await fetchImage('https://127.0.0.1/a.png', { fetchImpl: denyFetch }), null);
  assert.equal(await fetchImage('https://169.254.169.254/latest/meta-data/', { fetchImpl: denyFetch }), null);
  assert.equal(called, 0, 'private IP literals must be refused before fetch');

  const privDns = async () => [{ address: '10.0.0.5', family: 4 }];
  assert.equal(await fetchImage('https://internal.example.com/logo.png', { fetchImpl: denyFetch, lookup: privDns }), null);
  assert.equal(called, 0, 'private resolved DNS must be refused before fetch');

  const pubDns = async (host) => [{ address: host === 'cdn.example.org' ? '93.184.216.34' : '127.0.0.1', family: 4 }];
  let hops = 0;
  const redirectFetch = async () => {
    hops++;
    return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret.png' } });
  };
  assert.equal(await fetchImage('https://cdn.example.org/logo.png', { fetchImpl: redirectFetch, lookup: pubDns }), null);
  assert.equal(hops, 1, 'redirect to loopback must be blocked before second fetch');

  const okFetch = async () => new Response(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  });
  const buf = await fetchImage('https://cdn.example.org/logo.png', { fetchImpl: okFetch, lookup: pubDns });
  assert.ok(Buffer.isBuffer(buf) && buf.length === 8);
});

test('all 8 sensitive CSV export routes set Cache-Control: private, no-store', () => {
  const report = scanRepository(process.cwd());
  const csvFindings = report.findings.filter((f) => f.rule === 'UNCACHED_CSV_EXPORT');
  assert.deepEqual(csvFindings, [], `uncached CSV exports remain: ${csvFindings.map((f) => f.file).join(', ')}`);
  for (const file of CSV_ROUTES) {
    const src = fs.readFileSync(file, 'utf8');
    assert.match(src, /no-store/i, `${file} must emit private, no-store`);
  }
});

test('inline script JSON interpolations escape < to prevent </script> breakout', () => {
  for (const file of ['views/notes.ejs', 'views/tools/crm-workflows.ejs', 'views/public/testimonial.ejs']) {
    const txt = fs.readFileSync(file, 'utf8');
    const bad = [...txt.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].filter((m) =>
      /<%-\s*JSON\.stringify\(/.test(m[1]) && !m[1].includes('\\u003c')
    );
    assert.equal(bad.length, 0, `${file} has unescaped JSON.stringify inside <script>`);
  }
  const flowsView = fs.readFileSync('views/flows/index.ejs', 'utf8');
  assert.doesNotMatch(flowsView, /<script(?![^>]*\bsrc=)/i, 'views/flows/index.ejs must not use inline <script>');
});

test('views/crm/notifications.ejs escapes raw conditional tag blocks and includes tool-foot', () => {
  const txt = fs.readFileSync('views/crm/notifications.ejs', 'utf8');
  assert.ok(!txt.includes("<%- n.read_at"), 'notifications.ejs must not use unescaped <%- for strong tags');
  assert.match(txt, /tool-foot\.ejs/, 'notifications.ejs must include tool-foot.ejs for Source footer');
});
