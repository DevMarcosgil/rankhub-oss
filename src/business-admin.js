// src/business-admin.js — the Business Console (per-workspace admin), Phases 3–4
// of the two-console admin layer. Phase 3 is the home: one directory-of-people
// surface unifying what used to live in separate settings corners (team,
// invitations, API keys, seats, support grants), the invite lifecycle with
// honest states (B10), sign-in failure visibility with a named reason per
// person (B17), and the workspace's own audit view (B16).
//
// Every read is scoped to the caller's workspace at the query — another
// workspace's people, invites and events are not filtered out afterwards,
// they are never selected (negative guarantee 1). Only a real person at a
// browser (guardSession) with owner/admin rank in THIS workspace gets in.
import { q, one } from './db.js';
import { fail } from './crm/store.js';
import { guardSession, listSupportGrants } from './access-w16.js';
import { verifyPassword } from './auth.js';
import {
  recentSignInEvents, applyPasswordReset, setForceChange, suspendUser, restoreUser,
  softDeleteUser, restoreDeletedUser, revokeUserKeys, userKeysAndSeats, seatBoundKeys,
} from './user-lifecycle.js';

export async function requireWorkspaceAdmin(auth, what = 'open the admin home') {
  guardSession(auth, what);
  const a = await one('SELECT id, role, deactivated_at FROM users WHERE id = ? AND workspace_id = ?', [auth.user.id, auth.workspace.id]);
  if (!a || a.deactivated_at || !['owner', 'admin'].includes(a.role)) fail(403, 'Only the workspace owner or an admin can do this.');
  return a;
}

const personShape = (u, seatKeys) => ({
  id: Number(u.id), email: u.email, name: u.name || '', role: u.role,
  email_verified: !!u.email_verified_at, mfa: !!u.totp_enabled_at,
  last_login_at: u.last_login_at,
  deactivated: !!u.deactivated_at, deleted: !!u.deleted_at,
  delete_purge_after: u.delete_purge_after || null,
  must_change: !!u.must_change_at,
  seat_keys: seatKeys.get(Number(u.id)) || 0,
});

// Why this person might not be able to sign in, in plain words — the B17
// answer to "my tech is locked out". Derived from the person's own state,
// never guessed.
function attentionFor(person, now = new Date()) {
  if (person.deleted) return `deleted — restorable until ${person.delete_purge_after ? new Date(person.delete_purge_after).toISOString().slice(0, 10) : 'the window closes'}`;
  if (person.deactivated) return 'suspended — cannot sign in until restored';
  if (!person.email_verified) return 'email not verified yet';
  if (person.must_change) return 'must change password at next sign-in';
  if (!person.last_login_at) return 'never signed in';
  return null;
}

export async function adminHome(auth) {
  await requireWorkspaceAdmin(auth);
  const W = auth.workspace.id;
  const peopleRows = await q(
    `SELECT id, email, name, role, email_verified_at, totp_enabled_at, last_login_at,
            deactivated_at, deleted_at, delete_purge_after, must_change_at
     FROM users WHERE workspace_id = ? ORDER BY deleted_at IS NOT NULL, email ASC LIMIT 500`, [W]);
  const keyRows = await q(
    `SELECT id, created_by, scopes FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL`, [W]).catch(() => []);
  const seatKeys = new Map();
  let liveKeys = 0;
  for (const k of keyRows) {
    liveKeys++;
    try {
      const entries = Array.isArray(k.scopes) ? k.scopes : JSON.parse(k.scopes || '[]');
      const hit = (Array.isArray(entries) ? entries : []).map(String).find((s) => /^seat:\d+$/.test(s.trim()));
      if (hit) { const uid = Number(hit.trim().slice(5)); seatKeys.set(uid, (seatKeys.get(uid) || 0) + 1); }
    } catch { /* a malformed scopes value counts as a plain key */ }
  }
  const people = peopleRows.map((u) => personShape(u, seatKeys));
  const attention = [];
  for (const p of people) {
    const reason = attentionFor(p);
    if (reason) attention.push({ user_id: p.id, email: p.email, reason });
  }
  const inviteRows = await q(
    `SELECT id, email, role, invited_by, expires_at, created_at FROM workspace_invitations
     WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY id DESC LIMIT 100`, [W]);
  const now = Date.now();
  const invites = inviteRows.map((i) => ({
    id: Number(i.id), email: i.email, role: i.role, created_at: i.created_at, expires_at: i.expires_at,
    state: new Date(i.expires_at).getTime() <= now ? 'expired' : 'pending',
  }));
  for (const i of invites) if (i.state === 'expired') attention.push({ invite_id: i.id, email: i.email, reason: 'invitation expired — send a new one' });
  const [events, auditPreview, grants] = await Promise.all([
    recentSignInEvents(W, { limit: 20 }),
    q(`SELECT a.id, a.action, a.entity_id, a.detail, a.created_at, u.email AS actor_email
       FROM crm_activity a LEFT JOIN users u ON u.id = a.actor_id
       WHERE a.workspace_id = ? AND a.action LIKE 'security.%' ORDER BY a.id DESC LIMIT 25`, [W]),
    listSupportGrants(auth).catch(() => []),
  ]);
  return {
    people, invites, attention,
    keys: { live: liveKeys, seat_bound: [...seatKeys.values()].reduce((a, b) => a + b, 0) },
    support_grants: grants,
    sign_in_events: events,
    audit_preview: auditPreview,
  };
}

export async function adminAudit(auth, { limit = 100 } = {}) {
  await requireWorkspaceAdmin(auth, 'open the audit view');
  const rows = await q(
    `SELECT a.id, a.workspace_id, a.action, a.entity_id, a.actor_id, a.detail, a.created_at, u.email AS actor_email
     FROM crm_activity a LEFT JOIN users u ON u.id = a.actor_id
     WHERE a.workspace_id = ? AND a.action LIKE 'security.%' ORDER BY a.id DESC LIMIT ?`,
    [auth.workspace.id, Math.min(Math.max(Number(limit) || 100, 1), 200)]);
  return { events: rows };
}

// ---------------------------------------------------------------------------
// Phase 4 — lifecycle actions on one person (B11–B14).
//
// The rank rule (RBAC doc §3): rank is per-workspace; you may act only on a
// person of strictly lower rank than your own; nobody acts on themselves
// through the console (self-service lives at /account); and R1 — a workspace
// admin can NEVER reset the owner's password, no exception. Every action
// reconfirms the ACTOR's own password before it runs, and writes the
// workspace audit row after it lands.
const RANK = { member: 1, admin: 2, owner: 3 };

async function audit(auth, action, entityId, detail) {
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)',
    [auth.workspace.id, auth.user.id, action, entityId ?? null, String(detail || '').slice(0, 500)]);
}

async function actorRow(auth) {
  await requireWorkspaceAdmin(auth);
  return one('SELECT id, email, role, password_hash FROM users WHERE id = ? AND workspace_id = ?', [auth.user.id, auth.workspace.id]);
}

async function targetRow(auth, userId) {
  const t = await one(
    `SELECT id, email, name, role, email_verified_at, totp_enabled_at, last_login_at,
            deactivated_at, deleted_at, delete_purge_after, must_change_at
     FROM users WHERE id = ? AND workspace_id = ?`, [Number(userId) || 0, auth.workspace.id]);
  if (!t) fail(404, 'That person is not in this workspace.');
  return t;
}

function guardTarget(actor, target) {
  if (Number(target.id) === Number(actor.id)) fail(403, 'Use your own account page for changes to your own sign-in — the console never acts on the person using it.');
  if (target.role === 'owner') fail(403, 'The owner account can only be managed by the owner themself — no admin action on the owner exists, by rule (R1).');
  if (!((RANK[actor.role] || 0) > (RANK[target.role] || 0))) fail(403, 'You can only do this for someone of lower rank than you in this workspace.');
}

function reconfirm(actor, password) {
  if (!password || !verifyPassword(String(password), actor.password_hash)) fail(403, 'Your own password did not match — nothing was changed.');
}

function confirmEmail(target, provided) {
  if (String(provided || '').trim().toLowerCase() !== String(target.email).toLowerCase()) {
    fail(400, 'Type the email address of the person exactly to confirm.');
  }
}

export async function personRecord(auth, userId) {
  await requireWorkspaceAdmin(auth, 'open a person record');
  const t = await targetRow(auth, userId);
  const W = auth.workspace.id;
  const created = await userKeysAndSeats(t.id, W);
  const bound = await seatBoundKeys(t.id, W);
  const byId = new Map();
  for (const k of created) byId.set(Number(k.id), { ...k, scopes: k.seat_user_id ? [`seat:${k.seat_user_id}`] : [] });
  for (const k of bound) if (!byId.has(Number(k.id))) byId.set(Number(k.id), { ...k, live: true, seat_user_id: Number(t.id), scopes: [`seat:${t.id}`] });
  const [events, resets, memberships] = await Promise.all([
    q('SELECT id, outcome, reason, created_at FROM sign_in_events WHERE workspace_id = ? AND user_id = ? ORDER BY id DESC LIMIT 20', [W, t.id]),
    q('SELECT id, created_via, created_at, expires_at, consumed_at FROM user_reset_tokens WHERE workspace_id = ? AND user_id = ? ORDER BY id DESC LIMIT 5', [W, t.id]),
    q(`SELECT m.workspace_id, w.name AS workspace_name, m.role FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name`, [t.id]),
  ]);
  const seatCount = new Map([[Number(t.id), bound.length]]);
  return { person: personShape(t, seatCount), keys: [...byId.values()], sign_in_events: events, resets, memberships };
}

export async function businessReset(auth, userId, { password, confirmEmail: typed } = {}) {
  const actor = await actorRow(auth);
  const target = await targetRow(auth, userId);
  guardTarget(actor, target);
  reconfirm(actor, password);
  confirmEmail(target, typed);
  const out = await applyPasswordReset(target.id, { workspaceId: auth.workspace.id, actorId: actor.id, via: 'business', note: 'Reset from the Business Console — ask the person who helped you.' });
  await audit(auth, 'security.business.reset', target.id, `Password reset for ${target.email} from the Business Console; one-time credential issued, change forced at next sign-in.`);
  return { credential: out.credential, expires_at: out.expiresAt };
}

export async function businessForceChange(auth, userId, { password } = {}) {
  const actor = await actorRow(auth);
  const target = await targetRow(auth, userId);
  guardTarget(actor, target);
  reconfirm(actor, password);
  await setForceChange(target.id, { note: 'Required from the Business Console.' });
  await audit(auth, 'security.business.force_change', target.id, `${target.email} must choose a new password at next sign-in.`);
  return { ok: true };
}

export async function businessSuspend(auth, userId, { password } = {}) {
  const actor = await actorRow(auth);
  const target = await targetRow(auth, userId);
  guardTarget(actor, target);
  reconfirm(actor, password);
  await suspendUser(target.id, { actorId: actor.id });
  await audit(auth, 'security.business.suspend', target.id, `${target.email} suspended from the Business Console.`);
  return { ok: true };
}

export async function businessRestore(auth, userId, { password } = {}) {
  const actor = await actorRow(auth);
  const target = await targetRow(auth, userId);
  guardTarget(actor, target);
  reconfirm(actor, password);
  await restoreUser(target.id, { actorId: actor.id });
  await audit(auth, 'security.business.restore', target.id, `${target.email} restored from the Business Console.`);
  return { ok: true };
}

export async function businessOffboard(auth, userId, { password, confirmEmail: typed } = {}) {
  const actor = await actorRow(auth);
  if (actor.role !== 'owner') fail(403, 'Only the workspace owner can offboard someone.');
  const target = await targetRow(auth, userId);
  guardTarget(actor, target);
  reconfirm(actor, password);
  confirmEmail(target, typed);
  const out = await softDeleteUser(target.id, { actorId: actor.id });
  await audit(auth, 'security.business.offboard', target.id, `${target.email} offboarded: suspended, keys revoked, restorable until ${out.purgeAfter.toISOString().slice(0, 10)}.`);
  return { ok: true, purge_after: out.purgeAfter };
}

export async function businessRestoreDeleted(auth, userId, { password } = {}) {
  const actor = await actorRow(auth);
  if (actor.role !== 'owner') fail(403, 'Only the workspace owner can restore a deleted person (R3).');
  const target = await targetRow(auth, userId);
  if (!target.deleted_at) fail(400, 'That person is not deleted.');
  reconfirm(actor, password);
  await restoreDeletedUser(target.id, { actorId: actor.id });
  await audit(auth, 'security.business.restore_deleted', target.id, `${target.email} restored inside the 20-day window.`);
  return { ok: true };
}

// B14 — the named seat kill switch: revoke exactly one key, or every key a
// person owns / is seat-bound to. The key must belong to the named person in
// THIS workspace; anything else is a 404, never a cross-workspace revoke.
export async function businessRevokeKey(auth, userId, { password, keyId } = {}) {
  const actor = await actorRow(auth);
  const target = await targetRow(auth, userId);
  guardTarget(actor, target);
  reconfirm(actor, password);
  const created = await userKeysAndSeats(target.id, auth.workspace.id);
  const bound = await seatBoundKeys(target.id, auth.workspace.id);
  const key = [...created, ...bound.map((k) => ({ ...k, live: true }))].find((k) => Number(k.id) === Number(keyId));
  if (!key) fail(404, 'That key does not belong to this person in this workspace.');
  if (!key.live) fail(400, 'That key is already revoked or expired.');
  await q('UPDATE api_keys SET revoked_at = NOW() WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL', [key.id, auth.workspace.id]);
  await audit(auth, 'security.business.key_revoke', target.id, `Key ${key.prefix} (${key.name || 'unnamed'}) revoked for ${target.email}.`);
  return { ok: true };
}

export async function businessRevokeAllKeys(auth, userId, { password } = {}) {
  const actor = await actorRow(auth);
  const target = await targetRow(auth, userId);
  guardTarget(actor, target);
  reconfirm(actor, password);
  const out = await revokeUserKeys(target.id, auth.workspace.id);
  await audit(auth, 'security.business.key_revoke', target.id, `All keys revoked for ${target.email}: ${out.own} created, ${out.seatBound} seat-bound.`);
  return { ok: true, revoked_own: out.own, revoked_seat_bound: out.seatBound };
}
