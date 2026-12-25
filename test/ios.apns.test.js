// test/ios.apns.test.js — APNs sender without Apple: a locally generated P-256 key signs the JWT, a fake transport
// stands in for api.push.apple.com. No database, no network.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const apns = await import('../src/integrations/apns.js');
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const cfg = { teamId: 'TEAM123456', keyId: 'KEY1234567', bundleId: 'pro.centraltree.rankhub', privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
const TOKEN = 'a'.repeat(64);
let calls = []; let answer = () => ({ status: 200, reason: '' });
beforeEach(() => { calls = []; answer = () => ({ status: 200, reason: '' }); apns.resetApnsJwtCache(); apns.setApnsTransport(async (req) => { calls.push(req); return answer(req); }); });

test('JWT: ES256 header with kid, iss = team, verifies with the public key, cached for 40 minutes', () => {
  const now = Date.UTC(2026, 9, 6, 12);
  const jwt = apns.apnsJwt(cfg, now);
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEY1234567' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), { iss: 'TEAM123456', iat: now / 1000 });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
  assert.equal(apns.apnsJwt(cfg, now + 39 * 60000), jwt);
  assert.notEqual(apns.apnsJwt(cfg, now + 41 * 60000), jwt);
});

test('payload: alert title/body, thread-id, local url only, control characters gone, under 4 KB', () => {
  const p = apns.buildPayload({ title: 'Job\n26-90', body: 'x'.repeat(5000), url: '/crm/notifications/5/open', tag: 'rh-n-5' });
  assert.equal(p.aps.alert.title, 'Job 26-90');
  assert.equal(p.aps.alert.body.length, 240);
  assert.equal(p.aps['thread-id'], 'rh-n-5');
  assert.equal(p.aps.sound, 'default');
  assert.equal(p.url, '/crm/notifications/5/open');
  assert.equal(apns.buildPayload({ url: 'https://evil.example' }).url, '');
  assert.equal(apns.buildPayload({ url: '//evil.example' }).url, '');
  assert.ok(Buffer.byteLength(JSON.stringify(p)) <= apns.MAX_PAYLOAD);
});

test('send: host by environment, path, topic, push type, collapse id, bearer JWT', async () => {
  const r = await apns.sendApns({ token: TOKEN, environment: 'sandbox' }, apns.buildPayload({ title: 'T' }), cfg, { collapseId: 'rh-n-5' });
  assert.deepEqual(r, { status: 200, reason: '', remove: false });
  assert.equal(calls[0].host, 'api.sandbox.push.apple.com');
  assert.equal(calls[0].path, `/3/device/${TOKEN}`);
  assert.equal(calls[0].headers['apns-topic'], 'pro.centraltree.rankhub');
  assert.equal(calls[0].headers['apns-push-type'], 'alert');
  assert.equal(calls[0].headers['apns-collapse-id'], 'rh-n-5');
  assert.match(calls[0].headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  await apns.sendApns({ token: TOKEN, environment: 'weird' }, {}, cfg);
  assert.equal(calls[1].host, 'api.push.apple.com');
});

test('remove on 410, BadDeviceToken, Unregistered, DeviceTokenNotForTopic; keep on 429 and network errors', async () => {
  for (const [status, reason, remove] of [[410, 'Unregistered', true], [400, 'BadDeviceToken', true], [400, 'DeviceTokenNotForTopic', true], [429, 'TooManyRequests', false], [0, 'timeout', false], [500, 'InternalServerError', false]]) {
    answer = () => ({ status, reason });
    assert.equal((await apns.sendApns({ token: TOKEN }, {}, cfg)).remove, remove, `${status} ${reason}`);
  }
  assert.equal((await apns.sendApns({ token: 'not-hex' }, {}, cfg)).remove, true);
  assert.equal(calls.length, 6, 'a malformed token never reaches Apple');
});

test('ExpiredProviderToken drops the cached JWT so the next send signs a new one', async () => {
  const first = apns.apnsJwt(cfg, Date.now() - 30 * 60000);
  answer = () => ({ status: 403, reason: 'ExpiredProviderToken' });
  await apns.sendApns({ token: TOKEN }, {}, cfg);
  answer = () => ({ status: 200, reason: '' });
  await apns.sendApns({ token: TOKEN }, {}, cfg);
  assert.notEqual(calls[1].headers.authorization, `bearer ${first}`);
});
