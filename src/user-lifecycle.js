// src/user-lifecycle.js — the shared user-lifecycle substrate for the two admin
// consoles (Platform Console + Business Console, migration 914). Built once,
// scoped twice: the platform tier (src/platform-admin/users.js) and the business
// tier (src/business-admin.js) both call these primitives and add their own
// gates, rank rules and audit around them. This module decides nothing about
// WHO may act — it only performs the mechanics safely:
//
//   * A password reset hands over a ONE-TIME credential: the credential becomes
//     the account password (scrypt hash at rest), its SHA-256 is recorded in
//     user_reset_tokens, the plaintext exists only in the return value, it
//     dies in ~1 hour (refused at login), every live session dies in the same
//     update (session_version bump), and the account is walled into the
//     change-password surface until the person chooses their own password
//     (must_change_at, enforced by middleware in src/app.js).
//   * Suspend/restore rides the shipped deactivated_at primitive.
//   * Offboard's delete step is a SOFT delete (ruling R3): the row keeps its
//     role + a JSON snapshot of its memberships for a 20-day restore window;
//     only the window's expiry makes it permanent (purge is a separate job).
//   * Sign-in failures land in sign_in_events so an owner can see why a
//     teammate cannot sign in. No password is ever recorded anywhere here.
import crypto from 'node:crypto';
import { q, one } from './db.js';
import { hashPassword, randomPassword } from './auth.js';
import { config } from './config.js';

export const RESTORE_WINDOW_DAYS = 20;
export const RESET_CREDENTIAL_MINUTES = 60;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const lifecycleError = (statusCode, message) => Object.assign(new Error(message), { statusCode, crm: true });
export const lcFail = (statusCode, message) => { throw lifecycleError(statusCode, message); };

// The bootstrap owner row (src/bootstrap.js) is re-synced from OWNER_PASSWORD
// on every boot, so a console reset of THAT account would silently revert.
// Callers must refuse it with the reason shown (negative guarantee 5).
export function isEnvSyncedOwner(user) {
  return !!user && user.role === 'owner' && !!config.owner?.email
    && String(user.email || '').toLowerCase() === String(config.owner.email).toLowerCase();
}

// The target's live keys and seat bindings, for the reset confirm screen: a
// reset for a compromised account pairs naturally with key revocation, so the
// person confirming sees exactly what is live before they choose. Scoped to
// the workspace the console is acting in (the record's workspace).
export async function userKeysAndSeats(userId, workspaceId) {
  const rows = await q(
    `SELECT id, name, prefix, scopes, revoked_at, expires_at, created_at FROM api_keys
     WHERE workspace_id = ? AND created_by = ? ORDER BY revoked_at IS NOT NULL, id DESC LIMIT 50`, [workspaceId, userId]).catch(() => []);
  return rows.map((r) => {
    let seat = null;
    try {
      const entries = Array.isArray(r.scopes) ? r.scopes : JSON.parse(r.scopes || '[]');
      const hit = (Array.isArray(entries) ? entries : []).map(String).find((s) => /^seat:\d+$/.test(s.trim()));
      if (hit) seat = Number(hit.trim().slice(5));
    } catch { /* a malformed scopes value shows as an unbound key */ }
    return {
      id: Number(r.id), name: r.name || '', prefix: r.prefix || '',
      seat_user_id: seat, live: !r.revoked_at && (!r.expires_at || new Date(r.expires_at).getTime() > Date.now()),
      revoked_at: r.revoked_at, expires_at: r.expires_at, created_at: r.created_at,
    };
  });
}

// Keys bound to a seat (the key acts AS this user) — the kill-switch surface.
export async function seatBoundKeys(userId, workspaceId) {
  const rows = await q(
    `SELECT id, name, prefix, scopes, revoked_at FROM api_keys
     WHERE workspace_id = ? AND revoked_at IS NULL AND CAST(scopes AS CHAR) LIKE ? LIMIT 50`, [workspaceId, `%"seat:${Number(userId)}"%`]).catch(() => []);
  return rows.filter((r) => {
    try {
      const entries = Array.isArray(r.scopes) ? r.scopes : JSON.parse(r.scopes || '[]');
      return (Array.isArray(entries) ? entries : []).map(String).some((s) => s.trim() === `seat:${Number(userId)}`);
    } catch { return false; }
  }).map((r) => ({ id: Number(r.id), name: r.name || '', prefix: r.prefix || '' }));
}

export async function revokeUserKeys(userId, workspaceId, { includeSeatBound = true } = {}) {
  const own = await q('UPDATE api_keys SET revoked_at = COALESCE(revoked_at, NOW()) WHERE workspace_id = ? AND created_by = ?', [workspaceId, userId]);
  let bound = 0;
  if (includeSeatBound) {
    const keys = await seatBoundKeys(userId, workspaceId);
    for (const k of keys) { await q('UPDATE api_keys SET revoked_at = NOW() WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL', [workspaceId, k.id]); bound++; }
  }
  return { own: own.affectedRows || 0, seatBound: bound };
}

// ------------------------------------------------------------------ reset
// Sets a one-time credential as the account's password and returns the
// plaintext ONCE. The caller shows it once, hands it over personally, and
// never stores or emails it. Sessions die in the same statement.
export async function applyPasswordReset(userId, { workspaceId, actorId = null, via = 'business', note = 'reset by an admin' } = {}) {
  const user = await one('SELECT id, workspace_id FROM users WHERE id = ? AND workspace_id = ?', [userId, workspaceId]);
  if (!user) lcFail(404, 'That person was not found.');
  const credential = randomPassword(24);
  const expiresAt = new Date(Date.now() + RESET_CREDENTIAL_MINUTES * 60000);
  await q(
    `UPDATE users SET password_hash = ?, must_change_at = NOW(3), must_change_note = ?,
       reset_expires_at = ?, session_version = session_version + 1 WHERE id = ?`,
    [hashPassword(credential), String(note).slice(0, 191), expiresAt, userId]);
  await q('UPDATE account_tokens SET consumed_at = NOW() WHERE user_id = ? AND consumed_at IS NULL', [userId]).catch(() => {});
  await q('UPDATE user_reset_tokens SET consumed_at = NOW() WHERE user_id = ? AND consumed_at IS NULL', [userId]);
  await q(
    'INSERT INTO user_reset_tokens (user_id, workspace_id, token_hash, created_by, created_via, expires_at) VALUES (?,?,?,?,?,?)',
    [userId, user.workspace_id, sha256(credential), actorId, via === 'platform' ? 'platform' : 'business', expiresAt]);
  return { credential, expiresAt };
}

// Force a password change WITHOUT resetting (Google's standalone toggle):
// the current password keeps working until the wall makes them replace it.
export async function setForceChange(userId, { note = 'change required by an admin' } = {}) {
  const r = await q(
    'UPDATE users SET must_change_at = NOW(3), must_change_note = ?, session_version = session_version + 1 WHERE id = ? AND deleted_at IS NULL',
    [String(note).slice(0, 191), userId]);
  if (!r.affectedRows) lcFail(404, 'That person was not found.');
  return { ok: true };
}

// Called when the person has chosen their own password (account page change
// or the emailed reset flow): the wall lifts and the one-time credential's
// record closes.
export async function completePasswordChange(userId) {
  await q('UPDATE users SET must_change_at = NULL, must_change_note = NULL, reset_expires_at = NULL WHERE id = ?', [userId]);
  await q('UPDATE user_reset_tokens SET consumed_at = NOW() WHERE user_id = ? AND consumed_at IS NULL', [userId]);
}

// True when the account is still on a one-time credential whose hour ran out.
export function tempCredentialExpired(user) {
  return !!user?.must_change_at && !!user?.reset_expires_at && new Date(user.reset_expires_at).getTime() <= Date.now();
}

// ------------------------------------------------------------------ suspend
export async function suspendUser(userId, { actorId = null } = {}) {
  const r = await q(
    'UPDATE users SET deactivated_at = COALESCE(deactivated_at, NOW(3)), session_version = session_version + 1 WHERE id = ? AND deleted_at IS NULL',
    [userId]);
  if (!r.affectedRows) lcFail(404, 'That person was not found.');
  return { ok: true, actorId };
}

export async function restoreUser(userId, { actorId = null } = {}) {
  const r = await q('UPDATE users SET deactivated_at = NULL WHERE id = ? AND deleted_at IS NULL', [userId]);
  if (!r.affectedRows) lcFail(404, 'That person was not found or is deleted.');
  return { ok: true, actorId };
}

// ------------------------------------------------------------------ soft delete (R3)
export async function softDeleteUser(userId, { actorId = null } = {}) {
  const user = await one('SELECT id, workspace_id, role, deleted_at FROM users WHERE id = ?', [userId]);
  if (!user) lcFail(404, 'That person was not found.');
  if (user.deleted_at) lcFail(409, 'That person is already deleted.');
  const memberships = await q('SELECT workspace_id, role FROM workspace_members WHERE user_id = ?', [userId]);
  const purgeAfter = new Date(Date.now() + RESTORE_WINDOW_DAYS * 86400000);
  await q(
    `UPDATE users SET deleted_at = NOW(3), deleted_by = ?, delete_purge_after = ?, deleted_role = ?,
       deleted_memberships = ?, deactivated_at = COALESCE(deactivated_at, NOW(3)),
       session_version = session_version + 1 WHERE id = ?`,
    [actorId, purgeAfter, user.role, JSON.stringify(memberships.map((m) => ({ workspace_id: Number(m.workspace_id), role: m.role }))), userId]);
  await q('DELETE FROM workspace_members WHERE user_id = ?', [userId]);
  await q('UPDATE api_keys SET revoked_at = COALESCE(revoked_at, NOW()) WHERE workspace_id = ? AND created_by = ?', [user.workspace_id, userId]);
  return { ok: true, purgeAfter };
}

export async function restoreDeletedUser(userId, { actorId = null } = {}) {
  const user = await one('SELECT id, deleted_at, delete_purge_after, deleted_memberships FROM users WHERE id = ?', [userId]);
  if (!user || !user.deleted_at) lcFail(404, 'That person is not deleted.');
  if (!user.delete_purge_after || new Date(user.delete_purge_after).getTime() <= Date.now()) {
    lcFail(410, 'The restore window for this person has closed.');
  }
  let memberships = [];
  try { memberships = Array.isArray(user.deleted_memberships) ? user.deleted_memberships : JSON.parse(user.deleted_memberships || '[]'); } catch { memberships = []; }
  for (const m of memberships) {
    await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?) ON DUPLICATE KEY UPDATE role = VALUES(role)',
      [userId, Number(m.workspace_id), String(m.role || 'member')]);
  }
  await q(
    `UPDATE users SET deleted_at = NULL, deleted_by = NULL, delete_purge_after = NULL, deleted_role = NULL,
       deleted_memberships = NULL, deactivated_at = NULL WHERE id = ?`, [userId]);
  return { ok: true, actorId, memberships: memberships.length };
}

// ------------------------------------------------------------------ sign-in events
// Best-effort by design: recording a failed sign-in must never break sign-in.
export async function recordSignInEvent({ email, userId = null, workspaceId = null, outcome, reason = null, ip = null }) {
  try {
    await q('INSERT INTO sign_in_events (email, user_id, workspace_id, outcome, reason, ip) VALUES (?,?,?,?,?,?)',
      [String(email || '').toLowerCase().slice(0, 191), userId, workspaceId, String(outcome).slice(0, 20),
       reason ? String(reason).slice(0, 80) : null, ip ? String(ip).slice(0, 45) : null]);
  } catch { /* the event is evidence, not a gate */ }
}

export async function recentSignInEvents(workspaceId, { limit = 50 } = {}) {
  return q(
    `SELECT id, email, user_id, outcome, reason, ip, created_at FROM sign_in_events
     WHERE workspace_id = ? ORDER BY id DESC LIMIT ?`, [workspaceId, Math.min(Math.max(Number(limit) || 50, 1), 200)]);
}
