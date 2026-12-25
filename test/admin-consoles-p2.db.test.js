// Two-console admin layer, Phase 2 — platform user layer (P14–P19, P22).
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_adminconsoles_p2 node --test test/admin-consoles-p2.db.test.js
// Covers: cross-tenant user directory + per-user record, platform password
// reset inside L3 + Tier-3 rails (step-up, typed confirm for owners, one-time
// credential, audit-first), force-change, suspend/restore, the rate limit and
// its failure-queue surfacing, and negative guarantees 3 (no key/seat/support
// path into console routes), 4 (L1 cannot write) and 5 (no console reset of a
// platform admin or the env-synced owner account).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.PLATFORM_ADMIN = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword, verifyPassword } = await import('../src/auth.js');
const { startTwoFactor, confirmTwoFactor, totp } = await import('../src/accounts.js');
const pusers = await import('../src/platform-admin/users.js');

let app, staff, tenantA, tenantB, ownerAId, memberAId, memberBId, admin2Id, secret;
const MEMBER_PW = 'member-password-123';
const freshCode = async () => { await q('UPDATE users SET totp_last_step = NULL WHERE id = ?', [staff.userId]); return totp(secret); };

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
let staffBrowser, ownerABrowser;
async function sessionBrowser(userId) {
  const { signSession } = await import('../src/auth.js');
  const u = await one('SELECT workspace_id, session_version FROM users WHERE id = ?', [userId]);
  return createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: u.workspace_id, sv: Number(u.session_version || 0), mfa: 1, exp: Date.now() + 3600000 }) });
}
async function startL3(workspaceId, workspaceName) {
  const res = await staffBrowser.post('/platform-admin/sessions?format=json', {
    level: '3', target_workspace_id: String(workspaceId), reason_code: 'cant-sign-in',
    reason_note: 'user locked out', confirm_workspace_name: workspaceName, code: await freshCode(),
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body).session_id;
}

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await q('DROP TRIGGER IF EXISTS platform_audit_no_delete');
  await resetTables();
  await q(`CREATE TRIGGER platform_audit_no_delete BEFORE DELETE ON platform_audit_log
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'platform_audit_log is append-only'`);
  config.platformAdminUserIds = [999999];
  app = await buildApp({ logger: false });
  staff = await fixture('p2-operator', 'internal');
  tenantA = await fixture('p2-acme', 'pro');
  tenantB = await fixture('p2-beta', 'pro');
  ownerAId = tenantA.userId;
  memberAId = await addMember(tenantA.workspaceId, 'member-a@example.com');
  memberBId = await addMember(tenantB.workspaceId, 'member-b@example.com');
  admin2Id = await addMember(staff.workspaceId, 'second-admin@example.com', 'admin');
  await q('UPDATE users SET workspace_id = ? WHERE id = ?', [staff.workspaceId, admin2Id]);
  config.platformAdminUserIds = [staff.userId, admin2Id];
  const enrol = await startTwoFactor({ id: staff.userId, email: staff.email });
  secret = enrol.secret;
  assert.equal((await confirmTwoFactor({ id: staff.userId, email: staff.email }, totp(secret))).ok, true);
  staffBrowser = await sessionBrowser(staff.userId);
  ownerABrowser = await sessionBrowser(ownerAId);
  // A live key for member A, so the record's keys/seats section has content.
  await q("INSERT INTO api_keys (workspace_id, created_by, name, prefix, key_hash, scopes) VALUES (?,?, 'Member A key', 'rh_test', SHA2('test-key', 256), '[\"read\"]')", [tenantA.workspaceId, memberAId]);
});

after(async () => { await app?.close(); await closePool(); });

test('P2.1: cross-tenant user directory — operator only, identity + state, no business content', async () => {
  const res = await staffBrowser.get('/platform-admin/users?format=json&q=member-');
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body);
  const emails = body.users.map((u) => u.email);
  assert.ok(emails.includes('member-a@example.com') && emails.includes('member-b@example.com'), 'both tenants found in one search');
  const a = body.users.find((u) => u.email === 'member-a@example.com');
  assert.equal(a.workspace_name, 'p2-acme');
  assert.equal(a.role, 'member');
  assert.ok('last_login_at' in a && 'deactivated' in a, 'sign-in state present');
  assert.equal((await ownerABrowser.get('/platform-admin/users?format=json&q=member-')).statusCode, 403, 'a tenant owner cannot open the platform directory');
});

test('P2.2: per-user record carries keys/seats and sign-in evidence', async () => {
  const res = await staffBrowser.get(`/platform-admin/users/${memberAId}?format=json`);
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.user.email, 'member-a@example.com');
  assert.equal(body.workspace.name, 'p2-acme');
  assert.ok(body.keys.some((k) => k.name === 'Member A key'), 'created keys listed');
  assert.ok(Array.isArray(body.sign_in_events), 'sign-in events listed');
});

test('P2.3: reset refuses without a live L3 session, and inside L1 (guarantee 4)', async () => {
  const noSession = await staffBrowser.post(`/platform-admin/users/${memberAId}/reset?format=json`, {
    code: await freshCode(), reason_code: 'cant-sign-in', confirm_email: 'member-a@example.com', keep_keys: '1',
  });
  assert.equal(noSession.statusCode, 403, noSession.body);
  const l1 = await staffBrowser.post('/platform-admin/sessions?format=json', {
    level: '1', target_workspace_id: String(tenantA.workspaceId), reason_code: 'cant-sign-in',
  });
  assert.equal(l1.statusCode, 200, l1.body);
  const inL1 = await staffBrowser.post(`/platform-admin/users/${memberAId}/reset?format=json`, {
    code: await freshCode(), reason_code: 'cant-sign-in', confirm_email: 'member-a@example.com', keep_keys: '1',
  });
  assert.equal(inL1.statusCode, 403, 'L1 write refused by middleware');
  assert.match(inL1.body, /platform_read_only/);
  const sid = JSON.parse(l1.body).session_id;
  await staffBrowser.post(`/platform-admin/sessions/${sid}/end?format=json`, {});
});

test('P2.4: reset inside L3 + Tier-3 — one-time credential, forced change, audit-first, chain verifies', async () => {
  await startL3(tenantA.workspaceId, 'p2-acme');
  const res = await staffBrowser.post(`/platform-admin/users/${memberAId}/reset?format=json`, {
    code: await freshCode(), reason_code: 'cant-sign-in', confirm_email: 'member-a@example.com', keep_keys: '1',
  });
  assert.equal(res.statusCode, 200, res.body);
  const { credential, expires_at } = JSON.parse(res.body);
  assert.ok(credential && credential.length >= 16, 'one-time credential returned once');
  assert.ok(new Date(expires_at).getTime() > Date.now(), 'credential alive');
  const u = await one('SELECT password_hash, must_change_at FROM users WHERE id = ?', [memberAId]);
  assert.ok(u.must_change_at, 'forced change set');
  assert.equal(verifyPassword(credential, u.password_hash), true);
  assert.equal(verifyPassword(MEMBER_PW, u.password_hash), false, 'old password replaced');
  const audits = await q("SELECT action, detail FROM platform_audit_log WHERE action IN ('tier3.confirm','user.reset') ORDER BY id DESC LIMIT 2");
  assert.ok(audits.some((a) => a.action === 'tier3.confirm'), 'Tier-3 reconfirm recorded');
  assert.ok(audits.some((a) => a.action === 'user.reset'), 'reset recorded');
  assert.ok(!JSON.stringify(audits).includes(credential), 'credential never written to audit');
  const notice = await one("SELECT id FROM crm_activity WHERE workspace_id = ? AND action = 'security.platform.reset' AND entity_id = ?", [tenantA.workspaceId, memberAId]);
  assert.ok(notice, 'tenant sees the reset in their own activity (D2)');
  const verify = await staffBrowser.get('/platform-admin/audit/verify');
  assert.equal(JSON.parse(verify.body).ok, true, 'audit chain still verifies');
  // The credential signs in (and lands on the wall, proven in P1).
  const b = createBrowser(app);
  const login = await b.post('/login', { email: 'member-a@example.com', password: credential });
  assert.ok([200, 302, 303].includes(login.statusCode), `credential signs in: ${login.statusCode}`);
  await q('UPDATE users SET password_hash = ?, must_change_at = NULL, reset_expires_at = NULL WHERE id = ?', [hashPassword(MEMBER_PW), memberAId]);
});

test('P2.5: guarantee 5 — no console reset of a platform admin, the operator themself, or the env-synced owner', async () => {
  await startL3(tenantA.workspaceId, 'p2-acme');
  const asAdmin = await staffBrowser.post(`/platform-admin/users/${admin2Id}/reset?format=json`, {
    code: await freshCode(), reason_code: 'cant-sign-in', confirm_email: 'second-admin@example.com', keep_keys: '1',
  });
  assert.equal(asAdmin.statusCode, 404, 'a platform admin in another workspace is not reachable from this session (session target mismatch comes first)');
  // Env-synced: point OWNER_EMAIL at tenant A's owner and try to reset them.
  const saved = config.owner?.email;
  config.owner = { ...(config.owner || {}), email: 'p2-acme@example.com' };
  try {
    const envSync = await staffBrowser.post(`/platform-admin/users/${ownerAId}/reset?format=json`, {
      code: await freshCode(), reason_code: 'cant-sign-in', confirm_email: 'p2-acme@example.com', keep_keys: '1',
    });
    assert.equal(envSync.statusCode, 403, envSync.body);
    assert.match(envSync.body, /environment/i, 'refusal names the env-sync reason');
  } finally { config.owner = { ...(config.owner || {}), email: saved }; }
  // Self reset is refused: the operator uses their own account page.
  const self = await staffBrowser.post(`/platform-admin/users/${staff.userId}/reset?format=json`, {
    code: await freshCode(), reason_code: 'cant-sign-in', confirm_email: staff.email, keep_keys: '1',
  });
  assert.ok([400, 403, 404].includes(self.statusCode), `self reset refused: ${self.statusCode}`);
});

test('P2.6: force-change and suspend/restore inside L3', async () => {
  await startL3(tenantA.workspaceId, 'p2-acme');
  const fc = await staffBrowser.post(`/platform-admin/users/${memberAId}/force-change?format=json`, {
    code: await freshCode(), reason_code: 'security-review',
  });
  assert.equal(fc.statusCode, 200, fc.body);
  let u = await one('SELECT must_change_at, password_hash, deactivated_at FROM users WHERE id = ?', [memberAId]);
  assert.ok(u.must_change_at, 'force-change set');
  assert.equal(verifyPassword(MEMBER_PW, u.password_hash), true, 'password untouched by force-change');
  await q('UPDATE users SET must_change_at = NULL WHERE id = ?', [memberAId]);
  const sus = await staffBrowser.post(`/platform-admin/users/${memberAId}/suspend?format=json`, {
    code: await freshCode(), reason_code: 'security-review',
  });
  assert.equal(sus.statusCode, 200, sus.body);
  u = await one('SELECT deactivated_at FROM users WHERE id = ?', [memberAId]);
  assert.ok(u.deactivated_at, 'suspended');
  const rst = await staffBrowser.post(`/platform-admin/users/${memberAId}/restore?format=json`, {
    code: await freshCode(), reason_code: 'security-review',
  });
  assert.equal(rst.statusCode, 200, rst.body);
  u = await one('SELECT deactivated_at FROM users WHERE id = ?', [memberAId]);
  assert.equal(u.deactivated_at, null, 'restored');
});

test('P2.7: reset bursts rate-limit and surface in the failure queue (P22)', async () => {
  const auth = { kind: 'session', mfa: true, user: await one('SELECT * FROM users WHERE id = ?', [staff.userId]), workspace: await one('SELECT * FROM workspaces WHERE id = ?', [staff.workspaceId]) };
  const session = { id: null, level: 3, target_workspace_id: tenantB.workspaceId, ended_at: null };
  let limited = null;
  for (let i = 0; i < 12 && !limited; i++) {
    try {
      await pusers.platformResetUser(auth, session, { userId: memberBId, reasonCode: 'cant-sign-in', keepKeys: true, mfaOk: true, confirmEmail: 'member-b@example.com' });
    } catch (e) { if (e.statusCode === 429) limited = e; else throw e; }
  }
  assert.ok(limited, 'the burst is refused with 429');
  const home = await staffBrowser.get('/platform-admin?format=json');
  const queue = JSON.parse(home.body).queue;
  assert.ok(queue.user_lifecycle, 'failure queue carries the lifecycle section');
  const burstTotal = (queue.user_lifecycle.reset_activity || []).reduce((sum, r) => sum + Number(r.n), 0);
  assert.ok(burstTotal >= 10, `burst visible in the failure queue (saw ${burstTotal})`);
  await q('UPDATE users SET password_hash = ?, must_change_at = NULL, reset_expires_at = NULL WHERE id = ?', [hashPassword(MEMBER_PW), memberBId]);
});

test('P2.8: guarantee 3 — an API key cannot reach the console routes', async () => {
  const res = await app.inject({ method: 'GET', url: '/platform-admin/users?format=json&q=member-', headers: { authorization: 'Bearer rh_whatever' } });
  assert.ok([401, 403].includes(res.statusCode), `bearer callers are refused before the console (got ${res.statusCode})`);
  assert.doesNotMatch(res.body, /member-a@example\.com/, 'no directory data leaks');
});
