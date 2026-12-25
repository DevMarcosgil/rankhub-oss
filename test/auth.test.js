import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import { hashPassword, verifyPassword, signSession, readSession, randomPassword } from '../src/auth.js';

test('scrypt hash verifies and rejects wrong password', () => {
  const h = hashPassword('correct horse battery');
  assert.ok(h.startsWith('scrypt$'));
  assert.equal(verifyPassword('correct horse battery', h), true);
  assert.equal(verifyPassword('wrong', h), false);
  assert.equal(verifyPassword('x', 'garbage'), false);
});

test('session token round-trips and rejects tampering / expiry', () => {
  const tok = signSession({ uid: 1, wid: 2, exp: Date.now() + 1000 });
  assert.deepEqual(readSession(tok).uid, 1);
  const [body, mac] = tok.split('.');
  assert.equal(readSession(`${body}x.${mac}`), null);
  assert.equal(readSession(signSession({ uid: 1, wid: 2, exp: Date.now() - 1 })), null);
  assert.equal(readSession(''), null);
});

test('random password has the requested length and only safe characters', () => {
  const p = randomPassword(24);
  assert.equal(p.length, 24);
  assert.match(p, /^[A-Za-z0-9]+$/);
});
