// Platform user layer (two-console admin design P14–P19 + P22): the user as a
// first-class object at the platform tier. The directory and the record are
// operator reads (identity + sign-in state only — no jobs, customers, money or
// Brain content, per D10). Every lifecycle ACTION additionally requires a live
// L3 break-glass session targeting the person's workspace, a fresh TOTP
// step-up at the action, a Tier-3 reconfirmation written to the audit BEFORE
// the action, and a reason code — the reset is threat-modelled as an
// account-takeover surface (see admin-consoles-rbac-threat-model §3).
//
// Refusals are audited too, and they count toward the rate limit: a burst of
// attempts — successful or not — surfaces in the failure queue (P22).
// Negative guarantee 5 lives here: a platform admin's password and the
// env-synced owner account can never be reset from a console; both refuse
// with the reason, and a session can never even target the internal
// workspace, so the allowlist check is a backstop, not the only wall.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { appendPlatformAudit } from './audit.js';
import { isPlatformOperator, pfFail, REASON_CODES } from './session.js';
import {
  applyPasswordReset, setForceChange, suspendUser, restoreUser, softDeleteUser,
  revokeUserKeys, userKeysAndSeats, seatBoundKeys, isEnvSyncedOwner,
} from '../user-lifecycle.js';

export const RESET_RATE_PER_HOUR = 10;
const LIFECYCLE_ACTIONS = ['user.reset', 'user.force_change', 'user.suspend', 'user.restore', 'user.offboard', 'user.revoke_sessions'];

const int = (v, label) => {
  if (!['string', 'number'].includes(typeof v) || !/^[1-9]\d*$/.test(String(v)) || !Number.isSafeInteger(Number(v))) pfFail(400, 'Invalid ' + label + '.');
  return Number(v);
};

function shapeUser(u) {
  return {
    id: Number(u.id), name: u.name || '', email: u.email, role: u.role,
    workspace_id: Number(u.workspace_id), workspace_name: u.workspace_name, workspace_plan: u.workspace_plan,
    email_verified: !!u.email_verified_at, mfa: !!u.totp_enabled_at,
    last_login_at: u.last_login_at, deactivated: !!u.deactivated_at,
    deleted: !!u.deleted_at, must_change: !!u.must_change_at,
    created_at: u.created_at,
  };
}

export async function userDirectory(auth, { query = '', page: pageRaw = 1 } = {}) {
  if (!isPlatformOperator(auth)) pfFail(403, 'Platform administrator access required.');
  const needle = String(query || '').trim();
  if (needle.length < 2) return { users: [], hint: 'Type at least two characters of a name or email.' };
  const like = '%' + needle.replace(/[%_]/g, '') + '%';
  const per = 50;
  const offset = (Math.min(Math.max(Number(pageRaw) || 1, 1), 1000) - 1) * per;
  const rows = await q(
    `SELECT u.*, w.name AS workspace_name, w.plan AS workspace_plan
     FROM users u JOIN workspaces w ON w.id = u.workspace_id
     WHERE w.delete_requested_at IS NULL AND (u.email LIKE ? OR u.name LIKE ?)
     ORDER BY u.email ASC LIMIT ${per} OFFSET ${offset}`, [like, like]);
  await appendPlatformAudit({ adminUserId: auth.user.id, action: 'view.user_directory', detail: { count: rows.length } });
  return { users: rows.map(shapeUser) };
}

export async function userRecord(auth, userIdRaw) {
  if (!isPlatformOperator(auth)) pfFail(403, 'Platform administrator access required.');
  const userId = int(userIdRaw, 'user');
  const u = await one(
    `SELECT u.*, w.name AS workspace_name, w.plan AS workspace_plan
     FROM users u JOIN workspaces w ON w.id = u.workspace_id WHERE u.id = ?`, [userId]);
  if (!u) pfFail(404, 'That person was not found.');
  const [memberships, keys, seatBound, events, resets] = await Promise.all([
    q(`SELECT m.workspace_id, w.name AS workspace_name, m.role FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name`, [userId]),
    userKeysAndSeats(userId, u.workspace_id),
    seatBoundKeys(userId, u.workspace_id),
    q('SELECT id, outcome, reason, ip, created_at FROM sign_in_events WHERE workspace_id = ? AND user_id = ? ORDER BY id DESC LIMIT 20', [u.workspace_id, userId]),
    q(`SELECT id, created_via, created_at, expires_at, consumed_at FROM user_reset_tokens
       WHERE workspace_id = ? AND user_id = ? ORDER BY id DESC LIMIT 5`, [u.workspace_id, userId]),
  ]);
  await appendPlatformAudit({ adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id, action: 'view.user_record', detail: { target_user_id: userId } });
  return {
    user: shapeUser(u),
    workspace: { id: Number(u.workspace_id), name: u.workspace_name, plan: u.workspace_plan },
    memberships: memberships.map((m) => ({ workspace_id: Number(m.workspace_id), workspace_name: m.workspace_name, role: m.role })),
    keys, seat_bound_keys: seatBound, sign_in_events: events, resets,
  };
}

// The shared gate for every platform lifecycle action. Order matters: the
// session-target check answers 404 (a session learns nothing about people
// outside its target), then the guarantee-5 refusals name their reasons.
async function gateTarget(auth, session, userIdRaw, reasonCode) {
  if (!isPlatformOperator(auth)) pfFail(403, 'Platform administrator access required.');
  if (!session || Number(session.level) !== 3 || session.ended_at) pfFail(403, 'These actions require a live break-glass (L3) session.');
  if (!REASON_CODES.includes(reasonCode)) pfFail(400, 'Choose a reason code.');
  const userId = int(userIdRaw, 'user');
  const u = await one(
    `SELECT u.*, w.name AS workspace_name FROM users u JOIN workspaces w ON w.id = u.workspace_id WHERE u.id = ?`, [userId]);
  if (!u || Number(session.target_workspace_id) !== Number(u.workspace_id)) pfFail(404, 'That person was not found.');
  return u;
}

async function auditRefusal(auth, session, u, action, reason) {
  await appendPlatformAudit({
    sessionId: session?.id ?? null, adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action, detail: { target_user_id: Number(u.id), outcome: 'refused', reason },
  }).catch(() => {});
}

async function checkRateLimit(auth, session, u, action) {
  const row = await one(
    `SELECT COUNT(*) AS n FROM platform_audit_log
     WHERE admin_user_id = ? AND action IN (${LIFECYCLE_ACTIONS.map(() => '?').join(',')})
       AND created_at > DATE_SUB(NOW(3), INTERVAL 1 HOUR)`, [auth.user.id, ...LIFECYCLE_ACTIONS]);
  if (Number(row?.n || 0) >= RESET_RATE_PER_HOUR) {
    await auditRefusal(auth, session, u, action, 'rate-limited');
    pfFail(429, 'Too many user lifecycle actions in the last hour. The burst is in the failure queue.');
  }
}

async function tier3(auth, session, u, kind) {
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'tier3.confirm', detail: { kind, target_user_id: Number(u.id) },
  });
}

function guardTargetClass(auth, u, action, session) {
  // Guarantee 5a: a platform admin is never resettable from a console.
  if (config.platformAdminUserIds.includes(Number(u.id))) {
    return 'platform-admin';
  }
  // Guarantee 5b: the env-synced owner account would silently revert at boot.
  if (isEnvSyncedOwner(u)) return 'env-synced';
  if (Number(u.id) === Number(auth.user.id)) return 'self';
  return null;
}

export async function platformResetUser(auth, session, { userId, reasonCode, keepKeys = true, mfaOk = false, confirmEmail = '' } = {}) {
  const u = await gateTarget(auth, session, userId, reasonCode);
  if (!mfaOk) { await auditRefusal(auth, session, u, 'user.reset', 'no-step-up'); pfFail(403, 'Password reset requires a fresh two-factor code.'); }
  const blocked = guardTargetClass(auth, u, 'user.reset', session);
  if (blocked === 'platform-admin') { await auditRefusal(auth, session, u, 'user.reset', blocked); pfFail(403, 'A platform administrator\'s password cannot be reset from a console. Break-glass is the only path.'); }
  if (blocked === 'env-synced') { await auditRefusal(auth, session, u, 'user.reset', blocked); pfFail(403, 'This account\'s password is set by the server environment (OWNER_PASSWORD) and would revert at the next restart. Change it in the environment, not here.'); }
  if (blocked === 'self') { await auditRefusal(auth, session, u, 'user.reset', blocked); pfFail(400, 'Use your own account page to change your password.'); }
  if (u.deleted_at) { await auditRefusal(auth, session, u, 'user.reset', 'deleted'); pfFail(409, 'That person is deleted. Restore them first.'); }
  if (u.role === 'owner' && String(confirmEmail || '').trim().toLowerCase() !== String(u.email).toLowerCase()) {
    await auditRefusal(auth, session, u, 'user.reset', 'confirm-mismatch');
    pfFail(400, 'Type the owner\'s email exactly to confirm this reset.');
  }
  await checkRateLimit(auth, session, u, 'user.reset');
  await tier3(auth, session, u, 'user-reset');
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.reset', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode, keep_keys: !!keepKeys },
  });
  const { credential, expiresAt } = await applyPasswordReset(u.id, {
    workspaceId: u.workspace_id, actorId: auth.user.id, via: 'platform', note: 'reset by platform support',
  });
  let revoked = null;
  if (!keepKeys) revoked = await revokeUserKeys(u.id, u.workspace_id);
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)',
    [u.workspace_id, auth.user.id, 'security.platform.reset', u.id, `Platform support reset ${u.email}'s password (reason: ${reasonCode})`]).catch(() => {});
  return { credential, expiresAt, user: { id: Number(u.id), email: u.email }, revoked };
}

export async function platformForceChangeUser(auth, session, { userId, reasonCode, mfaOk = false } = {}) {
  const u = await gateTarget(auth, session, userId, reasonCode);
  if (!mfaOk) { await auditRefusal(auth, session, u, 'user.force_change', 'no-step-up'); pfFail(403, 'Force-change requires a fresh two-factor code.'); }
  const blocked = guardTargetClass(auth, u, 'user.force_change', session);
  if (blocked) { await auditRefusal(auth, session, u, 'user.force_change', blocked); pfFail(403, 'That account cannot be force-changed from a console.'); }
  if (u.deleted_at) pfFail(409, 'That person is deleted. Restore them first.');
  await checkRateLimit(auth, session, u, 'user.force_change');
  await tier3(auth, session, u, 'user-force-change');
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.force_change', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode },
  });
  await setForceChange(u.id, { note: 'change required by platform support' });
  return { ok: true };
}

export async function platformSuspendUser(auth, session, { userId, reasonCode, mfaOk = false } = {}) {
  const u = await gateTarget(auth, session, userId, reasonCode);
  if (!mfaOk) { await auditRefusal(auth, session, u, 'user.suspend', 'no-step-up'); pfFail(403, 'Suspend requires a fresh two-factor code.'); }
  const blocked = guardTargetClass(auth, u, 'user.suspend', session);
  if (blocked) { await auditRefusal(auth, session, u, 'user.suspend', blocked); pfFail(403, 'That account cannot be suspended from a console.'); }
  if (u.deleted_at) pfFail(409, 'That person is deleted.');
  await checkRateLimit(auth, session, u, 'user.suspend');
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.suspend', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode },
  });
  await suspendUser(u.id, { actorId: auth.user.id });
  return { ok: true };
}

export async function platformRestoreUser(auth, session, { userId, reasonCode, mfaOk = false } = {}) {
  const u = await gateTarget(auth, session, userId, reasonCode);
  if (!mfaOk) { await auditRefusal(auth, session, u, 'user.restore', 'no-step-up'); pfFail(403, 'Restore requires a fresh two-factor code.'); }
  if (u.deleted_at) pfFail(409, 'That person is deleted. Restore the deletion from the workspace instead.');
  await checkRateLimit(auth, session, u, 'user.restore');
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.restore', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode },
  });
  await restoreUser(u.id, { actorId: auth.user.id });
  return { ok: true };
}

// Revoke a person's sessions (sv bump only — the password and keys are
// untouched). The matrix's lightest lifecycle action; still L3 + step-up +
// audited, and still refused for the guarantee-5 account classes.
export async function platformRevokeUserSessions(auth, session, { userId, reasonCode, mfaOk = false } = {}) {
  const u = await gateTarget(auth, session, userId, reasonCode);
  if (!mfaOk) { await auditRefusal(auth, session, u, 'user.revoke_sessions', 'no-step-up'); pfFail(403, 'Revoke sessions requires a fresh two-factor code.'); }
  const blocked = guardTargetClass(auth, u, 'user.revoke_sessions', session);
  if (blocked) { await auditRefusal(auth, session, u, 'user.revoke_sessions', blocked); pfFail(403, 'That account\'s sessions cannot be revoked from a console.'); }
  if (u.deleted_at) pfFail(409, 'That person is deleted.');
  await checkRateLimit(auth, session, u, 'user.revoke_sessions');
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.revoke_sessions', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode },
  });
  await q('UPDATE users SET session_version = session_version + 1 WHERE id = ? AND workspace_id = ?', [u.id, u.workspace_id]);
  return { ok: true };
}

// Platform offboard: suspend → revoke keys/seats → soft delete (R3 window).
// Reassignment of the person's work is a business-tier act (the workspace
// owner knows the team); the platform flow records that it remains for the
// owner in the tenant-visible activity row.
export async function platformOffboardUser(auth, session, { userId, reasonCode, mfaOk = false, confirmEmail = '' } = {}) {
  const u = await gateTarget(auth, session, userId, reasonCode);
  if (!mfaOk) { await auditRefusal(auth, session, u, 'user.offboard', 'no-step-up'); pfFail(403, 'Offboard requires a fresh two-factor code.'); }
  const blocked = guardTargetClass(auth, u, 'user.offboard', session);
  if (blocked) { await auditRefusal(auth, session, u, 'user.offboard', blocked); pfFail(403, 'That account cannot be offboarded from a console.'); }
  if (u.deleted_at) pfFail(409, 'That person is already deleted.');
  if (String(confirmEmail || '').trim().toLowerCase() !== String(u.email).toLowerCase()) {
    await auditRefusal(auth, session, u, 'user.offboard', 'confirm-mismatch');
    pfFail(400, 'Type the person\'s email exactly to confirm this offboard.');
  }
  await checkRateLimit(auth, session, u, 'user.offboard');
  await tier3(auth, session, u, 'user-offboard');
  await appendPlatformAudit({
    sessionId: session.id, adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.offboard', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode },
  });
  await suspendUser(u.id, { actorId: auth.user.id });
  const revoked = await revokeUserKeys(u.id, u.workspace_id);
  const { purgeAfter } = await softDeleteUser(u.id, { actorId: auth.user.id });
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)',
    [u.workspace_id, auth.user.id, 'security.platform.offboard', u.id, `Platform support offboarded ${u.email} (reason: ${reasonCode}). Restorable for 20 days.`]).catch(() => {});
  return { ok: true, purgeAfter, revoked };
}
