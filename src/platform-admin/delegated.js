// Delegated platform roles at work (two-console admin layer Phase 5, P20):
// the scoped reads and lifecycle actions a Platform User Admin or Platform
// Help Desk may perform, and the scoped audit/tenant reads for all three
// delegated roles including the Platform Auditor.
//
// The rails mirror the Super path in users.js — fresh TOTP step-up at the
// action, a reason code, the Tier-3-style audit row written BEFORE the action,
// refusals audited too and counted toward the same hourly burst limit that
// surfaces in the failure queue — with three hard differences:
//   * No L3 session exists for a delegate and none is required: the grant
//     itself, checked fresh on every call, is the authority.
//   * Every target must sit inside the actor's assigned workspace set; a
//     person outside the set answers 404, indistinguishable from a person
//     who does not exist (negative guarantees 1+2). The internal workspace
//     is never a target, even if a grant names it (guarantee 5).
//   * The target class guard is stricter than the Super's: delegates act
//     ONLY on non-admin tenant users. Owners and workspace admins are
//     refused (R1's rank rule at the platform tier), and per RBAC §4.4 the
//     prohibition keys to the target's standing as an owner anywhere — a
//     person who is a mere member in the target workspace but owns another
//     workspace stays Super-only for resets.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { appendPlatformAudit } from './audit.js';
import { pfFail, REASON_CODES } from './session.js';
import { delegatedGrantFor, grantCan } from './grants.js';
import {
  applyPasswordReset, setForceChange, suspendUser, restoreUser,
  revokeUserKeys, userKeysAndSeats, seatBoundKeys, isEnvSyncedOwner,
} from '../user-lifecycle.js';

export const DELEGATED_RATE_PER_HOUR = 10;
const LIFECYCLE_ACTIONS = ['user.reset', 'user.force_change', 'user.suspend', 'user.restore', 'user.revoke_sessions'];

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

const inSet = (grant, workspaceId) => grant.workspaces.has(Number(workspaceId));
const setList = (grant) => [...grant.workspaces];

function requireGrant(auth, cap) {
  const grant = delegatedGrantFor(auth);
  if (!grant) pfFail(403, 'Platform administrator access required.');
  if (cap && !grantCan(grant, cap)) pfFail(403, 'Your delegated role does not include this.');
  return grant;
}

async function auditRefusal(auth, grant, u, action, reason) {
  await appendPlatformAudit({
    adminUserId: auth.user.id, targetWorkspaceId: u ? Number(u.workspace_id) : null,
    action, detail: { target_user_id: u ? Number(u.id) : null, outcome: 'refused', reason, actor_role: grant.role },
  }).catch(() => {});
}

// Same burst discipline as the Super path: successes AND refusals count, and
// the rows land under the same action names, so the failure queue (P22)
// shows a delegated burst exactly like an operator burst.
async function checkRateLimit(auth, grant, u, action) {
  const row = await one(
    `SELECT COUNT(*) AS n FROM platform_audit_log
     WHERE admin_user_id = ? AND action IN (${LIFECYCLE_ACTIONS.map(() => '?').join(',')})
       AND created_at > DATE_SUB(NOW(3), INTERVAL 1 HOUR)`, [auth.user.id, ...LIFECYCLE_ACTIONS]);
  if (Number(row?.n || 0) >= DELEGATED_RATE_PER_HOUR) {
    await auditRefusal(auth, grant, u, action, 'rate-limited');
    pfFail(429, 'Too many user lifecycle actions in the last hour. The burst is in the failure queue.');
  }
}

// ------------------------------------------------------------- scoped reads

export async function delegatedDirectory(auth, { query = '', page: pageRaw = 1 } = {}) {
  const grant = requireGrant(auth, 'directory');
  const needle = String(query || '').trim();
  if (needle.length < 2) return { users: [], hint: 'Type at least two characters of a name or email.' };
  const like = '%' + needle.replace(/[%_]/g, '') + '%';
  const per = 50;
  const offset = (Math.min(Math.max(Number(pageRaw) || 1, 1), 1000) - 1) * per;
  const ids = setList(grant);
  const rows = await q(
    `SELECT u.*, w.name AS workspace_name, w.plan AS workspace_plan
     FROM users u JOIN workspaces w ON w.id = u.workspace_id
     WHERE w.delete_requested_at IS NULL AND w.plan <> 'internal' AND u.workspace_id IN (${ids.map(() => '?').join(',')})
       AND (u.email LIKE ? OR u.name LIKE ?)
     ORDER BY u.email ASC LIMIT ${per} OFFSET ${offset}`, [...ids, like, like]);
  await appendPlatformAudit({ adminUserId: auth.user.id, action: 'view.user_directory', detail: { count: rows.length, actor_role: grant.role } });
  return { users: rows.map(shapeUser) };
}

export async function delegatedUserRecord(auth, userIdRaw) {
  const grant = requireGrant(auth, 'record');
  const userId = int(userIdRaw, 'user');
  const u = await one(
    `SELECT u.*, w.name AS workspace_name, w.plan AS workspace_plan
     FROM users u JOIN workspaces w ON w.id = u.workspace_id WHERE u.id = ?`, [userId]);
  if (!u || !inSet(grant, u.workspace_id) || u.workspace_plan === 'internal') pfFail(404, 'That person was not found.');
  const [memberships, keys, seatBound, events, resets] = await Promise.all([
    q(`SELECT m.workspace_id, w.name AS workspace_name, m.role FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name`, [userId]),
    userKeysAndSeats(userId, u.workspace_id),
    seatBoundKeys(userId, u.workspace_id),
    q('SELECT id, outcome, reason, ip, created_at FROM sign_in_events WHERE workspace_id = ? AND user_id = ? ORDER BY id DESC LIMIT 20', [u.workspace_id, userId]),
    q(`SELECT id, created_via, created_at, expires_at, consumed_at FROM user_reset_tokens
       WHERE workspace_id = ? AND user_id = ? ORDER BY id DESC LIMIT 5`, [u.workspace_id, userId]),
  ]);
  await appendPlatformAudit({ adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id, action: 'view.user_record', detail: { target_user_id: userId, actor_role: grant.role } });
  return {
    user: shapeUser(u),
    workspace: { id: Number(u.workspace_id), name: u.workspace_name, plan: u.workspace_plan },
    memberships: memberships.map((m) => ({ workspace_id: Number(m.workspace_id), workspace_name: m.workspace_name, role: m.role })),
    keys, seat_bound_keys: seatBound, sign_in_events: events, resets,
  };
}

// Tenant health for the assigned set only (the D10 surface: counts and
// sign-in state, never business content).
export async function delegatedTenantList(auth, { p = 1 } = {}) {
  const grant = requireGrant(auth, 'tenants');
  const per = 50;
  const pg = Math.min(Math.max(Number(p) || 1, 1), 1000);
  const offset = (pg - 1) * per;
  const ids = setList(grant);
  const rows = await q(
    `SELECT w.id, w.name, w.plan, w.created_at,
       (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.id) AS member_count,
       (SELECT COUNT(*) FROM projects pr WHERE pr.workspace_id = w.id) AS project_count,
       (SELECT MAX(u.last_login_at) FROM users u WHERE u.workspace_id = w.id) AS last_login_at
     FROM workspaces w
     WHERE w.plan <> 'internal' AND w.delete_requested_at IS NULL AND w.id IN (${ids.map(() => '?').join(',')})
     ORDER BY w.id ASC LIMIT ${per} OFFSET ${offset}`, ids);
  await appendPlatformAudit({ adminUserId: auth.user.id, action: 'view.tenant_list', detail: { page: pg, count: rows.length, actor_role: grant.role } });
  return rows;
}

export function delegatedTenantInSet(auth, workspaceIdRaw) {
  const grant = requireGrant(auth, 'tenants');
  const workspaceId = int(workspaceIdRaw, 'workspace');
  if (!inSet(grant, workspaceId)) pfFail(404, 'Workspace not found.');
  return { grant, workspaceId };
}

// Audit reads, scoped per the matrix: User Admin sees its own actions plus
// its assigned set; the Auditor sees its assigned set; the Help Desk sees
// only its own actions.
export async function delegatedAuditList(auth, { targetWorkspaceId = null, before = null } = {}) {
  const grant = delegatedGrantFor(auth);
  if (!grant) pfFail(403, 'Platform administrator access required.');
  const lim = 50;
  const beforeId = before ? int(before, 'audit cursor') : null;
  if (grantCan(grant, 'audit_set')) {
    const ids = setList(grant);
    let filterWs = targetWorkspaceId ? int(targetWorkspaceId, 'workspace') : null;
    if (filterWs !== null && !inSet(grant, filterWs)) return [];
    return q(
      `SELECT id, session_id, admin_user_id, target_workspace_id, action, detail, created_at
       FROM platform_audit_log
       WHERE (target_workspace_id IN (${ids.map(() => '?').join(',')}) OR admin_user_id = ?)
         AND (? IS NULL OR target_workspace_id = ?) AND (? IS NULL OR id < ?)
       ORDER BY id DESC LIMIT ${lim}`,
      [...ids, auth.user.id, filterWs, filterWs, beforeId, beforeId]);
  }
  if (grantCan(grant, 'audit_own')) {
    return q(
      `SELECT id, session_id, admin_user_id, target_workspace_id, action, detail, created_at
       FROM platform_audit_log
       WHERE admin_user_id = ? AND (? IS NULL OR target_workspace_id = ?) AND (? IS NULL OR id < ?)
       ORDER BY id DESC LIMIT ${lim}`,
      [auth.user.id, targetWorkspaceId ? int(targetWorkspaceId, 'workspace') : null, targetWorkspaceId ? int(targetWorkspaceId, 'workspace') : null, beforeId, beforeId]);
  }
  pfFail(403, 'Your delegated role does not include this.');
}

// ------------------------------------------------------- lifecycle actions

// The shared gate. Capability first (audited, no target learned), then the
// 404-shape set check, then the target-class guard.
async function gateDelegated(auth, cap, userIdRaw, reasonCode, action) {
  const grant = delegatedGrantFor(auth);
  if (!grant) pfFail(403, 'Platform administrator access required.');
  if (!grantCan(grant, cap)) {
    await appendPlatformAudit({
      adminUserId: auth.user.id, action,
      detail: { outcome: 'refused', reason: 'role-capability', actor_role: grant.role },
    }).catch(() => {});
    pfFail(403, 'Your delegated role does not include this action.');
  }
  if (!REASON_CODES.includes(reasonCode)) pfFail(400, 'Choose a reason code.');
  const userId = int(userIdRaw, 'user');
  const u = await one(
    `SELECT u.*, w.name AS workspace_name, w.plan AS workspace_plan
     FROM users u JOIN workspaces w ON w.id = u.workspace_id WHERE u.id = ?`, [userId]);
  if (!u || !inSet(grant, u.workspace_id) || u.workspace_plan === 'internal') pfFail(404, 'That person was not found.');
  return { grant, u };
}

async function guardTargetClass(auth, grant, u, action) {
  // Guarantee 5, delegate form: a platform admin is never touched from a
  // console — the internal-workspace 404 above is the first wall, this is
  // the backstop, exactly as on the Super path.
  if (config.platformAdminUserIds.includes(Number(u.id))) return 'platform-admin';
  if (isEnvSyncedOwner(u)) return 'env-synced';
  if (Number(u.id) === Number(auth.user.id)) return 'self';
  // Non-admin tenant users only: the target's role in their own workspace…
  if (['owner', 'admin'].includes(u.role)) return 'admin-target';
  // …and §4.4: an owner membership anywhere makes the account Super-only,
  // even when the person is a mere member in the workspace being acted on.
  const owns = await one("SELECT workspace_id FROM workspace_members WHERE user_id = ? AND role = 'owner' LIMIT 1", [u.id]);
  if (owns) return 'owner-elsewhere';
  return null;
}

const BLOCKED_MESSAGES = {
  'platform-admin': 'A platform administrator\'s password cannot be reset from a console. Break-glass is the only path.',
  'env-synced': 'This account\'s password is set by the server environment (OWNER_PASSWORD) and would revert at the next restart. Change it in the environment, not here.',
  'self': 'Use your own account page to change your password.',
  'admin-target': 'Delegated roles act only on non-admin tenant users. Owners and workspace admins are handled by the workspace owner or the platform Super.',
  'owner-elsewhere': 'This person owns another workspace, so their account is Super-only for lifecycle actions.',
};

async function guardOrRefuse(auth, grant, u, action) {
  const blocked = await guardTargetClass(auth, grant, u, action);
  if (blocked) {
    await auditRefusal(auth, grant, u, action, blocked);
    pfFail(blocked === 'self' ? 400 : 403, BLOCKED_MESSAGES[blocked]);
  }
}

async function requireStepUp(auth, grant, u, action, mfaOk, label) {
  if (!mfaOk) {
    await auditRefusal(auth, grant, u, action, 'no-step-up');
    pfFail(403, label + ' requires a fresh two-factor code.');
  }
}

export async function delegatedResetUser(auth, { userId, reasonCode, keepKeys = true, mfaOk = false } = {}) {
  const { grant, u } = await gateDelegated(auth, 'reset', userId, reasonCode, 'user.reset');
  await requireStepUp(auth, grant, u, 'user.reset', mfaOk, 'Password reset');
  await guardOrRefuse(auth, grant, u, 'user.reset');
  if (u.deleted_at) { await auditRefusal(auth, grant, u, 'user.reset', 'deleted'); pfFail(409, 'That person is deleted. Restore them first.'); }
  await checkRateLimit(auth, grant, u, 'user.reset');
  await appendPlatformAudit({
    adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.reset', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode, keep_keys: !!keepKeys, actor_role: grant.role },
  });
  const { credential, expiresAt } = await applyPasswordReset(u.id, {
    workspaceId: u.workspace_id, actorId: auth.user.id, via: 'platform', note: `reset by platform ${grant.role} (delegated)`,
  });
  let revoked = null;
  if (!keepKeys) revoked = await revokeUserKeys(u.id, u.workspace_id);
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)',
    [u.workspace_id, auth.user.id, 'security.platform.reset', u.id, `Platform ${grant.role} reset ${u.email}'s password (reason: ${reasonCode})`]).catch(() => {});
  return { credential, expiresAt, user: { id: Number(u.id), email: u.email }, revoked };
}

export async function delegatedForceChangeUser(auth, { userId, reasonCode, mfaOk = false } = {}) {
  const { grant, u } = await gateDelegated(auth, 'force_change', userId, reasonCode, 'user.force_change');
  await requireStepUp(auth, grant, u, 'user.force_change', mfaOk, 'Force-change');
  await guardOrRefuse(auth, grant, u, 'user.force_change');
  if (u.deleted_at) pfFail(409, 'That person is deleted. Restore them first.');
  await checkRateLimit(auth, grant, u, 'user.force_change');
  await appendPlatformAudit({
    adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.force_change', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode, actor_role: grant.role },
  });
  await setForceChange(u.id, { note: `change required by platform ${grant.role} (delegated)` });
  return { ok: true };
}

export async function delegatedSuspendUser(auth, { userId, reasonCode, mfaOk = false } = {}) {
  const { grant, u } = await gateDelegated(auth, 'suspend', userId, reasonCode, 'user.suspend');
  await requireStepUp(auth, grant, u, 'user.suspend', mfaOk, 'Suspend');
  await guardOrRefuse(auth, grant, u, 'user.suspend');
  if (u.deleted_at) pfFail(409, 'That person is deleted.');
  await checkRateLimit(auth, grant, u, 'user.suspend');
  await appendPlatformAudit({
    adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.suspend', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode, actor_role: grant.role },
  });
  await suspendUser(u.id, { actorId: auth.user.id });
  return { ok: true };
}

export async function delegatedRestoreUser(auth, { userId, reasonCode, mfaOk = false } = {}) {
  const { grant, u } = await gateDelegated(auth, 'restore', userId, reasonCode, 'user.restore');
  await requireStepUp(auth, grant, u, 'user.restore', mfaOk, 'Restore');
  await guardOrRefuse(auth, grant, u, 'user.restore');
  if (u.deleted_at) pfFail(409, 'That person is deleted. Restore the deletion from the workspace instead.');
  await checkRateLimit(auth, grant, u, 'user.restore');
  await appendPlatformAudit({
    adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.restore', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode, actor_role: grant.role },
  });
  await restoreUser(u.id, { actorId: auth.user.id });
  return { ok: true };
}

export async function delegatedRevokeUserSessions(auth, { userId, reasonCode, mfaOk = false } = {}) {
  const { grant, u } = await gateDelegated(auth, 'revoke_sessions', userId, reasonCode, 'user.revoke_sessions');
  await requireStepUp(auth, grant, u, 'user.revoke_sessions', mfaOk, 'Revoke sessions');
  await guardOrRefuse(auth, grant, u, 'user.revoke_sessions');
  if (u.deleted_at) pfFail(409, 'That person is deleted.');
  await checkRateLimit(auth, grant, u, 'user.revoke_sessions');
  await appendPlatformAudit({
    adminUserId: auth.user.id, targetWorkspaceId: u.workspace_id,
    action: 'user.revoke_sessions', detail: { target_user_id: Number(u.id), outcome: 'ok', reason_code: reasonCode, actor_role: grant.role },
  });
  await q('UPDATE users SET session_version = session_version + 1 WHERE id = ? AND workspace_id = ?', [u.id, u.workspace_id]);
  return { ok: true };
}
