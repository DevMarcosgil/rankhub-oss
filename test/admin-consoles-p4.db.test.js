// Two-console admin layer, Phase 4 — Business lifecycle actions (B11–B14).
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_adminconsoles_p4 node --test test/admin-consoles-p4.db.test.js
// Covers: the scoped reset with R1 enforced (a workspace admin can NEVER
// reset the owner's password — no exception — and nobody resets themselves
// through the console), the rank rule (act only on strictly lower rank),
// actor-password reconfirmation on every action, suspend/restore, the
// owner-only offboard flow with the R3 20-day restore, and the named seat
// kill switch. Cross-workspace targets 404 (guarantee 1).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword, signSession, verifyPassword } = await import('../src/auth.js');

let app, wsA, ownerAId, adminAId, admin2Id, memberAId, member2Id, ownerBId;
const PW = 'person-password-123';

async function addPerson(workspaceId, email, role = 'member') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [workspaceId, email, hashPassword(PW), email.split('@')[0], role]);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [r.insertId, workspaceId, role]);
  return r.insertId;
}
async function browser(userId) {
  const u = await one('SELECT workspace_id, session_version FROM users WHERE id = ?', [userId]);
  return createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: u.workspace_id, sv: Number(u.session_version || 0), mfa: 1, exp: Date.now() + 3600000 }) });
}
const post = (b, path, body) => b.post(path, body);
const auditCount = async (action, entityId) =>
  Number((await one('SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id = ? AND action = ? AND entity_id = ?', [wsA, action, entityId]))?.n || 0);

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await q('DROP TRIGGER IF EXISTS platform_audit_no_delete');
  await resetTables();
  await q(`CREATE TRIGGER platform_audit_no_delete BEFORE DELETE ON platform_audit_log
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'platform_audit_log is append-only'`);
  app = await buildApp({ logger: false });
  const a = await createWorkspaceWithOwner({ workspaceName: 'p4-acme', email: 'p4-owner-a@example.com', plan: 'pro', password: PW });
  wsA = a.workspaceId; ownerAId = a.userId;
  const b = await createWorkspaceWithOwner({ workspaceName: 'p4-beta', email: 'p4-owner-b@example.com', plan: 'pro', password: PW });
  ownerBId = b.userId;
  adminAId = await addPerson(wsA, 'p4-admin-a@example.com', 'admin');
  admin2Id = await addPerson(wsA, 'p4-admin2-a@example.com', 'admin');
  memberAId = await addPerson(wsA, 'p4-member-a@example.com', 'member');
  member2Id = await addPerson(wsA, 'p4-member2-a@example.com', 'member');
  await q("INSERT INTO api_keys (workspace_id, created_by, name, prefix, key_hash, scopes) VALUES (?,?, 'Member key', 'rh_mk', SHA2('mk',256), '[\"read\"]')", [wsA, memberAId]);
  await q("INSERT INTO api_keys (workspace_id, created_by, name, prefix, key_hash, scopes) VALUES (?,?, 'Member seat', 'rh_ms', SHA2('ms',256), ?)", [wsA, ownerAId, JSON.stringify(['read', `seat:${memberAId}`])]);
});

after(async () => { await app?.close(); await closePool(); });

test('P4.1: R1 — an admin can NEVER reset the owner; nobody resets themselves via the console', async () => {
  const admin = await browser(adminAId);
  const r1 = await post(admin, `/settings/admin/people/${ownerAId}/reset?format=json`, { password: PW, confirm_email: 'p4-owner-a@example.com' });
  assert.equal(r1.statusCode, 403, r1.body);
  assert.match(r1.body, /owner/i);
  const owner = await browser(ownerAId);
  const r2 = await post(owner, `/settings/admin/people/${ownerAId}/reset?format=json`, { password: PW, confirm_email: 'p4-owner-a@example.com' });
  assert.equal(r2.statusCode, 403, 'self-reset through the console is refused');
  const row = await one('SELECT password_hash FROM users WHERE id = ?', [ownerAId]);
  assert.ok(verifyPassword(PW, row.password_hash), 'owner password untouched');
});

test('P4.2: reset happy path — one-time credential, forced change, audit row', async () => {
  const owner = await browser(ownerAId);
  const res = await post(owner, `/settings/admin/people/${memberAId}/reset?format=json`, { password: PW, confirm_email: 'p4-member-a@example.com' });
  assert.equal(res.statusCode, 200, res.body);
  const { credential } = JSON.parse(res.body);
  assert.ok(credential && credential.length >= 16, 'one-time credential returned once');
  const row = await one('SELECT password_hash, must_change_at FROM users WHERE id = ?', [memberAId]);
  assert.ok(verifyPassword(credential, row.password_hash), 'the credential IS the password until changed');
  assert.ok(!verifyPassword(PW, row.password_hash), 'old password is dead');
  assert.ok(row.must_change_at, 'forced change set');
  assert.equal(await auditCount('security.business.reset', memberAId), 1, 'reset is in the workspace audit');
});

test('P4.3: wrong actor password refuses and changes nothing', async () => {
  const owner = await browser(ownerAId);
  const res = await post(owner, `/settings/admin/people/${member2Id}/reset?format=json`, { password: 'not-the-password', confirm_email: 'p4-member2-a@example.com' });
  assert.equal(res.statusCode, 403, res.body);
  const row = await one('SELECT password_hash FROM users WHERE id = ?', [member2Id]);
  assert.ok(verifyPassword(PW, row.password_hash), 'target password untouched');
});

test('P4.4: rank rule — admin resets a member, never another admin', async () => {
  const admin = await browser(adminAId);
  const okRes = await post(admin, `/settings/admin/people/${member2Id}/reset?format=json`, { password: PW, confirm_email: 'p4-member2-a@example.com' });
  assert.equal(okRes.statusCode, 200, okRes.body);
  const noRes = await post(admin, `/settings/admin/people/${admin2Id}/reset?format=json`, { password: PW, confirm_email: 'p4-admin2-a@example.com' });
  assert.equal(noRes.statusCode, 403, 'same-rank reset refused');
});

test('P4.5: guarantee 1 — a person in another workspace is a 404 here', async () => {
  const owner = await browser(ownerAId);
  const res = await post(owner, `/settings/admin/people/${ownerBId}/reset?format=json`, { password: PW, confirm_email: 'p4-owner-b@example.com' });
  assert.equal(res.statusCode, 404, res.body);
  const page = await owner.get(`/settings/admin/people/${ownerBId}?format=json`);
  assert.equal(page.statusCode, 404);
});

test('P4.6: suspend and restore by an admin on a member', async () => {
  const admin = await browser(adminAId);
  const s = await post(admin, `/settings/admin/people/${member2Id}/suspend?format=json`, { password: PW });
  assert.equal(s.statusCode, 200, s.body);
  assert.ok((await one('SELECT deactivated_at FROM users WHERE id = ?', [member2Id])).deactivated_at);
  const r = await post(admin, `/settings/admin/people/${member2Id}/restore?format=json`, { password: PW });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await one('SELECT deactivated_at FROM users WHERE id = ?', [member2Id])).deactivated_at, null);
  assert.equal(await auditCount('security.business.suspend', member2Id), 1);
  assert.equal(await auditCount('security.business.restore', member2Id), 1);
});

test('P4.7: offboard is owner-only, soft-deletes with the 20-day window, restores', async () => {
  const admin = await browser(adminAId);
  const denied = await post(admin, `/settings/admin/people/${memberAId}/offboard?format=json`, { password: PW, confirm_email: 'p4-member-a@example.com' });
  assert.equal(denied.statusCode, 403, 'admins cannot offboard');
  const owner = await browser(ownerAId);
  const res = await post(owner, `/settings/admin/people/${memberAId}/offboard?format=json`, { password: PW, confirm_email: 'p4-member-a@example.com' });
  assert.equal(res.statusCode, 200, res.body);
  const row = await one('SELECT deleted_at, delete_purge_after FROM users WHERE id = ?', [memberAId]);
  assert.ok(row.deleted_at, 'soft-deleted');
  const days = (new Date(row.delete_purge_after) - new Date(row.deleted_at)) / 86400000;
  assert.ok(days > 19 && days <= 20.1, `restore window is 20 days (saw ${days.toFixed(2)})`);
  assert.equal(await auditCount('security.business.offboard', memberAId), 1);
  const back = await post(owner, `/settings/admin/people/${memberAId}/restore-deleted?format=json`, { password: PW });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal((await one('SELECT deleted_at FROM users WHERE id = ?', [memberAId])).deleted_at, null);
});

test('P4.8: seat kill switch — revoke one named key, then all of a person\'s keys', async () => {
  const owner = await browser(ownerAId);
  const page = await owner.get(`/settings/admin/people/${memberAId}?format=json`);
  assert.equal(page.statusCode, 200, page.body);
  const person = JSON.parse(page.body);
  assert.equal(person.keys.length, 2, 'own key + seat-bound key listed');
  const seatKey = person.keys.find((k) => (k.scopes || []).some((s) => String(s).startsWith('seat:')));
  const oneRes = await post(owner, `/settings/admin/people/${memberAId}/revoke-key?format=json`, { password: PW, key_id: seatKey.id });
  assert.equal(oneRes.statusCode, 200, oneRes.body);
  assert.ok((await one('SELECT revoked_at FROM api_keys WHERE id = ?', [seatKey.id])).revoked_at, 'named key revoked');
  const allRes = await post(owner, `/settings/admin/people/${memberAId}/revoke-keys?format=json`, { password: PW });
  assert.equal(allRes.statusCode, 200, allRes.body);
  const left = await q('SELECT id FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL AND (created_by = ? OR scopes LIKE ?)', [wsA, memberAId, `%"seat:${memberAId}"%`]);
  assert.equal(left.length, 0, 'no live keys remain for the person');
  assert.ok((await auditCount('security.business.key_revoke', memberAId)) >= 1, 'revocations audited');
});

test('P4.9: force-change without a reset, by the owner on an admin', async () => {
  const owner = await browser(ownerAId);
  const res = await post(owner, `/settings/admin/people/${admin2Id}/force-change?format=json`, { password: PW });
  assert.equal(res.statusCode, 200, res.body);
  const row = await one('SELECT must_change_at, password_hash FROM users WHERE id = ?', [admin2Id]);
  assert.ok(row.must_change_at, 'forced change set');
  assert.ok(verifyPassword(PW, row.password_hash), 'password itself unchanged');
});
