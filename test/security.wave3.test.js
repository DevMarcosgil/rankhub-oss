import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  issueSessionToken,
  verifySessionToken,
  createLockoutTracker,
} from '../src/security/session-revocation.js';
import { auditProductionReadiness } from '../src/security/boot-readiness-gate.js';
import securityHardeningPlugin from '../src/routes/security-hardening-plugin.js';

const SECRET = 'a_very_strong_random_session_secret_value_for_tests_2026_64bytes!';

test('issueSessionToken and verifySessionToken enforce signature, expiry, and server-side revocation', async () => {
  const now = 1765450000000;
  const issued = issueSessionToken({ uid: 42, wid: 7, secret: SECRET, ttlMs: 3600_000, nowMs: now });

  const valid = await verifySessionToken({ token: issued.token, secret: SECRET, nowMs: now + 1000 });
  assert.equal(valid.ok, true);
  assert.equal(valid.payload.uid, 42);
  assert.equal(valid.payload.wid, 7);

  const tampered = issued.token.slice(0, -2) + 'xx';
  const badSig = await verifySessionToken({ token: tampered, secret: SECRET, nowMs: now + 1000 });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.reason, 'invalid_signature');

  const expired = await verifySessionToken({ token: issued.token, secret: SECRET, nowMs: now + 4000_000 });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'expired');

  const revokedJtis = new Set([issued.jtiHash]);
  const revokedRes = await verifySessionToken({
    token: issued.token,
    secret: SECRET,
    nowMs: now + 1000,
    isRevoked: async ({ jtiHash }) => revokedJtis.has(jtiHash),
  });
  assert.equal(revokedRes.ok, false);
  assert.equal(revokedRes.reason, 'revoked');

  const userRevokedBefore = now + 500;
  const epochRes = await verifySessionToken({
    token: issued.token,
    secret: SECRET,
    nowMs: now + 1000,
    isRevoked: async ({ iatMs }) => iatMs <= userRevokedBefore,
  });
  assert.equal(epochRes.ok, false);
  assert.equal(epochRes.reason, 'revoked');
});

test('createLockoutTracker enforces progressive backoff and resets on success', () => {
  const tracker = createLockoutTracker({ hmacKey: 'lockout_hmac_secret', maxAttempts: 3, baseLockMs: 60_000 });
  const t0 = 1765450000000;

  assert.equal(tracker.check('user@example.com', 'login', t0).locked, false);
  tracker.recordFailure('user@example.com', 'login', t0 + 100);
  tracker.recordFailure('user@example.com', 'login', t0 + 200);
  const third = tracker.recordFailure('user@example.com', 'login', t0 + 300);
  assert.equal(third.locked, true);
  assert.equal(tracker.check('user@example.com', 'login', t0 + 1000).locked, true);

  tracker.reset('user@example.com', 'login');
  assert.equal(tracker.check('user@example.com', 'login', t0 + 1000).locked, false);
});

test('auditProductionReadiness catches weak secrets, invalid vault key, and insecure prod settings', () => {
  const bad = auditProductionReadiness({
    NODE_ENV: 'production',
    SESSION_SECRET: 'changeme',
    CONNECTOR_ENCRYPTION_KEY: 'too-short',
    TRUST_PROXY: 'true',
    COOKIE_SECURE: '0',
    PM_SCREENING_ENABLED: '1',
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.blockers.some((b) => b.id === 'SESSION_SECRET_WEAK'));
  assert.ok(bad.blockers.some((b) => b.id === 'VAULT_KEY_INVALID'));
  assert.ok(bad.blockers.some((b) => b.id === 'COOKIE_SECURE_DISABLED'));
  assert.ok(bad.warnings.some((w) => w.id === 'TRUST_PROXY_OVERPERMISSIVE'));

  const good = auditProductionReadiness({
    NODE_ENV: 'production',
    SESSION_SECRET: SECRET,
    CONNECTOR_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    TRUST_PROXY: '1',
    COOKIE_SECURE: '1',
    APP_ORIGIN: 'https://ops.example.com',
  });
  assert.equal(good.ok, true);
  assert.equal(good.score, 100);
  assert.equal(good.blockers.length, 0);
});

test('securityHardeningPlugin enforces acting-as restriction and owner-only readiness route', async () => {
  const hooks = {};
  const routes = {};
  const fakeApp = {
    addHook(name, fn) { hooks[name] = fn; },
    get(path, fn) { routes[path] = fn; },
  };

  await securityHardeningPlugin(fakeApp, {
    enabled: true,
    env: {
      NODE_ENV: 'production',
      SESSION_SECRET: SECRET,
      CONNECTOR_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
      TRUST_PROXY: '1',
      COOKIE_SECURE: '1',
      APP_ORIGIN: 'https://ops.example.com',
    },
  });

  let statusCode = 200;
  let sentBody = null;
  const reply = {
    code(c) { statusCode = c; return this; },
    send(b) { sentBody = b; return this; },
  };
  await hooks.preHandler({
    url: '/billing',
    auth: { user: { id: 2, role: 'member' }, acting: { actor_role: 'owner', expires_at_ms: Date.now() + 60_000 } },
  }, reply);
  assert.equal(statusCode, 403);
  assert.equal(sentBody.error, 'ACTING_AS_RESTRICTED_ENDPOINT');

  statusCode = 200;
  await routes['/api/v1/security/readiness']({ auth: { user: { id: 2, role: 'member' } } }, reply);
  assert.equal(statusCode, 403);

  const result = await routes['/api/v1/security/readiness']({ auth: { user: { id: 1, role: 'owner' } } }, reply);
  assert.equal(result.ok, true);
  assert.equal(result.score, 100);
});
