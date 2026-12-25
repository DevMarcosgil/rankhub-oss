// test/ios.devices.test.js — iPhone app device tokens (src/devices.js, migration 262). Issue from a browser session only;
// Bearer rhd_ works on /api/v1/me, /api/v1/field/*, /api/v1/devices/* and nowhere else; acts with the user's role (not
// API-key scopes); dies on revoke, password change, sign-out-everywhere, deactivation; never satisfies 2FA unless issued
// after it; max 10 active per user. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const devices = await import('../src/devices.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId, extra = {}) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000, ...extra });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS dev' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'dev.example']);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId: p.insertId, b };
}
const issue = async (t, name = 'Test iPhone') => JSON.parse((await t.b.request({ method: 'POST', url: '/account/devices/issue', payload: { device_name: name }, headers: { accept: 'application/json' } })).body);
const bearer = (token, method, url, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });

test('issue needs a browser session and CSRF; the token is rhd_ + 43 chars and only its hash is stored', async () => {
  const t = await tenant();
  const anon = await app.inject({ method: 'POST', url: '/account/devices/issue', headers: { accept: 'application/json' } });
  assert.equal(anon.statusCode, 401);
  const noCsrf = await app.inject({ method: 'POST', url: '/account/devices/issue', headers: { cookie: `rh_session=${session(t.userId, t.workspaceId)}`, accept: 'application/json' } });
  assert.equal(noCsrf.statusCode, 403);
  const r = await issue(t);
  assert.match(r.token, /^rhd_[A-Za-z0-9_-]{43}$/);
  assert.equal(r.expires_days, 180);
  const row = await one('SELECT token_hash, kind, device_name, session_version, mfa FROM login_tokens WHERE id = ?', [r.id]);
  assert.equal(row.kind, 'device'); assert.equal(row.device_name, 'Test iPhone'); assert.equal(Number(row.mfa), 0);
  assert.notEqual(row.token_hash, r.token);
  // A device token cannot mint another device token (/account/* is outside its allowed paths: no auth at all).
  assert.ok([401, 403].includes((await bearer(r.token, 'POST', '/account/devices/issue', {})).statusCode));
});

test('device token: allowed paths only, user role (not API-key scopes), no CSRF needed on its API calls', async () => {
  const t = await tenant();
  const { token } = await issue(t);
  const me = await bearer(token, 'GET', '/api/v1/me');
  assert.equal(me.statusCode, 200);
  assert.equal(JSON.parse(me.body).user.email, 'owner@example.com');
  assert.equal((await bearer(token, 'GET', `/api/v1/field/photos?project=${t.projectId}`)).statusCode, 200);
  for (const url of ['/api/v1/projects', '/crm/contacts', '/settings/workspace', `/seo/dashboard?project=${t.projectId}`]) {
    const r = await bearer(token, 'GET', url);
    assert.ok([401, 403].includes(r.statusCode) || /\/login/.test(r.headers.location || ''), `${url} -> ${r.statusCode}`);
  }
  assert.equal(devices.deviceAllowed('/api/v1/field/photos/upload'), true);
  assert.equal(devices.deviceAllowed('/api/v1/tools/seo/x'), false);
  // Ruling R15: a phone is a person, not an integration: prices follow mode and role like a browser session.
  const { showPrices } = await import('../src/simple/prices.js');
  assert.equal(showPrices({ kind: 'device', user: { ui_mode: 'simple', role: 'member' } }), false);
  assert.equal(showPrices({ kind: 'device', user: { ui_mode: 'advanced', role: 'member' } }), true);
});

test('revoked, password change, sign out everywhere, deactivation: the token stops at once', async () => {
  const t = await tenant();
  const a = await issue(t, 'A'); const b = await issue(t, 'B');
  assert.equal((await t.b.request({ method: 'POST', url: `/account/devices/${a.id}/revoke` })).statusCode, 303);
  assert.equal((await bearer(a.token, 'GET', '/api/v1/me')).statusCode, 401);
  assert.equal((await bearer(b.token, 'GET', '/api/v1/me')).statusCode, 200);
  await q('UPDATE users SET session_version = session_version + 1 WHERE id = ?', [t.userId]);
  assert.equal((await bearer(b.token, 'GET', '/api/v1/me')).statusCode, 401);
  const t2 = createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId, { sv: 1 })}` });
  const c = JSON.parse((await t2.request({ method: 'POST', url: '/account/devices/issue', payload: {}, headers: { accept: 'application/json' } })).body);
  await q('UPDATE users SET deactivated_at = NOW() WHERE id = ?', [t.userId]);
  assert.equal((await bearer(c.token, 'GET', '/api/v1/me')).statusCode, 401);
});

test('2FA account: a token issued without the second factor is refused; one issued after it works', async () => {
  const t = await tenant();
  await q('UPDATE users SET totp_enabled_at = NOW() WHERE id = ?', [t.userId]);
  const noMfa = await devices.issueDeviceToken({ user: { id: t.userId, session_version: 0 }, workspaceId: t.workspaceId, deviceName: 'x', mfa: false });
  assert.equal((await bearer(noMfa.token, 'GET', '/api/v1/me')).statusCode, 401);
  const mfa = createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId, { mfa: 1 })}` });
  const r = JSON.parse((await mfa.request({ method: 'POST', url: '/account/devices/issue', payload: {}, headers: { accept: 'application/json' } })).body);
  assert.equal(Number((await one('SELECT mfa FROM login_tokens WHERE id = ?', [r.id])).mfa), 1);
  assert.equal((await bearer(r.token, 'GET', '/api/v1/me')).statusCode, 200);
});

test('at most 10 active device tokens per user; the oldest is revoked; the page lists them without any token', async () => {
  const t = await tenant();
  const made = [];
  for (let i = 0; i < 11; i++) made.push(await issue(t, `Phone ${i}`));
  const active = await q("SELECT id FROM login_tokens WHERE user_id = ? AND kind = 'device' AND revoked_at IS NULL", [t.userId]);
  assert.equal(active.length, 10);
  assert.equal((await bearer(made[0].token, 'GET', '/api/v1/me')).statusCode, 401);
  const page = await t.b.request({ url: '/account/devices' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Phone 10/);
  for (const m of made) assert.ok(!page.body.includes(m.token));
});
