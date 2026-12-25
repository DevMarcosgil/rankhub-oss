import test from 'node:test';
import assert from 'node:assert/strict';
import {
  safeCsvCell,
  safeExportFilename,
  buildSafeCsv,
  sendSecureCsv,
} from '../src/security/csv-and-export-guard.js';
import { createTenantRateLimiter } from '../src/security/rate-limit-and-quota.js';

test('safeCsvCell neutralizes spreadsheet formula injection including leading whitespace', () => {
  assert.equal(safeCsvCell("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(safeCsvCell('  +1+1'), "'  +1+1");
  assert.equal(safeCsvCell('-2+3'), "'-2+3");
  assert.equal(safeCsvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
  assert.equal(safeCsvCell('Normal Name'), 'Normal Name');
  assert.equal(safeCsvCell('Smith, Jr.'), '"Smith, Jr."');
});

test('safeExportFilename blocks CRLF and quote header injection', () => {
  const cleaned = safeExportFilename('invoices"\r\nX-Injected: 1', 'csv');
  assert.ok(!cleaned.includes('\r'));
  assert.ok(!cleaned.includes('\n'));
  assert.ok(!cleaned.includes('"'));
  assert.equal(cleaned, 'invoicesX-Injected-1.csv');
  assert.equal(safeExportFilename('contacts.csv', 'csv'), 'contacts.csv');
});

test('sendSecureCsv sets Cache-Control private no-store, nosniff, and noindex', () => {
  const hdrs = {};
  let body = null;
  const reply = {
    header(k, v) { hdrs[k] = v; return this; },
    send(b) { body = b; return this; },
  };
  const csv = buildSafeCsv([{ key: 'name', label: 'Name' }], [{ name: '=HYPERLINK("http://evil")' }]);
  sendSecureCsv(reply, { filename: 'payments', csv });

  assert.equal(hdrs['Cache-Control'], 'private, no-store');
  assert.equal(hdrs['X-Content-Type-Options'], 'nosniff');
  assert.equal(hdrs['X-Robots-Tag'], 'noindex, nofollow');
  assert.equal(hdrs['Content-Disposition'], 'attachment; filename="payments.csv"');
  assert.ok(body.includes("'=HYPERLINK"));
});

test('createTenantRateLimiter isolates tenants and enforces caps + window reset', () => {
  const rl = createTenantRateLimiter({ maxBuckets: 100 });
  const t0 = 1765450000000;

  assert.equal(rl.consume({ key: 'ws:10:api', limit: 2, windowMs: 10_000, nowMs: t0 }).allowed, true);
  assert.equal(rl.consume({ key: 'ws:10:api', limit: 2, windowMs: 10_000, nowMs: t0 + 100 }).allowed, true);
  const blocked = rl.consume({ key: 'ws:10:api', limit: 2, windowMs: 10_000, nowMs: t0 + 200 });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 9);

  assert.equal(rl.consume({ key: 'ws:20:api', limit: 2, windowMs: 10_000, nowMs: t0 + 200 }).allowed, true);
  assert.equal(rl.consume({ key: 'ws:10:api', limit: 2, windowMs: 10_000, nowMs: t0 + 11_000 }).allowed, true);
});
