// Two-console admin layer, Phase 5 — delegated platform roles (inventory P20).
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_adminconsoles_p5 node --test test/admin-consoles-p5.db.test.js
// Covers the RBAC doc §2 release gate — the five negative scope-escape
// guarantees — for the delegated roles (Platform User Admin / Help Desk /
// Auditor, env-granted, workspace-set scoped), plus the positive paths:
// scoped directory/record/tenants, help-desk reset + force-change, user-admin
// suspend/restore/revoke-sessions, user-admin L1 (read-only) sessions, grant
// expiry, and scoped audit reads. R1/§4.4: a delegate never resets an owner
// or admin — including a person who is a mere member in the target workspace
// but an owner of another workspace.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.PLATFORM_ADMIN = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config, parseDelegatedGrants } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword, verifyPassword } = await import('../src/auth.js');
const { startTwoFactor, confirmTwoFactor, totp } = await import('../src/accounts.js');
const { delegatedGrantFor } = await import('../src/platform-admin/grants.js');

let app, staff, tenantA, tenantB, tenantC;
let ownerAId, ownerBId, memberAId, memberBId, memberCId, adminAId, dualId;
let userAdminId, helpDeskId, auditorId, expiredId;
let staffBrowser, uaBrowser, hdBrowser, auBrowser, exBrowser;
const MEMBER_PW = 'member-password-123';
const secrets = new Map();
const freshCode = async (userId) => { await q('UPDATE users SET totp_last_step = NULL WHERE id = ?', [userId]); return totp(secrets.get(userId)); };

async function addMember(workspaceId, email, role = 'member') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [workspaceId, email, hashPassword(MEMBER_PW), email.split('@')[0], role]);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [r.insertId, workspaceId, role]);
  return r.insertId;
}
async function fixture(name, plan) {
  const t = await createWorkspaceWithOwner({ workspaceName: name, email: name + '@example.com', plan, password: 'only-a-test-12345' });
  await q('UPDATE users SET name=?, email_verified_at=NOW() WHERE id=?', [name + ' Owner', t.userId]);
  return { ...t, email: name + '@example.com' };
}
async function sessionBrowser(userId) {
  const { signSession } = await import('../src/auth.js');
  const u = await one('SELECT workspace_id, session_version FROM users WHERE id = ?', [userId]);
  return createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: u.workspace_id, sv: Number(u.session_version || 0), mfa: 1, exp: Date.now() + 3600000 }) });
}
async function enrol(userId, email) {
  const enrolment = await startTwoFactor({ id: userId, email });
  secrets.set(userId, enrolment.secret);
  assert.equal((await confirmTwoFactor({ id: userId, email }, totp(enrolment.secret))).ok, true);
}
const grant = (workspaces, expiresAt = null) => ({ workspaces: new Set(workspaces), expiresAt });

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await q('DROP TRIGGER IF EXISTS platform_audit_no_delete');
  await resetTables();
  await q(`CREATE TRIGGER platform_audit_no_delete BEFORE DELETE ON platform_audit_log
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'platform_audit_log is append-only'`);
  config.platformAdminUserIds = [999999];
  app = await buildApp({ logger: false });
  staff = await fixture('p5-operator', 'internal');
  tenantA = await fixture('p5-acme', 'pro');
  tenantB = await fixture('p5-beta', 'pro');
  tenantC = await fixture('p5-cinder', 'pro');
  ownerAId = tenantA.userId; ownerBId = tenantB.userId;
  memberAId = await addMember(tenantA.workspaceId, 'member-a@example.com');
  memberBId = await addMember(tenantB.workspaceId, 'member-b@example.com');
  memberCId = await addMember(tenantC.workspaceId, 'member-c@example.com');
  adminAId = await addMember(tenantA.workspaceId, 'admin-a@example.com', 'admin');
  dualId = await addMember(tenantA.workspaceId, 'dual-a@example.com');
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [dualId, tenantB.workspaceId, 'owner']);
  config.platformAdminUserIds = [staff.userId];
  userAdminId = await addMember(staff.workspaceId, 'user-admin@example.com', 'admin');
  helpDeskId = await addMember(staff.workspaceId, 'help-desk@example.com', 'admin');
  auditorId = await addMember(staff.workspaceId, 'auditor@example.com', 'admin');
  expiredId = await addMember(staff.workspaceId, 'expired-desk@example.com', 'admin');
  config.platformDelegatedGrants = {
    'user-admin': new Map([[userAdminId, grant([tenantA.workspaceId, tenantB.workspaceId])]]),
    'help-desk': new Map([
      [helpDeskId, grant([tenantA.workspaceId])],
      [expiredId, grant([tenantA.workspaceId], new Date(Date.now() - 60000))],
    ]),
    'auditor': new Map([[auditorId, grant([tenantA.workspaceId])]]),
  };
  await enrol(staff.userId, staff.email);
  await enrol(userAdminId, 'user-admin@example.com');
  await enrol(helpDeskId, 'help-desk@example.com');
  await enrol(auditorId, 'auditor@example.com');
  await enrol(expiredId, 'expired-desk@example.com');
  staffBrowser = await sessionBrowser(staff.userId);
  uaBrowser = await sessionBrowser(userAdminId);
  hdBrowser = await sessionBrowser(helpDeskId);
  auBrowser = await sessionBrowser(auditorId);
  exBrowser = await sessionBrowser(expiredId);
});

after(async () => { await app?.close(); await closePool(); });

test('P5.1: env grant parser — userId:workspace-set entries, optional expiry, malformed grants nothing', () => {
  const parsed = parseDelegatedGrants({
    'user-admin': '7:12,15; 9:20@2027-06-01',
    'help-desk': 'bogus; 3:; :12; 4:8',
    'auditor': '',
  });
  assert.deepEqual([...parsed['user-admin'].get(7).workspaces].sort((a, b) => a - b), [12, 15]);
  assert.equal(parsed['user-admin'].get(7).expiresAt, null);
  assert.equal(parsed['user-admin'].get(9).expiresAt.toISOString(), '2027-06-01T23:59:59.999Z');
  assert.deepEqual([...parsed['help-desk'].keys()], [4], 'only the well-formed entry survives');
  assert.equal(parsed['auditor'].size, 0);
});

test('P5.2: guarantee 3 (unit) — no key, seat, support or Login-As identity resolves a delegated grant', async () => {
  const base = { kind: 'session', mfa: true, user: await one('SELECT * FROM users WHERE id = ?', [helpDeskId]), workspace: await one('SELECT * FROM workspaces WHERE id = ?', [staff.workspaceId]) };
  assert.equal(delegatedGrantFor(base)?.role, 'help-desk');
  assert.equal(delegatedGrantFor({ ...base, kind: 'api-key' }), null, 'API key');
  assert.equal(delegatedGrantFor({ ...base, kind: 'seat' }), null, 'seat key');
  assert.equal(delegatedGrantFor({ ...base, support: { workspace_id: tenantA.workspaceId } }), null, 'support visitor');
  assert.equal(delegatedGrantFor({ ...base, impersonator: { user_id: memberAId } }), null, 'Login-As impersonator');
  assert.equal(delegatedGrantFor({ ...base, internal: true }), null, 'internal caller');
  assert.equal(delegatedGrantFor({ ...base, mfa: false }), null, 'no MFA, no grant');
  assert.equal(delegatedGrantFor({ ...base, user: { ...base.user, role: 'member' } }), null, 'no staff standing (internal-workspace admin), no grant');
  const expiredAuth = { ...base, user: await one('SELECT * FROM users WHERE id = ?', [expiredId]) };
  assert.equal(delegatedGrantFor(expiredAuth), null, 'expired grant resolves nothing');
});

test('P5.3: directory is scoped to the assigned workspace set (guarantee 2, read side)', async () => {
  const hd = JSON.parse((await hdBrowser.get('/platform-admin/users?format=json&q=member-')).body);
  assert.deepEqual(hd.users.map((u) => u.email), ['member-a@example.com'], 'help desk sees only its set');
  const ua = JSON.parse((await uaBrowser.get('/platform-admin/users?format=json&q=member-')).body);
  assert.deepEqual(ua.users.map((u) => u.email).sort(), ['member-a@example.com', 'member-b@example.com'], 'user admin sees A+B, never C');
  assert.equal((await auBrowser.get('/platform-admin/users?format=json&q=member-')).statusCode, 403, 'auditor has no user directory');
  assert.equal((await exBrowser.get('/platform-admin/users?format=json&q=member-')).statusCode, 403, 'expired grant reaches nothing');
});

test('P5.4: out-of-set records answer 404-shape; in-set records render (guarantees 1+2)', async () => {
  assert.equal((await hdBrowser.get(`/platform-admin/users/${memberBId}?format=json`)).statusCode, 404, 'out-of-set workspace B');
  assert.equal((await hdBrowser.get(`/platform-admin/users/${memberCId}?format=json`)).statusCode, 404, 'out-of-set workspace C');
  const rec = await hdBrowser.get(`/platform-admin/users/${memberAId}?format=json`);
  assert.equal(rec.statusCode, 200, rec.body);
  assert.equal(JSON.parse(rec.body).user.email, 'member-a@example.com');
});

test('P5.5: tenants list/detail are scoped to the assigned set', async () => {
  const list = JSON.parse((await hdBrowser.get('/platform-admin/tenants?format=json')).body);
  assert.deepEqual(list.tenants.map((t) => t.id), [tenantA.workspaceId], 'help desk sees only workspace A health');
  assert.equal((await hdBrowser.get(`/platform-admin/tenants/${tenantB.workspaceId}?format=json`)).statusCode, 404);
  assert.equal((await hdBrowser.get(`/platform-admin/tenants/${tenantA.workspaceId}?format=json`)).statusCode, 200);
});

test('P5.6: help desk resets + force-changes a non-admin in-set member; audit names the delegated role', async () => {
  const res = await hdBrowser.post(`/platform-admin/users/${memberAId}/reset?format=json`, {
    code: await freshCode(helpDeskId), reason_code: 'cant-sign-in', keep_keys: '1',
  });
  assert.equal(res.statusCode, 200, res.body);
  const { credential } = JSON.parse(res.body);
  assert.ok(credential && credential.length >= 16, 'one-time credential returned once');
  const u = await one('SELECT password_hash, must_change_at FROM users WHERE id = ?', [memberAId]);
  assert.ok(u.must_change_at, 'forced change set by the reset');
  assert.equal(verifyPassword(credential, u.password_hash), true);
  const audit = await one("SELECT detail FROM platform_audit_log WHERE action = 'user.reset' ORDER BY id DESC LIMIT 1");
  assert.equal((typeof audit.detail === 'string' ? JSON.parse(audit.detail) : audit.detail).actor_role, 'help-desk', 'audit records the delegated capacity');
  await q('UPDATE users SET password_hash = ?, must_change_at = NULL, reset_expires_at = NULL WHERE id = ?', [hashPassword(MEMBER_PW), memberAId]);
  const fc = await hdBrowser.post(`/platform-admin/users/${memberAId}/force-change?format=json`, {
    code: await freshCode(helpDeskId), reason_code: 'security-review',
  });
  assert.equal(fc.statusCode, 200, fc.body);
  assert.ok((await one('SELECT must_change_at FROM users WHERE id = ?', [memberAId])).must_change_at);
  await q('UPDATE users SET must_change_at = NULL WHERE id = ?', [memberAId]);
});

test('P5.7: guarantee 2 + R1/§4.4 — delegates are refused owners, admins, cross-workspace owners, and every escalation', async () => {
  const reset = async (browser, id, uid) => browser.post(`/platform-admin/users/${id}/reset?format=json`, {
    code: await freshCode(uid), reason_code: 'cant-sign-in', keep_keys: '1',
  });
  assert.equal((await reset(hdBrowser, ownerAId, helpDeskId)).statusCode, 403, 'tenant owner reset refused');
  assert.equal((await reset(hdBrowser, adminAId, helpDeskId)).statusCode, 403, 'workspace admin reset refused');
  assert.equal((await reset(hdBrowser, dualId, helpDeskId)).statusCode, 403, '§4.4: member here, owner of workspace B — Super-only');
  assert.equal((await reset(uaBrowser, ownerBId, userAdminId)).statusCode, 403, 'owner reset refused for user admin too');
  const sus = await hdBrowser.post(`/platform-admin/users/${memberAId}/suspend?format=json`, {
    code: await freshCode(helpDeskId), reason_code: 'security-review',
  });
  assert.equal(sus.statusCode, 403, 'help desk cannot suspend (capability)');
  const off = await uaBrowser.post(`/platform-admin/users/${memberAId}/offboard?format=json`, {
    code: await freshCode(userAdminId), reason_code: 'other', confirm_email: 'member-a@example.com',
  });
  assert.equal(off.statusCode, 403, 'offboard (delete step) is Super/owner-class, never delegated');
  const l3 = await uaBrowser.post('/platform-admin/sessions?format=json', {
    level: '3', target_workspace_id: String(tenantA.workspaceId), reason_code: 'cant-sign-in',
    reason_note: 'trying to escalate', confirm_workspace_name: 'p5-acme', code: await freshCode(userAdminId),
  });
  assert.equal(l3.statusCode, 403, 'delegates cannot open L3');
  const l2 = await uaBrowser.post('/platform-admin/sessions?format=json', {
    level: '2', target_workspace_id: String(tenantA.workspaceId), reason_code: 'cant-sign-in',
  });
  assert.equal(l2.statusCode, 403, 'delegates cannot open L2');
  const hdL1 = await hdBrowser.post('/platform-admin/sessions?format=json', {
    level: '1', target_workspace_id: String(tenantA.workspaceId), reason_code: 'cant-sign-in',
  });
  assert.equal(hdL1.statusCode, 403, 'help desk opens no sessions at all');
  const kill = await uaBrowser.post('/platform-admin/kill-switch?format=json', { code: await freshCode(userAdminId) });
  assert.equal(kill.statusCode, 403, 'kill switch stays with the Super');
  assert.equal((await uaBrowser.get('/platform-admin/audit/verify')).statusCode, 403, 'chain verify stays with the Super');
  const refusals = await q("SELECT COUNT(*) AS n FROM platform_audit_log WHERE action IN ('user.reset','user.suspend','user.offboard') AND detail LIKE '%refused%'");
  assert.ok(Number(refusals[0].n) >= 4, 'refusals are audited too');
});

test('P5.8: guarantee 5 (delegate form) — the internal workspace and its people are unreachable', async () => {
  config.platformDelegatedGrants['help-desk'].set(helpDeskId, grant([tenantA.workspaceId, staff.workspaceId]));
  try {
    assert.equal((await hdBrowser.get(`/platform-admin/users/${staff.userId}?format=json`)).statusCode, 404, 'platform admin record is 404-shape even with the internal workspace in the set');
    const res = await hdBrowser.post(`/platform-admin/users/${staff.userId}/reset?format=json`, {
      code: await freshCode(helpDeskId), reason_code: 'cant-sign-in', keep_keys: '1',
    });
    assert.equal(res.statusCode, 404, 'platform admin reset is unreachable, never resettable');
  } finally {
    config.platformDelegatedGrants['help-desk'].set(helpDeskId, grant([tenantA.workspaceId]));
  }
});

test('P5.9: guarantee 3 (HTTP) — an API key reaches no console route', async () => {
  const res = await app.inject({ method: 'GET', url: '/platform-admin/users?format=json&q=member-', headers: { authorization: 'Bearer rh_whatever' } });
  assert.ok([401, 403].includes(res.statusCode), `bearer callers are refused (got ${res.statusCode})`);
  assert.doesNotMatch(res.body, /member-a@example\.com/);
});

test('P5.10: user admin lifecycle — suspend, restore, revoke sessions, all in-set', async () => {
  const sus = await uaBrowser.post(`/platform-admin/users/${memberBId}/suspend?format=json`, {
    code: await freshCode(userAdminId), reason_code: 'security-review',
  });
  assert.equal(sus.statusCode, 200, sus.body);
  assert.ok((await one('SELECT deactivated_at FROM users WHERE id = ?', [memberBId])).deactivated_at, 'suspended');
  const rst = await uaBrowser.post(`/platform-admin/users/${memberBId}/restore?format=json`, {
    code: await freshCode(userAdminId), reason_code: 'security-review',
  });
  assert.equal(rst.statusCode, 200, rst.body);
  assert.equal((await one('SELECT deactivated_at FROM users WHERE id = ?', [memberBId])).deactivated_at, null, 'restored');
  const before = Number((await one('SELECT session_version FROM users WHERE id = ?', [memberBId])).session_version || 0);
  const rev = await uaBrowser.post(`/platform-admin/users/${memberBId}/revoke-sessions?format=json`, {
    code: await freshCode(userAdminId), reason_code: 'security-review',
  });
  assert.equal(rev.statusCode, 200, rev.body);
  const afterSv = Number((await one('SELECT session_version FROM users WHERE id = ?', [memberBId])).session_version || 0);
  assert.equal(afterSv, before + 1, 'sessions revoked by sv bump');
  const hdRev = await hdBrowser.post(`/platform-admin/users/${memberAId}/revoke-sessions?format=json`, {
    code: await freshCode(helpDeskId), reason_code: 'security-review',
  });
  assert.equal(hdRev.statusCode, 403, 'help desk cannot revoke sessions');
});

test('P5.11: guarantee 4 — a delegated L1 session is read-only against raw replay too', async () => {
  const start = await uaBrowser.post('/platform-admin/sessions?format=json', {
    level: '1', target_workspace_id: String(tenantA.workspaceId), reason_code: 'cant-sign-in',
  });
  assert.equal(start.statusCode, 200, start.body);
  const { session_id } = JSON.parse(start.body);
  const row = await one('SELECT actor_role, level FROM platform_sessions WHERE id = ?', [session_id]);
  assert.equal(row.actor_role, 'user-admin', 'session records the delegated capacity');
  assert.equal(Number(row.level), 1);
  const write = await uaBrowser.post(`/platform-admin/users/${memberAId}/force-change?format=json`, {
    code: await freshCode(userAdminId), reason_code: 'security-review',
  });
  assert.equal(write.statusCode, 403, 'write refused inside L1');
  assert.match(write.body, /platform_read_only/);
  const end = await uaBrowser.post(`/platform-admin/sessions/${session_id}/end?format=json`, {});
  assert.equal(end.statusCode, 200, 'a delegate can end their own session');
});

test('P5.12: audit reads are scoped — user admin: own actions + set; help desk: own only; auditor: set', async () => {
  // One Super action on out-of-set workspace C, so the log holds a row no delegate may see.
  await staffBrowser.get(`/platform-admin/users/${memberCId}?format=json`);
  const uaAudit = JSON.parse((await uaBrowser.get('/platform-admin/audit?format=json')).body).audit;
  assert.ok(uaAudit.length > 0, 'user admin sees audit rows');
  assert.ok(uaAudit.every((r) => r.target_workspace_id === null || [tenantA.workspaceId, tenantB.workspaceId].includes(Number(r.target_workspace_id)) || Number(r.admin_user_id) === userAdminId),
    'user admin audit never leaks out-of-set workspaces');
  assert.ok(!uaAudit.some((r) => Number(r.target_workspace_id) === tenantC.workspaceId), 'workspace C rows are invisible');
  const hdAudit = JSON.parse((await hdBrowser.get('/platform-admin/audit?format=json')).body).audit;
  assert.ok(hdAudit.length > 0 && hdAudit.every((r) => Number(r.admin_user_id) === helpDeskId), 'help desk sees only its own actions');
  const auAudit = JSON.parse((await auBrowser.get('/platform-admin/audit?format=json')).body).audit;
  assert.ok(auAudit.some((r) => Number(r.target_workspace_id) === tenantA.workspaceId), 'auditor sees its set');
  assert.ok(!auAudit.some((r) => Number(r.target_workspace_id) === tenantB.workspaceId), 'auditor never sees outside its set');
  const verify = await staffBrowser.get('/platform-admin/audit/verify');
  assert.equal(JSON.parse(verify.body).ok, true, 'audit chain still verifies');
});

test('P5.13: Super path is unregressed — directory and L3 reset still work', async () => {
  const dir = await staffBrowser.get('/platform-admin/users?format=json&q=member-');
  assert.equal(dir.statusCode, 200, dir.body);
  assert.ok(JSON.parse(dir.body).users.some((u) => u.email === 'member-c@example.com'), 'operator directory still spans all tenants');
  const l3 = await staffBrowser.post('/platform-admin/sessions?format=json', {
    level: '3', target_workspace_id: String(tenantC.workspaceId), reason_code: 'cant-sign-in',
    reason_note: 'regression check', confirm_workspace_name: 'p5-cinder', code: await freshCode(staff.userId),
  });
  assert.equal(l3.statusCode, 200, l3.body);
  const res = await staffBrowser.post(`/platform-admin/users/${memberCId}/reset?format=json`, {
    code: await freshCode(staff.userId), reason_code: 'cant-sign-in', keep_keys: '1',
  });
  assert.equal(res.statusCode, 200, res.body);
  await q('UPDATE users SET password_hash = ?, must_change_at = NULL, reset_expires_at = NULL WHERE id = ?', [hashPassword(MEMBER_PW), memberCId]);
  const svBefore = Number((await one('SELECT session_version FROM users WHERE id = ?', [memberCId])).session_version);
  const rev = await staffBrowser.post(`/platform-admin/users/${memberCId}/revoke-sessions?format=json`, {
    code: await freshCode(staff.userId), reason_code: 'security-review',
  });
  assert.equal(rev.statusCode, 200, rev.body);
  assert.equal(Number((await one('SELECT session_version FROM users WHERE id = ?', [memberCId])).session_version), svBefore + 1, 'Super revoke-sessions bumps the target session version');
});
