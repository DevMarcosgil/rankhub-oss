import crypto from 'node:crypto';
import { q, one, getPool } from './db.js';
import { hashPassword } from './auth.js';
import { config } from './config.js';
import { sendMail } from './integrations/mail.js';
import { seatBlock, seatState } from './agency/seats.js';
import { hashToken } from './util/token-hash.js';
import { completePasswordChange } from './user-lifecycle.js'; // migration 914: an emailed reset also lifts the forced-change wall

export const tokenHash = hashToken; // the shared helper (src/util/token-hash.js)

// W2.3 D-A1-123: the wording of a system email is the workspace's own (Email > System emails), with the security sentence always last. A database or module problem
// must never stop a password reset, so any failure falls back to the standard wording.
export async function systemMessage(workspaceId, key, vars) {
  try { return await (await import('./crm/email-diag-w23.js')).systemEmail(workspaceId, key, vars); }
  catch { return (await import('./crm/email-rules-w23.js')).renderSystemEmail(key, null, vars); }
}
const withHtml = (m) => ({ subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) });
export const validEmail = value => typeof value === 'string' && value.length <= 191 && /^[^@\s<>\r\n]+@[^@\s<>\r\n]+\.[^@\s<>\r\n]+$/.test(value);
export const validPassword = value => typeof value === 'string' && value.length >= 12 && value.length <= 1024;

export async function issueAccountToken(userId, purpose) {
  if (!['verify', 'reset'].includes(purpose)) throw new Error('Unsupported account token');
  const token = crypto.randomBytes(32).toString('base64url');
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    // Serializes issuance and consumption for this account.
    await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
    await conn.query('UPDATE account_tokens SET consumed_at = NOW() WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL', [userId, purpose]);
    await conn.query('INSERT INTO account_tokens (user_id, purpose, token_hash, expires_at) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE))', [userId, purpose, tokenHash(token), purpose === 'reset' ? 30 : 1440]);
    await conn.commit();
    return token;
  } catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
}

export async function consumeAccountToken(token, purpose, password) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(String(token || ''))) return false;
  if (purpose === 'reset' && !validPassword(password)) return false;
  const hint = await one('SELECT user_id FROM account_tokens WHERE token_hash = ? AND purpose = ?', [tokenHash(token), purpose]);
  if (!hint) return false;
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [users] = await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [hint.user_id]);
    const [tokens] = await conn.query('SELECT * FROM account_tokens WHERE token_hash = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > NOW() FOR UPDATE', [tokenHash(token), purpose]);
    if (!users.length || !tokens.length) { await conn.rollback(); return false; }
    if (purpose === 'reset') {
      await conn.query('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?', [hashPassword(password), hint.user_id]);
    } else if (purpose === 'verify') {
      await conn.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = ?', [hint.user_id]);
    } else { await conn.rollback(); return false; }
    await conn.query('UPDATE account_tokens SET consumed_at = NOW() WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL', [hint.user_id, purpose]);
    await conn.commit();
    if (purpose === 'reset') await completePasswordChange(hint.user_id).catch(() => {});
    return true;
  } catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
}

export async function emailAccountToken(user, purpose, { mailer = sendMail } = {}) {
  const token = await issueAccountToken(user.id, purpose);
  const link = `${config.appUrl}/${purpose === 'reset' ? 'reset-password' : 'verify-email'}?token=${encodeURIComponent(token)}`;
  let result;
  try {
    const ws = user.workspace_id ?? user.workspaceId ?? null; // a user row from the sign-in tables carries its workspace; without one the standard wording is used
    const m = await systemMessage(ws, purpose === 'reset' ? 'password_reset' : 'email_verify', { link, expires: purpose === 'reset' ? '30 minutes' : '24 hours' });
    result = await mailer({ to: user.email, ...withHtml(m) });
  } catch { result = { sent: false }; }
  // Day 1 fix (Dec 20, 2026): a transient mail failure must not burn the token.
  // It stays live until its normal expiry, so the same link works once mail is
  // back (or the user re-requests, which supersedes it). Callers surface an
  // honest "email could not be sent" instead of a silently dead link.
  // Do not expose the token, SMTP details or delivery/account existence in public responses or logs.
  return { sent: !!result.sent };
}

// Only an agency may issue the first owner invitation. Serialize with transfer, detach and other
// issuances. The mailer runs after the database transaction, exactly like a regular invitation.
async function firstOwnerInvitation(workspaceId, agencyId, invitedBy, email, hash) {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [[child]] = await conn.query(`SELECT w.id FROM workspaces w JOIN workspaces a ON a.id=w.parent_workspace_id
      JOIN users u ON u.workspace_id=a.id AND u.id=? AND u.deactivated_at IS NULL AND u.role IN ('owner','admin')
      WHERE w.id=? AND w.parent_workspace_id=? AND a.is_agency=1 AND a.plan IN ('internal','agency')
      AND w.delete_requested_at IS NULL AND a.delete_requested_at IS NULL FOR UPDATE`, [invitedBy, workspaceId, agencyId]);
    if (!child) { await conn.rollback(); return null; }
    const [[pending]] = await conn.query("SELECT id FROM workspace_invitations WHERE workspace_id=? AND role='owner' AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>NOW() LIMIT 1 FOR UPDATE", [workspaceId]);
    const [[owner]] = await conn.query("SELECT user_id FROM workspace_members WHERE workspace_id=? AND role='owner' LIMIT 1 FOR UPDATE", [workspaceId]);
    if (pending || owner) { await conn.rollback(); return null; }
    const [result] = await conn.query("INSERT INTO workspace_invitations (workspace_id,email,role,token_hash,invited_by,expires_at) VALUES (?,?,'owner',?,?,DATE_ADD(NOW(), INTERVAL 7 DAY))", [workspaceId, email, hash, invitedBy]);
    await conn.commit();
    return result;
  } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
}

export async function createInvitation({ workspaceId, invitedBy, email, role }, { mailer = sendMail, allowOwner = false, agencyId = null } = {}) {
  if (!validEmail(email) || !(allowOwner ? ['owner', 'admin', 'member', 'viewer'] : ['admin', 'member', 'viewer']).includes(role)) return { ok: false, error: 'Use a valid email and role.' };
  const seatFull = await seatBlock(workspaceId); // GHL-835: the SaaS plan's user limit (migration 305)
  if (seatFull) return { ok: false, error: seatFull };
  const existing = await one('SELECT id FROM users WHERE email = ?', [email]);
  if (existing) return { ok: false, error: 'This email already belongs to an account. Existing accounts cannot be moved between workspaces by invitation.' };
  const raw = crypto.randomBytes(32).toString('base64url');
  let result;
  if (role === 'owner') {
    result = await firstOwnerInvitation(workspaceId, agencyId, invitedBy, email, tokenHash(raw));
    if (!result) return { ok: false, error: 'This account cannot receive a new owner invitation.' };
  } else {
    await q('UPDATE workspace_invitations SET revoked_at = NOW() WHERE workspace_id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL', [workspaceId, email]);
    result = await q('INSERT INTO workspace_invitations (workspace_id, email, role, token_hash, invited_by, expires_at) VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 7 DAY))', [workspaceId, email, role, tokenHash(raw), invitedBy]);
  }
  let delivery;
  try { delivery = await mailer({ to: email, ...withHtml(await systemMessage(workspaceId, 'invitation', { link: `${config.appUrl}/accept-invite?token=${raw}` })) }); }
  catch { delivery = { sent: false }; }
  if (!delivery.sent) {
    // Day 1 fix (Dec 20, 2026): a seat invitation (admin/member/viewer -- the
    // Day 1 wizard path) is KEPT, not revoked: it stays pending and acceptable
    // until its 7-day expiry, the inviter gets an honest not-delivered error,
    // and a deliberate re-invite supersedes it with a fresh token. (Before: a
    // transient SMTP failure silently revoked the invite and the seat had
    // nothing to accept.) Owner invitations keep the revoke-on-failure
    // behaviour: the agency launch recovery flow re-issues them, and its
    // one-pending-owner invariant (firstOwnerInvitation) cannot supersede.
    if (role === 'owner') {
      await q('UPDATE workspace_invitations SET revoked_at = NOW() WHERE workspace_id=? AND id = ?', [workspaceId, result.insertId]);
      return { ok: false, error: 'The invitation could not be delivered. Check the outgoing email setup and try again.' };
    }
    return { ok: false, undelivered: true, error: 'The invitation email could not be sent. The invitation is saved as pending -- fix the outgoing email setup and invite again, or share the Team page once mail works.' };
  }
  return { ok: true };
}

export async function acceptInvitation(token, { name, password }) {
  if (!validPassword(password) || !/^[A-Za-z0-9_-]{43}$/.test(String(token || ''))) return null;
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT * FROM workspace_invitations WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() FOR UPDATE', [tokenHash(token)]);
    const invite = rows[0];
    if (!invite) { await conn.rollback(); return null; }
    const [users] = await conn.query('SELECT id FROM users WHERE email = ?', [invite.email]);
    if (users.length) { await conn.rollback(); return null; }
    const seats = await seatState(invite.workspace_id); // GHL-835: a full plan accepts nobody more
    if (seats.limit != null && seats.used >= seats.limit) { await conn.rollback(); return null; }
    const [result] = await conn.query('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?, ?, ?, ?, ?, NOW())', [invite.workspace_id, invite.email, hashPassword(password), String(name || '').slice(0, 191) || null, invite.role]);
    // field-users-roles (096): an invitation issued from /field/team may carry the field role the person gets.
    if (invite.field_role_id) await conn.query('INSERT INTO field_user_roles (workspace_id, user_id, role_id) SELECT workspace_id, ?, id FROM field_roles WHERE id = ? AND workspace_id = ?', [result.insertId, invite.field_role_id, invite.workspace_id]);
    // Books (170): an invitation carrying the Accountant role marks the login as an accountant.
    if (invite.field_role_id) await conn.query("UPDATE users u JOIN field_roles r ON r.id = ? AND r.workspace_id = ? AND r.name = 'Accountant' SET u.is_accountant = 1 WHERE u.id = ?", [invite.field_role_id, invite.workspace_id, result.insertId]);
    // 109: the accepted invitation is a membership of that workspace (Team list, workspace switcher).
    await conn.query('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?, ?, ?)', [result.insertId, invite.workspace_id, invite.role]);
    await conn.query('UPDATE workspace_invitations SET accepted_at = NOW() WHERE id = ?', [invite.id]);
    await conn.commit();
    return { id: result.insertId, workspace_id: invite.workspace_id, session_version: 0 };
  } catch (error) { await conn.rollback(); if (error.code === 'ER_DUP_ENTRY') return null; throw error; } finally { conn.release(); }
}

// ---------------------------------------------------------------- BQ-06: TOTP two-factor sign-in (RFC 6238 / 4226)
// node:crypto only, no dependency. SHA-1, 30-second steps, 6 digits, one step of clock drift either side; the last
// accepted step is stored so a code cannot be used twice. The secret is sealed (AES-256-GCM) under a key derived from
// SESSION_SECRET with HKDF, so a database read alone does not reveal it. Recovery codes are one-time, stored as hashes.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(str) {
  const s = String(str || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of s) { const i = B32.indexOf(ch); if (i < 0) throw new Error('invalid base32'); value = (value << 5) | i; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export const TOTP_STEP = 30;
export function hotp(secretB32, counter, digits = 6) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', base32Decode(secretB32)).update(buf).digest();
  const off = mac[mac.length - 1] & 15;
  const bin = ((mac[off] & 127) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}
export const totpStep = (now = Date.now()) => Math.floor(now / 1000 / TOTP_STEP);
export function totp(secretB32, now = Date.now()) { return hotp(secretB32, totpStep(now)); }
// The step a code matches within +-window, or null. Constant-time compare per candidate.
export function verifyTotp(secretB32, code, { now = Date.now(), window = 1, lastStep = null } = {}) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const cur = totpStep(now);
  for (let d = -window; d <= window; d++) {
    const step = cur + d;
    if (lastStep != null && step <= Number(lastStep)) continue;
    const want = Buffer.from(hotp(secretB32, step)); const got = Buffer.from(c);
    if (crypto.timingSafeEqual(want, got)) return step;
  }
  return null;
}
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));
export function otpauthUrl({ secret, email, issuer = config.appName || 'RankHub' }) {
  const label = encodeURIComponent(`${issuer}:${email}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${TOTP_STEP}`;
}
function totpKey() {
  const s = config.sessionSecret || (config.isProd() ? '' : 'dev-secret-not-for-production');
  if (!s) throw new Error('SESSION_SECRET is not set');
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(s), Buffer.from('rankhub-totp-v1'), Buffer.from('totp-secret'), 32));
}
export function sealTotp(secret, userId) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', totpKey(), iv);
  c.setAAD(Buffer.from(`user:${userId}`));
  const enc = Buffer.concat([c.update(String(secret), 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${enc.toString('base64url')}.${c.getAuthTag().toString('base64url')}`;
}
export function unsealTotp(sealed, userId) {
  const [v, iv, enc, tag] = String(sealed || '').split('.');
  if (v !== 'v1' || !iv || !enc || !tag) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', totpKey(), Buffer.from(iv, 'base64url'));
    d.setAAD(Buffer.from(`user:${userId}`));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(enc, 'base64url')), d.final()]).toString('utf8');
  } catch { return null; }
}
const recoveryHash = (code) => tokenHash(`rankhub-recovery:${String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`);

export async function twoFactorStatus(userId) {
  const u = await one('SELECT totp_enabled_at, totp_pending FROM users WHERE id = ?', [userId]);
  const left = await one('SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id = ? AND used_at IS NULL', [userId]);
  return { enabled: !!u?.totp_enabled_at, enabledAt: u?.totp_enabled_at || null, pending: !!u?.totp_pending, recoveryLeft: Number(left?.n || 0) };
}
// Step 1: a fresh secret, kept as pending until a code from the app proves it was saved.
export async function startTwoFactor(user) {
  const secret = newTotpSecret();
  await q('UPDATE users SET totp_pending = ? WHERE id = ?', [sealTotp(secret, user.id), user.id]);
  return { secret, otpauth: otpauthUrl({ secret, email: user.email }) };
}
export async function pendingTwoFactor(user) {
  const u = await one('SELECT totp_pending FROM users WHERE id = ?', [user.id]);
  const secret = u?.totp_pending ? unsealTotp(u.totp_pending, user.id) : null;
  return secret ? { secret, otpauth: otpauthUrl({ secret, email: user.email }) } : null;
}
// Step 2: verify the code, switch 2FA on, issue 10 recovery codes (shown once) and end every other session.
export async function confirmTwoFactor(user, code) {
  const pending = await pendingTwoFactor(user);
  if (!pending) return { ok: false, error: 'Start again: no enrolment in progress.' };
  const step = verifyTotp(pending.secret, code);
  if (step == null) return { ok: false, error: 'That code did not match. Check the time on your phone and try the newest code.' };
  const codes = Array.from({ length: 10 }, () => { const r = crypto.randomBytes(5).toString('hex'); return `${r.slice(0, 5)}-${r.slice(5)}`; });
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_enabled_at = NOW(), totp_last_step = ?, session_version = session_version + 1 WHERE id = ?', [step, user.id]);
    await conn.query('DELETE FROM user_recovery_codes WHERE user_id = ?', [user.id]);
    for (const c of codes) await conn.query('INSERT INTO user_recovery_codes (user_id, code_hash) VALUES (?, ?)', [user.id, recoveryHash(c)]);
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  return { ok: true, codes };
}
// Sign-in step two: a TOTP code (not replayable) or an unused recovery code (spent on use).
export async function checkSecondFactor(userId, code) {
  const u = await one('SELECT id, totp_secret, totp_enabled_at, totp_last_step FROM users WHERE id = ?', [userId]);
  if (!u?.totp_enabled_at || !u.totp_secret) return { ok: false };
  const raw = String(code || '').trim();
  if (/^\d{6}$/.test(raw.replace(/\s/g, ''))) {
    const secret = unsealTotp(u.totp_secret, u.id);
    const step = secret ? verifyTotp(secret, raw, { lastStep: u.totp_last_step }) : null;
    if (step == null) return { ok: false };
    const r = await q('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)', [step, u.id, step]);
    return r.affectedRows ? { ok: true, via: 'totp' } : { ok: false };
  }
  const r = await q('UPDATE user_recovery_codes SET used_at = NOW() WHERE user_id = ? AND code_hash = ? AND used_at IS NULL', [u.id, recoveryHash(raw)]);
  return r.affectedRows ? { ok: true, via: 'recovery' } : { ok: false };
}
// Turn off (the user, with a current code) or reset (the owner, for a member who lost the phone). Ends sessions.
export async function disableTwoFactor(userId) {
  await q('UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_enabled_at = NULL, totp_last_step = NULL, session_version = session_version + 1 WHERE id = ?', [userId]);
  await q('DELETE FROM user_recovery_codes WHERE user_id = ?', [userId]);
}
