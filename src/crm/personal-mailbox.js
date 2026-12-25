// A person's own mailbox read into the inbox (W2.1 D-A2-020, GHL "connect a personal email"). OFF unless CRM_PERSONAL_INBOX=1.
// What ships: a person connects their own IMAP mailbox (host, address, app password) from Conversations > Settings; the password is
// sealed with the connector key and never shown again; a recurring job reads unseen mail and logs only the messages to or from one
// of the workspace's CONTACTS on that contact's email thread (everything else in the mailbox is left alone and stays unread).
// One-click Gmail and Outlook sign-in is built in src/crm/mailbox-oauth.js (Batch R2): an OAuth app with the mailbox scopes
// (GOOGLE_MAILBOX_* / MS_MAILBOX_* keys, and Google's restricted-scope review) is the owner's step; until the keys exist the
// flow answers "not configured" and the app-password path below keeps working for any provider.
// The IMAP host is checked with the SSRF guard before every connection; a private or internal address is refused.
import tls from 'node:tls';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { enqueue, registerJob } from '../jobs.js';
import { seal, unseal } from '../vault.js';
import { fail, str, idOf, activity, tx } from './store.js';
import { fetchUnseen, parseEmail } from '../integrations/imap.js';
import { logParsed } from './email-in.js';
import { hostChecker, guardedLookup } from '../engines/broken-links-guard.js';

export const PERSONAL_JOB = 'crm_personal_inbox';
const POLL_MINUTES = 5;
export const MAX_MAILBOXES_PER_USER = 3;
export const IMAP_PORTS = [993]; // implicit-TLS IMAP only (the reader does not do STARTTLS on 143); no other port, so the form cannot probe the network
const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const binding = (workspaceId, userId, address) => `crm_user_mailbox:${workspaceId}:${userId}:${address}`;

export const personalInboxEnabled = () => !!config.crm?.personalInbox;
const requireOn = () => { if (!personalInboxEnabled()) fail(409, 'Personal mailboxes are off. The server needs CRM_PERSONAL_INBOX=1.'); };

// Pure: what the form may hold. Returns { value } or { error }.
export function cleanMailbox(input) {
  const address = String(input?.address ?? '').trim().toLowerCase();
  if (!EMAIL.test(address) || address.length > 254) return { error: 'Enter the email address of your mailbox' };
  const host = String(input?.host ?? '').trim().toLowerCase();
  if (!HOST_RE.test(host)) return { error: 'Enter the IMAP server name, like imap.example.com' };
  const port = input?.port === undefined || input.port === '' ? 993 : Number(input.port);
  if (!IMAP_PORTS.includes(port)) return { error: 'The port is 993 (secure IMAP)' };
  const username = String(input?.username ?? address).trim().slice(0, 254) || address;
  const password = String(input?.password ?? '');
  if (!password || password.length > 200) return { error: 'Enter the mailbox password (an app password is best)' };
  return { value: { address, host, port, username, password } };
}

export async function listMailboxes(scope) {
  return q('SELECT id, address, host, port, auth_type, status, last_error, last_polled_at, created_at FROM crm_user_mailboxes WHERE workspace_id=? AND project_id=? AND user_id=? ORDER BY id LIMIT 10', [scope.workspaceId, scope.projectId, scope.userId ?? 0]);
}
export async function connectMailbox(scope, input) {
  requireOn();
  const c = cleanMailbox(input);
  if (c.error) fail(400, c.error);
  const v = c.value;
  const refused = await hostChecker()(`https://${v.host}/`);
  if (refused) fail(400, 'That mail server address is not allowed');
  const sealed = JSON.stringify(seal({ password: v.password }, binding(scope.workspaceId, scope.userId, v.address)));
  const out = await tx(async (db) => {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_user_mailboxes WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId ?? 0])).n);
    const have = await db.get('SELECT id FROM crm_user_mailboxes WHERE workspace_id=? AND user_id=? AND address=? FOR UPDATE', [scope.workspaceId, scope.userId ?? 0, v.address]);
    if (!have && n >= MAX_MAILBOXES_PER_USER) fail(400, `Connect up to ${MAX_MAILBOXES_PER_USER} mailboxes`);
    if (have) { await db.run("UPDATE crm_user_mailboxes SET host=?, port=?, username=?, secret=?, status='active', last_error='' WHERE id=? AND workspace_id=?", [v.host, v.port, v.username, sealed, have.id, scope.workspaceId]); return { id: have.id }; }
    const r = await db.run('INSERT INTO crm_user_mailboxes (workspace_id, project_id, user_id, address, host, port, username, secret) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId ?? 0, v.address, v.host, v.port, v.username, sealed]);
    await activity(db, scope, 'mailbox.connected', r.insertId, v.address);
    return { id: r.insertId };
  });
  await enqueue(PERSONAL_JOB, { key: 'personal-inbox' }, { dedupe: true });
  return out;
}
export async function disconnectMailbox(scope, input) {
  const r = await q('DELETE FROM crm_user_mailboxes WHERE id=? AND workspace_id=? AND project_id=? AND user_id=?', [idOf(input.mailbox_id, 'Mailbox'), scope.workspaceId, scope.projectId, scope.userId ?? 0]);
  if (!r.affectedRows) fail(404, 'Mailbox not found');
  return { deleted: true };
}

const connectGuarded = (host, port) => () => new Promise((resolve, reject) => {
  const s = tls.connect({ host, port, servername: host, lookup: guardedLookup() }, () => { clearTimeout(t); resolve(s); });
  const t = setTimeout(() => { s.destroy(); reject(new Error('IMAP TLS handshake timed out')); }, 15000);
  s.once('error', (e) => { clearTimeout(t); reject(e); });
});

// Reads one mailbox. Only mail that involves a contact of the workspace is logged and marked seen.
export async function pollOne(box, { connect, max = 25 } = {}) {
  // A person who was deactivated, became a viewer, or no longer exists has no business reading mail into the CRM.
  const u = await one('SELECT role, deactivated_at FROM users WHERE id=? AND workspace_id=?', [box.user_id, box.workspace_id]);
  if (!u || u.deactivated_at || u.role === 'viewer') {
    await q("UPDATE crm_user_mailboxes SET status='paused', last_error='The owner of this mailbox no longer has CRM access.' WHERE id=? AND workspace_id=?", [box.id, box.workspace_id]);
    return { skipped: 'no CRM access' };
  }
  let password; let xoauth2 = '';
  if (box.auth_type === 'oauth') { // Batch R2 D-A2-020: sign-in mailboxes carry sealed tokens, read over XOAUTH2
    try { xoauth2 = await (await import('./mailbox-oauth.js')).xoauth2For(box); }
    catch (e) { await q("UPDATE crm_user_mailboxes SET status='error', last_error=? WHERE id=? AND workspace_id=?", [String(e.message || 'Sign in again').slice(0, 255), box.id, box.workspace_id]); return { skipped: 'oauth refresh failed' }; }
  } else {
    try { password = unseal(JSON.parse(box.secret), binding(box.workspace_id, box.user_id, box.address)).password; }
    catch { await q("UPDATE crm_user_mailboxes SET status='error', last_error='The saved password could not be read. Connect the mailbox again.' WHERE id=? AND workspace_id=?", [box.id, box.workspace_id]); return { skipped: 'unreadable secret' }; }
  }
  const stats = { logged: 0, ignored: 0 };
  try {
    await fetchUnseen({ host: box.host, port: box.port, user: box.username, pass: password, xoauth2, max, connect: connect || connectGuarded(box.host, box.port), onMessage: async (raw) => {
      const r = await logParsed(parseEmail(raw), { workspaceId: box.workspace_id, mailbox: { projectId: box.project_id, userId: box.user_id, address: box.address }, source: { type: 'mailbox', name: box.address } });
      if (r.logged) { stats.logged += r.logged; return true; }
      stats.ignored += 1; return false; // not about a contact: left unread, untouched
    } });
    await q("UPDATE crm_user_mailboxes SET status='active', last_error='', last_polled_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [box.id, box.workspace_id]);
  } catch (e) {
    await q("UPDATE crm_user_mailboxes SET status='error', last_error=?, last_polled_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [String(e.message).slice(0, 255), box.id, box.workspace_id]);
    return { error: e.message };
  }
  return stats;
}
export async function pollAll(opts = {}) {
  if (!personalInboxEnabled()) return { skipped: 'Personal mailboxes are off (CRM_PERSONAL_INBOX)' };
  const boxes = await q("SELECT * FROM crm_user_mailboxes WHERE workspace_id>0 AND status IN ('active','error','paused') ORDER BY id LIMIT 200");
  const out = { boxes: boxes.length, logged: 0, errors: 0 };
  for (const b of boxes) { const r = await pollOne(b, opts); out.logged += r.logged || 0; if (r.error) out.errors += 1; }
  return out;
}
registerJob(PERSONAL_JOB, async () => {
  if (!personalInboxEnabled()) return { done: true, result: { skipped: 'off' } };
  const result = await pollAll();
  return { done: false, next: toMysql(Date.now() + POLL_MINUTES * 60000), result };
});
