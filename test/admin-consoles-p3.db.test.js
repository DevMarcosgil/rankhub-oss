// Two-console admin layer, Phase 3 — Business Console home (B9, B10, B16, B17).
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_adminconsoles_p3 node --test test/admin-consoles-p3.db.test.js
// Covers: the unified Admin home (people + invites + keys/seats + support
// grants), the invite lifecycle view with honest states, the own-workspace
// audit view, sign-in failure visibility with a named reason per person, and
// negative guarantee 1 at the read layer (another workspace's people, invites
// and events never appear).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword, signSession } = await import('../src/auth.js');
const lc = await import('../src/user-lifecycle.js');

let app, wsA, wsB, ownerAId, adminAId, memberAId, plainAId, stuckAId, ownerBId;
const PW = 'person-password-123';

async function addPerson(workspaceId, email, role = 'member', extra = '') {
  const r = await q(`INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,${extra || 'NOW()'})`,
    [workspaceId, email, hashPassword(PW), email.split('@')[0], role]);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [r.insertId, workspaceId, role]);
  return r.insertId;
}
async function browser(userId) {
  const u = await one('SELECT workspace_id, session_version FROM users WHERE id = ?', [userId]);
  return createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: u.workspace_id, sv: Number(u.session_version || 0), mfa: 1, exp: Date.now() + 3600000 }) });
}

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await q('DROP TRIGGER IF EXISTS platform_audit_no_delete');
  await resetTables();
  await q(`CREATE TRIGGER platform_audit_no_delete BEFORE DELETE ON platform_audit_log
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'platform_audit_log is append-only'`);
  app = await buildApp({ logger: false });
  const a = await createWorkspaceWithOwner({ workspaceName: 'p3-acme', email: 'p3-owner-a@example.com', plan: 'pro', password: PW });
  wsA = a.workspaceId; ownerAId = a.userId;
  const b = await createWorkspaceWithOwner({ workspaceName: 'p3-beta', email: 'p3-owner-b@example.com', plan: 'pro', password: PW });
  wsB = b.workspaceId; ownerBId = b.userId;
  adminAId = await addPerson(wsA, 'p3-admin-a@example.com', 'admin');
  plainAId = await addPerson(wsA, 'p3-plain-a@example.com', 'member');
  memberAId = await addPerson(wsA, 'p3-member-a@example.com', 'member');
  stuckAId = await addPerson(wsA, 'p3-stuck-a@example.com', 'member', 'NULL'); // email never verified
  await lc.suspendUser(memberAId, { actorId: ownerAId });
  // Invites: one live, one expired — the lifecycle view must say which is which.
  await q("INSERT INTO workspace_invitations (workspace_id, email, role, token_hash, invited_by, expires_at) VALUES (?,?, 'member', SHA2('live',256), ?, DATE_ADD(NOW(), INTERVAL 2 DAY))", [wsA, 'p3-invited@example.com', ownerAId]);
  await q("INSERT INTO workspace_invitations (workspace_id, email, role, token_hash, invited_by, expires_at) VALUES (?,?, 'member', SHA2('old',256), ?, DATE_SUB(NOW(), INTERVAL 1 DAY))", [wsA, 'p3-expired@example.com', ownerAId]);
  // A seat-bound key for the member, and sign-in evidence for the stuck user.
  await q("INSERT INTO api_keys (workspace_id, created_by, name, prefix, key_hash, scopes) VALUES (?,?, 'Member agent', 'rh_seat', SHA2('seat',256), ?)",
    [wsA, ownerAId, JSON.stringify(['read', `seat:${memberAId}`])]);
  await lc.recordSignInEvent({ email: 'p3-stuck-a@example.com', userId: stuckAId, workspaceId: wsA, outcome: 'failed', reason: 'bad-credentials' });
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,'security.support.grant',1,'test grant')", [wsA, ownerAId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,'security.support.grant',1,'other workspace')", [wsB, ownerBId]);
});

after(async () => { await app?.close(); await closePool(); });

test('P3.1: Admin home unifies people, invites, keys/seats and attention items', async () => {
  const b = await browser(ownerAId);
  const res = await b.get('/settings/admin?format=json');
  assert.equal(res.statusCode, 200, res.body);
  const home = JSON.parse(res.body);
  const emails = home.people.map((p) => p.email);
  for (const e of ['p3-owner-a@example.com', 'p3-admin-a@example.com', 'p3-member-a@example.com', 'p3-stuck-a@example.com']) {
    assert.ok(emails.includes(e), `people includes ${e}`);
  }
  const member = home.people.find((p) => p.email === 'p3-member-a@example.com');
  assert.equal(member.deactivated, true, 'suspended state shown');
  assert.ok(member.seat_keys >= 1, 'seat-bound key counted on the person');
  const invites = Object.fromEntries(home.invites.map((i) => [i.email, i.state]));
  assert.equal(invites['p3-invited@example.com'], 'pending');
  assert.equal(invites['p3-expired@example.com'], 'expired');
  const attention = home.attention.map((a) => a.email + ':' + a.reason);
  assert.ok(attention.some((a) => a.startsWith('p3-member-a@example.com')), 'suspended person needs attention');
  assert.ok(attention.some((a) => a.startsWith('p3-stuck-a@example.com')), 'unverified person needs attention');
  assert.ok(home.sign_in_events.some((e) => e.email === 'p3-stuck-a@example.com'), 'sign-in evidence on the home');
  assert.ok(home.audit_preview.some((e) => e.action === 'security.support.grant'), 'audit preview on the home');
});

test('P3.2: roles — a member cannot open the Admin home; an admin can', async () => {
  const plain = await browser(plainAId);
  assert.equal((await plain.get('/settings/admin?format=json')).statusCode, 403);
  const admin = await browser(adminAId);
  assert.equal((await admin.get('/settings/admin?format=json')).statusCode, 200);
});

test('P3.3: guarantee 1 (read layer) — workspace B sees none of workspace A', async () => {
  const b = await browser(ownerBId);
  const res = await b.get('/settings/admin?format=json');
  assert.equal(res.statusCode, 200, res.body);
  assert.doesNotMatch(res.body, /p3-(member|stuck|invited|expired)-a?@example\.com/, 'no A people or invites leak');
  assert.doesNotMatch(res.body, /test grant/, 'no A audit rows leak');
  const audit = await b.get('/settings/admin/audit?format=json');
  assert.equal(audit.statusCode, 200, audit.body);
  assert.doesNotMatch(audit.body, /test grant/);
  assert.match(audit.body, /other workspace/);
});

test('P3.4: own audit view lists the workspace security record', async () => {
  const b = await browser(ownerAId);
  const res = await b.get('/settings/admin/audit?format=json');
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body);
  assert.ok(body.events.some((e) => e.action === 'security.support.grant'), 'grant event listed');
  assert.ok(body.events.every((e) => Number(e.workspace_id) === Number(wsA)), 'every row is this workspace');
});

test('P3.5: the HTML home renders in the app shell with the people on it', async () => {
  const b = await browser(ownerAId);
  const res = await b.get('/settings/admin');
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.match(res.body, /Admin home/);
  assert.match(res.body, /p3-member-a@example\.com/);
  assert.match(res.body, /p3-invited@example\.com/);
});
