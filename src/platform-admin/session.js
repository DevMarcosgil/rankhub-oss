// Platform sessions: the cross-workspace operator overlay (migration 898).
// Leaf module (db + auth signing only) so app middleware can resolve a session on every
// request without an import cycle — same reason src/acting-as.js is a leaf.
//
// Three levels, assigned by the server from the entry path, never from a client value:
//   L1 read-only support view (4h) — writes refused by middleware, not by hiding buttons.
//   L2 assisted (min of 2h, support-grant expiry) — rides an existing support_access_grants row.
//   L3 break-glass write (30 min, non-renewable) — MFA re-challenge at entry, synthetic
//      actor platform:<admin id>, never a tenant user's row.
// Every session dies on: expiry, kill-switch epoch bump, operator session_version bump,
// operator leaving the allowlist, or grant revoke (L2). Tenant sessions are never touched.
import { q, one } from '../db.js';
import { signSession, readSession } from '../auth.js';
import { config } from '../config.js';
import { appendPlatformAudit } from './audit.js';
import { delegatedGrantFor } from './grants.js';

export const PLATFORM_COOKIE = 'rh_platform';
export const REASON_CODES = [
  'cant-sign-in', 'setup-help', 'billing-question', 'billing-fix', 'data-fix-guided',
  'stuck-job', 'stuck-ingest', 'stuck-approval', 'security-review', 'other',
];
export const LEVEL_MINUTES = { 1: 240, 2: 120, 3: 30 };

export class PlatformError extends Error {
  constructor(status, message) { super(message); this.statusCode = status; this.crm = true; }
}
export const pfFail = (status, message) => { throw new PlatformError(status, message); };

const int = (v, label) => {
  if (!['string', 'number'].includes(typeof v) || !/^[1-9]\d*$/.test(String(v)) || !Number.isSafeInteger(Number(v))) pfFail(400, 'Invalid ' + label + '.');
  return Number(v);
};

// The operator gate, mirroring platformOperator() in src/launch/platform-access.js plus
// the PLATFORM_ADMIN flag. Routes/middleware call this; it is the only way in.
export function isPlatformOperator(auth) {
  return config.platformAdmin === true &&
    auth?.kind === 'session' && !auth.internal && !auth.impersonator && !auth.support &&
    auth.workspace?.plan === 'internal' && auth.mfa === true && !!auth.user?.email_verified_at &&
    ['owner', 'admin'].includes(auth.user.role) && config.platformAdminUserIds.includes(auth.user.id) &&
    (auth.user.home_workspace_id == null || auth.user.home_workspace_id === auth.workspace.id);
}

async function currentEpoch() {
  let row = await one('SELECT sessions_epoch FROM platform_admin_state WHERE id = 1');
  if (!row) {
    // Self-seed: the migration inserts the singleton, but a wiped/reset state table
    // must not brick the feature — recreating epoch 1 is the same initial state.
    await q('INSERT IGNORE INTO platform_admin_state (id, sessions_epoch) VALUES (1, 1)');
    row = await one('SELECT sessions_epoch FROM platform_admin_state WHERE id = 1');
  }
  if (!row) pfFail(503, 'Platform admin state is not initialised.');
  return Number(row.sessions_epoch);
}

export async function targetWorkspace(workspaceId) {
  const ws = await one('SELECT id, name, plan FROM workspaces WHERE id = ? AND delete_requested_at IS NULL', [workspaceId]);
  if (!ws) pfFail(404, 'Workspace not found.');
  if (ws.plan === 'internal') pfFail(400, 'Platform sessions do not target the internal workspace.');
  return ws;
}

function checkReason(reasonCode, reasonNote, level) {
  if (!REASON_CODES.includes(reasonCode)) pfFail(400, 'Choose a reason code.');
  const note = typeof reasonNote === 'string' ? reasonNote.trim() : '';
  if (note.length > 500) pfFail(400, 'Reason note is too long.');
  if ((level >= 2 || reasonCode === 'other') && note.length < 3) pfFail(400, 'A short reason note is required at this level.');
  return note || null;
}

function setPlatformCookie(reply, session) {
  const token = signSession({
    plat: 1, psid: session.id, aid: session.admin_user_id, twid: session.target_workspace_id,
    lvl: session.level, epoch: Number(session.epoch), exp: new Date(session.expires_at).getTime(),
  });
  reply.setCookie(PLATFORM_COOKIE, token, {
    path: '/', httpOnly: true, sameSite: 'lax', secure: config.isProd(),
    maxAge: Math.max(1, Math.floor((new Date(session.expires_at).getTime() - Date.now()) / 1000)),
  });
}
export function clearPlatformCookie(reply) { reply.clearCookie(PLATFORM_COOKIE, { path: '/' }); }

// Start L1 or L3. L2 starts only through startAssistedSession (a live grant must exist).
// The audit row is written BEFORE the session row is returned to the caller; if the audit
// insert fails, startSession throws and no cookie is set (fail-closed).
export async function startSession(auth, { level, targetWorkspaceId, reasonCode, reasonNote, mfaOk = false, confirmName = null, ip = null, userAgent = null } = {}) {
  if (!isPlatformOperator(auth)) pfFail(403, 'Platform administrator access required.');
  if (![1, 3].includes(level)) pfFail(400, 'Level 2 starts from a support grant.');
  const twid = int(targetWorkspaceId, 'workspace');
  const target = await targetWorkspace(twid);
  const note = checkReason(reasonCode, reasonNote, level);
  if (level === 3) {
    if (!mfaOk) pfFail(403, 'Break-glass entry requires a fresh two-factor challenge.');
    if (confirmName !== target.name) pfFail(400, 'Type the workspace name exactly to confirm break-glass entry.');
  }
  const epoch = await currentEpoch();
  const minutes = LEVEL_MINUTES[level];
  const expires = new Date(Date.now() + minutes * 60000);
  const notice = level === 3 ? 'email' : 'security-page';
  const r = await q(
    `INSERT INTO platform_sessions
       (admin_user_id, admin_workspace_id, target_workspace_id, level, actor_role, reason_code, reason_note,
        epoch, actor_session_version, mfa_rechallenged_at, ip, user_agent, expires_at, tenant_notice)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [auth.user.id, auth.workspace.id, twid, level, 'super', reasonCode, note, epoch,
     Number(auth.user.session_version || 0), level === 3 ? new Date() : null,
     ip ? String(ip).slice(0, 45) : null, userAgent ? String(userAgent).slice(0, 255) : null, expires, notice],
  );
  const session = await one('SELECT * FROM platform_sessions WHERE id = ?', [r.insertId]);
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: twid,
    action: 'session.start', detail: { level, reason_code: reasonCode, expires_at: expires.toISOString() },
  });
  if (level === 1 || level === 2) {
    // D2: the tenant sees the visit on their own security surface (their row, their data).
    await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)',
      [twid, auth.user.id, 'security.platform.visit', session.id, `Platform support view (level ${level}, reason: ${reasonCode})`]).catch(() => {});
  }
  return session;
}

export async function startAssistedSession(auth, { targetWorkspaceId, reasonCode, reasonNote, ip = null, userAgent = null } = {}) {
  if (!isPlatformOperator(auth)) pfFail(403, 'Platform administrator access required.');
  const twid = int(targetWorkspaceId, 'workspace');
  await targetWorkspace(twid);
  const note = checkReason(reasonCode, reasonNote, 2);
  const grant = await one(
    `SELECT id, expires_at FROM support_access_grants
     WHERE workspace_id = ? AND grantee_user_id = ? AND revoked_at IS NULL AND expires_at > NOW(3)
     ORDER BY expires_at DESC LIMIT 1`, [twid, auth.user.id]);
  if (!grant) pfFail(403, 'Level 2 requires a live support grant from the workspace owner.');
  const epoch = await currentEpoch();
  const expires = new Date(Math.min(Date.now() + LEVEL_MINUTES[2] * 60000, new Date(grant.expires_at).getTime()));
  const r = await q(
    `INSERT INTO platform_sessions
       (admin_user_id, admin_workspace_id, target_workspace_id, level, actor_role, reason_code, reason_note,
        support_grant_id, epoch, actor_session_version, ip, user_agent, expires_at, tenant_notice)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [auth.user.id, auth.workspace.id, twid, 2, 'super', reasonCode, note, grant.id, epoch,
     Number(auth.user.session_version || 0), ip ? String(ip).slice(0, 45) : null,
     userAgent ? String(userAgent).slice(0, 255) : null, expires, 'security-page'],
  );
  const session = await one('SELECT * FROM platform_sessions WHERE id = ?', [r.insertId]);
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: twid,
    action: 'session.start', detail: { level: 2, reason_code: reasonCode, grant_id: grant.id, expires_at: expires.toISOString() },
  });
  return session;
}

// Delegated L1 (Phase 5): only the Platform User Admin role may open a
// platform session at all, only at L1 (read-only — the middleware write wall
// applies unchanged), and only into a workspace inside its assigned set.
// L2 and L3 stay Super-only: delegation stops at one level, and a delegated
// session can never become a write session. The row carries actor_role so
// resolution can re-check the grant on every request — revoke or expire the
// grant and the session dies at the next request, like every other kill path.
export async function startDelegatedSession(auth, { targetWorkspaceId, reasonCode, reasonNote, ip = null, userAgent = null } = {}) {
  const grant = delegatedGrantFor(auth);
  if (!grant) pfFail(403, 'Platform administrator access required.');
  if (grant.role !== 'user-admin') pfFail(403, 'Your delegated role cannot open platform sessions.');
  const twid = int(targetWorkspaceId, 'workspace');
  if (!grant.workspaces.has(twid)) pfFail(404, 'Workspace not found.');
  const target = await targetWorkspace(twid);
  const note = checkReason(reasonCode, reasonNote, 1);
  const epoch = await currentEpoch();
  const expires = new Date(Date.now() + LEVEL_MINUTES[1] * 60000);
  const r = await q(
    `INSERT INTO platform_sessions
       (admin_user_id, admin_workspace_id, target_workspace_id, level, actor_role, reason_code, reason_note,
        epoch, actor_session_version, ip, user_agent, expires_at, tenant_notice)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [auth.user.id, auth.workspace.id, twid, 1, grant.role, reasonCode, note, epoch,
     Number(auth.user.session_version || 0),
     ip ? String(ip).slice(0, 45) : null, userAgent ? String(userAgent).slice(0, 255) : null, expires, 'security-page'],
  );
  const session = await one('SELECT * FROM platform_sessions WHERE id = ?', [r.insertId]);
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: twid,
    action: 'session.start', detail: { level: 1, reason_code: reasonCode, actor_role: grant.role, expires_at: expires.toISOString() },
  });
  // D2, same as an operator L1: the tenant sees the visit on their own
  // security surface.
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)',
    [twid, auth.user.id, 'security.platform.visit', session.id, `Platform support view (level 1, reason: ${reasonCode})`]).catch(() => {});
  return session;
}

async function endRow(session, reason) {
  await q('UPDATE platform_sessions SET ended_at = NOW(3), ended_reason = ? WHERE id = ? AND ended_at IS NULL', [reason, session.id]);
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: session.admin_user_id, targetWorkspaceId: session.target_workspace_id,
    action: 'session.end', detail: { level: session.level, ended_reason: reason },
  }).catch(() => {});
}

export async function endSession(auth, sessionId, reply) {
  const session = await one('SELECT * FROM platform_sessions WHERE id = ? AND admin_user_id = ?', [int(sessionId, 'session'), auth.user.id]);
  if (!session || session.ended_at) pfFail(404, 'Open platform session not found.');
  await endRow(session, 'exit');
  if (reply) clearPlatformCookie(reply);
  return session;
}

// Per-request resolution. Returns the live session row or null. Any invalidity ends the
// row (with its reason) and audits the end; the request then proceeds as a normal one.
export async function resolvePlatformSession(req) {
  const token = req.cookies?.[PLATFORM_COOKIE];
  if (!token) return null;
  const payload = readSession(token);
  if (!payload?.plat || !Number.isSafeInteger(Number(payload.psid))) return null;
  const session = await one('SELECT * FROM platform_sessions WHERE id = ?', [Number(payload.psid)]);
  if (!session || session.ended_at) return null;
  const kill = async (reason) => { await endRow(session, reason); return null; };
  if (Number(payload.aid) !== Number(session.admin_user_id) || Number(payload.twid) !== Number(session.target_workspace_id)
    || Number(payload.lvl) !== Number(session.level) || Number(payload.epoch) !== Number(session.epoch)) return kill('epoch');
  if (new Date(session.expires_at).getTime() <= Date.now()) return kill('expired');
  if (Number(session.epoch) !== await currentEpoch()) return kill('kill-switch');
  const auth = req.auth;
  if (!auth || Number(auth.user?.id) !== Number(session.admin_user_id)) return kill('sv-bump');
  if (session.actor_role && session.actor_role !== 'super') {
    // Delegated session (Phase 5): the grant is re-resolved on every request.
    // It dies if the grant was revoked or expired, the role changed, or the
    // target workspace left the assigned set.
    const grant = delegatedGrantFor(auth);
    if (!grant || grant.role !== session.actor_role || !grant.workspaces.has(Number(session.target_workspace_id))) return kill('sv-bump');
  } else if (!isPlatformOperator(auth)) return kill('sv-bump');
  if (Number(auth.user.session_version || 0) !== Number(session.actor_session_version)) return kill('sv-bump');
  if (Number(session.level) === 2) {
    const grant = await one('SELECT id FROM support_access_grants WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND expires_at > NOW(3)', [session.support_grant_id, session.target_workspace_id]);
    if (!grant) return kill('grant-revoked');
  }
  return session;
}

export async function bumpKillSwitch(auth) {
  if (!isPlatformOperator(auth)) pfFail(403, 'Platform administrator access required.');
  // Fail-closed: the audit row lands first; if it cannot be written, the epoch does not move.
  await appendPlatformAudit({ adminUserId: auth.user.id, action: 'kill_switch.bump', detail: {} });
  await q('UPDATE platform_admin_state SET sessions_epoch = sessions_epoch + 1, epoch_bumped_at = NOW(3), epoch_bumped_by = ? WHERE id = 1', [auth.user.id]);
  const row = await one('SELECT sessions_epoch FROM platform_admin_state WHERE id = 1');
  return Number(row.sessions_epoch);
}

export { setPlatformCookie };
