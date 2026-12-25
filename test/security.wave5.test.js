import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateApiKey,
  verifyApiKeyAccess,
  evaluateSpendCap,
} from '../src/security/api-key-and-spend-guard.js';
import {
  isRegisteredRedirectUri,
  generatePkcePair,
  verifyPkceChallenge,
  issueOAuthStateCookie,
  verifyOAuthStateCallback,
  validateOidcIdTokenClaims,
} from '../src/security/oauth-sso-guard.js';

const OAUTH_SECRET = 'oauth_state_signing_secret_32bytes_minimum_value_2026!';

test('API key verification enforces hash match, scopes, IP allowlist, expiry, and owner-route blocks', () => {
  const { key, keyHash } = generateApiKey({ env: 'live' });
  const now = 1765450000000;
  const record = {
    id: 101,
    workspace_id: 7,
    key_hash: keyHash,
    scopes: ['read', 'write'],
    allowed_ips: ['203.0.113.10'],
    expires_at_ms: now + 60_000,
    revoked_at: null,
  };

  assert.equal(
    verifyApiKeyAccess({ presentedKey: key, storedRecord: record, requiredScope: 'write', routePath: '/api/v1/contacts', clientIp: '203.0.113.10', nowMs: now }).ok,
    true
  );
  assert.equal(
    verifyApiKeyAccess({ presentedKey: key, storedRecord: record, requiredScope: 'publish', routePath: '/api/v1/publish', clientIp: '203.0.113.10', nowMs: now }).code,
    'API_KEY_INSUFFICIENT_SCOPE'
  );
  assert.equal(
    verifyApiKeyAccess({ presentedKey: key, storedRecord: record, requiredScope: 'read', routePath: '/billing', clientIp: '203.0.113.10', nowMs: now }).code,
    'API_KEY_ROUTE_FORBIDDEN'
  );
  assert.equal(
    verifyApiKeyAccess({ presentedKey: key, storedRecord: record, requiredScope: 'read', routePath: '/api/v1/contacts', clientIp: '198.51.100.5', nowMs: now }).code,
    'API_KEY_IP_DENIED'
  );
  assert.equal(
    verifyApiKeyAccess({ presentedKey: key, storedRecord: { ...record, revoked_at: '2026-12-10' }, requiredScope: 'read', routePath: '/api/v1/contacts', clientIp: '203.0.113.10', nowMs: now }).code,
    'API_KEY_REVOKED'
  );
});

test('evaluateSpendCap stops runaway API/AI spend atomically', () => {
  assert.equal(evaluateSpendCap({ currentSpendCents: 4500, requestedCostCents: 400, capCents: 5000 }).allowed, true);
  assert.equal(evaluateSpendCap({ currentSpendCents: 4500, requestedCostCents: 600, capCents: 5000 }).code, 'SPEND_CAP_EXCEEDED');
  assert.equal(evaluateSpendCap({ currentSpendCents: 0, requestedCostCents: 100, capCents: 0 }).code, 'SPEND_CAP_NOT_SET');
});

test('OAuth redirect URI, PKCE S256, state cookie, and OIDC claims prevent login CSRF and account takeover', () => {
  const registered = ['https://ops.example.com/oauth/callback'];
  assert.equal(isRegisteredRedirectUri('https://ops.example.com/oauth/callback', registered), true);
  assert.equal(isRegisteredRedirectUri('https://ops.example.com/oauth/callback?extra=1', registered), false);
  assert.equal(isRegisteredRedirectUri('https://ops.example.com/oauth/callback#frag', registered), false);
  assert.equal(isRegisteredRedirectUri('https://evil.com/oauth/callback', registered), false);

  const pkce = generatePkcePair();
  assert.equal(verifyPkceChallenge(pkce.verifier, pkce.challenge), true);
  assert.equal(verifyPkceChallenge(pkce.verifier + 'x', pkce.challenge), false);

  const now = 1765450000000;
  const st = issueOAuthStateCookie({ secret: OAUTH_SECRET, nextPath: '/library', nowMs: now });
  const ok = verifyOAuthStateCallback({ cookieValue: st.cookieValue, returnedState: st.state, secret: OAUTH_SECRET, nowMs: now + 5000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.nonce, st.nonce);

  assert.equal(
    verifyOAuthStateCallback({ cookieValue: st.cookieValue, returnedState: 'forged_state', secret: OAUTH_SECRET, nowMs: now + 5000 }).reason,
    'state_mismatch'
  );

  const nowSec = Math.floor(now / 1000);
  const badEmail = validateOidcIdTokenClaims({
    claims: { iss: 'https://accounts.google.com', aud: 'client-1', exp: nowSec + 300, nonce: st.nonce, email: 'owner@example.com', email_verified: false },
    expectedIssuer: 'https://accounts.google.com',
    expectedAudience: 'client-1',
    expectedNonce: st.nonce,
    nowSec,
  });
  assert.equal(badEmail.ok, false);
  assert.equal(badEmail.reason, 'email_not_verified');

  const goodClaims = validateOidcIdTokenClaims({
    claims: { iss: 'https://accounts.google.com', aud: 'client-1', exp: nowSec + 300, nonce: st.nonce, email: 'Owner@Example.com', email_verified: true, sub: 'sub-1' },
    expectedIssuer: 'https://accounts.google.com',
    expectedAudience: 'client-1',
    expectedNonce: st.nonce,
    nowSec,
  });
  assert.equal(goodClaims.ok, true);
  assert.equal(goodClaims.email, 'owner@example.com');
});
