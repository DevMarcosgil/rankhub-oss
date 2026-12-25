// test/ios.handoff.test.js — after WKWebView loses its cookie, the app's device token buys a one-time 2-minute handoff
// link that sets a normal session. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, readSession } = await import('../src/auth.js');
const devices = await import('../src/devices.js');
const ghl = await import('../src/integrations/ghl.js');
const native = await import('../src/native.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

async function tenantWithToken({ mfa = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS hand' });
  const { token, id } = await devices.issueDeviceToken({ user: { id: userId, session_version: 0 }, workspaceId, deviceName: 'iPhone', mfa });
  return { workspaceId, userId, token, id };
}
const askSession = (token, next) => app.inject({ method: 'POST', url: '/api/v1/devices/session', payload: { next }, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
const sessionOf = (res) => readSession(String([].concat(res.headers['set-cookie'] || []).find((c) => c.startsWith('rh_session=')) || '').split(';')[0].slice('rh_session='.length));
const APP_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 RankHubApp/0.1.0';
const openLink = (url, ua = APP_UA) => app.inject({ method: 'GET', url, headers: ua ? { 'user-agent': ua } : {} });

test('Ruling R14: a handoff link opened outside the app sets no session and stays usable by the app', async () => {
  const t = await tenantWithToken();
  const { url } = JSON.parse((await askSession(t.token, '/field/camera')).body);
  const browser = await openLink(url, 'Mozilla/5.0 (Windows NT 10.0) Chrome/130');
  assert.equal(browser.headers.location, '/login?expired=1');
  assert.ok(!sessionOf(browser));
  assert.equal((await openLink(url)).headers.location, '/field/camera');
});

test('device token -> one-time link -> session cookie and safe redirect; second use refused', async () => {
  const t = await tenantWithToken();
  const r = await askSession(t.token, '/field/camera');
  assert.equal(r.statusCode, 200);
  const { url } = JSON.parse(r.body);
  assert.match(url, /^\/devices\/open\/rhh_[A-Za-z0-9_-]{43}\?next=%2Ffield%2Fcamera$/);
  const open = await openLink(url);
  assert.equal(open.statusCode, 302);
  assert.equal(open.headers.location, '/field/camera');
  assert.equal(sessionOf(open).uid, t.userId);
  const again = await openLink(url);
  assert.equal(again.statusCode, 302);
  assert.equal(again.headers.location, '/login?expired=1');
});

test('next must be a local path; outside URLs fall back to the native home', async () => {
  const t = await tenantWithToken();
  for (const bad of ['https://evil.example/x', '//evil.example', '/\\evil.example']) {
    const { url } = JSON.parse((await askSession(t.token, bad)).body);
    const open = await openLink(url);
    assert.equal(open.headers.location, native.NATIVE_HOME, bad);
  }
});

test('only a device token can ask; a browser session cannot', async () => {
  const t = await tenantWithToken();
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  assert.equal((await b.request({ method: 'POST', url: '/api/v1/devices/session', payload: {}, headers: { accept: 'application/json' } })).statusCode, 403);
});

async function tenantWithToken2() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'second@example.com', password: 'longenough123', workspaceName: 'WS hand 2' });
  const { token } = await devices.issueDeviceToken({ user: { id: userId, session_version: 0 }, workspaceId, deviceName: 'iPhone' });
  return { userId, token };
}
test('expired, revoked parent, bumped session_version: the link sets no session', async () => {
  const t = await tenantWithToken();
  const a = JSON.parse((await askSession(t.token)).body).url;
  await q("UPDATE login_tokens SET expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE kind = 'handoff'");
  assert.equal((await openLink(a)).headers.location, '/login?expired=1');
  const b = JSON.parse((await askSession(t.token)).body).url;
  await devices.revokeDeviceToken(t.userId, t.id);
  assert.equal((await openLink(b)).headers.location, '/login?expired=1');
  const t2 = await tenantWithToken2();
  const c = JSON.parse((await askSession(t2.token)).body).url;
  await q('UPDATE users SET session_version = session_version + 1 WHERE id = ?', [t2.userId]);
  assert.equal((await openLink(c)).headers.location, '/login?expired=1');
});

test('2FA: the session carries mfa only when the device token did; a handoff is never a magic link', async () => {
  const t = await tenantWithToken({ mfa: true });
  await q('UPDATE users SET totp_enabled_at = NOW() WHERE id = ?', [t.userId]);
  const { url } = JSON.parse((await askSession(t.token)).body);
  const raw = url.split('/devices/open/')[1].split('?')[0];
  assert.equal(await ghl.consumeMagicLink(raw), null);
  const open = await openLink(url);
  assert.equal(sessionOf(open).mfa, 1);
});

test('native detection reads RankHubApp/<version> from the user agent', () => {
  const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 RankHubApp/1.2.3';
  assert.equal(native.isNative({ headers: { 'user-agent': ua } }), true);
  assert.equal(native.nativeVersion({ headers: { 'user-agent': ua } }), '1.2.3');
  assert.equal(native.isNative({ headers: { 'user-agent': 'Mozilla/5.0 Safari/605' } }), false);
});
