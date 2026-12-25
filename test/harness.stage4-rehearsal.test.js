// Harness Stage 4 — Seats, roles, and the dress rehearsal (ladder V110/V124/V140/V292).
// (1) The role-stamp path: a seat-bound key whose seat profile names a default
// role gets that role stamped on its work-log entries by dispatch itself —
// the credential's own role:<slug> scope still wins, and no stamp is invented
// when neither names a role ("no role" stays honest). HARNESS_ORG is
// deliberately OFF in this file: seat stamping rides HARNESS_SEATS.
// (2) Tenant rehearsal mechanics: an owner can spin up a real, marked
// rehearsal workspace (a fresh tenant exactly as a customer gets it), read a
// readiness checklist built from its real state, and tear it down (keys
// revoked, record kept) — creator-only, and a non-rehearsal workspace can
// never be torn down through this path.
// Test tenants only — project 22 discipline: nothing here touches a real
// customer workspace.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_stage4
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_TAB = '1';
process.env.HARNESS_SEATS = '1';
delete process.env.HARNESS_ORG;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage4';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const S = await import('../src/harness/seats.js');
const W = await import('../src/harness/worklog.js');
const RH = await import('../src/harness/rehearsal.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { parseScopes } = await import('../src/security.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `s4-${seq}@example.com`, password: 'longenough123', workspaceName: `S4 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `s4-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
async function member(t, role = 'member') {
  seq += 1;
  const email = `s4-seat-${seq}@example.com`;
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [t.workspaceId, email, hashPassword('longenough123'), `Seat ${seq}`, role]);
  const userId = Number(u.insertId);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [userId, t.workspaceId, role]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { userId, user };
}
async function keyAuth(t, scopes, creator) {
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: creator?.userId ?? t.userId, name: 's4 test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const user = creator ? creator.user : t.user;
  return { auth: { user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row }, keyId: k.id, row };
}
const ownerActor = (t) => ({ user_id: t.userId, role: 'owner', kind: 'session' });

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- (1) the role-stamp path ----------------

test('role stamp: a seat-bound key inherits its seat profile\'s default role on dispatch entries', async () => {
  const t = await tenant();
  const m = await member(t);
  await S.saveSeatProfile(t.workspaceId, m.userId, { default_role_id: 'estimator', default_project_id: t.projectId }, ownerActor(t));
  const bound = await keyAuth(t, ['read', 'run', 'write', `seat:${m.userId}`], m);
  const res = await runTool({ auth: bound.auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId } });
  assert.equal(res.status, 200);
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 10 });
  const entry = entries.find((e) => e.tool === 'crm/contacts');
  assert.ok(entry, 'the dispatch wrote a work-log entry');
  assert.equal(entry.role_id, 'estimator', 'the seat\'s default role is stamped (V110)');
  assert.equal(entry.actor?.role_id, 'estimator');
  assert.equal(entry.actor?.seat_user_id, m.userId);
  const roll = await W.roleRollup(t.workspaceId, new Date(Date.now() - 3600e3).toISOString());
  assert.ok(roll.some((r) => r.role_id === 'estimator' && r.entries >= 1), 'the role rollup now sees the role — role features unfreeze on real stamps');
});

test('role stamp: the credential\'s own role scope wins over the seat default; no role anywhere stays "no role"', async () => {
  const t = await tenant();
  const m = await member(t);
  await S.saveSeatProfile(t.workspaceId, m.userId, { default_role_id: 'estimator' }, ownerActor(t));
  const chief = await keyAuth(t, ['read', 'run', 'write', `seat:${m.userId}`, 'role:chief'], m);
  assert.equal((await runTool({ auth: chief.auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId } })).status, 200);
  const entries1 = await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 10 });
  assert.equal(entries1.find((e) => e.tool === 'crm/contacts').role_id, 'chief', 'credential role wins');

  const t2 = await tenant();
  const m2 = await member(t2);
  await S.saveSeatProfile(t2.workspaceId, m2.userId, { note: 'no default role here' }, ownerActor(t2));
  const plain = await keyAuth(t2, ['read', 'run', 'write', `seat:${m2.userId}`], m2);
  assert.equal((await runTool({ auth: plain.auth, toolkit: 'crm', slug: 'contacts', args: { project: t2.projectId } })).status, 200);
  const entries2 = await W.listEntries(t2.workspaceId, { projectId: t2.projectId, limit: 10 });
  assert.equal(entries2.find((e) => e.tool === 'crm/contacts').role_id, null, 'no role named anywhere → no stamp invented');
});

// ---------------- (2) rehearsal mechanics ----------------

test('rehearsal: an owner creates a marked rehearsal tenant, reads its real checklist, and tears it down', async () => {
  const t = await tenant();
  const created = await RH.createRehearsalWorkspace({ actor: { user_id: t.userId, workspace_id: t.workspaceId }, name: 'Dress Rehearsal Roofing' });
  assert.ok(created.workspace_id > 0 && created.workspace_id !== t.workspaceId, 'a NEW tenant workspace exists');
  assert.match(created.owner_email, /^rehearsal\+/);
  assert.ok(created.project_id > 0, 'the rehearsal tenant starts with a project, like a customer signup');

  const status = await RH.rehearsalStatus(created.workspace_id, { actor: { user_id: t.userId, workspace_id: t.workspaceId } });
  assert.equal(status.is_rehearsal, true);
  assert.equal(status.closed, false);
  assert.equal(status.checklist.projects, 1);
  assert.ok(status.checklist.constitution, 'the checklist reads the tenant\'s real constitution state');
  assert.equal(status.checklist.seats, 1, 'the rehearsal owner is its one seat');
  assert.equal(status.checklist.keys_bound, 0);

  // a key minted inside the rehearsal tenant is revoked by teardown
  const rk = await K.createKey({ workspaceId: created.workspace_id, userId: created.owner_user_id, name: 'rehearsal key', scopes: ['read'] });
  const closed = await RH.teardownRehearsal(created.workspace_id, { actor: { user_id: t.userId, workspace_id: t.workspaceId } });
  assert.equal(closed.closed, true);
  const keyRow = await one('SELECT revoked_at FROM api_keys WHERE id=?', [rk.id]);
  assert.ok(keyRow.revoked_at, 'teardown revokes the rehearsal tenant\'s keys');
  const after = await RH.rehearsalStatus(created.workspace_id, { actor: { user_id: t.userId, workspace_id: t.workspaceId } });
  assert.equal(after.closed, true);
  await assert.rejects(() => RH.teardownRehearsal(created.workspace_id, { actor: { user_id: t.userId, workspace_id: t.workspaceId } }), /already closed/i);
});

test('rehearsal: guards — a non-rehearsal workspace cannot be torn down, and a stranger cannot read or close another owner\'s rehearsal', async () => {
  const t = await tenant();
  const stranger = await tenant();
  await assert.rejects(
    () => RH.teardownRehearsal(t.workspaceId, { actor: { user_id: t.userId, workspace_id: t.workspaceId } }),
    /not a rehearsal/i, 'the caller\'s own real workspace is not a rehearsal and cannot be torn down here');
  const created = await RH.createRehearsalWorkspace({ actor: { user_id: t.userId, workspace_id: t.workspaceId }, name: 'Guarded Rehearsal' });
  await assert.rejects(
    () => RH.rehearsalStatus(created.workspace_id, { actor: { user_id: stranger.userId, workspace_id: stranger.workspaceId } }),
    /not found/i, 'tenant isolation: another owner cannot even read the rehearsal');
  await assert.rejects(
    () => RH.teardownRehearsal(created.workspace_id, { actor: { user_id: stranger.userId, workspace_id: stranger.workspaceId } }),
    /not found/i);
  await assert.rejects(
    () => RH.createRehearsalWorkspace({ actor: { user_id: 999999, workspace_id: t.workspaceId }, name: 'Nobody' }),
    /owner/i, 'creation requires a real owner of the home workspace');
});
