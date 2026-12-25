// GHL-725 (GHL parity W5.5): the target check for a served redirect. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeRedirectTarget, redirectsToItself } from '../src/sites/redirect-serve.js';

test('an https address and a path on this site are served; anything else is not', () => {
  assert.equal(safeRedirectTarget('https://acmeroofing.example/roofing'), 'https://acmeroofing.example/roofing');
  assert.equal(safeRedirectTarget('/services'), '/services');
  assert.equal(safeRedirectTarget('/services?from=old'), '/services?from=old');
  for (const bad of ['', '//evil.example/', '/\\evil.example', 'http://plain.example/', 'javascript:alert(1)', 'https:///nohost', 'https://a.example/\tx', 'relative/path', '/a b', 'https://[::1', null]) {
    assert.equal(safeRedirectTarget(bad), '', `refused: ${bad}`);
  }
});

test('more tricks are refused: user@host, control characters, DEL, a bare scheme; a non-ASCII path is percent-encoded', () => {
  for (const bad of ['https://acmeroofing.example@evil.example/', 'https://user:pw@evil.example/', '/\x7fx', '/a\u0085b/\r\nSet-Cookie: x=1', 'https:evil.example', 'HTTP://x.example', 'data:text/html,x', '/\/evil.example', ' //evil.example', '\t//evil.example']) {
    assert.equal(safeRedirectTarget(bad), '', `refused: ${JSON.stringify(bad)}`);
  }
  assert.equal(safeRedirectTarget('/café'), '/caf%C3%A9');
  assert.equal(safeRedirectTarget('/\ud800'), '', 'a lone surrogate is refused, not thrown');
  assert.equal(safeRedirectTarget('HTTPS://Example.com/A'), 'https://example.com/A');
  assert.ok(!safeRedirectTarget('/a/..//evil.example').startsWith('//'), 'a path stays a path');
});

test('redirectsToItself sees the same page under another spelling', () => {
  assert.equal(redirectsToItself('/a/', '/a'), true);
  assert.equal(redirectsToItself('/a?x=1#y', '/a'), true);
  assert.equal(redirectsToItself('/./a', '/a'), true);
  assert.equal(redirectsToItself('https://site.example/a', '/a', 'https://site.example'), true);
  assert.equal(redirectsToItself('https://other.example/a', '/a', 'https://site.example'), false);
  assert.equal(redirectsToItself('/b', '/a'), false);
});
