// src/access-w16.js — W1.6 account control: log in as another user (D-A1-127), ownership transfer (D-A1-130), time-limited support access
// (D-A1-132) and one team across the owner's own workspaces (GHL-118). These are the actions that can take over an account, so:
//   * every function re-reads the acting person from the database inside its own transaction and decides from THAT row, never from the
//     request's role field; a request that arrives by API key, device token, OAuth token, an in-process call, an act-as session or a support
//     visit is refused (guardSession), so only a real signed-in person at a browser can use them;
//   * the other workspace, a lower role and an expired or revoked grant are each refused with their own test (test/crm.ghl-w16.test.js);
//   * every start, stop, transfer and grant writes a crm_activity row (project 0 = the workspace itself) that the audit log lists.
// Session signing is untouched: a login-as cookie is an ordinary signed session for the person acted as plus an `imp` block (src/acting-as.js).
import { q, one } from './db.js';
import { tx, fail, str, idOf } from './crm/store.js';
import { config } from './config.js';
import { verifyPassword } from './auth.js';
import { consumeRateLimit } from './security.js';
import { clearMemberships } from './field/membership-cache.js';
import { rankOf, ACTING_MINUTES, sendHome } from './acting-as.js';

export const SUPPORT_LEVELS = ['viewer', 'member', 'admin'];
export const SUPPORT_MAX_HOURS = 720;
export const SUPPORT_DEFAULT_HOURS = 24;

const audit = (db, workspaceId, actorId, action, entityId, detail) =>
  db.run('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)', [workspaceId, actorId ?? null, action, entityId ?? null, String(detail || '').slice(0, 500)]);

// Only a person at a browser may use these. `what` names the action in the refusal.
export function guardSession(auth, what) {
  if (!auth || auth.kind !== 'session' || auth.internal) fail(403, `Only a person signed in at a browser can ${what}; keys and apps cannot.`);
  if (auth.impersonator) fail(403, `Stop acting as another user before you ${what}.`);
  if (auth.support) fail(403, `Support access cannot ${what}.`);
}
async function lockedActor(db, auth, roles) {
  const a = await db.get('SELECT id, workspace_id, email, name, role, session_version, deactivated_at FROM users WHERE id=? AND workspace_id=? FOR UPDATE', [auth.user.id, auth.workspace.id]);
  if (!a || a.deactivated_at) fail(403, 'This login is not active in this workspace.');
  if (!roles.includes(a.role)) fail(403, roles.length === 1 ? 'Only the workspace owner can do this.' : 'Only an owner or admin can do this.');
  return a;
}

// ---------------------------------------------------------------- D-A1-127 login as another user
export async function startActing(auth, targetId) {
  guardSession(auth, 'log in as another user');
  return tx(async (db) => {
    const actor = await lockedActor(db, auth, ['owner', 'admin']);
    const t = await db.get('SELECT id, workspace_id, email, name, role, session_version, deactivated_at FROM users WHERE id=? AND workspace_id=? FOR UPDATE', [idOf(targetId, 'User'), actor.workspace_id]);
    if (!t || Number(t.workspace_id) !== Number(actor.workspace_id)) fail(404, 'That person is not in this workspace.'); // another workspace looks the same as a missing one
    if (Number(t.id) === Number(actor.id)) fail(400, 'You cannot log in as yourself.');
    if (t.deactivated_at) fail(409, 'That login is deactivated.');
    if (t.role === 'owner' || rankOf(t.role) >= rankOf(actor.role)) fail(403, 'You can only log in as someone with a lower role than yours, and never as the owner.');
    await db.run("UPDATE login_as_sessions SET ended_at=NOW(3), ended_reason='replaced' WHERE actor_id=? AND workspace_id=? AND ended_at IS NULL", [actor.id, actor.workspace_id]);
    const r = await db.run('INSERT INTO login_as_sessions (workspace_id, actor_id, target_id, expires_at) VALUES (?,?,?,DATE_ADD(NOW(3), INTERVAL ? MINUTE))', [actor.workspace_id, actor.id, t.id, ACTING_MINUTES]);
    await audit(db, actor.workspace_id, actor.id, 'security.login_as.start', r.insertId, `${actor.email} logged in as ${t.email} (${t.role}) for ${ACTING_MINUTES} minutes`);
    return { sid: Number(r.insertId), actor: { id: actor.id, session_version: actor.session_version }, target: { id: t.id, email: t.email, name: t.name || '', role: t.role, workspace_id: t.workspace_id, session_version: t.session_version }, minutes: ACTING_MINUTES };
  });
}
// Ends the act-as session the request is in. Returns the real person's user row so the route can give them their own session back.
export async function stopActing(auth) {
  if (!auth?.impersonator || auth.internal) fail(400, 'You are not acting as another user.');
  const imp = auth.impersonator;
  return tx(async (db) => {
    const r = await db.run("UPDATE login_as_sessions SET ended_at=NOW(3), ended_reason='stopped' WHERE id=? AND workspace_id=? AND ended_at IS NULL", [imp.sid, auth.workspace.id]);
    if (r.affectedRows) await audit(db, auth.workspace.id, imp.id, 'security.login_as.stop', imp.sid, `${imp.email} stopped acting as ${auth.user.email}`);
    const actor = await db.get('SELECT * FROM users WHERE id=? AND workspace_id=?', [imp.id, auth.workspace.id]);
    if (!actor || actor.deactivated_at) fail(403, 'Your own login is not active.');
    return actor;
  });
}
export async function listActing(auth) {
  guardSession(auth, 'see who has logged in as others');
  await lockedActorRead(auth, ['owner', 'admin']);
  return q(`SELECT s.id, s.actor_id, a.email AS actor_email, s.target_id, t.email AS target_email, s.started_at, s.expires_at, s.ended_at, s.ended_reason, (s.ended_at IS NULL AND s.expires_at > NOW(3)) AS open
    FROM login_as_sessions s LEFT JOIN users a ON a.id=s.actor_id LEFT JOIN users t ON t.id=s.target_id WHERE s.workspace_id=? ORDER BY s.id DESC LIMIT 100`, [auth.workspace.id]);
}
async function lockedActorRead(auth, roles) {
  const a = await one('SELECT role, deactivated_at FROM users WHERE id=? AND workspace_id=?', [auth.user.id, auth.workspace.id]);
  if (!a || a.deactivated_at || !roles.includes(a.role)) fail(403, 'Only an owner or admin can see this.');
}

// ---------------------------------------------------------------- D-A1-130 ownership transfer
// Owner only. The owner types their password again; the new owner must be an active, verified person whose home is this workspace. One
// transaction: every user of the workspace is locked, the old owner becomes an admin, the new person becomes the owner, and the count of
// owners is checked to be exactly one before it commits (it rolls back otherwise).
export async function transferOwnership(auth, { new_owner_id: newOwnerId, password } = {}) {
  guardSession(auth, 'transfer ownership');
  const W = auth.workspace.id;
  if (typeof password !== 'string' || !password) fail(400, 'Type your password to confirm the transfer.');
  return tx(async (db) => {
    await db.all('SELECT id FROM users WHERE workspace_id=? FOR UPDATE', [W]); // lock everyone: nobody can change role or log in half-way through
    const me = await db.get('SELECT id, workspace_id, email, role, password_hash, deactivated_at FROM users WHERE id=? AND workspace_id=?', [auth.user.id, W]);
    if (!me || me.deactivated_at || me.role !== 'owner') fail(403, 'Only the workspace owner can transfer ownership.');
    // Only password checks are counted: ten tries in fifteen minutes, so a stolen session cannot guess the password.
    if (!(await consumeRateLimit(`owner-transfer:${auth.user.id}`, { limit: 10, seconds: 900 }))) fail(429, 'Too many attempts. Wait a few minutes and try again.');
    if (!verifyPassword(password, me.password_hash)) fail(403, 'That password is not right. Nothing was changed.');
    const to = await db.get('SELECT id, workspace_id, home_workspace_id, email, name, role, email_verified_at, deactivated_at FROM users WHERE id=? AND workspace_id=?', [idOf(newOwnerId, 'New owner'), W]);
    if (!to) fail(404, 'That person is not in this workspace.');
    if (Number(to.id) === Number(me.id)) fail(400, 'You already own this workspace.');
    if (to.deactivated_at) fail(409, 'That login is deactivated. Choose an active person.');
    if (!to.email_verified_at) fail(409, 'That person has not verified their email yet. Ask them to verify it first.');
    if (to.home_workspace_id != null && Number(to.home_workspace_id) !== Number(W)) fail(409, 'That person belongs to another workspace and is only visiting this one. Choose a member of this workspace.');
    await db.run("UPDATE users SET role='admin' WHERE workspace_id=? AND role='owner'", [W]); // anyone else who somehow held it is demoted too
    await db.run("UPDATE users SET role='owner', session_version=session_version+1 WHERE id=? AND workspace_id=?", [to.id, W]);
    await db.run("UPDATE workspace_members SET role='admin' WHERE workspace_id=? AND role='owner'", [W]);
    await db.run("INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,'owner') ON DUPLICATE KEY UPDATE role='owner'", [to.id, W]);
    await db.run("INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,'admin') ON DUPLICATE KEY UPDATE role='admin'", [me.id, W]);
    const owners = Number((await db.get("SELECT COUNT(*) AS n FROM users WHERE workspace_id=? AND role='owner'", [W])).n);
    const memberOwners = Number((await db.get("SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id=? AND role='owner'", [W])).n);
    if (owners !== 1 || memberOwners !== 1) fail(500, 'Ownership could not be moved safely, so nothing was changed.');
    await audit(db, W, me.id, 'security.owner_transfer', to.id, `${me.email} handed ownership to ${to.email}; ${me.email} is now an admin`);
    db.after(() => { clearMemberships(me.id); clearMemberships(to.id); });
    return { owner_id: Number(to.id), previous_owner_id: Number(me.id), owners };
  });
}

// ---------------------------------------------------------------- D-A1-132 support access
export const supportEnabled = () => (config.supportAccessEmails || []).length > 0;
// The configured support logins that exist and are active, for the owner's pick list. Nobody else can be named.
export async function supportLogins(auth) {
  if (!supportEnabled()) return [];
  const list = config.supportAccessEmails;
  const rows = await q(`SELECT id, email, name, workspace_id FROM users WHERE email IN (${list.map(() => '?').join(',')}) AND deactivated_at IS NULL ORDER BY email`, list);
  return rows.filter((u) => Number(u.workspace_id) !== Number(auth.workspace.id)).map((u) => ({ id: Number(u.id), email: u.email, name: u.name || '' }));
}
export async function listSupportGrants(auth) {
  guardSession(auth, 'manage support access');
  await lockedActorRead(auth, ['owner', 'admin']);
  const rows = await q(`SELECT g.id, g.grantee_user_id, u.email AS grantee_email, g.level, g.reason, g.created_at, g.expires_at, g.revoked_at, g.granted_by, b.email AS granted_by_email,
      (g.revoked_at IS NULL AND g.expires_at > NOW(3)) AS active
    FROM support_access_grants g LEFT JOIN users u ON u.id=g.grantee_user_id LEFT JOIN users b ON b.id=g.granted_by WHERE g.workspace_id=? ORDER BY g.id DESC LIMIT 100`, [auth.workspace.id]);
  return rows.map((g) => ({ ...g, id: Number(g.id), active: !!Number(g.active), status: g.revoked_at ? 'revoked' : Number(g.active) ? 'active' : 'expired' }));
}
export async function grantSupport(auth, input = {}) {
  guardSession(auth, 'grant support access');
  if (!supportEnabled()) fail(409, 'Support access is switched off for this installation (no support logins are configured).');
  const hours = input.hours === undefined || input.hours === '' ? SUPPORT_DEFAULT_HOURS : Number(input.hours);
  if (!Number.isInteger(hours) || hours < 1 || hours > SUPPORT_MAX_HOURS) fail(400, `Choose 1 to ${SUPPORT_MAX_HOURS} hours.`);
  const level = String(input.level || 'viewer');
  if (!SUPPORT_LEVELS.includes(level)) fail(400, `Choose ${SUPPORT_LEVELS.join(', ')}.`);
  const reason = str(input.reason, { max: 200, label: 'Reason' });
  return tx(async (db) => {
    const actor = await lockedActor(db, auth, ['owner', 'admin']);
    if (rankOf(level) > rankOf(actor.role)) fail(403, 'You cannot give support more access than you have yourself.');
    const g = await db.get('SELECT id, email, workspace_id, deactivated_at FROM users WHERE id=?', [idOf(input.user_id, 'Support login')]);
    if (!g || g.deactivated_at || !config.supportAccessEmails.includes(String(g.email).toLowerCase())) fail(404, 'That is not a support login.');
    if (Number(g.workspace_id) === Number(actor.workspace_id) || await db.get('SELECT 1 AS x FROM workspace_members WHERE user_id=? AND workspace_id=?', [g.id, actor.workspace_id])) fail(409, 'That person already belongs to this workspace.');
    await db.run('UPDATE support_access_grants SET revoked_at=NOW(3), revoked_by=? WHERE workspace_id=? AND grantee_user_id=? AND revoked_at IS NULL', [actor.id, actor.workspace_id, g.id]);
    const r = await db.run('INSERT INTO support_access_grants (workspace_id, grantee_user_id, level, granted_by, reason, expires_at) VALUES (?,?,?,?,?,DATE_ADD(NOW(3), INTERVAL ? HOUR))', [actor.workspace_id, g.id, level, actor.id, reason, hours]);
    await audit(db, actor.workspace_id, actor.id, 'security.support.grant', r.insertId, `${actor.email} gave ${g.email} ${level} access for ${hours} hour(s)${reason ? `: ${reason}` : ''}`);
    return { id: Number(r.insertId), level, hours };
  });
}
export async function revokeSupport(auth, grantId) {
  guardSession(auth, 'revoke support access');
  const out = await tx(async (db) => {
    const actor = await lockedActor(db, auth, ['owner', 'admin']);
    const g = await db.get('SELECT * FROM support_access_grants WHERE id=? AND workspace_id=? FOR UPDATE', [idOf(grantId, 'Grant'), actor.workspace_id]);
    if (!g) fail(404, 'Grant not found.');
    if (!g.revoked_at) {
      await db.run('UPDATE support_access_grants SET revoked_at=NOW(3), revoked_by=? WHERE id=? AND workspace_id=?', [actor.id, g.id, actor.workspace_id]);
      await audit(db, actor.workspace_id, actor.id, 'security.support.revoke', g.id, `${actor.email} revoked support access for user ${g.grantee_user_id}`);
    }
    return { id: Number(g.id), grantee: Number(g.grantee_user_id), workspace: Number(actor.workspace_id) };
  });
  await sendHome(out.grantee, out.workspace); // a support login inside right now is moved out at once
  return { id: out.id, revoked: true };
}
// The support login's own side: which workspaces currently let it in.
export async function myOpenGrants(auth) {
  guardSessionForSupport(auth);
  return q(`SELECT g.id, g.workspace_id, w.name AS workspace_name, g.level, g.reason, g.expires_at FROM support_access_grants g JOIN workspaces w ON w.id=g.workspace_id
    WHERE g.grantee_user_id=? AND g.revoked_at IS NULL AND g.expires_at > NOW(3) ORDER BY g.expires_at LIMIT 50`, [auth.user.id]);
}
function guardSessionForSupport(auth) {
  if (!auth || auth.kind !== 'session' || auth.internal || auth.impersonator) fail(403, 'Only a person signed in at a browser can use support access.');
  if (!config.supportAccessEmails.includes(String(auth.user.email).toLowerCase())) fail(403, 'This login is not a support login.');
}
export async function enterSupport(auth, workspaceId) {
  guardSessionForSupport(auth);
  const target = idOf(workspaceId, 'Workspace');
  return tx(async (db) => {
    const u = await db.get('SELECT id, workspace_id, home_workspace_id, role, session_version, deactivated_at FROM users WHERE id=? AND workspace_id=? FOR UPDATE', [auth.user.id, auth.workspace.id]);
    if (!u || u.deactivated_at) fail(403, 'This login is not active.');
    const g = await db.get('SELECT id, level FROM support_access_grants WHERE grantee_user_id=? AND workspace_id=? AND revoked_at IS NULL AND expires_at > NOW(3) ORDER BY expires_at DESC LIMIT 1', [u.id, target]);
    if (!g) fail(403, 'There is no live support access for that workspace. Ask the owner to grant it.');
    if (Number(u.workspace_id) === target) return { ...u, role: g.level };
    if (await db.get('SELECT 1 AS x FROM workspace_members WHERE user_id=? AND workspace_id=?', [u.id, target])) fail(409, 'You are already a member of that workspace; switch to it instead.');
    const base = u.home_workspace_id ?? u.workspace_id;
    if (Number(u.workspace_id) === Number(base)) await db.run('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?) ON DUPLICATE KEY UPDATE role=VALUES(role)', [u.id, u.workspace_id, u.role]);
    else if (!await db.get('SELECT 1 AS x FROM workspace_members WHERE user_id=? AND workspace_id=?', [u.id, base])) fail(409, 'Go back to your own workspace before entering another.');
    await db.run('UPDATE users SET home_workspace_id=COALESCE(home_workspace_id, workspace_id), workspace_id=?, role=? WHERE id=? AND workspace_id=?', [target, g.level, u.id, u.workspace_id]);
    await audit(db, target, u.id, 'security.support.enter', g.id, `${auth.user.email} entered with ${g.level} access`);
    db.after(() => clearMemberships(u.id));
    return { ...u, workspace_id: target, role: g.level };
  });
}

// ---------------------------------------------------------------- GHL-118 one team across the owner's own workspaces
// The owner's workspaces: this one and the sub-accounts that belong to it (agency mode). A person on this workspace's team can be given a role
// in each of them in one save; the whole save succeeds or none of it does. Only the owner or an admin of this workspace, and only for its own
// sub-accounts, so another workspace's sub-account looks like a missing one.
export async function teamAcrossWorkspaces(auth) {
  guardSession(auth, 'manage the team across workspaces');
  await lockedActorRead(auth, ['owner', 'admin']);
  const W = auth.workspace.id;
  const subs = await q('SELECT id, name FROM workspaces WHERE parent_workspace_id=? ORDER BY name LIMIT 200', [W]);
  const people = await q(`SELECT u.id, u.email, u.name, COALESCE(u.home_workspace_id, u.workspace_id) AS home, CASE WHEN u.workspace_id=? THEN u.role ELSE m.role END AS role
    FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=? WHERE (u.workspace_id=? OR m.user_id IS NOT NULL) AND u.deactivated_at IS NULL ORDER BY u.email LIMIT 200`, [W, W, W]);
  const team = people.filter((p) => Number(p.home) === Number(W));
  const access = subs.length ? await q(`SELECT user_id, workspace_id, role FROM workspace_members WHERE workspace_id IN (${subs.map(() => '?').join(',')}) AND user_id IN (${team.length ? team.map(() => '?').join(',') : 'NULL'})`, [...subs.map((s) => s.id), ...team.map((p) => p.id)]) : [];
  return { workspaces: [{ id: Number(W), name: auth.workspace.name, home: true }, ...subs.map((s) => ({ id: Number(s.id), name: s.name, home: false }))],
    people: team.map((p) => ({ id: Number(p.id), email: p.email, name: p.name || '', role: p.role, access: Object.fromEntries(access.filter((a) => Number(a.user_id) === Number(p.id)).map((a) => [Number(a.workspace_id), a.role])) })) };
}
// grants: { <workspace id>: 'admin' | 'member' | 'viewer' | '' }  ('' removes the person from that sub-account)
export async function setTeamAccess(auth, userId, grants) {
  guardSession(auth, 'manage the team across workspaces');
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) fail(400, 'Send the access to set for each workspace.');
  const entries = Object.entries(grants);
  if (!entries.length || entries.length > 200) fail(400, 'Choose 1 to 200 workspaces.');
  return tx(async (db) => {
    const actor = await lockedActor(db, auth, ['owner', 'admin']);
    const W = actor.workspace_id;
    const person = await db.get('SELECT u.id, u.email, u.deactivated_at, COALESCE(u.home_workspace_id, u.workspace_id) AS home FROM users u WHERE u.id=? AND (u.workspace_id=? OR EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id=u.id AND m.workspace_id=?))', [idOf(userId, 'Person'), W, W]);
    if (!person || person.deactivated_at || Number(person.home) !== Number(W)) fail(404, 'That person is not on this workspace\'s team.');
    if (Number(person.id) === Number(actor.id)) fail(400, 'Change your own access from the owner account, not here.');
    // Rank: nobody changes the owner, and a non-owner only changes people strictly below their own role (here and in each sub-account).
    const home = await db.get('SELECT CASE WHEN u.workspace_id=? THEN u.role ELSE m.role END AS role FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=? WHERE u.id=?', [W, W, person.id]);
    const mayTouch = (r) => r !== 'owner' && (actor.role === 'owner' || rankOf(actor.role) > rankOf(r));
    if (!home || !mayTouch(home.role)) fail(403, 'You can only change access for people with a lower role than yours, and never the owner.');
    const done = [];
    for (const [wsRaw, roleRaw] of entries) {
      const ws = idOf(wsRaw, 'Workspace'); const role = String(roleRaw ?? '');
      const sub = await db.get('SELECT id, name FROM workspaces WHERE id=? AND parent_workspace_id=? FOR UPDATE', [ws, W]);
      if (!sub) fail(404, 'Workspace not found.'); // someone else's sub-account, or one that does not exist, answers the same
      const had = await db.get('SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=? FOR UPDATE', [person.id, sub.id]);
      if (had && !mayTouch(had.role)) fail(403, 'That person has a role in that workspace at or above yours, so you cannot change it.');
      if (role === '') {
        await db.run('UPDATE users SET workspace_id=?, role=(SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=?), session_version=session_version+1 WHERE id=? AND workspace_id=?', [W, person.id, W, person.id, sub.id]);
        await db.run('DELETE FROM workspace_members WHERE user_id=? AND workspace_id=?', [person.id, sub.id]);
      } else {
        if (!['admin', 'member', 'viewer'].includes(role)) fail(400, 'Choose admin, member, viewer or none.');
        if (actor.role !== 'owner' && rankOf(role) >= rankOf(actor.role)) fail(403, 'You can only give a role below your own.');
        await db.run('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?) ON DUPLICATE KEY UPDATE role=VALUES(role)', [person.id, sub.id, role]);
      }
      done.push({ workspace_id: Number(sub.id), role: role || null });
    }
    await audit(db, W, actor.id, 'security.team_access', person.id, `${actor.email} set ${person.email}: ${done.map((d) => `${d.workspace_id}=${d.role || 'none'}`).join(', ')}`);
    db.after(() => clearMemberships(person.id));
    return { user_id: Number(person.id), changed: done };
  });
}
