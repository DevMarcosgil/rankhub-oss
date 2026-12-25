// src/account-email.js — lane I (RX-w6-27): change the sign-in email with a six-digit code sent to the NEW address.
// Needs the current password. The code is stored as a hash, lives 15 minutes, allows 5 wrong tries, and the email only
// changes after the code is typed. If outbound mail is not configured nothing is stored and the person is told so.
import crypto from 'node:crypto';
import { q, one } from './db.js';
import { sendMail } from './integrations/mail.js';
import { tokenHash, validEmail, systemMessage } from './accounts.js';
import { verifyPassword } from './auth.js';

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { crm: true, statusCode });
export const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
export const codeHash = (userId, code) => tokenHash(`email-change:${userId}:${String(code).trim()}`);

export async function requestEmailChange(user, { new_email, password }, { mailer = sendMail, code = newCode() } = {}) {
  const email = String(new_email || '').trim().toLowerCase();
  if (!validEmail(email)) throw bad('Use a valid email address');
  const row = await one('SELECT id, email, password_hash FROM users WHERE id=? AND workspace_id=?', [user.userId, user.workspaceId]);
  if (!row || !verifyPassword(String(password || ''), row.password_hash)) throw bad('That password is not right', 403);
  if (email === String(row.email).toLowerCase()) throw bad('That is already your email');
  if (await one('SELECT id FROM users WHERE email=? AND workspace_id IS NOT NULL', [email])) throw bad('That email already belongs to an account', 409);
  let result;
  try { const m = await systemMessage(user.workspaceId, 'email_change_code', { code }); result = await mailer({ to: email, subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) }); } catch { result = { sent: false }; }
  if (!result?.sent) throw bad('Email is not set up to send, so the code could not be delivered. Nothing was changed.', 503);
  await q('INSERT INTO email_change_requests (user_id, workspace_id, new_email, code_hash, attempts, expires_at) VALUES (?,?,?,?,0,DATE_ADD(NOW(), INTERVAL 15 MINUTE)) ON DUPLICATE KEY UPDATE new_email=VALUES(new_email), code_hash=VALUES(code_hash), attempts=0, expires_at=VALUES(expires_at), workspace_id=VALUES(workspace_id)',
    [user.userId, user.workspaceId, email, codeHash(user.userId, code)]);
  return { sent: true, to: email };
}
export async function confirmEmailChange(user, { code }) {
  const r = await one('SELECT * FROM email_change_requests WHERE user_id=? AND workspace_id=?', [user.userId, user.workspaceId]);
  if (!r || new Date(r.expires_at) < new Date()) throw bad('No change is waiting, or the code expired. Ask for a new one.', 410);
  if (Number(r.attempts) >= 5) throw bad('Too many wrong codes. Ask for a new one.', 429);
  if (codeHash(user.userId, code) !== r.code_hash) {
    await q('UPDATE email_change_requests SET attempts=attempts+1 WHERE user_id=? AND workspace_id=?', [user.userId, user.workspaceId]);
    throw bad('That code is not right', 400);
  }
  if (await one('SELECT id FROM users WHERE email=? AND id<>? AND workspace_id IS NOT NULL', [r.new_email, user.userId])) throw bad('That email already belongs to an account', 409);
  await q('UPDATE users SET email=?, email_verified_at=NOW() WHERE id=? AND workspace_id=?', [r.new_email, user.userId, user.workspaceId]);
  await q('DELETE FROM email_change_requests WHERE user_id=? AND workspace_id=?', [user.userId, user.workspaceId]);
  return { email: r.new_email };
}
