// test/android.fcm.test.js — FCM sender for the Android app (migration 920): token shape, the HTTP v1 message,
// the service-account OAuth exchange and the send, all through a swapped transport so Google is never called.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const fcm = await import('../src/integrations/fcm.js');

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const CFG = { projectId: 'rankhub-test', clientEmail: 'push@rankhub-test.iam.gserviceaccount.com', privateKeyPem: PEM };
// A realistic FCM registration token: mixed case, a colon, ~170 chars. Case matters — it must survive untouched.
const TOKEN = `f3Kp9QzXyZ:APA91b${'Ab3_dEf-5'.repeat(14)}`;
const PAYLOAD = { title: 'New job', body: 'Roof repair in Lexington', url: '/crm/notifications/7/open', tag: 'rh-n-7' };

let calls;
beforeEach(() => { calls = []; fcm.resetFcmTokenCache(); fcm.setFcmTransport(null); });

function mockTransport(sendAnswer) {
  fcm.setFcmTransport(async (req) => {
    calls.push(req);
    if (req.url === 'https://oauth2.googleapis.com/token') return { status: 200, json: { access_token: 'ya29.test-token', expires_in: 3600 } };
    return sendAnswer(req);
  });
}

test('validFcmToken: mixed-case colon tokens pass; APNs hex, spaces and short strings do not', () => {
  assert.equal(fcm.validFcmToken(TOKEN), true);
  assert.equal(fcm.validFcmToken('a'.repeat(64)), false); // APNs-shaped hex is not an FCM token (too short, no range)
  assert.equal(fcm.validFcmToken('has spaces in it ' + 'x'.repeat(120)), false);
  assert.equal(fcm.validFcmToken('short'), false);
  assert.equal(fcm.validFcmToken(''), false);
  assert.equal(fcm.validFcmToken(null), false);
  assert.equal(fcm.validFcmToken('x'.repeat(513)), false);
});

test('buildFcmMessage: notification + string data + android block, unsafe urls dropped', () => {
  const m = fcm.buildFcmMessage(TOKEN, PAYLOAD, { collapseKey: 'rh-n-7' });
  assert.equal(m.message.token, TOKEN);
  assert.deepEqual(m.message.notification, { title: 'New job', body: 'Roof repair in Lexington' });
  assert.deepEqual(m.message.data, { url: '/crm/notifications/7/open', tag: 'rh-n-7' });
  assert.equal(m.message.android.priority, 'HIGH');
  assert.equal(m.message.android.collapse_key, 'rh-n-7');
  const bad = fcm.buildFcmMessage(TOKEN, { ...PAYLOAD, url: 'https://evil.example/x' });
  assert.equal(bad.message.data.url, undefined);
});

test('serviceAccountJwt: RS256, iss is the service account, scope is firebase.messaging', () => {
  const jwt = fcm.serviceAccountJwt(CFG, 1700000000000);
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
  assert.equal(claims.iss, CFG.clientEmail);
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
  assert.equal(claims.exp - claims.iat, 3600);
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: rsa.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(s, 'base64url'));
  assert.equal(ok, true);
});

test('sendFcm: exchanges the JWT once (cached), posts the message to the project endpoint with the bearer token', async () => {
  mockTransport(() => ({ status: 200, json: { name: 'projects/rankhub-test/messages/1' } }));
  const r = await fcm.sendFcm({ token: TOKEN }, PAYLOAD, CFG, { collapseKey: 'rh-n-7' });
  assert.deepEqual(r, { status: 200, reason: '', remove: false });
  assert.equal(calls.length, 2);
  const [authCall, sendCall] = calls;
  assert.match(authCall.body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/);
  assert.equal(sendCall.url, 'https://fcm.googleapis.com/v1/projects/rankhub-test/messages:send');
  assert.equal(sendCall.headers.authorization, 'Bearer ya29.test-token');
  assert.equal(JSON.parse(sendCall.body).message.token, TOKEN);
  // Second send reuses the cached access token: only one more call.
  await fcm.sendFcm({ token: TOKEN }, PAYLOAD, CFG);
  assert.equal(calls.length, 3);
});

test('sendFcm: UNREGISTERED and 404 remove the device; other failures do not', async () => {
  mockTransport(() => ({ status: 404, json: { error: { status: 'UNREGISTERED', details: [{ errorCode: 'messaging/registration-token-not-registered' }] } } }));
  const gone = await fcm.sendFcm({ token: TOKEN }, PAYLOAD, CFG);
  assert.equal(gone.remove, true);
  assert.match(gone.reason, /registration-token-not-registered|UNREGISTERED/);
  mockTransport(() => ({ status: 500, json: { error: { status: 'INTERNAL' } } }));
  const kept = await fcm.sendFcm({ token: TOKEN }, PAYLOAD, CFG);
  assert.equal(kept.status, 500);
  assert.equal(kept.remove, false);
});

test('sendFcm: a malformed token is refused without any network call', async () => {
  mockTransport(() => ({ status: 200, json: {} }));
  const r = await fcm.sendFcm({ token: 'not a token' }, PAYLOAD, CFG);
  assert.equal(r.remove, true);
  assert.equal(calls.length, 0);
});

test('sendFcm: a failed OAuth exchange is a plain failure, never a send', async () => {
  fcm.setFcmTransport(async () => ({ status: 400, json: { error: 'invalid_grant' } }));
  const r = await fcm.sendFcm({ token: TOKEN }, PAYLOAD, CFG);
  assert.equal(r.status, 0);
  assert.equal(r.remove, false);
});
