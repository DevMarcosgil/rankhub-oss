import test from 'node:test';
import assert from 'node:assert/strict';
import * as sec from '../src/security/index.js';

test('CSRF guard enforces Fetch Metadata, Origin match, and constant-time double-submit token', () => {
  const token = sec.generateCsrfToken();

  assert.equal(sec.verifyCsrfRequest({ method: 'GET' }).ok, true);

  assert.equal(
    sec.verifyCsrfRequest({
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', origin: 'https://ops.example.com', 'x-csrf-token': token },
      cookieToken: token,
      expectedOrigin: 'https://ops.example.com',
    }).ok,
    true
  );

  assert.equal(
    sec.verifyCsrfRequest({
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site', 'x-csrf-token': token },
      cookieToken: token,
    }).code,
    'CSRF_CROSS_SITE_FETCH'
  );

  assert.equal(
    sec.verifyCsrfRequest({
      method: 'POST',
      headers: { origin: 'https://evil.example', 'x-csrf-token': token },
      cookieToken: token,
      expectedOrigin: 'https://ops.example.com',
    }).code,
    'CSRF_ORIGIN_MISMATCH'
  );

  assert.equal(
    sec.verifyCsrfRequest({ method: 'POST', cookieToken: token, presentedToken: 'wrong_token_value_12345' }).code,
    'CSRF_TOKEN_INVALID'
  );
});

test('Unified barrel export exposes all 15 security hardening module surfaces', () => {
  for (const fnName of [
    'assertSafeOutboundUrl',
    'safeFetchBuffer',
    'safeRelativeRedirect',
    'canRenderTenantHeadCode',
    'verifyHmacSignature',
    'validateUploadFile',
    'assertSafeRegexPattern',
    'assertTenantScope',
    'assertActingAsAllowed',
    'authorizeFacilityPortalKey',
    'issueSessionToken',
    'verifySessionToken',
    'auditProductionReadiness',
    'sendSecureCsv',
    'createTenantRateLimiter',
    'verifyApiKeyAccess',
    'evaluateSpendCap',
    'verifyOAuthStateCallback',
    'validateOidcIdTokenClaims',
    'detectPromptInjection',
    'assertSafeAiToolCall',
    'redactSecretsAndPii',
    'encryptTenantSecret',
    'decryptTenantSecret',
    'computeVerifiedLineTotal',
    'createIdempotencyGuard',
    'safeJsonParse',
    'resolveSandboxedPath',
    'verifyCsrfRequest',
  ]) {
    assert.equal(typeof sec[fnName], 'function', `Expected ${fnName} to be exported from src/security/index.js`);
  }
});
