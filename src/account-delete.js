// src/account-delete.js — account deletion inside the app (App Review 5.1.1(v); iOS spec §7, Ruling R7).
// Owner: deletes the whole workspace after a 7-day grace (cancellable). Refused for the internal workspace (live business
// data). The purge removes every row with this workspace_id, every project (src/project-purge.js), the logins whose home
// is this workspace (a login that also belongs elsewhere moves home instead), and the files under <storage>/<workspace>.
// Anyone else: deletes their own login now. Their work (jobs, notes, photos) stays with the workspace under "Deleted user".
// GoHighLevel billing is not cancelled here (plan billing lives on the web, 3.1.1): the page says so in plain words.
// Files: every store (photos, documents, proposal and measure PDFs) keeps its bytes under <FILE_STORAGE_DIR>/<workspace_id>/
// (src/field/files.js, src/field/measure.js), so one directory removal covers them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { q, one, getPool } from './db.js';
import { verifyPassword, hashPassword } from './auth.js';
import { purgeProjectRows } from './project-purge.js';
import { storageDir } from './field/files.js';

export const GRACE_DAYS = 7;
const DAY = 86400000;
const err = (statusCode, message) => Object.assign(new Error(message), { statusCode, deletion: true });
const ident = (s) => `\`${String(s).replace(/`/g, '')}\``;

async function passwordOk(userId, workspaceId, password) {
  const u = await one('SELECT password_hash FROM users WHERE id = ? AND workspace_id = ?', [userId, workspaceId]);
  return !!u && String(password || '').length <= 1024 && verifyPassword(String(password || ''), u.password_hash);
}

export async function deletionState(auth) {
  const ws = await one('SELECT id, name, plan, delete_requested_at FROM workspaces WHERE id = ?', [auth.workspace.id]);
  const isOwner = auth.user.role === 'owner';
  const otherMembers = Number((await one('SELECT COUNT(DISTINCT u.id) AS n FROM users u LEFT JOIN workspace_members m ON m.user_id = u.id WHERE (u.workspace_id = ? OR m.workspace_id = ?) AND u.id <> ? AND u.deactivated_at IS NULL', [ws.id, ws.id, auth.user.id])).n);
  const requestedAt = ws.delete_requested_at ? new Date(ws.delete_requested_at) : null;
  return {
    mode: isOwner ? 'workspace' : 'login',
    workspaceName: ws.name,
    requestedAt,
    purgeAfter: requestedAt ? new Date(requestedAt.getTime() + GRACE_DAYS * DAY) : null,
    refused: isOwner && ws.plan === 'internal' ? 'This is the operator workspace with live business data. It cannot be deleted from here.' : null,
    otherMembers,
  };
}

export async function requestWorkspaceDeletion(auth, { password, confirm_name } = {}) {
  if (auth.kind !== 'session' || auth.user.role !== 'owner') throw err(403, 'Only the workspace owner can delete the workspace.');
  const st = await deletionState(auth);
  if (st.refused) throw err(409, st.refused);
  if (!(await passwordOk(auth.user.id, auth.workspace.id, password))) throw err(400, 'That password is not right.');
  if (String(confirm_name ?? '').trim() !== String(st.workspaceName).trim()) throw err(400, `Type the workspace name exactly ("${st.workspaceName}") to confirm.`);
  await q('UPDATE workspaces SET delete_requested_at = COALESCE(delete_requested_at, NOW()), delete_requested_by = ? WHERE id = ?', [auth.user.id, auth.workspace.id]);
  return deletionState(auth);
}

export async function cancelWorkspaceDeletion(auth) {
  if (auth.kind !== 'session' || auth.user.role !== 'owner') throw err(403, 'Only the workspace owner can cancel.');
  await q('UPDATE workspaces SET delete_requested_at = NULL, delete_requested_by = NULL WHERE id = ?', [auth.workspace.id]);
  return { cancelled: true };
}

export async function deleteOwnLogin(auth, { password } = {}) {
  if (auth.kind !== 'session') throw err(403, 'Use the signed-in app or browser.');
  if (auth.user.role === 'owner') throw err(409, 'You own this workspace. Delete the workspace instead, or make someone else the owner first.');
  // users.role is the role in the CURRENT workspace (109 switcher). A login that owns another workspace would leave that
  // one ownerless.
  if (await one("SELECT workspace_id FROM workspace_members WHERE user_id = ? AND role = 'owner' LIMIT 1", [auth.user.id])) throw err(409, 'You own another workspace. Delete that workspace or hand it to someone else first.');
  if (!(await passwordOk(auth.user.id, auth.workspace.id, password))) throw err(400, 'That password is not right.');
  const id = auth.user.id;
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(`UPDATE users SET email = ?, name = 'Deleted user', password_hash = ?, deactivated_at = COALESCE(deactivated_at, NOW()),
      session_version = session_version + 1 WHERE id = ? AND workspace_id = ?`, [`deleted-${id}@deleted.invalid`, hashPassword(crypto.randomBytes(24).toString('base64url')), id, auth.workspace.id]);
    await conn.query('UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_enabled_at = NULL WHERE id = ? AND workspace_id = ?', [id, auth.workspace.id]).catch(() => {});
    for (const sql of ['DELETE FROM push_subscriptions WHERE user_id = ?', 'DELETE FROM push_devices WHERE user_id = ?', 'DELETE FROM login_tokens WHERE user_id = ?',
      'DELETE FROM push_prefs WHERE user_id = ?', 'DELETE FROM crm_notification_prefs WHERE user_id = ?', 'DELETE FROM workspace_members WHERE user_id = ?',
      'UPDATE api_keys SET revoked_at = COALESCE(revoked_at, NOW()) WHERE created_by = ?']) await conn.query(sql, [id]);
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
  return { deleted: true };
}

async function workspaceTables(run) {
  const db = (await run('SELECT DATABASE() AS db'))[0].db;
  const views = new Set((await run("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE <> 'BASE TABLE'", [db])).map((r) => r.t || r.TABLE_NAME));
  const rows = await run("SELECT TABLE_NAME AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND COLUMN_NAME = 'workspace_id'", [db]);
  return [...new Set(rows.map((r) => r.t || r.TABLE_NAME))].filter((t) => !views.has(t) && !['users', 'workspaces', 'login_tokens'].includes(t)).sort();
}

export async function purgeWorkspace(workspaceId) {
  const conn = await getPool().getConnection();
  const run = (sql, p = []) => conn.query(sql, p).then(([r]) => r);
  try {
    await run('SET FOREIGN_KEY_CHECKS = 0');
    await conn.beginTransaction();
    for (const p of await run('SELECT * FROM projects WHERE workspace_id = ?', [workspaceId])) await purgeProjectRows(run, p);
    const homes = await run('SELECT id FROM users WHERE workspace_id = ?', [workspaceId]);
    for (const u of homes) {
      const elsewhere = (await run('SELECT workspace_id, role FROM workspace_members WHERE user_id = ? AND workspace_id <> ? ORDER BY workspace_id LIMIT 1', [u.id, workspaceId]))[0];
      if (elsewhere) await run('UPDATE users SET workspace_id = ?, role = ?, session_version = session_version + 1 WHERE id = ?', [elsewhere.workspace_id, elsewhere.role || 'member', u.id]);
      else { await run('DELETE FROM login_tokens WHERE user_id = ?', [u.id]); await run('DELETE FROM users WHERE id = ?', [u.id]); }
    }
    // A surviving login whose recorded home was this workspace gets no home (the switcher falls back).
    await run('UPDATE users SET home_workspace_id = NULL WHERE home_workspace_id = ?', [workspaceId]).catch(() => {});
    for (const t of await workspaceTables(run)) await run(`DELETE FROM ${ident(t)} WHERE workspace_id = ?`, [workspaceId]);
    await run("DELETE FROM login_tokens WHERE workspace_id = ? AND kind <> 'magic'", [workspaceId]);
    await run('DELETE FROM workspaces WHERE id = ?', [workspaceId]);
    await conn.commit();
  } catch (e) { await conn.rollback().catch(() => {}); throw e; }
  finally { await run('SET FOREIGN_KEY_CHECKS = 1').catch(() => {}); conn.release(); }
  const root = path.resolve(storageDir());
  const dir = path.join(root, String(Number(workspaceId)));
  if (path.dirname(dir) === root) await fs.promises.rm(dir, { recursive: true, force: true });
}

export async function purgeDueWorkspaces({ now = new Date(), log = () => {} } = {}) {
  const cutoff = new Date(now.getTime() - GRACE_DAYS * DAY);
  const due = await q("SELECT id FROM workspaces WHERE delete_requested_at IS NOT NULL AND delete_requested_at <= ? AND plan <> 'internal' ORDER BY id LIMIT 5", [cutoff]).catch(() => []);
  const purged = [];
  for (const w of due) {
    try { await purgeWorkspace(w.id); purged.push(Number(w.id)); log('info', `workspace ${w.id} deleted (owner request, ${GRACE_DAYS}-day grace over)`); }
    catch (e) { log('error', `workspace ${w.id} purge failed, nothing deleted: ${e.message}`); }
  }
  return { purged };
}
