// test/android.push-delivery.test.js — one notification, two app platforms: iOS rows go through APNs, Android rows
// through FCM (migration 920), each with its own config and its own dead-token cleanup. Both transports are mocked.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const push = await import('../src/crm/push.js');
const apns = await import('../src/integrations/apns.js');
const apnsCfg = await import('../src/integrations/apns-config.js');
const fcm = await import('../src/integrations/fcm.js');
const fcmCfg = await import('../src/integrations/fcm-config.js');

const HEX = 'cd'.repeat(32);
const FCM_TOKEN = `f3Kp9QzXyZ:APA91b${'Ab3_dEf-5'.repeat(14)}`;
let sent;
let fcmAnswer;

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { apns.setApnsTransport(null); fcm.setFcmTransport(null); await closePool(); });
beforeEach(async () => {
  await resetTables();
  apnsCfg.resetApnsConfigCache(); fcmCfg.resetFcmConfigCache(); fcm.resetFcmTokenCache();
  sent = []; fcmAnswer = () => ({ status: 200, json: { name: 'projects/rankhub-test/messages/1' } });
  apns.setApnsTransport(async (req) => { sent.push({ via: 'apns', path: req.path }); return { status: 200, reason: '' }; });
  fcm.setFcmTransport(async (req) => {
    if (req.url === 'https://oauth2.googleapis.com/token') return { status: 200, json: { access_token: 'ya29.test', expires_in: 3600 } };
    sent.push({ via: 'fcm', url: req.url, body: JSON.parse(req.body) });
    return fcmAnswer(req);
  });
});

async function world({ withFcm = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'op@example.com', password: 'longenough123', workspaceName: 'WS fcmd', plan: 'internal' });
  const auth = { kind: 'session', user: { id: userId, role: 'owner' }, workspace: { id: workspaceId, plan: 'internal' } };
  const p8 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  await apnsCfg.saveApnsConfig(auth, { team_id: 'ABCDE12345', key_id: 'KEY1234567', p8 });
  if (withFcm) {
    const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await fcmCfg.saveFcmConfig(auth, { service_account: JSON.stringify({ type: 'service_account', project_id: 'rankhub-test', private_key: key, client_email: 'firebase-adminsdk@rankhub-test.iam.gserviceaccount.com' }) });
  }
  await q("INSERT INTO push_devices (workspace_id, user_id, platform, token) VALUES (?,?,'ios',?)", [workspaceId, userId, HEX]);
  await q("INSERT INTO push_devices (workspace_id, user_id, platform, token) VALUES (?,?,'android',?)", [workspaceId, userId, FCM_TOKEN]);
  return { workspaceId, userId };
}

test('sendTest reaches both platforms, each through its own sender, token untouched', async () => {
  const w = await world();
  const out = await push.sendTest({ workspaceId: w.workspaceId, userId: w.userId });
  assert.deepEqual({ devices: out.devices, sent: out.sent, removed: out.removed, failed: out.failed }, { devices: 2, sent: 2, removed: 0, failed: 0 });
  const a = sent.find((s) => s.via === 'apns');
  const f = sent.find((s) => s.via === 'fcm');
  assert.ok(a.path.endsWith(HEX));
  assert.equal(f.url, 'https://fcm.googleapis.com/v1/projects/rankhub-test/messages:send');
  assert.equal(f.body.message.token, FCM_TOKEN);
  assert.equal(f.body.message.notification.title, 'RankHub test notification');
});

test('an UNREGISTERED answer from FCM deletes only the Android row', async () => {
  const w = await world();
  fcmAnswer = () => ({ status: 404, json: { error: { status: 'UNREGISTERED', details: [{ errorCode: 'messaging/registration-token-not-registered' }] } } });
  const out = await push.sendTest({ workspaceId: w.workspaceId, userId: w.userId });
  assert.equal(out.removed, 1);
  assert.equal(out.sent, 1); // the iPhone still got its push
  assert.equal(await one('SELECT id FROM push_devices WHERE token = ?', [FCM_TOKEN]), null);
  assert.ok(await one('SELECT id FROM push_devices WHERE token = ?', [HEX]));
});

test('no FCM config: the Android phone records why, nothing is sent to Google, iOS is unaffected', async () => {
  const w = await world({ withFcm: false });
  const out = await push.sendTest({ workspaceId: w.workspaceId, userId: w.userId });
  assert.equal(out.sent, 1);
  assert.equal(out.failed, 1);
  assert.equal(sent.filter((s) => s.via === 'fcm').length, 0);
  const row = await one('SELECT last_error, failures FROM push_devices WHERE token = ?', [FCM_TOKEN]);
  assert.match(row.last_error, /FCM service account not set/);
  assert.equal(Number(row.failures), 1);
});
