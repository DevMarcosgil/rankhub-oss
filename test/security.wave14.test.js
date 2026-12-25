import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mintShareToken,
  verifyShareTokenRecord,
  buildPublicShareSecurityHeaders,
  stripShareSecretsFromApiRow,
} from '../src/security/share-link-and-portal-guard.js';

test('Wave 14: mints 256-bit share tokens and verifies hash, expiry, revocation, and max uses', () => {
  const { token, hash, hint } = mintShareToken();
  assert.ok(token.length >= 43);
  assert.equal(hash.length, 64);
  assert.ok(hint.includes('…'));

  const now = Date.now();
  const baseRecord = { workspace_id: 22, token_hash: hash, uses: 3, max_uses: 25, expires_at: now + 60_000, revoked_at: null };

  assert.equal(verifyShareTokenRecord({ presentedToken: token, record: baseRecord, nowMs: now }).ok, true);
  assert.equal(verifyShareTokenRecord({ presentedToken: token, record: { ...baseRecord, revoked_at: now - 1000 }, nowMs: now }).status, 410);
  assert.equal(verifyShareTokenRecord({ presentedToken: token, record: { ...baseRecord, expires_at: now - 1000 }, nowMs: now }).status, 410);
  assert.equal(verifyShareTokenRecord({ presentedToken: token, record: { ...baseRecord, uses: 25 }, nowMs: now }).status, 410);
  assert.equal(verifyShareTokenRecord({ presentedToken: 'a'.repeat(48), record: baseRecord, nowMs: now }).ok, false);
});

test('Wave 14: emits no-referrer/no-store/noindex share headers and strips share secrets from API rows', () => {
  const hdrs = buildPublicShareSecurityHeaders();
  assert.equal(hdrs['Referrer-Policy'], 'no-referrer');
  assert.equal(hdrs['X-Robots-Tag'], 'noindex, nofollow, noarchive');
  assert.equal(hdrs['X-Frame-Options'], 'DENY');

  const cleaned = stripShareSecretsFromApiRow({ id: 5, name: 'Q4', share_token: 'secret', share_token_hash: 'abc', share_token_hint: 'ab…cd' });
  assert.equal('share_token' in cleaned, false);
  assert.equal('share_token_hash' in cleaned, false);
  assert.equal(cleaned.share_token_hint, 'ab…cd');
});
