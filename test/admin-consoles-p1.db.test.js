// Two-console admin layer, Phase 1 — shared substrate (migration 914).
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_adminconsoles node --test test/admin-consoles-p1.db.test.js
// Covers: one-time reset credential (hashed at rest, shown once, ~1h life), the
// middleware forced-change wall, temp-credential expiry at login, suspend/restore
// on deactivated_at, soft delete + 20-day restore window (R3), sign-in failure
// events (B17 substrate).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword, verifyPassword } = await import('../src/auth.js');
const lc = await import('../src/user-lifecycle.js');

let app, ws, ownerId, memberId;
const MEMBER_PW = 'member-password-123';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function addMember(workspaceId, email, role = 'member', password = MEMBER_PW) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [workspaceId, email, hashPassword(password), email.split('@')[0], role]);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [r.insertId, workspaceId, role]);
  return r.insertId;
}

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  // Same dance as test/platform-admin.db.test.js: the audit log's append-only
  // DELETE trigger refuses resetTables' mass delete once rows exist.
  await q('DROP TRIGGER IF EXISTS platform_audit_no_delete');
  await resetTables();
  await q(`CREATE TRIGGER platform_audit_no_delete BEFORE DELETE ON platform_audit_log
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'platform_audit_log is append-only'`);
  app = await buildApp({ logger: false });
  const t = await createWorkspaceWithOwner({ workspaceName: 'substrate-co', email: 'sub-owner@example.com', plan: 'pro', password: 'owner-password-123' });
  ws = t.workspaceId; ownerId = t.userId;
  memberId = await addMember(ws, 'sub-member@example.com');
});

after(async () => { await app?.close(); await closePool(); });

test('P1.1: migration 914 substrate exists (columns + tables)', async () => {
  const cols = await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users'");
  const names = cols.map((r) => r.c);
  for (const c of ['must_change_at', 'must_change_note', 'reset_expires_at', 'deleted_at', 'deleted_by', 'delete_purge_after', 'deleted_role', 'deleted_memberships']) {
    assert.ok(names.includes(c), `users.${c} missing`);
  }
  const tables = await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()");
  const tnames = tables.map((r) => r.t);
  assert.ok(tnames.includes('user_reset_tokens'), 'user_reset_tokens missing');
  assert.ok(tnames.includes('sign_in_events'), 'sign_in_events missing');
});

test('P1.2: applyPasswordReset — credential works, old password dies, sessions die, hash-only at rest', async () => {
  const before = await one('SELECT session_version FROM users WHERE id = ?', [memberId]);
  const { credential, expiresAt } = await lc.applyPasswordReset(memberId, { workspaceId: ws, actorId: ownerId, via: 'business', note: 'reset by your workspace admin' });
  assert.ok(typeof credential === 'string' && credential.length >= 16, 'credential returned once');
  const u = await one('SELECT password_hash, must_change_at, must_change_note, reset_expires_at, session_version FROM users WHERE id = ?', [memberId]);
  assert.ok(u.must_change_at, 'must_change_at set');
  assert.equal(u.must_change_note, 'reset by your workspace admin');
  assert.ok(new Date(u.reset_expires_at).getTime() > Date.now(), 'expiry in the future');
  assert.ok(Math.abs(new Date(expiresAt).getTime() - new Date(u.reset_expires_at).getTime()) < 5000, 'returned expiry matches row');
  assert.ok(Number(u.session_version) > Number(before.session_version), 'session_version bumped (sessions die)');
  assert.equal(verifyPassword(credential, u.password_hash), true, 'credential verifies');
  assert.equal(verifyPassword(MEMBER_PW, u.password_hash), false, 'old password no longer verifies');
  const tok = await one('SELECT * FROM user_reset_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 1', [memberId]);
  assert.equal(tok.token_hash, sha256(credential), 'token row stores only the SHA-256 of the credential');
  assert.ok(!JSON.stringify(tok).includes(credential), 'plaintext credential nowhere in the token row');
  assert.equal(tok.consumed_at, null);
});

test('P1.3: the wall — a must-change user can only reach the change-password surface', async () => {
  const { credential } = await lc.applyPasswordReset(memberId, { workspaceId: ws, actorId: ownerId, via: 'business', note: 'reset by your workspace admin' });
  const b = createBrowser(app);
  const login = await b.post('/login', { email: 'sub-member@example.com', password: credential });
  assert.ok([200, 302, 303].includes(login.statusCode), `login with temp credential: ${login.statusCode}`);
  const blocked = await b.get('/overview');
  assert.ok(blocked.statusCode === 302 || blocked.statusCode === 303, `wall redirects app pages, got ${blocked.statusCode}`);
  assert.match(blocked.headers.location || '', /\/account/, 'wall sends the user to the account page');
  const blockedJson = await b.get('/overview?format=json');
  assert.equal(blockedJson.statusCode, 403, 'wall refuses JSON with 403');
  const account = await b.get('/account');
  assert.equal(account.statusCode, 200, account.body.slice(0, 200));
  assert.match(account.body, /reset by your workspace admin/, 'account page names who reset it');
  // Changing the password clears the wall and the token.
  const change = await b.post('/account/password', { current_password: credential, password: 'a-brand-new-password-1' });
  assert.ok([200, 302, 303].includes(change.statusCode), `change password: ${change.statusCode}`);
  const u = await one('SELECT must_change_at, reset_expires_at FROM users WHERE id = ?', [memberId]);
  assert.equal(u.must_change_at, null, 'must_change cleared after change');
  assert.equal(u.reset_expires_at, null, 'reset expiry cleared after change');
  const tok = await one('SELECT consumed_at FROM user_reset_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 1', [memberId]);
  assert.ok(tok.consumed_at, 'reset token marked consumed');
  const b2 = createBrowser(app);
  await b2.post('/login', { email: 'sub-member@example.com', password: 'a-brand-new-password-1' });
  const free = await b2.get('/overview');
  assert.notEqual(free.statusCode, 403, 'wall lifted after change');
  assert.ok(!/\/account/.test(free.headers.location || ''), 'no wall redirect after change');
});

test('P1.4: an expired temporary credential is refused at login', async () => {
  const { credential } = await lc.applyPasswordReset(memberId, { workspaceId: ws, actorId: ownerId, via: 'platform', note: 'reset by platform support' });
  await q('UPDATE users SET reset_expires_at = DATE_SUB(NOW(3), INTERVAL 1 MINUTE) WHERE id = ?', [memberId]);
  const b = createBrowser(app);
  const login = await b.post('/login', { email: 'sub-member@example.com', password: credential });
  assert.equal(login.statusCode, 403, login.body.slice(0, 200));
  assert.match(login.body, /expired/i, 'expiry is the stated reason');
  const ev = await one("SELECT * FROM sign_in_events WHERE user_id = ? AND outcome = 'refused' ORDER BY id DESC LIMIT 1", [memberId]);
  assert.ok(ev && /expired/.test(ev.reason || ''), 'refusal recorded as a sign-in event');
  await lc.completePasswordChange(memberId); // leave the fixture usable for later tests
  await q('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(MEMBER_PW), memberId]);
});

test('P1.5: failed sign-ins are recorded (B17 substrate)', async () => {
  const b = createBrowser(app);
  const bad = await b.post('/login', { email: 'sub-member@example.com', password: 'not-the-password-999' });
  assert.equal(bad.statusCode, 401);
  const ev = await one("SELECT * FROM sign_in_events WHERE email = 'sub-member@example.com' AND outcome = 'failed' ORDER BY id DESC LIMIT 1", []);
  assert.ok(ev, 'failed sign-in event exists');
  assert.equal(Number(ev.workspace_id), Number(ws), 'event carries the workspace');
});

test('P1.6: suspend / restore on deactivated_at', async () => {
  await lc.suspendUser(memberId, { actorId: ownerId });
  let u = await one('SELECT deactivated_at FROM users WHERE id = ?', [memberId]);
  assert.ok(u.deactivated_at, 'suspended');
  const b = createBrowser(app);
  const login = await b.post('/login', { email: 'sub-member@example.com', password: MEMBER_PW });
  assert.equal(login.statusCode, 403, 'suspended login refused');
  await lc.restoreUser(memberId, { actorId: ownerId });
  u = await one('SELECT deactivated_at FROM users WHERE id = ?', [memberId]);
  assert.equal(u.deactivated_at, null, 'restored');
  const b2 = createBrowser(app);
  const okLogin = await b2.post('/login', { email: 'sub-member@example.com', password: MEMBER_PW });
  assert.ok([200, 302, 303].includes(okLogin.statusCode), 'restored login works');
});

test('P1.7: soft delete + 20-day restore window (R3)', async () => {
  const out = await lc.softDeleteUser(memberId, { actorId: ownerId });
  assert.ok(out.purgeAfter, 'purge-after returned');
  const days = (new Date(out.purgeAfter).getTime() - Date.now()) / 86400000;
  assert.ok(days > 19 && days <= 20.01, `restore window is 20 days, got ${days}`);
  const u = await one('SELECT deleted_at, deleted_by, deleted_role, deactivated_at FROM users WHERE id = ?', [memberId]);
  assert.ok(u.deleted_at && u.deactivated_at, 'deleted and deactivated');
  assert.equal(Number(u.deleted_by), Number(ownerId));
  assert.equal(u.deleted_role, 'member');
  const m = await one('SELECT * FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [memberId, ws]);
  assert.equal(m, null, 'membership row removed while deleted');
  const b = createBrowser(app);
  const login = await b.post('/login', { email: 'sub-member@example.com', password: MEMBER_PW });
  assert.equal(login.statusCode, 403, 'deleted login refused');
  await lc.restoreDeletedUser(memberId, { actorId: ownerId });
  const u2 = await one('SELECT deleted_at, deactivated_at FROM users WHERE id = ?', [memberId]);
  assert.equal(u2.deleted_at, null, 'restored: deleted_at cleared');
  assert.equal(u2.deactivated_at, null, 'restored: active again');
  const m2 = await one('SELECT role FROM workspace_members WHERE user_id = ? AND workspace_id = ?', [memberId, ws]);
  assert.equal(m2?.role, 'member', 'membership restored with its role');
  // Past the window, restore refuses.
  await lc.softDeleteUser(memberId, { actorId: ownerId });
  await q('UPDATE users SET delete_purge_after = DATE_SUB(NOW(3), INTERVAL 1 DAY) WHERE id = ?', [memberId]);
  await assert.rejects(() => lc.restoreDeletedUser(memberId, { actorId: ownerId }), /window/i, 'restore after the window refuses');
  await q('UPDATE users SET delete_purge_after = DATE_ADD(NOW(3), INTERVAL 20 DAY) WHERE id = ?', [memberId]);
  await lc.restoreDeletedUser(memberId, { actorId: ownerId });
});

test('P1.8: force-change without a reset (standalone must_change)', async () => {
  await lc.setForceChange(memberId, { actorId: ownerId, note: 'change required by your workspace admin' });
  const u = await one('SELECT must_change_at, password_hash FROM users WHERE id = ?', [memberId]);
  assert.ok(u.must_change_at, 'flag set');
  assert.equal(verifyPassword(MEMBER_PW, u.password_hash), true, 'password itself unchanged');
  await lc.completePasswordChange(memberId);
  const u2 = await one('SELECT must_change_at FROM users WHERE id = ?', [memberId]);
  assert.equal(u2.must_change_at, null);
});

test('P1.9: env-synced owner detection', async () => {
  const { config } = await import('../src/config.js');
  const saved = config.owner?.email;
  config.owner = { ...(config.owner || {}), email: 'boss@example.com' };
  try {
    assert.equal(lc.isEnvSyncedOwner({ email: 'boss@example.com', role: 'owner' }), true, 'the bootstrap owner row is env-synced');
    assert.equal(lc.isEnvSyncedOwner({ email: 'BOSS@example.com', role: 'owner' }), true, 'email match is case-insensitive');
    assert.equal(lc.isEnvSyncedOwner({ email: 'someone@example.com', role: 'owner' }), false);
    assert.equal(lc.isEnvSyncedOwner({ email: 'boss@example.com', role: 'member' }), false);
  } finally { config.owner = { ...(config.owner || {}), email: saved }; }
});
