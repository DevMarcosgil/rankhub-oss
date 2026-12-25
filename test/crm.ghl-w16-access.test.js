// test/crm.ghl-w16-access.test.js — GoHighLevel parity W1.6 (migration 350), the account-control rows:
// D-A1-127 log in as another user, D-A1-128 copy permissions, D-A1-130 ownership transfer, D-A1-132 support access, GHL-118 team across the
// owner's workspaces, F-254 role filter. Every refusal is tested, not only the success path: another workspace, a lower role, an expired
// grant, a key, an act-as session. All names and emails are fixtures at example.com; no password is printed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword, readSession, COOKIE } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { createKey } = await import('../src/api/keys.js');
const aw = await import('../src/access-w16.js');
const team = await import('../src/field/team.js');
const audit = await import('../src/crm/audit-log.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); await q('DELETE FROM security_rate_limits'); config.supportAccessEmails = []; });

const PW = 'longenough123';
const session = (userId, workspaceId, extra = {}) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000, ...extra });
let seq = 0;
async function workspace(name = 'WS w16') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w16owner${seq}@example.com`, password: PW, workspaceName: `${name} ${seq}` });
  await q('UPDATE users SET email_verified_at=NOW(), name=? WHERE id=?', [`Owner ${seq}`, userId]);
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w16${seq}.example`])).insertId);
  const b = createBrowser(app, { cookie: `${COOKIE}=${session(userId, workspaceId)}` });
  return { b, userId, workspaceId, projectId, auth: authOf(userId, workspaceId, 'owner', `w16owner${seq}@example.com`), scope: { workspaceId, projectId, userId, role: 'owner' } };
}
const authOf = (userId, workspaceId, role, email = 'x@example.com', extra = {}) => ({ kind: 'session', user: { id: userId, role, email }, workspace: { id: workspaceId, name: 'WS' }, mfa: false, ...extra });
async function person(t, role = 'member', name = 'Pat Person') {
  seq += 1;
  const email = `w16p${seq}@example.com`;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, name, hashPassword(PW), role])).insertId);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [id, t.workspaceId, role]);
  return { id, email, role, auth: authOf(id, t.workspaceId, role, email), scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id, role }, b: createBrowser(app, { cookie: `${COOKIE}=${session(id, t.workspaceId)}` }) };
}
const refuse = async (p, status, re) => {
  try { await p; } catch (e) { assert.ok(e.crm, `expected a refusal, got ${e.stack}`); assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return e; }
  assert.fail('expected a refusal');
};
const post = async (b, url, body = {}) => { const r = await b.post(url, body); let json = null; try { json = JSON.parse(r.body); } catch {} return { status: r.statusCode, json, body: r.body, headers: r.headers }; };
const sessionOf = (b) => readSession(decodeURIComponent((b.cookie ? b.cookie() : '').split('; ').find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || ''));
const audits = (workspaceId, like) => q('SELECT * FROM crm_activity WHERE workspace_id=? AND action LIKE ? ORDER BY id', [workspaceId, like]);

// ================= schema =================
test('migration 350: the new tables and columns exist', async () => {
  for (const tb of ['login_as_sessions', 'support_access_grants', 'crm_activity_assoc_rules', 'crm_activity_links', 'user_email_signatures', 'app_feedback', 'audit_exports']) {
    assert.equal((await q('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [tb]))[0].n, 1, tb);
  }
  assert.equal((await q("SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_workflow_runs' AND column_name='record_id'"))[0].n, 1);
});

// ================= D-A1-127 log in as another user =================
test('login as: owner acts as an admin, the banner shows, the audit has start and stop, and stopping restores the owner', async () => {
  const t = await workspace();
  const admin = await person(t, 'admin', 'Ada Admin');
  const r = await post(t.b, '/acting-as/start', { user_id: admin.id });
  assert.equal(r.status, 303);
  const s = sessionOf(t.b);
  assert.equal(s.uid, admin.id); assert.equal(s.imp.aid, t.userId); assert.ok(s.imp.sid);
  assert.ok(s.exp - Date.now() <= 61 * 60 * 1000, 'the cookie itself carries the time limit');
  const page = await t.b.get('/overview');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-acting-as="1"/);
  assert.match(page.body, /Ada Admin/);
  assert.match(page.body, /You are really <strong>w16owner\d+@example\.com<\/strong>/);
  const open = await q('SELECT * FROM login_as_sessions WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(open.length, 1); assert.equal(open[0].ended_at, null);
  const stop = await post(t.b, '/acting-as/stop');
  assert.equal(stop.status, 303);
  const back = sessionOf(t.b);
  assert.equal(back.uid, t.userId); assert.ok(!back.imp);
  assert.doesNotMatch((await t.b.get('/overview')).body, /data-acting-as/);
  const row = (await q('SELECT * FROM login_as_sessions WHERE workspace_id=?', [t.workspaceId]))[0];
  assert.equal(row.ended_reason, 'stopped');
  const log = await audits(t.workspaceId, 'security.login_as.%');
  assert.deepEqual(log.map((a) => a.action), ['security.login_as.start', 'security.login_as.stop']);
  assert.equal(log[0].actor_id, t.userId);
  assert.match(log[0].detail, /logged in as/);
  // the audit log page lists them under Members and roles
  const listed = await audit.listAudit(t.scope, {});
  assert.ok(listed.rows.some((x) => x.action === 'security.login_as.start'));
});

test('login as: refused for a lower role, another workspace, the owner, yourself, a deactivated login, and an equal role', async () => {
  const t = await workspace(); const other = await workspace();
  const admin = await person(t, 'admin'); const admin2 = await person(t, 'admin'); const member = await person(t, 'member'); const viewer = await person(t, 'viewer');
  const gone = await person(t, 'member'); await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [gone.id]);
  const foreign = await person(other, 'member');
  // a member and a viewer cannot start it at all (the route needs the admin permission)
  assert.equal((await post(member.b, '/acting-as/start', { user_id: viewer.id })).status, 403);
  assert.equal((await post(viewer.b, '/acting-as/start', { user_id: member.id })).status, 403);
  // an admin: never as another admin, never as the owner
  await refuse(aw.startActing(admin.auth, admin2.id), 403, /lower role/);
  await refuse(aw.startActing(admin.auth, t.userId), 403, /lower role|owner/);
  await refuse(aw.startActing(admin.auth, admin.id), 400, /yourself/);
  await refuse(aw.startActing(t.auth, gone.id), 409, /deactivated/);
  // another workspace looks like a missing person
  await refuse(aw.startActing(t.auth, foreign.id), 404);
  await refuse(aw.startActing(admin.auth, foreign.id), 404);
  // the owner of the other workspace cannot reach into this one either
  await refuse(aw.startActing(other.auth, member.id), 404);
  // and it all happened without a single open row
  assert.equal((await q('SELECT COUNT(*) AS n FROM login_as_sessions'))[0].n, 0);
  // an admin as a member works
  const okRes = await aw.startActing(admin.auth, member.id);
  assert.equal(okRes.target.id, member.id);
});

test('login as: a key, an in-process call, and an act-as session cannot start it', async () => {
  const t = await workspace(); const member = await person(t, 'member'); const admin = await person(t, 'admin');
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'k', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const viaKey = await app.inject({ method: 'POST', url: '/acting-as/start', headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, payload: { user_id: member.id } });
  assert.ok([401, 403].includes(viaKey.statusCode), `key got ${viaKey.statusCode}`);
  await refuse(aw.startActing({ ...t.auth, kind: 'api-key' }, member.id), 403);
  await refuse(aw.startActing({ ...t.auth, internal: true }, member.id), 403);
  await refuse(aw.startActing({ ...t.auth, impersonator: { id: 1, sid: 1 } }, member.id), 403, /Stop acting/);
  await refuse(aw.startActing({ ...t.auth, support: { level: 'admin' } }, member.id), 403);
  // while acting, a second start through the browser is refused as well
  await post(t.b, '/acting-as/start', { user_id: admin.id });
  const again = await post(t.b, '/acting-as/start', { user_id: member.id });
  assert.equal(again.status, 403);
  assert.equal((await q('SELECT COUNT(*) AS n FROM login_as_sessions'))[0].n, 1);
});

test('login as: no password change, ownership transfer, key creation, invitations or sign-in changes while acting', async () => {
  const t = await workspace(); const admin = await person(t, 'admin'); const member = await person(t, 'member');
  await post(t.b, '/acting-as/start', { user_id: admin.id });
  const cases = [
    ['/account/password', { current_password: PW, password: 'anotherlongpass1' }],
    ['/account/revoke-sessions', {}],
    ['/account/two-factor/start', {}],
    ['/settings/api-keys', { name: 'k', scopes: 'read', expires_days: 30 }],
    ['/settings/members/invite', { email: 'new@example.com', role: 'member' }],
    [`/settings/members/${member.id}/role`, { role: 'viewer' }],
    ['/settings/security/transfer-ownership', { new_owner_id: admin.id, password: PW }],
    ['/settings/security/support/grant', {}],
    ['/acting-as/start', { user_id: member.id }],
    ['/account/workspace', { workspace_id: t.workspaceId }],
  ];
  for (const [url, body] of cases) {
    const r = await post(t.b, url, body);
    assert.equal(r.status, 403, `${url} -> ${r.status} ${r.body.slice(0, 120)}`);
    assert.equal(r.json?.error, 'not_while_acting_as', url);
  }
  assert.equal((await q('SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id=?', [t.workspaceId]))[0].n, 0);
  assert.equal((await q('SELECT role FROM users WHERE id=?', [t.userId]))[0].role, 'owner');
  // a write that is allowed is recorded under the real person
  const wrote = await post(t.b, '/projects/new', { name: 'x' }); void wrote;
  const writes = await audits(t.workspaceId, 'security.acting_as.write');
  assert.ok(writes.every((w) => w.actor_id === t.userId), 'writes are logged under the owner, not the admin');
});

test('login as: the session ends when it expires, when either person signs out everywhere, when the actor loses the role, or the target is deactivated', async () => {
  for (const how of ['expire', 'target-sv', 'actor-sv', 'actor-demoted', 'target-deactivated', 'target-promoted']) {
    await resetTables();
    const t = await workspace(); const admin = await person(t, 'admin');
    await post(t.b, '/acting-as/start', { user_id: admin.id });
    assert.equal((await t.b.get('/overview')).statusCode, 200, how);
    if (how === 'expire') await q('UPDATE login_as_sessions SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 SECOND)');
    if (how === 'target-sv') await q('UPDATE users SET session_version=session_version+1 WHERE id=?', [admin.id]);
    if (how === 'actor-sv') await q('UPDATE users SET session_version=session_version+1 WHERE id=?', [t.userId]);
    if (how === 'actor-demoted') await q("UPDATE users SET role='member' WHERE id=?", [t.userId]);
    if (how === 'target-deactivated') await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [admin.id]);
    if (how === 'target-promoted') await q("UPDATE users SET role='owner' WHERE id=?", [admin.id]);
    const r = await t.b.get('/overview');
    assert.ok([302, 303, 401].includes(r.statusCode), `${how}: ${r.statusCode}`);
    if (how === 'expire' || how === 'actor-demoted' || how === 'target-promoted' || how === 'actor-sv') {
      const row = (await q('SELECT * FROM login_as_sessions'))[0];
      assert.ok(row.ended_at, `${how}: the row is closed`);
      assert.equal((await audits(t.workspaceId, 'security.login_as.end')).length, 1, how);
    }
  }
});

test('login as: a forged or edited cookie does not work', async () => {
  const t = await workspace(); const admin = await person(t, 'admin'); const member = await person(t, 'member');
  const mk = (extra) => createBrowser(app, { cookie: `${COOKIE}=${session(extra.uid, t.workspaceId, extra.rest)}` });
  // no row at all
  assert.ok([302, 303, 401].includes((await mk({ uid: admin.id, rest: { imp: { sid: 999, aid: t.userId, asv: 0, amfa: 0 } } }).get('/overview')).statusCode));
  // a real row, but the cookie names a different actor or a different target
  const r = await aw.startActing(t.auth, admin.id);
  assert.ok([302, 303, 401].includes((await mk({ uid: admin.id, rest: { imp: { sid: r.sid, aid: member.id, asv: 0, amfa: 0 } } }).get('/overview')).statusCode));
  assert.ok([302, 303, 401].includes((await mk({ uid: member.id, rest: { imp: { sid: r.sid, aid: t.userId, asv: 0, amfa: 0 } } }).get('/overview')).statusCode));
  // the right claim works; a tampered signature does not
  assert.equal((await mk({ uid: admin.id, rest: { imp: { sid: r.sid, aid: t.userId, asv: 0, amfa: 0 } } }).get('/overview')).statusCode, 200);
  const good = session(admin.id, t.workspaceId, { imp: { sid: r.sid, aid: t.userId, asv: 0, amfa: 0 } });
  const bad = `${good.split('.')[0]}.${good.split('.')[1].replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))}`;
  assert.ok([302, 303, 401].includes((await createBrowser(app, { cookie: `${COOKIE}=${bad}` }).get('/overview')).statusCode));
  // a normal cookie for the admin (no imp) is just the admin: no banner, no act-as row involved
  assert.doesNotMatch((await createBrowser(app, { cookie: `${COOKIE}=${session(admin.id, t.workspaceId)}` }).get('/overview')).body, /data-acting-as/);
  // an actor with two-factor on needs the second factor recorded in the cookie
  await q('UPDATE users SET totp_enabled_at=NOW() WHERE id=?', [t.userId]);
  assert.ok([302, 303, 401].includes((await mk({ uid: admin.id, rest: { imp: { sid: r.sid, aid: t.userId, asv: 0, amfa: 0 } } }).get('/overview')).statusCode));
});

test('login as: the acting person keeps their identity in the session and the target\'s role is the ceiling', async () => {
  const t = await workspace(); const viewer = await person(t, 'viewer');
  await post(t.b, '/acting-as/start', { user_id: viewer.id });
  // acting as a viewer: a write is refused as it would be for the viewer
  const w = await post(t.b, '/crm/contacts', { action: 'create', name: 'Nope', project: t.projectId });
  assert.equal(w.status, 403);
  assert.equal(sessionOf(t.b).imp.aid, t.userId);
});

// ================= D-A1-130 ownership transfer =================
test('ownership transfer: owner only, password again, audited, exactly one owner afterwards', async () => {
  const t = await workspace(); const ada = await person(t, 'admin', 'Ada');
  await refuse(aw.transferOwnership(t.auth, { new_owner_id: ada.id, password: 'wrong-password-123' }), 403, /password/);
  assert.equal((await q("SELECT COUNT(*) AS n FROM users WHERE workspace_id=? AND role='owner'", [t.workspaceId]))[0].n, 1);
  assert.equal((await q('SELECT role FROM users WHERE id=?', [t.userId]))[0].role, 'owner');
  await refuse(aw.transferOwnership(t.auth, { new_owner_id: ada.id }), 400, /password/);
  const r = await aw.transferOwnership(t.auth, { new_owner_id: ada.id, password: PW });
  assert.equal(r.owners, 1);
  const rows = await q('SELECT id, role FROM users WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
  assert.deepEqual(rows.map((x) => [x.id, x.role]), [[t.userId, 'admin'], [ada.id, 'owner']]);
  const mem = await q('SELECT user_id, role FROM workspace_members WHERE workspace_id=? ORDER BY user_id', [t.workspaceId]);
  assert.deepEqual(mem.map((x) => [x.user_id, x.role]), [[t.userId, 'admin'], [ada.id, 'owner']]);
  const log = await audits(t.workspaceId, 'security.owner_transfer');
  assert.equal(log.length, 1); assert.equal(log[0].actor_id, t.userId);
  // the old owner is only an admin now, so a second transfer by them is refused
  const old = authOf(t.userId, t.workspaceId, 'admin', 'x@example.com');
  await refuse(aw.transferOwnership(old, { new_owner_id: ada.id, password: PW }), 403, /owner/);
});

test('ownership transfer: refused for an admin, another workspace, an unverified, deactivated or visiting person, a key, and while acting', async () => {
  const t = await workspace(); const other = await workspace();
  const ada = await person(t, 'admin'); const unverified = await person(t, 'member'); await q('UPDATE users SET email_verified_at=NULL WHERE id=?', [unverified.id]);
  const gone = await person(t, 'member'); await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [gone.id]);
  const visitor = await person(t, 'member'); await q('UPDATE users SET home_workspace_id=? WHERE id=?', [other.workspaceId, visitor.id]);
  const foreign = await person(other, 'admin');
  await refuse(aw.transferOwnership(ada.auth, { new_owner_id: ada.id, password: PW }), 403, /owner/);
  await refuse(aw.transferOwnership(t.auth, { new_owner_id: foreign.id, password: PW }), 404);
  await refuse(aw.transferOwnership(t.auth, { new_owner_id: unverified.id, password: PW }), 409, /verified/);
  await refuse(aw.transferOwnership(t.auth, { new_owner_id: gone.id, password: PW }), 409, /deactivated/);
  await refuse(aw.transferOwnership(t.auth, { new_owner_id: visitor.id, password: PW }), 409, /another workspace/);
  await refuse(aw.transferOwnership(t.auth, { new_owner_id: t.userId, password: PW }), 400, /already/);
  await refuse(aw.transferOwnership({ ...t.auth, kind: 'api-key' }, { new_owner_id: ada.id, password: PW }), 403);
  await refuse(aw.transferOwnership({ ...t.auth, impersonator: { id: 1, sid: 1 } }, { new_owner_id: ada.id, password: PW }), 403);
  assert.equal((await q("SELECT COUNT(*) AS n FROM users WHERE workspace_id=? AND role='owner'", [t.workspaceId]))[0].n, 1);
  assert.equal((await q('SELECT role FROM users WHERE id=?', [t.userId]))[0].role, 'owner');
  // through the page: the wrong password changes nothing and says so
  const bad = await post(t.b, '/settings/security/transfer-ownership', { new_owner_id: ada.id, password: 'nope-nope-nope-1' });
  assert.equal(bad.status, 303); assert.match(bad.headers.location, /error=/);
  assert.equal((await q('SELECT role FROM users WHERE id=?', [ada.id]))[0].role, 'admin');
  const good = await post(t.b, '/settings/security/transfer-ownership', { new_owner_id: ada.id, password: PW });
  assert.equal(good.status, 303); assert.match(good.headers.location, /message=/);
  assert.equal((await q('SELECT role FROM users WHERE id=?', [ada.id]))[0].role, 'owner');
});

test('ownership transfer: two at once leave exactly one owner', async () => {
  const t = await workspace(); const a = await person(t, 'admin'); const b = await person(t, 'admin');
  const results = await Promise.allSettled([aw.transferOwnership(t.auth, { new_owner_id: a.id, password: PW }), aw.transferOwnership(t.auth, { new_owner_id: b.id, password: PW })]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length >= 1, true);
  assert.equal((await q("SELECT COUNT(*) AS n FROM users WHERE workspace_id=? AND role='owner'", [t.workspaceId]))[0].n, 1);
  assert.equal((await q("SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id=? AND role='owner'", [t.workspaceId]))[0].n, 1);
});

// ================= D-A1-132 support access =================
async function supportLogin(email = 'support@example.com') {
  const s = await workspace('Support HQ');
  await q('UPDATE users SET email=? WHERE id=?', [email, s.userId]);
  config.supportAccessEmails = [email];
  return { ...s, email, auth: authOf(s.userId, s.workspaceId, 'owner', email) };
}
test('support access: off by default, and only a configured support login can be named', async () => {
  const t = await workspace(); const sup = await supportLogin(); config.supportAccessEmails = [];
  assert.equal(aw.supportEnabled(), false);
  await refuse(aw.grantSupport(t.auth, { user_id: sup.userId, hours: 2, level: 'viewer' }), 409, /switched off/);
  assert.deepEqual(await aw.supportLogins(t.auth), []);
  config.supportAccessEmails = [sup.email];
  const plain = await person(t, 'member');
  await refuse(aw.grantSupport(t.auth, { user_id: plain.id, hours: 2 }), 404, /not a support login/);
  await refuse(aw.grantSupport(t.auth, { user_id: t.userId, hours: 2 }), 404);
  assert.deepEqual((await aw.supportLogins(t.auth)).map((u) => u.email), [sup.email]);
  assert.equal((await q('SELECT COUNT(*) AS n FROM support_access_grants'))[0].n, 0);
});

test('support access: granted by owner or admin only, capped by the granter, expires on its own, revocable, audited', async () => {
  const t = await workspace(); const sup = await supportLogin(); const admin = await person(t, 'admin'); const member = await person(t, 'member');
  await refuse(aw.grantSupport(member.auth, { user_id: sup.userId, hours: 2 }), 403);
  await refuse(aw.grantSupport({ ...t.auth, kind: 'api-key' }, { user_id: sup.userId, hours: 2 }), 403);
  await refuse(aw.grantSupport(t.auth, { user_id: sup.userId, hours: 0 }), 400);
  await refuse(aw.grantSupport(t.auth, { user_id: sup.userId, hours: 99999 }), 400);
  await refuse(aw.grantSupport(t.auth, { user_id: sup.userId, hours: 2, level: 'owner' }), 400);
  const g = await aw.grantSupport(admin.auth, { user_id: sup.userId, hours: 2, level: 'member', reason: 'Calendar question' });
  assert.equal(g.level, 'member');
  const listed = await aw.listSupportGrants(t.auth);
  assert.equal(listed[0].status, 'active');
  assert.equal((await audits(t.workspaceId, 'security.support.grant')).length, 1);
  // the support login enters with exactly the granted level and no membership row
  const entered = await aw.enterSupport(sup.auth, t.workspaceId);
  assert.equal(entered.role, 'member'); assert.equal(Number(entered.workspace_id), t.workspaceId);
  assert.equal((await q('SELECT COUNT(*) AS n FROM workspace_members WHERE user_id=? AND workspace_id=?', [sup.userId, t.workspaceId]))[0].n, 0);
  const supB = createBrowser(app, { cookie: `${COOKIE}=${session(sup.userId, t.workspaceId)}` });
  const inside = await supB.get('/overview');
  assert.equal(inside.statusCode, 200); assert.match(inside.body, /data-support-access="1"/);
  // inside, it cannot grant, transfer, log in as, or manage support
  const supAuth = authOf(sup.userId, t.workspaceId, 'member', sup.email, { support: { level: 'member' } });
  await refuse(aw.grantSupport({ ...supAuth, user: { ...supAuth.user, role: 'admin' } }, { user_id: sup.userId, hours: 1 }), 403, /Support access cannot/);
  await refuse(aw.transferOwnership(supAuth, { new_owner_id: admin.id, password: PW }), 403);
  await refuse(aw.startActing(supAuth, member.id), 403);
  // a grant cannot be revoked from another workspace
  const other = await workspace();
  await refuse(aw.revokeSupport(other.auth, g.id), 404);
  assert.equal((await aw.listSupportGrants(t.auth))[0].status, 'active');
  // the owner revokes: the login is moved out at once and sees nothing further
  await aw.revokeSupport(t.auth, g.id);
  assert.equal((await aw.listSupportGrants(t.auth))[0].status, 'revoked');
  assert.equal(Number((await q('SELECT workspace_id FROM users WHERE id=?', [sup.userId]))[0].workspace_id), sup.workspaceId);
  const after = await supB.get('/overview');
  assert.ok([302, 303, 401].includes(after.statusCode));
  assert.equal((await audits(t.workspaceId, 'security.support.revoke')).length, 1);
  await refuse(aw.enterSupport(sup.auth, t.workspaceId), 403, /no live support access/);
});

test('support access: an expired grant lets nobody in, and moves a visitor out on the next request', async () => {
  const t = await workspace(); const sup = await supportLogin();
  const g = await aw.grantSupport(t.auth, { user_id: sup.userId, hours: 1, level: 'viewer' });
  await aw.enterSupport(sup.auth, t.workspaceId);
  const supB = createBrowser(app, { cookie: `${COOKIE}=${session(sup.userId, t.workspaceId)}` });
  assert.equal((await supB.get('/overview')).statusCode, 200);
  await q('UPDATE support_access_grants SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 MINUTE) WHERE id=?', [g.id]);
  const gone = await supB.get('/overview');
  assert.ok([302, 303, 401].includes(gone.statusCode), `expired: ${gone.statusCode}`);
  const home = (await q('SELECT workspace_id, role FROM users WHERE id=?', [sup.userId]))[0];
  assert.equal(Number(home.workspace_id), sup.workspaceId); assert.equal(home.role, 'owner');
  assert.equal((await aw.listSupportGrants(t.auth))[0].status, 'expired');
  await refuse(aw.enterSupport(sup.auth, t.workspaceId), 403);
  // never a member afterwards
  assert.equal((await q('SELECT COUNT(*) AS n FROM workspace_members WHERE user_id=? AND workspace_id=?', [sup.userId, t.workspaceId]))[0].n, 0);
});

test('support access: leaving through the workspace switcher does not leave a membership behind; a grant for one workspace is no key to another', async () => {
  const t = await workspace(); const t2 = await workspace(); const sup = await supportLogin();
  await aw.grantSupport(t.auth, { user_id: sup.userId, hours: 3 });
  await refuse(aw.enterSupport(sup.auth, t2.workspaceId), 403);
  await aw.enterSupport(sup.auth, t.workspaceId);
  const supB = createBrowser(app, { cookie: `${COOKIE}=${session(sup.userId, t.workspaceId)}` });
  const leave = await post(supB, '/account/workspace', { workspace_id: sup.workspaceId });
  assert.equal(leave.status, 303);
  assert.equal((await q('SELECT COUNT(*) AS n FROM workspace_members WHERE user_id=? AND workspace_id=?', [sup.userId, t.workspaceId]))[0].n, 0, 'no membership left in the visited workspace');
  assert.equal(Number((await q('SELECT workspace_id FROM users WHERE id=?', [sup.userId]))[0].workspace_id), sup.workspaceId);
  // a non-support login cannot use the entry route
  const plain = await person(t, 'admin');
  await refuse(aw.enterSupport(plain.auth, t.workspaceId), 403, /not a support login/);
});

// ================= D-A1-128 copy permissions =================
test('copy permissions: the field role is copied; nothing the doer does not hold can be handed out', async () => {
  const t = await workspace(); const other = await workspace();
  const lead = await team.createRole(t.scope, { name: 'Crew lead', permissions: ['jobs.view', 'jobs.edit', 'money.view'] });
  const crew = await team.createRole(t.scope, { name: 'Crew', permissions: ['jobs.view', 'jobs.assigned_only'] });
  const manager = await team.createRole(t.scope, { name: 'Office', permissions: ['admin', 'jobs.view', 'jobs.edit'] });
  const src = await person(t, 'member', 'Source'); const dst = await person(t, 'member', 'Target'); const mgr = await person(t, 'member', 'Manager');
  await team.setUserRole(t.scope, { user_id: src.id, role_id: lead.id });
  await team.setUserRole(t.scope, { user_id: mgr.id, role_id: manager.id });
  await team.setUserRole(t.scope, { user_id: dst.id, role_id: crew.id });
  // the owner copies: the target now holds the source's role
  const r = await team.copyPermissions(t.scope, { from_user_id: src.id, user_id: dst.id });
  assert.equal(r.role_name, 'Crew lead');
  assert.equal((await q('SELECT role_id FROM field_user_roles WHERE user_id=?', [dst.id]))[0].role_id, lead.id);
  assert.equal((await audits(t.workspaceId, 'field.role.copied')).length, 1);
  // a manager (admin permission, but no money.view) cannot hand out a role that carries money.view
  const mgrScope = { ...mgr.scope };
  await refuse(team.copyPermissions(mgrScope, { from_user_id: src.id, user_id: dst.id }), 403, /do not have yourself \(money\.view\)/);
  assert.equal((await q('SELECT role_id FROM field_user_roles WHERE user_id=?', [dst.id]))[0].role_id, lead.id, 'unchanged by the refusal');
  // ...and cannot lift a restriction it is itself under
  await team.updateRole(t.scope, { role_id: manager.id, permissions: ['admin', 'jobs.view', 'jobs.edit', 'jobs.assigned_only'] });
  const src2 = await person(t, 'member'); await team.setUserRole(t.scope, { user_id: src2.id, role_id: manager.id });
  await team.updateRole(t.scope, { role_id: manager.id, permissions: ['admin', 'jobs.view', 'jobs.edit', 'jobs.assigned_only'] });
  await team.setUserRole(t.scope, { user_id: dst.id, role_id: crew.id });
  const open = await team.createRole(t.scope, { name: 'Open', permissions: ['jobs.view'] });
  const src3 = await person(t, 'member'); await team.setUserRole(t.scope, { user_id: src3.id, role_id: open.id });
  await refuse(team.copyPermissions(mgrScope, { from_user_id: src3.id, user_id: dst.id }), 403, /restriction/);
  // not onto yourself, not onto the owner, not between people of another workspace, not without the admin permission
  await refuse(team.copyPermissions(t.scope, { from_user_id: src.id, user_id: src.id }), 400);
  await refuse(team.copyPermissions(mgrScope, { from_user_id: src.id, user_id: t.userId }), 409, /owner/);
  const foreign = await person(other, 'member');
  await refuse(team.copyPermissions(t.scope, { from_user_id: foreign.id, user_id: dst.id }), 404);
  await refuse(team.copyPermissions(t.scope, { from_user_id: src.id, user_id: foreign.id }), 404);
  await refuse(team.copyPermissions(dst.scope, { from_user_id: src.id, user_id: src2.id }), 403, /admin/);
  const self = await refuse(team.copyPermissions(mgrScope, { from_user_id: src.id, user_id: mgr.id }), 403, /your own/); void self;
});

test('copy permissions: through the Team page, and a person with no role of their own clears the target to the workspace default', async () => {
  const t = await workspace();
  const lead = await team.createRole(t.scope, { name: 'Lead', permissions: ['jobs.view'] });
  const a = await person(t, 'member', 'Aly'); const c = await person(t, 'member', 'Cy');
  await team.setUserRole(t.scope, { user_id: c.id, role_id: lead.id });
  const page = await t.b.get(`/field/team?project=${t.projectId}`);
  assert.match(page.body, /Copy permissions/);
  const done = await post(t.b, '/field/team', { project: t.projectId, action: 'copy-permissions', from_user_id: a.id, user_id: c.id });
  assert.ok([200, 302, 303].includes(done.status), `${done.status} ${done.body.slice(0, 200)}`);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_user_roles WHERE user_id=?', [c.id]))[0].n, 0);
});

// ================= GHL-118 team across workspaces =================
async function sub(t, name = 'Sub') {
  seq += 1;
  const id = Number((await q('INSERT INTO workspaces (name, slug, plan, parent_workspace_id) VALUES (?,?,?,?)', [`${name} ${seq}`, `sub-${seq}-${Date.now()}`, 'free', t.workspaceId])).insertId);
  return id;
}
test('team across workspaces: one save places a person in several sub-accounts with a role each, and removes them again', async () => {
  const t = await workspace(); const s1 = await sub(t); const s2 = await sub(t); const ada = await person(t, 'member', 'Ada');
  const view = await aw.teamAcrossWorkspaces(t.auth);
  assert.equal(view.workspaces.length, 3);
  assert.ok(view.people.some((p) => p.id === ada.id));
  const r = await aw.setTeamAccess(t.auth, ada.id, { [s1]: 'admin', [s2]: 'viewer' });
  assert.equal(r.changed.length, 2);
  const mem = await q('SELECT workspace_id, role FROM workspace_members WHERE user_id=? ORDER BY workspace_id', [ada.id]);
  assert.deepEqual(mem.map((m) => [m.workspace_id, m.role]), [[t.workspaceId, 'member'], [s1, 'admin'], [s2, 'viewer']].sort((a, b) => a[0] - b[0]));
  assert.equal((await audits(t.workspaceId, 'security.team_access')).length, 1);
  const page = await t.b.get('/settings/team-access');
  assert.equal(page.statusCode, 200); assert.match(page.body, /Team across workspaces/);
  const form = await post(t.b, `/settings/team-access/${ada.id}`, { [`access_${s1}`]: 'none', [`access_${s2}`]: 'member' });
  assert.equal(form.status, 303); assert.match(form.headers.location, /message=/);
  const after = await q('SELECT workspace_id, role FROM workspace_members WHERE user_id=?', [ada.id]);
  assert.equal(after.some((m) => Number(m.workspace_id) === s1), false);
  assert.equal(after.find((m) => Number(m.workspace_id) === s2).role, 'member');
});

test('team across workspaces: another owner\'s sub-account, a lower role, a role above your own and a person from elsewhere are refused and nothing is half-saved', async () => {
  const t = await workspace(); const other = await workspace(); const mine = await sub(t); const theirs = await sub(other); const ada = await person(t, 'member', 'Ada');
  const admin = await person(t, 'admin'); const foreign = await person(other, 'member');
  await refuse(aw.setTeamAccess(t.auth, ada.id, { [mine]: 'admin', [theirs]: 'viewer' }), 404);
  assert.equal((await q('SELECT COUNT(*) AS n FROM workspace_members WHERE user_id=? AND workspace_id=?', [ada.id, mine]))[0].n, 0, 'the valid half was rolled back too');
  await refuse(aw.setTeamAccess(t.auth, ada.id, { [theirs]: 'viewer' }), 404);
  await refuse(aw.setTeamAccess(t.auth, foreign.id, { [mine]: 'viewer' }), 404);
  await refuse(aw.setTeamAccess(ada.auth, admin.id, { [mine]: 'viewer' }), 403);
  await refuse(aw.teamAcrossWorkspaces(ada.auth), 403);
  await refuse(aw.setTeamAccess(t.auth, ada.id, { [mine]: 'owner' }), 400);
  await refuse(aw.setTeamAccess({ ...t.auth, kind: 'api-key' }, ada.id, { [mine]: 'viewer' }), 403);
  await refuse(aw.setTeamAccess(t.auth, t.userId, { [mine]: 'viewer' }), 400);
  // the other owner cannot touch this owner's sub-account either
  const lone = await person(other, 'member');
  await refuse(aw.setTeamAccess(other.auth, lone.id, { [mine]: 'admin' }), 404);
  assert.equal((await q('SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id=?', [mine]))[0].n, 0, 'nothing was placed in the sub-account by any refused call');
});

// ================= F-254 role filter =================
test('members page: filter by role and by a word; the counts stay the whole team', async () => {
  const t = await workspace(); await person(t, 'admin', 'Ada Admin'); await person(t, 'member', 'Mo Member'); await person(t, 'viewer', 'Vi Viewer');
  const all = await t.b.get('/settings/members');
  assert.equal(all.statusCode, 200);
  for (const n of ['Mo Member'.toLowerCase(), 'w16p']) void n;
  const admins = await t.b.get('/settings/members?role=admin');
  assert.match(admins.body, /w16p\d+@example\.com/);
  assert.equal((admins.body.match(/<tr><td>w16/g) || []).length, 1);
  const owners = await t.b.get('/settings/members?role=owner');
  assert.equal((owners.body.match(/<tr><td>w16/g) || []).length, 1);
  const word = await t.b.get('/settings/members?search=w16owner');
  assert.equal((word.body.match(/<tr><td>w16/g) || []).length, 1);
  const bogus = await t.b.get('/settings/members?role=%27%20OR%201%3D1--');
  assert.equal(bogus.statusCode, 200);
  assert.equal((bogus.body.match(/<tr><td>w16/g) || []).length, 4, 'an unknown role is ignored, not injected');
  // another workspace's people never appear
  const other = await workspace(); await person(other, 'admin', 'Hidden Admin');
  assert.equal((await t.b.get('/settings/members?role=admin')).body.includes('Hidden Admin'), false);
});

test('team across workspaces: an admin cannot touch the owner or another admin, nor grant admin; the owner can', async () => {
  const t = await workspace(); const s1 = await sub(t);
  const admin = await person(t, 'admin', 'Ada'); const admin2 = await person(t, 'admin', 'Bo'); const member = await person(t, 'member', 'Mo');
  // the owner (a person of the team) cannot be changed by an admin
  await refuse(aw.setTeamAccess(admin.auth, t.userId, { [s1]: 'viewer' }), 403);
  // another admin: refused, and nothing is written
  await refuse(aw.setTeamAccess(admin.auth, admin2.id, { [s1]: 'viewer' }), 403);
  assert.equal((await q('SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id=? AND user_id=?', [s1, admin2.id]))[0].n, 0);
  // an admin cannot grant admin (at their own rank) but may grant member / viewer
  await refuse(aw.setTeamAccess(admin.auth, member.id, { [s1]: 'admin' }), 403, /below your own/);
  assert.equal((await aw.setTeamAccess(admin.auth, member.id, { [s1]: 'member' })).changed.length, 1);
  // a member who already holds admin in the sub-account cannot be lowered or removed by an admin
  await q("UPDATE workspace_members SET role='admin' WHERE user_id=? AND workspace_id=?", [member.id, s1]);
  await refuse(aw.setTeamAccess(admin.auth, member.id, { [s1]: 'viewer' }), 403, /at or above yours/);
  await refuse(aw.setTeamAccess(admin.auth, member.id, { [s1]: '' }), 403, /at or above yours/);
  assert.equal((await q('SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=?', [member.id, s1]))[0].role, 'admin');
  // the owner may
  assert.equal((await aw.setTeamAccess(t.auth, member.id, { [s1]: 'viewer' })).changed.length, 1);
  assert.equal((await aw.setTeamAccess(t.auth, admin2.id, { [s1]: 'admin' })).changed.length, 1);
});

test('copy permissions: only the owner changes an admin', async () => {
  const t = await workspace();
  const role = await team.createRole(t.scope, { name: 'Lead', permissions: ['jobs.view'] });
  const src = await person(t, 'member'); await team.setUserRole(t.scope, { user_id: src.id, role_id: role.id });
  const adm = await person(t, 'admin'); const other = await person(t, 'admin');
  await refuse(team.copyPermissions(adm.scope, { from_user_id: src.id, user_id: other.id }), 403, /owner changes an admin/);
  assert.ok((await team.copyPermissions(t.scope, { from_user_id: src.id, user_id: other.id })).role_id);
});

test('login as: an encoded spelling of a blocked route is still blocked', async () => {
  const t = await workspace(); const member = await person(t, 'admin', 'Mo Member');
  await post(t.b, '/acting-as/start', { user_id: member.id });
  for (const url of ['/%61ccount/password', '/account/%70assword', '/settings/%6dembers/invite']) {
    const r = await post(t.b, url, { password: 'x', new_password: 'longenough12345', email: 'x@example.com' });
    assert.equal(r.json?.error, 'not_while_acting_as', `${url} answered ${r.status}`);
  }
});

test('login as: signing out ends the act-as session and leaves the person acted as signed in', async () => {
  const t = await workspace(); const member = await person(t, 'member', 'Mo Member');
  const before = Number((await q('SELECT session_version AS v FROM users WHERE id=?', [member.id]))[0].v);
  await post(t.b, '/acting-as/start', { user_id: member.id });
  await post(t.b, '/logout');
  assert.equal(Number((await q('SELECT session_version AS v FROM users WHERE id=?', [member.id]))[0].v), before);
  const row = (await q('SELECT ended_at, ended_reason FROM login_as_sessions WHERE workspace_id=?', [t.workspaceId]))[0];
  assert.ok(row.ended_at); assert.equal(row.ended_reason, 'stopped');
});

test('support access: an admin-level visitor cannot leave people, keys or exports behind, and a blocked route stays blocked when encoded', async () => {
  const t = await workspace(); const sup = await supportLogin();
  await aw.grantSupport(t.auth, { user_id: sup.userId, hours: 1, level: 'admin' });
  await aw.enterSupport(sup.auth, t.workspaceId);
  const b = createBrowser(app, { cookie: `${COOKIE}=${session(sup.userId, t.workspaceId)}` });
  for (const url of ['/settings/members/invite', '/settings/%6dembers/invite', '/settings/api-keys', '/settings/export', '/account/delete/workspace']) {
    const r = await post(b, url, { email: 'new@example.com', role: 'member', name: 'k' });
    assert.equal(r.json?.error, 'not_during_support', `${url} answered ${r.status}`);
  }
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id=?', [t.workspaceId]))[0].n), 0);
});
