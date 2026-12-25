import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateHostHeader,
  resolveCanonicalAuthOrigin,
  validateCustomDomainOnboarding,
} from '../src/security/custom-domain-and-host-guard.js';

test('Wave 18: blocks Host header poisoning, IP literals, and unrecognized tenant hosts', () => {
  assert.equal(validateHostHeader('ops.example.com').ok, true);
  assert.equal(validateHostHeader('portal.acme-roofing.com', { verifiedTenantDomains: ['portal.acme-roofing.com'] }).ok, true);
  assert.equal(validateHostHeader('evil.example').status, 421);
  assert.equal(validateHostHeader('ops.example.com, evil.example').status, 400);
  assert.equal(validateHostHeader('127.0.0.1:3000').status, 400);
});

test('Wave 18: enforces HTTPS canonical auth origin and blocks reserved/homograph custom domain claims', () => {
  assert.equal(resolveCanonicalAuthOrigin({ configuredBaseUrl: 'https://ops.example.com' }).ok, true);
  assert.equal(resolveCanonicalAuthOrigin({ configuredBaseUrl: 'http://ops.example.com' }).ok, false);

  assert.equal(validateCustomDomainOnboarding('app.ops.example.com').ok, false);
  assert.equal(validateCustomDomainOnboarding('xn--pple-43d.com').ok, false);
  assert.equal(validateCustomDomainOnboarding('portal.beattyvillefacility.org').ok, true);
});
