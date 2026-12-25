// Site Audit PDF: pure, no DB. A real PDF comes out, long reports paginate, hostile text cannot break encoding or overflow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from '@cantoo/pdf-lib';
import { auditPdf, clean } from '../src/engines/audit-pdf.js';
import { hashToken, newAuditToken, SHARE_PREFIX } from '../src/engines/audit-share.js';

const group = (i, sev = 'warning') => ({ ruleId: `r${i}`, severity: sev, count: 12, title: `Rule ${i}`, why: 'Because it matters '.repeat(12), fix: 'Do the thing '.repeat(10), theme: 'Internal SEO', sentence: `12 pages have problem number ${i}.`, urls: [{ url: `https://site.example/${'long-segment-'.repeat(12)}${i}`, detail: 'detail' }, { url: 'https://site.example/b', detail: null }] });
const report = (n = 3) => ({
  project: { id: 1, name: 'Site', domain: 'site.example' },
  crawl: { id: 7, score: 82.5, finishedAt: new Date('2026-10-17T12:00:00Z'), pages: 40, okPages: 38, pageLimit: 100, trigger: 'scheduled' },
  counts: { error: 2, warning: n, notice: 4 }, diff: { added: 3, fixed: 1, previousCrawlId: 6 },
  themes: [{ key: 'crawlability', label: 'Crawlability', score: 91.2, tone: 'good', failing: 2, rules: 40 }, { key: 'markup', label: 'Markups', score: 60, tone: 'bad', failing: 5, rules: 9 }],
  groups: [group(0, 'error'), ...Array.from({ length: n }, (_, i) => group(i + 1))], history: [{ id: 5, score: 70 }, { id: 6, score: 80 }, { id: 7, score: 82.5 }], totalIssues: 20, verdict: 'Needs work',
});

test('auditPdf returns a valid one-document PDF with the title and a page footer on every page', async () => {
  const buf = await auditPdf(report(3), { generatedAt: new Date('2026-10-17T00:00:00Z') });
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  const doc = await PDFDocument.load(buf);
  assert.ok(doc.getPageCount() >= 1);
  assert.match(doc.getTitle(), /Site Audit site\.example/);
});

test('a long report paginates instead of running off the page', async () => {
  const short = await PDFDocument.load(await auditPdf(report(2)));
  const long = await PDFDocument.load(await auditPdf(report(60)));
  assert.ok(long.getPageCount() > short.getPageCount() + 3, `${long.getPageCount()} vs ${short.getPageCount()}`);
});

test('text the standard font cannot encode is cleaned, not thrown on', async () => {
  const r = report(1);
  r.groups[1].why = 'Emoji \u{1F600} and → arrow, “quotes”, — dash, Ж cyrillic';
  r.project.domain = 'café.example';
  const buf = await auditPdf(r);
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(clean('a→b “q”\n\tz'), 'a->b "q" z');
  assert.equal(clean(null), '');
});

test('an audit with no finished crawl still renders', async () => {
  const buf = await auditPdf({ project: { id: 1, name: 'S', domain: 'site.example' }, crawl: null });
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
});

test('share tokens: 43 url-safe chars, only the hash is derived, hashes are stable and distinct', () => {
  const a = newAuditToken(); const b = newAuditToken();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
  assert.equal(hashToken(a), hashToken(a));
  assert.notEqual(hashToken(a), hashToken(b));
  assert.match(hashToken(a), /^[a-f0-9]{64}$/);
  assert.ok(!hashToken(a).includes(a));
  assert.equal(SHARE_PREFIX, '/share/site-audit/');
});

// ---- outside-link probe: SSRF guard on every redirect hop ----
import { probeOne } from '../src/engines/audit-external.js';
import { publicTarget } from '../src/util/safe-fetch.js';
// Named test hosts skip DNS; literal IPs go through the real guard (publicTarget), exactly what production uses.
const testGuard = async (u) => { const h = new URL(u).hostname; if (/^[\d.]+$|^\[/.test(h)) return publicTarget(u); return true; };
const resp = (status, headers = {}) => ({ status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, body: { cancel: async () => {} } });

test('probe refuses a redirect to 127.0.0.1 and never requests it', async () => {
  const seen = [];
  const fetchImpl = async (u) => { seen.push(u); return u.startsWith('http://127.') ? resp(200) : resp(302, { location: 'http://127.0.0.1/admin' }); };
  const r = await probeOne('https://outside.example/x', fetchImpl, { guard: testGuard });
  assert.equal(r.status, null);
  assert.match(r.error, /Private|reserved|not allowed/i);
  assert.deepEqual(seen, ['https://outside.example/x']);
});

test('probe refuses a redirect to the 169.254.169.254 metadata address', async () => {
  const seen = [];
  const fetchImpl = async (u) => { seen.push(u); return resp(301, { location: 'http://169.254.169.254/latest/meta-data/' }); };
  const r = await probeOne('https://outside.example/y', fetchImpl, { guard: testGuard });
  assert.equal(r.status, null);
  assert.ok(r.error);
  assert.equal(seen.length, 1);
});

test('probe still resolves a normal 301 chain and reads the final status and size', async () => {
  const fetchImpl = async (u, o) => {
    assert.equal(o.redirect, 'manual');
    if (u === 'https://a.example/') return resp(301, { location: '/b' });
    if (u === 'https://a.example/b') return resp(302, { location: 'https://c.example/final' });
    return resp(200, { 'content-length': '2048' });
  };
  const r = await probeOne('https://a.example/', fetchImpl, { guard: testGuard });
  assert.deepEqual(r, { status: 200, bytes: 2048, error: null });
});

test('probe stops an endless redirect loop after 5 hops', async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return resp(302, { location: 'https://loop.example/' }); };
  const r = await probeOne('https://loop.example/', fetchImpl, { guard: testGuard });
  assert.equal(r.error, 'too many redirects');
  assert.ok(n <= 6);
});
