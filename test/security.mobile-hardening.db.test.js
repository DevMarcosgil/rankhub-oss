// test/security.mobile-hardening.db.test.js — DB-backed mobile device token, handoff MFA/cookie/rate-limit, and support-access guards.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const devices = await import('../src/devices.js');

const APP_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 RankHubApp/0.2.0';

let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

test('consumeHandoff refuses non-MFA handoff token when user has totp_enabled_at', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'mfa-mobile@example.com',
    password: 'longenough123',
    workspaceName: 'WS MFA Mobile',
  });
  const issued = await devices.issueDeviceToken({
    user: { id: userId, session_version: 0 },
    workspaceId,
    deviceName: 'iPhone',
    mfa: false,
  });
  const handoff = await devices.issueHandoff(
    { id: issued.id, workspace_id: workspaceId, mfa: 0 },
    { id: userId, session_version: 0 },
  );
  // Enable 2FA on the user after handoff issuance
  await q('UPDATE users SET totp_enabled_at = NOW() WHERE id = ?', [userId]);
  const hit = await devices.consumeHandoff(handoff);
  assert.equal(hit, null, 'un-MFA handoff must be rejected for 2FA-enabled user');
});

test('GET /devices/open/:token clears foreign rh_project cookie and enforces IP rate limiting', async () => {
  const wsA = await createWorkspaceWithOwner({ email: 'a@example.com', password: 'longenough123', workspaceName: 'WS A' });
  const wsB = await createWorkspaceWithOwner({ email: 'b@example.com', password: 'longenough123', workspaceName: 'WS B' });
  const projA = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [wsA.workspaceId, 'A', 'a.example']);
  const projB = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [wsB.workspaceId, 'B', 'b.example']);

  const issuedB = await devices.issueDeviceToken({
    user: { id: wsB.userId, session_version: 0 },
    workspaceId: wsB.workspaceId,
    deviceName: 'iPhone B',
    mfa: false,
  });
  const handoffB = await devices.issueHandoff(
    { id: issuedB.id, workspace_id: wsB.workspaceId, mfa: 0 },
    { id: wsB.userId, session_version: 0 },
  );

  // Open handoff for wsB while carrying stale rh_project cookie from wsA
  const res = await app.inject({
    method: 'GET',
    url: `/devices/open/${handoffB}?next=%2Ffield%2Fboard`,
    headers: { 'user-agent': APP_UA, cookie: `rh_project=${projA.insertId}` },
    remoteAddress: '198.51.100.41',
  });
  assert.equal(res.statusCode, 302);
  const setCookies = [].concat(res.headers['set-cookie'] || []);
  const projCookie = setCookies.find((c) => c.startsWith('rh_project='));
  assert.ok(projCookie, 'must reset foreign rh_project cookie on device handoff');
  assert.ok(
    projCookie.startsWith(`rh_project=${projB.insertId};`) || /Max-Age=0/i.test(projCookie) || projCookie.startsWith('rh_project=;'),
    `unexpected rh_project cookie: ${projCookie}`,
  );

  // Brute-force attempts from a single IP hit 429 rate limit
  let throttled = false;
  for (let i = 0; i < 40; i++) {
    const attempt = await app.inject({
      method: 'GET',
      url: `/devices/open/rhh_${'A'.repeat(43)}`,
      headers: { 'user-agent': APP_UA },
      remoteAddress: '198.51.100.42',
    });
    if (attempt.statusCode === 429) { throttled = true; break; }
  }
  assert.equal(throttled, true, 'repeated /devices/open/:token probes must be rate-limited');
});

test('POST /account/devices/issue refuses temporary support visitors from minting persistent device tokens', async () => {
  const home = await createWorkspaceWithOwner({ email: 'support@example.com', password: 'longenough123', workspaceName: 'Support Home' });
  const target = await createWorkspaceWithOwner({ email: 'client@example.com', password: 'longenough123', workspaceName: 'Client WS' });

  // Simulate active temporary support grant where support user is visiting target workspace without workspace_members row
  await q('UPDATE users SET home_workspace_id = ?, workspace_id = ?, role = "admin" WHERE id = ?', [home.workspaceId, target.workspaceId, home.userId]);
  await q(
    'INSERT INTO support_access_grants (workspace_id, grantee_user_id, level, granted_by, reason, expires_at) VALUES (?,?,?,?,?, DATE_ADD(NOW(3), INTERVAL 1 HOUR))',
    [target.workspaceId, home.userId, 'admin', target.userId, 'Debug ticket'],
  );

  const b = createBrowser(app, {
    cookie: `rh_session=${signSession({ uid: home.userId, wid: target.workspaceId, sv: 0, exp: Date.now() + 3600000 })}`,
  });
  const res = await b.request({
    method: 'POST',
    url: '/account/devices/issue',
    payload: { device_name: 'Rogue Support Phone' },
    headers: { accept: 'application/json' },
  });
  assert.equal(res.statusCode, 403, 'support visitor must never issue a 180-day device token');
  const count = await q("SELECT id FROM login_tokens WHERE user_id = ? AND kind = 'device'", [home.userId]);
  assert.equal(count.length, 0);
});
