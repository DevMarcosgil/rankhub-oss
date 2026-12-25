// test/crm.docs-w64.pure.test.js - GHL parity W6.4 documents and contracts, no database. Run alone:
// node --test test/crm.docs-w64.pure.test.js
import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const cw = await import('../src/crm/contract-w63.js');

const refused = (fn) => { try { fn(); } catch (e) { return e; } return null; };

test('D-A1-147: the redirect after signing is blank or a web address only', () => {
  assert.equal(cw.validRedirectUrl(''), '');
  assert.equal(cw.validRedirectUrl('   '), '');
  assert.equal(cw.validRedirectUrl(undefined), '');
  assert.equal(cw.validRedirectUrl(' https://example.com/thanks '), 'https://example.com/thanks');
  assert.equal(cw.validRedirectUrl('http://example.com/a?b=1'), 'http://example.com/a?b=1');
  for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com/x', 'example.com/thanks', 'not a url']) {
    const e = refused(() => cw.validRedirectUrl(bad));
    assert.ok(e, `${bad} is refused`);
    assert.equal(e.statusCode, 400, bad);
  }
  const long = `https://example.com/${'a'.repeat(490)}`;
  assert.equal(refused(() => cw.validRedirectUrl(long)).statusCode, 400, 'longer than 500 characters');
});

test('D-A1-136: the decline reasons are a fixed list with a label each', () => {
  assert.deepEqual(cw.DECLINE_REASONS, ['price', 'terms', 'scope', 'not_needed', 'other']);
  for (const k of cw.DECLINE_REASONS) assert.ok(cw.DECLINE_LABELS[k] && cw.DECLINE_LABELS[k].length > 3, k);
  assert.ok(!cw.DECLINE_REASONS.includes('<script>'));
});
