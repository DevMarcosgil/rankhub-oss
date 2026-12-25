// test/android.push-devices.test.js — Android FCM tokens register beside the iOS ones (migration 920): the platform
// comes from the app, the token is stored byte-for-byte (FCM tokens are case-sensitive, unlike APNs hex), tokens
// longer than the old 200-char column fit, and a bad FCM token is refused.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const devices = await import('../src/devices.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const FCM = (seed) => `${seed}:APA91b${'Ab3_dEf-5'.repeat(14)}`; // mixed case on purpose
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS ad' });
  const tok = await devices.issueDeviceToken({ user: { id: userId, session_version: 0 }, workspaceId, deviceName: 'Pixel' });
  return { workspaceId, userId, tok };
}
const reg = (token, body) => app.inject({ method: 'POST', url: '/api/v1/devices/push', payload: body, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });

test('an Android registration stores platform=android and the token byte-for-byte (no lowercasing)', async () => {
  const t = await tenant();
  const token = FCM('f3Kp9QzXyZ');
  const r = await reg(t.tok.token, { token, platform: 'android', app_version: '0.2.0' });
  assert.equal(r.statusCode, 200);
  const row = await one('SELECT platform, token, app_version FROM push_devices WHERE user_id = ?', [t.userId]);
  assert.equal(row.platform, 'android');
  assert.equal(row.token, token);
  assert.equal(row.app_version, '0.2.0');
});

test('an FCM token longer than 200 chars fits (migration 920 widened the column)', async () => {
  const t = await tenant();
  const token = FCM('LongTokenSeed') + 'Zz9-_.:'.repeat(12); // ~270 chars
  assert.ok(token.length > 200);
  assert.equal((await reg(t.tok.token, { token, platform: 'android' })).statusCode, 200);
  assert.equal((await one('SELECT token FROM push_devices WHERE user_id = ?', [t.userId])).token, token);
});

test('bad Android tokens are refused; an APNs hex token is not an Android token', async () => {
  const t = await tenant();
  assert.equal((await reg(t.tok.token, { token: 'short', platform: 'android' })).statusCode, 400);
  assert.equal((await reg(t.tok.token, { token: 'ab'.repeat(32), platform: 'android' })).statusCode, 400);
  assert.equal((await reg(t.tok.token, { token: 'has spaces ' + 'x'.repeat(140), platform: 'android' })).statusCode, 400);
  assert.equal(await one('SELECT id FROM push_devices'), null);
});

test('no platform (or an unknown one) keeps the iOS behaviour exactly', async () => {
  const t = await tenant();
  const hex = 'AB'.repeat(32);
  assert.equal((await reg(t.tok.token, { token: hex })).statusCode, 200);
  const row = await one('SELECT platform, token FROM push_devices WHERE user_id = ?', [t.userId]);
  assert.equal(row.platform, 'ios');
  assert.equal(row.token, hex.toLowerCase()); // APNs tokens are stored lowercased, as before
  assert.equal((await reg(t.tok.token, { token: FCM('f3Kp9QzXyZ'), platform: 'windows' })).statusCode, 400); // unknown platform -> ios rules -> FCM token is not hex
});

test('the same Android phone signed in as a second person moves to that person', async () => {
  const t = await tenant();
  const token = FCM('MoveSeed99');
  await reg(t.tok.token, { token, platform: 'android' });
  const r2 = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Crew', 'member']);
  const tok2 = await devices.issueDeviceToken({ user: { id: r2.insertId, session_version: 0 }, workspaceId: t.workspaceId, deviceName: 'Pixel' });
  await reg(tok2.token, { token, platform: 'android' });
  const rows = await q('SELECT user_id, platform FROM push_devices WHERE token = ?', [token]);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].user_id), Number(r2.insertId));
  assert.equal(rows[0].platform, 'android');
});

test('remove by token works for an Android token in its exact case', async () => {
  const t = await tenant();
  const token = FCM('RemoveSeed1');
  await reg(t.tok.token, { token, platform: 'android' });
  const r = await app.inject({ method: 'POST', url: '/api/v1/devices/push/remove', payload: { token }, headers: { authorization: `Bearer ${t.tok.token}`, accept: 'application/json' } });
  assert.equal(r.statusCode, 200);
  assert.equal(await one('SELECT id FROM push_devices WHERE token = ?', [token]), null);
});
