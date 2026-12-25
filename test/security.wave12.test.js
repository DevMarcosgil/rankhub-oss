import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedWebViewOrigin,
  sanitizeMobileDeepLink,
  validateApnsDeviceToken,
  bindDeviceTokenToWorkspace,
  parseNativeAppUserAgent,
} from '../src/security/mobile-and-webview-guard.js';

test('Wave 12: restricts Capacitor WKWebView origins to verified first-party HTTPS hosts', () => {
  assert.equal(isAllowedWebViewOrigin('https://ops.example.com/field').ok, true);
  assert.equal(isAllowedWebViewOrigin('https://verticalagent.app/ros').ok, true);
  assert.equal(isAllowedWebViewOrigin('http://ops.example.com/field').ok, false);
  assert.equal(isAllowedWebViewOrigin('https://tenant-site.evil.example/').ok, false);
  assert.equal(isAllowedWebViewOrigin('javascript:alert(1)').ok, false);
});

test('Wave 12: blocks open-redirect, protocol-relative, and path-traversal mobile deep links', () => {
  const goodUniversal = sanitizeMobileDeepLink('https://ops.example.com/jobs/123?tab=photos');
  assert.equal(goodUniversal.ok, true);
  assert.equal(goodUniversal.safePath, '/jobs/123?tab=photos');

  const goodScheme = sanitizeMobileDeepLink('rankhub://field/today');
  assert.equal(goodScheme.ok, true);
  assert.equal(goodScheme.safePath, '/field/today');

  assert.equal(sanitizeMobileDeepLink('https://evil.example/jobs/123').ok, false);
  assert.equal(sanitizeMobileDeepLink('//evil.example/jobs/123').ok, false);
  assert.equal(sanitizeMobileDeepLink('rankhub://jobs/../../admin').ok, false);
  assert.equal(sanitizeMobileDeepLink('javascript:alert(1)').ok, false);
});

test('Wave 12: validates APNs tokens, detaches prior workspace bindings on shared devices, and flags UA as non-security', () => {
  const validHex = 'a'.repeat(64);
  assert.equal(validateApnsDeviceToken('short-token').ok, false);
  assert.equal(validateApnsDeviceToken(validHex).ok, true);

  const bind = bindDeviceTokenToWorkspace({ token: validHex, userId: 7, workspaceId: 22 });
  assert.equal(bind.ok, true);
  assert.equal(bind.operations[0].action, 'detach_other_bindings');
  assert.equal(bind.operations[0].where.notWorkspaceId, 22);

  const ua = parseNativeAppUserAgent('Mozilla/5.0 RankHubApp/1.4.2');
  assert.equal(ua.isNative, true);
  assert.equal(ua.version, '1.4.2');
  assert.equal(ua.securityBoundary, false);
});
