// Platform IT Dashboard (migration 898) — V1-V4 gate tests.
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://.../rankhub_test_itdash node --test test/platform-admin.db.test.js
// NOTE: resetTables() is called once, before any audit rows exist — the audit log's
// append-only DELETE trigger (by design) refuses later mass deletes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.PLATFORM_ADMIN = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { startTwoFactor, confirmTwoFactor, totp } = await import('../src/accounts.js');

let app, staff, tenant, secret;
const login = (t) => createBrowser(app, {
  cookie: 'rh_session=' + signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, mfa: 1, exp: Date.now() + 3600000 }),
});
// A re-challenge consumes its TOTP step, and verifyTotp only accepts ±1 step — so each
// fixture re-challenge first clears the used-step marker, then uses the current code.
const freshCode = async () => {
  await q('UPDATE users SET totp_last_step = NULL WHERE id = ?', [staff.userId]);
  return totp(secret);
};

async function fixture(name, plan) {
  const email = name + '@example.com';
  const t = await createWorkspaceWithOwner({ workspaceName: name, email, plan, password: 'only-a-test-12345' });
  await q('UPDATE users SET name=?, email_verified_at=NOW() WHERE id=?', [name + ' Owner', t.userId]);
  return { ...t, email };
}

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  // The audit log's append-only DELETE trigger (by design) refuses the mass delete in
  // resetTables once rows exist — drop it for the reset, then restore it verbatim so
  // the suite stays re-runnable on the same test database.
  await q('DROP TRIGGER IF EXISTS platform_audit_no_delete');
  await resetTables();
  await q(`CREATE TRIGGER platform_audit_no_delete BEFORE DELETE ON platform_audit_log
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'platform_audit_log is append-only'`);
  config.platformAdminUserIds = [999999];
  app = await buildApp({ logger: false });
  staff = await fixture('operator', 'internal');
  tenant = await fixture('acme-shop', 'pro');
  config.platformAdminUserIds = [staff.userId];
  // Enrol the operator in TOTP so L3 / kill-switch MFA re-challenges can pass.
  const enrol = await startTwoFactor({ id: staff.userId, email: staff.email });
  secret = enrol.secret;
  assert.equal((await confirmTwoFactor({ id: staff.userId, email: staff.email }, totp(secret))).ok, true);
  const [sv] = await q('SELECT session_version FROM users WHERE id = ?', [staff.userId]);
  staff.browser = createBrowser(app, {
    cookie: 'rh_session=' + signSession({ uid: staff.userId, wid: staff.workspaceId, sv: Number(sv.session_version), mfa: 1, exp: Date.now() + 3600000 }),
  });
  tenant.browser = login(tenant);
});
after(async () => { await app?.close(); await closePool(); });

test('V1: only the configured internal operator reaches the dashboard; tenant list leaks no emails', async () => {
  assert.equal((await tenant.browser.get('/platform-admin?format=json')).statusCode, 403);
  assert.equal((await tenant.browser.get('/platform-admin/tenants?format=json')).statusCode, 403);
  const home = await staff.browser.get('/platform-admin?format=json');
  assert.equal(home.statusCode, 200, home.body);
  const list = await staff.browser.get('/platform-admin/tenants?format=json');
  assert.equal(list.statusCode, 200, list.body);
  assert.match(list.body, /acme-shop/);
  assert.doesNotMatch(list.body, /acme-shop@example\.com/);
});

test('V2: L1 session is read-only at the server, banner shows, blocks are audited, chain verifies', async () => {
  const start = await staff.browser.post('/platform-admin/sessions?format=json', {
    level: '1', target_workspace_id: String(tenant.workspaceId), reason_code: 'cant-sign-in',
  });
  assert.equal(start.statusCode, 200, start.body);
  const sid = JSON.parse(start.body).session_id;
  // The banner is server-rendered into HTML pages while the session is live.
  const page = await staff.browser.get('/platform-admin');
  assert.match(page.body, /PLATFORM SESSION/);
  // A raw write replay (starting another session is a POST write) is refused by middleware.
  const blocked = await staff.browser.post('/platform-admin/sessions?format=json', {
    level: '1', target_workspace_id: String(tenant.workspaceId), reason_code: 'other', reason_note: 'replay',
  });
  assert.equal(blocked.statusCode, 403, blocked.body);
  assert.match(blocked.body, /platform_read_only/);
  const rows = await q("SELECT action FROM platform_audit_log WHERE session_id = ? ORDER BY id", [sid]);
  assert.ok(rows.some((r) => r.action === 'session.start'), 'session.start audited');
  assert.ok(rows.some((r) => r.action === 'write.blocked_read_only'), 'blocked write audited');
  const verify = await staff.browser.get('/platform-admin/audit/verify');
  assert.equal(JSON.parse(verify.body).ok, true);
  // Exit is exempt from the guard and ends the session.
  const end = await staff.browser.post(`/platform-admin/sessions/${sid}/end?format=json`, {});
  assert.equal(end.statusCode, 200, end.body);
  const row = await one('SELECT ended_reason FROM platform_sessions WHERE id = ?', [sid]);
  assert.equal(row.ended_reason, 'exit');
});

test('V3a: audit log refuses UPDATE and DELETE at the database layer', async () => {
  await assert.rejects(() => q("UPDATE platform_audit_log SET action = 'tampered' WHERE id > 0"));
  await assert.rejects(() => q('DELETE FROM platform_audit_log WHERE id > 0'));
  const verify = await staff.browser.get('/platform-admin/audit/verify');
  assert.equal(JSON.parse(verify.body).ok, true);
});

test('V4: a forged platform cookie (flipped level) kills the real session', async () => {
  const start = await staff.browser.post('/platform-admin/sessions?format=json', {
    level: '1', target_workspace_id: String(tenant.workspaceId), reason_code: 'setup-help',
  });
  const sid = JSON.parse(start.body).session_id;
  const forged = signSession({
    plat: 1, psid: sid, aid: staff.userId, twid: tenant.workspaceId, lvl: 3, epoch: 1,
    exp: Date.now() + 3600000,
  });
  const attacker = createBrowser(app, { cookie: staff.browser.cookie() + '; rh_platform=' + forged });
  await attacker.get('/platform-admin?format=json');
  const row = await one('SELECT ended_at FROM platform_sessions WHERE id = ?', [sid]);
  assert.ok(row.ended_at, 'mismatched cookie payload ended the session');
});

test('V3b: L3 break-glass needs fresh MFA + typed workspace name, then tier-3 confirm works', async () => {
  const noMfa = await staff.browser.post('/platform-admin/sessions?format=json', {
    level: '3', target_workspace_id: String(tenant.workspaceId), reason_code: 'data-fix-guided',
    reason_note: 'fix a stuck record', confirm_workspace_name: 'acme-shop',
  });
  assert.equal(noMfa.statusCode, 403, noMfa.body);
  const wrongName = await staff.browser.post('/platform-admin/sessions?format=json', {
    level: '3', target_workspace_id: String(tenant.workspaceId), reason_code: 'data-fix-guided',
    reason_note: 'fix a stuck record', confirm_workspace_name: 'nope', code: await freshCode(),
  });
  assert.equal(wrongName.statusCode, 400, wrongName.body);
  const start = await staff.browser.post('/platform-admin/sessions?format=json', {
    level: '3', target_workspace_id: String(tenant.workspaceId), reason_code: 'data-fix-guided',
    reason_note: 'fix a stuck record', confirm_workspace_name: 'acme-shop', code: await freshCode(),
  });
  assert.equal(start.statusCode, 200, start.body);
  const sid = JSON.parse(start.body).session_id;
  const row = await one('SELECT level, mfa_rechallenged_at FROM platform_sessions WHERE id = ?', [sid]);
  assert.equal(Number(row.level), 3);
  assert.ok(row.mfa_rechallenged_at, 'MFA re-challenge stamped');
  const confirm = await staff.browser.post(`/platform-admin/sessions/${sid}/tier3-confirm?format=json`, { kind: 'delete', note: 'test' });
  assert.equal(confirm.statusCode, 200, confirm.body);
  const end = await staff.browser.post(`/platform-admin/sessions/${sid}/end?format=json`, {});
  assert.equal(end.statusCode, 200, end.body);
});

test('V3c: kill switch (MFA-gated) ends live platform sessions, tenant sessions untouched', async () => {
  const start = await staff.browser.post('/platform-admin/sessions?format=json', {
    level: '1', target_workspace_id: String(tenant.workspaceId), reason_code: 'security-review',
  });
  const sid = JSON.parse(start.body).session_id;
  const kill = await staff.browser.post('/platform-admin/kill-switch?format=json', { code: await freshCode() });
  assert.equal(kill.statusCode, 200, kill.body);
  await staff.browser.get('/platform-admin?format=json');
  const row = await one('SELECT ended_reason FROM platform_sessions WHERE id = ?', [sid]);
  assert.equal(row.ended_reason, 'kill-switch');
  // The tenant's own session still works.
  assert.notEqual((await tenant.browser.get('/overview')).statusCode, 403);
});
