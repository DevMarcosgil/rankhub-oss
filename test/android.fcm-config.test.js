// test/android.fcm-config.test.js — the FCM service account for the Android app (migration 920): pasted once by the
// internal-workspace owner as the Firebase service-account JSON, stored sealed, never shown back in plain text.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const cfg = await import('../src/integrations/fcm-config.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); cfg.resetFcmConfigCache(); });

const rsaPem = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const serviceAccount = (over = {}) => JSON.stringify({
  type: 'service_account',
  project_id: 'rankhub-test',
  private_key: rsaPem(),
  client_email: 'firebase-adminsdk@rankhub-test.iam.gserviceaccount.com',
  ...over,
});
async function authFor(plan) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `${plan}@example.com`, password: 'longenough123', workspaceName: `WS ${plan}`, plan });
  return { kind: 'session', user: { id: userId, role: 'owner' }, workspace: { id: workspaceId, plan } };
}

test('parseServiceAccount: needs the Firebase JSON shape with an RSA key', () => {
  const good = cfg.parseServiceAccount(serviceAccount());
  assert.equal(good.projectId, 'rankhub-test');
  assert.equal(good.clientEmail, 'firebase-adminsdk@rankhub-test.iam.gserviceaccount.com');
  assert.match(good.privateKeyPem, /BEGIN PRIVATE KEY/);
  assert.equal(cfg.parseServiceAccount('not json'), null);
  assert.equal(cfg.parseServiceAccount(serviceAccount({ project_id: '' })), null);
  assert.equal(cfg.parseServiceAccount(serviceAccount({ client_email: 'not-an-email' })), null);
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.equal(cfg.parseServiceAccount(serviceAccount({ private_key: ec })), null); // an APNs-style EC key is not a service account
});

test('only the internal workspace owner may save; others get 403 and nothing is stored', async () => {
  const free = await authFor('free');
  await assert.rejects(() => cfg.saveFcmConfig(free, { service_account: serviceAccount() }), (e) => e.statusCode === 403);
  assert.equal(await one('SELECT id FROM fcm_config'), null);
  const member = await authFor('internal');
  member.user.role = 'member';
  await assert.rejects(() => cfg.saveFcmConfig(member, { service_account: serviceAccount() }), (e) => e.statusCode === 403);
});

test('save + read back: project and email in clear, the key sealed and never in the row in plain text', async () => {
  const op = await authFor('internal');
  const json = serviceAccount();
  assert.deepEqual(await cfg.saveFcmConfig(op, { service_account: json }), { saved: true });
  const row = await one('SELECT project_id, client_email, key_sealed FROM fcm_config WHERE id = 1');
  assert.equal(row.project_id, 'rankhub-test');
  assert.equal(row.client_email, 'firebase-adminsdk@rankhub-test.iam.gserviceaccount.com');
  assert.ok(!row.key_sealed.includes('PRIVATE KEY'));
  const got = await cfg.getFcmConfig();
  assert.equal(got.projectId, 'rankhub-test');
  assert.equal(got.clientEmail, 'firebase-adminsdk@rankhub-test.iam.gserviceaccount.com');
  const canonical = crypto.createPrivateKey(JSON.parse(json).private_key).export({ type: 'pkcs8', format: 'pem' }).toString().trim();
  assert.equal(got.privateKeyPem.trim(), canonical);
  const st = await cfg.fcmStatus();
  assert.deepEqual({ projectId: st.projectId, clientEmail: st.clientEmail, hasKey: st.hasKey }, { projectId: 'rankhub-test', clientEmail: 'firebase-adminsdk@rankhub-test.iam.gserviceaccount.com', hasKey: true });
});

test('a bad paste is a 400 and stores nothing; no config reads as null', async () => {
  assert.equal(await cfg.getFcmConfig(), null);
  assert.equal(await cfg.fcmStatus(), null);
  const op = await authFor('internal');
  await assert.rejects(() => cfg.saveFcmConfig(op, { service_account: '{"project_id":"x"}' }), (e) => e.statusCode === 400);
  assert.equal(await one('SELECT id FROM fcm_config'), null);
});
