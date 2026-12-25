// src/acting-as.js — W1.6 D-A1-127 / D-A1-132: the request-time checks for two kinds of borrowed access. Leaf module (db only) so
// src/auth.js can call it on every request without an import cycle; the actions that start, stop and grant live in src/access-w16.js.
//
// LOGIN AS. The session cookie is signed like any other (src/auth.js signSession) and carries `uid` = the person being acted as, `sv` = that
// person's session_version, plus `imp` = { sid, aid, asv, amfa }: the login_as_sessions row, the person who is really acting, their
// session_version and whether they passed two-factor. Nothing about sessions was loosened: `uid`/`wid`/`sv` still have to match the target's
// row exactly, and in addition the actor must still be the same signed-in owner or admin, in the same workspace, above the target's role,
// with the same session_version, and the row must be open and unexpired. Any change that ends a normal session (password change,
// "sign out everywhere", deactivation, a role change that bumps sv) therefore also ends the act-as session, for either person.
//
// SUPPORT ACCESS. A support login (an address listed in SUPPORT_ACCESS_EMAILS) that an owner or admin granted time-limited access is moved into
// the workspace with the granted level and NO membership row. Each request there re-checks the grant; once it is revoked or has expired the
// login is moved back to its home workspace and its sessions end.
import { one, q } from './db.js';

export const RANK = { viewer: 0, member: 1, admin: 2, owner: 3 };
export const ACTING_MINUTES = 60;
export const rankOf = (role) => (role in RANK ? RANK[role] : -1);

async function endActing(sid, workspaceId, reason) {
  const r = await q('UPDATE login_as_sessions SET ended_at=NOW(3), ended_reason=? WHERE id=? AND workspace_id=? AND ended_at IS NULL', [reason, sid, workspaceId]);
  if (r.affectedRows) {
    const row = await one('SELECT workspace_id, actor_id, target_id FROM login_as_sessions WHERE id=? AND workspace_id=?', [sid, workspaceId]);
    if (row) await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)", [row.workspace_id, row.actor_id, 'security.login_as.end', sid, `Acting as user ${row.target_id} ended: ${reason}`]);
  }
}

// Called by currentUser with the verified cookie payload and the (already loaded) target user row. Returns the acting person's identity, or null
// when the act-as session is not valid any more (the caller then treats the request as signed out).
export async function resolveActing(sess, targetUser) {
  const imp = sess?.imp;
  if (!imp || !Number.isSafeInteger(Number(imp.sid)) || !Number.isSafeInteger(Number(imp.aid))) return null;
  const row = await one('SELECT * FROM login_as_sessions WHERE id=? AND workspace_id=?', [Number(imp.sid), targetUser.workspace_id]);
  if (!row || row.ended_at) return null;
  if (Number((await one('SELECT (expires_at <= NOW(3)) AS gone FROM login_as_sessions WHERE id=? AND workspace_id=?', [row.id, row.workspace_id])).gone)) { await endActing(row.id, row.workspace_id, 'expired'); return null; }
  if (Number(row.actor_id) !== Number(imp.aid) || Number(row.target_id) !== Number(targetUser.id) || Number(row.workspace_id) !== Number(targetUser.workspace_id)) return null;
  const actor = await one('SELECT id, workspace_id, email, name, role, session_version, deactivated_at, totp_enabled_at FROM users WHERE id=? AND workspace_id=?', [row.actor_id, row.workspace_id]).catch(() => null);
  const bad = !actor || actor.deactivated_at || Number(actor.workspace_id) !== Number(row.workspace_id) || Number(actor.session_version) !== Number(imp.asv)
    || !['owner', 'admin'].includes(actor.role) || rankOf(actor.role) <= rankOf(targetUser.role) || (actor.totp_enabled_at && Number(imp.amfa) !== 1);
  if (bad) { await endActing(row.id, row.workspace_id, 'no longer allowed'); return null; }
  return { id: Number(actor.id), email: actor.email, name: actor.name || '', role: actor.role, sid: Number(row.id), expires_at: row.expires_at, mfa: Number(imp.amfa) === 1 };
}

// Support access: is `user` (just loaded, active in `user.workspace_id`) there on a live grant? Returns { ok, level }.
// A login that has a membership row, or whose home is this workspace, is not a support visitor and costs no extra query beyond the membership check.
export async function supportStatus(user) {
  if (user.home_workspace_id == null || Number(user.home_workspace_id) === Number(user.workspace_id)) return { visitor: false };
  const m = await one('SELECT 1 AS x FROM workspace_members WHERE user_id=? AND workspace_id=?', [user.id, user.workspace_id]);
  if (m) return { visitor: false };
  const g = await one('SELECT level FROM support_access_grants WHERE grantee_user_id=? AND workspace_id=? AND revoked_at IS NULL AND expires_at > NOW(3) ORDER BY expires_at DESC LIMIT 1', [user.id, user.workspace_id]);
  return g ? { visitor: true, ok: true, level: g.level } : { visitor: true, ok: false };
}

// Moves a support visitor back to the workspace the login was created in, and ends its sessions.
export async function sendHome(userId, fromWorkspaceId) {
  const u = await one('SELECT id, workspace_id, home_workspace_id FROM users WHERE id=? AND workspace_id=?', [userId, fromWorkspaceId]);
  if (!u || u.home_workspace_id == null || Number(u.workspace_id) !== Number(fromWorkspaceId) || Number(u.home_workspace_id) === Number(fromWorkspaceId)) return false;
  const m = await one('SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=?', [u.id, u.home_workspace_id]);
  if (!m) return false;
  await q('UPDATE users SET workspace_id=?, role=?, session_version=session_version+1 WHERE id=? AND workspace_id=?', [u.home_workspace_id, m.role, u.id, fromWorkspaceId]);
  return true;
}

// Routes that must not run while someone is acting as another user: they change how a login signs in, who owns the workspace, or hand out
// a long-lived credential that would outlive the act-as session.
export const ACTING_BLOCKED = [
  /^\/account(\/|$)/, /^\/settings\/members(\/|$)/, /^\/settings\/invitations(\/|$)/, /^\/settings\/api-keys(\/|$)/, /^\/settings\/security(\/|$)/,
  /^\/settings\/sso(\/|$)/, /^\/settings\/projects\/[^/]+\/purge(\/|$)/,
  /^\/settings\/delete-account(\/|$)/, /^\/settings\/export(\/|$)/, /^\/agency(\/|$)/, /^\/oauth\/authorize/, /^\/billing(\/|$)/, /^\/(api\/v1\/)?devices(\/|$)/,
  /^\/api\/v1\/keys(\/|$)/, /^\/acting-as\/start/,
];
// A route answers to its encoded spelling too (/%61ccount/password), so check the raw path, the decoded path and the route the request matched.
const spellings = (path, route) => { let d = path; try { d = decodeURIComponent(path); } catch { /* a malformed path matches no route */ } return [path, d, route].filter(Boolean); };
const unsafe = (method) => !['GET', 'HEAD', 'OPTIONS'].includes(method);
export const blockedWhileActing = (method, path, route) => unsafe(method) && spellings(path, route).some((p) => ACTING_BLOCKED.some((rx) => rx.test(p)));
// A support visitor keeps its own /account, but cannot leave anything behind that outlives the grant: no new people, keys, devices, SSO, or company data deletion.
const SUPPORT_BLOCKED = [/^\/settings\/members(\/|$)/, /^\/settings\/invitations(\/|$)/, /^\/settings\/api-keys(\/|$)/, /^\/settings\/security(\/|$)/,
  /^\/settings\/sso(\/|$)/, /^\/settings\/projects\/[^/]+\/purge(\/|$)/,
  /^\/settings\/delete-account(\/|$)/, /^\/settings\/export(\/|$)/, /^\/account\/delete(\/|$)/, /^\/account\/devices(\/|$)/,
  /^\/agency(\/|$)/, /^\/oauth\/authorize/, /^\/billing(\/|$)/, /^\/(api\/v1\/)?devices(\/|$)/, /^\/api\/v1\/keys(\/|$)/, /^\/acting-as\/start/];
export const blockedDuringSupport = (method, path, route) => unsafe(method) && spellings(path, route).some((p) => SUPPORT_BLOCKED.some((rx) => rx.test(p)));
