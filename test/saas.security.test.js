import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import { safeRedirect, csrfToken, validCsrf, can, parseScopes, permissionFor } from '../src/security.js';

test('CSRF tokens cannot be forged, copied between sessions, or tampered with', () => {
  const token = csrfToken('session-a');
  assert.ok(validCsrf(token, 'session-a'));
  assert.equal(validCsrf(token, 'session-b'), false);
  assert.equal(validCsrf(token, undefined), false);
  assert.equal(validCsrf(token + '.extra', 'session-a'), false);
  assert.equal(validCsrf(token + '.', 'session-a'), false);
  assert.equal(validCsrf(token.slice(0, -1) + '!', 'session-a'), false);
  assert.equal(validCsrf('x'.repeat(200), 'session-a'), false);
  const anonymous = csrfToken();
  assert.ok(validCsrf(anonymous));
  assert.equal(validCsrf(anonymous, 'session-a'), false);
});

test('redirect targets stay on the current origin including encoded slash attacks', () => {
  for (const target of ['https://evil.example', '//evil.example', '/\\evil.example', '/%2fevil.example', '/%5cevil.example', '/%0d%0aLocation:evil', '/\u0000bad', 42]) {
    assert.equal(safeRedirect(target, '/safe'), '/safe', String(target));
  }
  assert.equal(safeRedirect('/seo/dashboard?project=1'), '/seo/dashboard?project=1');
  assert.equal(safeRedirect('/actions#next'), '/actions#next');
});

test('role and API scope checks intersect instead of elevating workspace authority', () => {
  const perms = ['read', 'run', 'write', 'publish', 'admin'];
  for (const role of ['owner', 'admin']) assert.deepEqual(perms.filter(p => can({ user: { role }, kind: 'session' }, p)), perms);
  assert.deepEqual(perms.filter(p => can({ user: { role: 'member' } }, p)), ['read', 'run', 'write']);
  assert.deepEqual(perms.filter(p => can({ user: { role: 'viewer' } }, p)), ['read']);
  assert.deepEqual(perms.filter(p => can({ user: { role: 'unknown' } }, p)), []);
  assert.deepEqual(perms.filter(p => can({ user: { role: 'owner' }, kind: 'api-key', scopes: ['read', 'admin'] }, p)), ['read']);
  assert.equal(can({ user: { role: 'owner' }, kind: 'api-key' }, 'read'), false);
  assert.deepEqual(parseScopes(null), ['read']);
  assert.deepEqual(parseScopes('["read","admin","write"]'), ['read', 'write']);
  assert.deepEqual(parseScopes('{"read":true}'), []);
  assert.deepEqual(parseScopes('not-json'), []);
});

test('publishing, admin, run and write actions retain distinct authorization requirements', () => {
  const permission = (method, url, body = {}) => permissionFor({ method, url, body });
  assert.equal(permission('GET', '/settings/members'), 'admin');
  assert.equal(permission('GET', '/seo/backlinks?run=1'), 'read');
  assert.equal(permission('POST', '/seo/backlinks', { run: '1' }), 'run');
  assert.equal(permission('POST', '/seo/backlink-audit', { run: '1', action: 'disavow' }), 'write');
  assert.equal(permission('POST', '/x/social/posts/1/publish'), 'publish');
  assert.equal(permission('POST', '/x/social/posts', { body: 'Draft' }), 'write');
  assert.equal(permission('POST', '/x/social/posts', { body: 'Scheduled', scheduled_at: '2030-01-01T12:00' }), 'publish');
  assert.equal(permission('POST', '/ai/brand-performance', { action: 'run-local' }), 'run');
  assert.equal(permission('POST', '/ai/brand-performance', { action: 'save-local' }), 'write');
  assert.equal(permission('POST', '/projects/select'), 'read');
});
