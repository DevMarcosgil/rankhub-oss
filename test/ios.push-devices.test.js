// test/ios.push-devices.test.js — iPhone APNs tokens: registered by the app (device token or session), moved when the
// same phone signs in as someone else, capped at 20 per user, never shown back, removed with the device token.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const devices = await import('../src/devices.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const HEX = (n) => n.toString(16).padStart(2, '0').repeat(32);
async function person(workspaceId, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, email, hashPassword('longenough123'), email, 'member']);
  return r.insertId;
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS pd' });
  const tok = await devices.issueDeviceToken({ user: { id: userId, session_version: 0 }, workspaceId, deviceName: 'iPhone' });
  return { workspaceId, userId, tok };
}
const reg = (token, body) => app.inject({ method: 'POST', url: '/api/v1/devices/push', payload: body, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });

test('device token registers an APNs token; bad tokens and bad environments are refused or defaulted', async () => {
  const t = await tenant();
  assert.equal((await reg(t.tok.token, { token: 'nothex', environment: 'production' })).statusCode, 400);
  const r = await reg(t.tok.token, { token: HEX(1), environment: 'sandbox', app_version: '0.1.0' });
  assert.equal(r.statusCode, 200);
  const row = await one('SELECT user_id, environment, app_version, device_token_id, platform FROM push_devices WHERE token = ?', [HEX(1)]);
  assert.deepEqual({ ...row, user_id: Number(row.user_id), device_token_id: Number(row.device_token_id) }, { user_id: t.userId, environment: 'sandbox', app_version: '0.1.0', device_token_id: t.tok.id, platform: 'ios' });
  await reg(t.tok.token, { token: HEX(2), environment: 'mars' });
  assert.equal((await one('SELECT environment FROM push_devices WHERE token = ?', [HEX(2)])).environment, 'production');
});

test('the same phone signed in as a second person moves to that person (Review Focus 4)', async () => {
  const t = await tenant();
  await reg(t.tok.token, { token: HEX(3) });
  const second = await person(t.workspaceId, 'crew@example.com');
  const tok2 = await devices.issueDeviceToken({ user: { id: second, session_version: 0 }, workspaceId: t.workspaceId, deviceName: 'iPhone' });
  await reg(tok2.token, { token: HEX(3) });
  const rows = await q('SELECT user_id FROM push_devices WHERE token = ?', [HEX(3)]);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].user_id), second);
});

test('session + CSRF also works; 20 per user; /account lists app devices without the token; remove is own-only', async () => {
  const t = await tenant();
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  for (let i = 10; i < 30; i++) assert.equal((await b.request({ method: 'POST', url: '/api/v1/devices/push', payload: { token: HEX(i) }, headers: { accept: 'application/json' } })).statusCode, 200);
  assert.equal((await b.request({ method: 'POST', url: '/api/v1/devices/push', payload: { token: HEX(31) }, headers: { accept: 'application/json' } })).statusCode, 409);
  const page = await b.request({ url: '/account' });
  assert.match(page.body, /iPhone app/);
  assert.ok(!page.body.includes(HEX(10)));
  const other = await person(t.workspaceId, 'other@example.com');
  const tokO = await devices.issueDeviceToken({ user: { id: other, session_version: 0 }, workspaceId: t.workspaceId });
  const r = await app.inject({ method: 'POST', url: '/api/v1/devices/push/remove', payload: { token: HEX(10) }, headers: { authorization: `Bearer ${tokO.token}`, accept: 'application/json' } });
  assert.equal(JSON.parse(r.body).removed, 0);
  const id = (await one('SELECT id FROM push_devices WHERE token = ?', [HEX(11)])).id;
  assert.equal((await b.request({ method: 'POST', url: `/account/push/app-devices/${id}/remove` })).statusCode, 303);
  assert.equal(await one('SELECT id FROM push_devices WHERE id = ?', [id]), null);
});

test('revoking the device token removes the push rows it registered', async () => {
  const t = await tenant();
  await reg(t.tok.token, { token: HEX(40) });
  await devices.revokeDeviceToken(t.userId, t.tok.id);
  assert.equal(await one('SELECT id FROM push_devices WHERE token = ?', [HEX(40)]), null);
});
