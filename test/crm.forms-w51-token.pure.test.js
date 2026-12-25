// test/crm.forms-w51-token.pure.test.js - no database. GHL parity W5.1 D-A4-072: the signed, expiring prefill token. It carries a contact id
// ONLY inside an HMAC-signed body; there is no way to prefill from a bare id or email, and a token only works for the form it was made for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mintPrefillToken, verifyPrefillToken, stickyCookie } from '../src/crm/forms-w51.js';

const base = { workspaceId: 7, projectId: 9, formId: 11, contactId: 42 };
test('prefill token: signed claims round trip', () => {
  const { token, expires_at } = mintPrefillToken(base, 7, 1_000_000);
  const c = verifyPrefillToken(token, 1_000_000 + 1000);
  assert.deepEqual({ w: c.w, pr: c.pr, f: c.f, c: c.c }, { w: 7, pr: 9, f: 11, c: 42 });
  assert.equal(new Date(expires_at).getTime(), 1_000_000 + 7 * 86400000);
});
test('prefill token: expired, tampered, truncated and foreign tokens are refused', () => {
  const { token } = mintPrefillToken(base, 1, 1_000_000);
  assert.equal(verifyPrefillToken(token, 1_000_000 + 86400000 + 1), null, 'expired');
  const [body, sig] = token.split('.');
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...claims, c: 43 })).toString('base64url');
  assert.equal(verifyPrefillToken(`${forged}.${sig}`, 1_000_001), null, 'another contact id under the old signature');
  assert.equal(verifyPrefillToken(`${body}.${sig.slice(0, -1)}A`, 1_000_001), null, 'bad signature');
  assert.equal(verifyPrefillToken(body, 1_000_001), null, 'no signature');
  const other = crypto.createHmac('sha256', 'some other key').update(body).digest('base64url');
  assert.equal(verifyPrefillToken(`${body}.${other}`, 1_000_001), null, 'signed with another key');
  for (const junk of [undefined, null, 42, '', 'a.b', '42', 'contact@example.com', '{"c":42}', 'x'.repeat(500) + '.' + 'y'.repeat(43)]) assert.equal(verifyPrefillToken(junk), null, String(junk).slice(0, 20));
});
test('prefill token: lifetime is clamped to 1..30 days', () => {
  assert.equal(new Date(mintPrefillToken(base, 999, 0).expires_at).getTime(), 30 * 86400000);
  assert.equal(new Date(mintPrefillToken(base, 0, 0).expires_at).getTime(), 7 * 86400000, 'zero falls back to the default');
  assert.equal(new Date(mintPrefillToken(base, -5, 0).expires_at).getTime(), 86400000);
});
test('sticky cookie: one per project', () => {
  assert.equal(stickyCookie({ project_id: 9 }), 'rh_known_9');
  assert.notEqual(stickyCookie({ project_id: 9 }), stickyCookie({ project_id: 10 }));
});
