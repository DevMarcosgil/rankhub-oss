// src/devices.js — iPhone app device tokens (migration 262; spec 2026-10-04-ios-store-app-capacitor-design.md §3).
// A device token is a login_tokens row of kind 'device': 'rhd_' + 32 random bytes (base64url), stored as SHA-256 only,
// 180 days, revocable on /account/devices. Issued only from a signed-in browser session (POST /account/devices/issue),
// so the password, 2FA, rate limits and deactivation checks of /login are the only way in (Ruling R4).
// It authenticates Bearer calls on /api/v1/me, /api/v1/field/* and /api/v1/devices/* only (Ruling R5), as the user with
// the user's own role. It dies when the user's session_version moves (password change, sign out everywhere, 2FA change,
// removal) or the user is deactivated. A 2FA account's token works only if it was issued from a session that passed 2FA.
import crypto from 'node:crypto';
import { q, one } from './db.js';

export const DEVICE_PREFIX = 'rhd_';
export const HANDOFF_PREFIX = 'rhh_';
export const DEVICE_DAYS = 180;
export const HANDOFF_SECONDS = 120;
export const MAX_DEVICES = 10;
const DEVICE_RX = /^Bearer\s+(rhd_[A-Za-z0-9_-]{43})$/;
const hashOf = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export function deviceAllowed(url) {
  const p = String(url || '').split('?')[0];
  return p === '/api/v1/me' || p.startsWith('/api/v1/field/') || p.startsWith('/api/v1/devices/');
}
export function isDeviceHeader(header) { return /^Bearer\s+rhd_/.test(String(header || '')); }

export async function issueDeviceToken({ user, workspaceId, deviceName = '', mfa = false }) {
  const raw = DEVICE_PREFIX + crypto.randomBytes(32).toString('base64url');
  const r = await q(`INSERT INTO login_tokens (token_hash, user_id, expires_at, kind, device_name, workspace_id, session_version, mfa)
    VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? DAY), 'device', ?, ?, ?, ?)`,
  [hashOf(raw), Number(user.id), DEVICE_DAYS, clean(deviceName, 80) || 'iPhone', Number(workspaceId) || null, Number(user.session_version || 0), mfa ? 1 : 0]);
  // Newest MAX_DEVICES stay active; older ones are revoked (kept, so /account/devices still shows them).
  const active = await q("SELECT id FROM login_tokens WHERE user_id = ? AND kind = 'device' AND revoked_at IS NULL AND expires_at > NOW() ORDER BY id DESC", [Number(user.id)]);
  const extra = active.slice(MAX_DEVICES).map((x) => x.id);
  if (extra.length) {
    await q(`UPDATE login_tokens SET revoked_at = NOW() WHERE user_id = ? AND id IN (${extra.map(() => '?').join(',')})`, [Number(user.id), ...extra]);
    await q(`DELETE FROM push_devices WHERE workspace_id = ? AND user_id = ? AND device_token_id IN (${extra.map(() => '?').join(',')})`, [Number(workspaceId), Number(user.id), ...extra]);
  }
  return { id: Number(r.insertId), token: raw };
}

export async function lookupDeviceToken(header) {
  const m = DEVICE_RX.exec(String(header || '').trim());
  if (!m) return null;
  const row = await one("SELECT id, user_id, workspace_id, session_version, mfa, last_used_at FROM login_tokens WHERE token_hash = ? AND kind = 'device' AND revoked_at IS NULL AND expires_at > NOW()", [hashOf(m[1])]);
  if (!row) return null;
  const user = await one('SELECT id, workspace_id, email, name, role, email_verified_at, session_version, deactivated_at, ui_mode, totp_enabled_at FROM users WHERE id = ?', [row.user_id]);
  if (!user || user.deactivated_at || Number(user.session_version || 0) !== Number(row.session_version || 0)) return null;
  if (user.totp_enabled_at && !Number(row.mfa)) return null;
  delete user.totp_enabled_at;
  if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 300000) await q('UPDATE login_tokens SET last_used_at = NOW() WHERE id = ? AND user_id = ?', [row.id, row.user_id]);
  return { row, user };
}

export async function listDeviceTokens(userId) {
  const rows = await q("SELECT id, device_name, created_at, last_used_at, expires_at, revoked_at, mfa FROM login_tokens WHERE user_id = ? AND kind = 'device' ORDER BY (revoked_at IS NULL AND expires_at > NOW()) DESC, id DESC LIMIT 50", [Number(userId)]);
  return rows.map((r) => ({ ...r, id: Number(r.id), mfa: !!Number(r.mfa), active: !r.revoked_at && new Date(r.expires_at) > new Date() }));
}

export async function revokeDeviceToken(userId, id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) return 0;
  const r = await q("UPDATE login_tokens SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = ? AND user_id = ? AND kind = 'device'", [n, Number(userId)]);
  await q('DELETE FROM push_devices WHERE device_token_id = ? AND user_id = ?', [n, Number(userId)]);
  return r.affectedRows;
}

// ---------- handoff (Ruling R4) ----------
// The app's device token buys a two-minute, one-time link that sets a browser session (WKWebView purges cookies; the
// Keychain token survives). The link names its device row: revoking the device kills unused links too.
export async function issueHandoff(deviceRow, user) {
  const raw = HANDOFF_PREFIX + crypto.randomBytes(32).toString('base64url');
  await q(`INSERT INTO login_tokens (token_hash, user_id, expires_at, kind, workspace_id, session_version, mfa, parent_id)
    VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), 'handoff', ?, ?, ?, ?)`,
  [hashOf(raw), Number(user.id), HANDOFF_SECONDS, Number(deviceRow.workspace_id) || null, Number(user.session_version || 0), deviceRow.mfa ? 1 : 0, Number(deviceRow.id)]);
  return raw;
}
export async function consumeHandoff(raw) {
  if (!/^rhh_[A-Za-z0-9_-]{43}$/.test(String(raw || ''))) return null;
  const row = await one("SELECT id, user_id, session_version, mfa, parent_id FROM login_tokens WHERE token_hash = ? AND kind = 'handoff' AND used_at IS NULL AND expires_at > NOW()", [hashOf(raw)]);
  if (!row) return null;
  const used = await q('UPDATE login_tokens SET used_at = NOW() WHERE id = ? AND user_id = ? AND used_at IS NULL', [row.id, row.user_id]);
  if (!used.affectedRows) return null;
  const parent = await one("SELECT id FROM login_tokens WHERE id = ? AND user_id = ? AND kind = 'device' AND revoked_at IS NULL AND expires_at > NOW()", [row.parent_id, row.user_id]);
  if (!parent) return null;
  const user = await one('SELECT * FROM users WHERE id = ?', [row.user_id]);
  if (!user || user.deactivated_at || Number(user.session_version || 0) !== Number(row.session_version || 0)) return null;
  if (user.totp_enabled_at && !Number(row.mfa)) return null;
  return { user, mfa: !!Number(row.mfa) };
}
