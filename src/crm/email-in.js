// Email-in (jn107, JN-150/149): one IMAP mailbox (IMAP_HOST / IMAP_USER / IMAP_PASS) polled by the `crm_email_in` job.
// Without those env vars the job no-ops and the Email settings page says "not configured".
//
// Routing, strictest first (a message is never matched across workspaces by From alone):
//   1. a recipient address <mailbox>+<workspace token>@ (BCC or forward to the address on Email settings);
//   2. In-Reply-To / References naming a Message-ID we sent (crm_messages.provider_message_id).
// Inside the workspace: From = a contact -> an inbound message on that contact's email thread (per project);
// From = one of our users (a BCC of mail they sent) -> a 'logged' outbound copy on each To/Cc contact's thread.
// Dedupe: the same Message-ID is logged once per conversation. Auto-replies and bulk mail are skipped.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { enqueue, registerJob } from '../jobs.js';
import { fetchUnseen, parseEmail, stripQuoted } from '../integrations/imap.js';
import { tx, activity } from './store.js';
import { contactOwnSql } from '../field/job-access.js';
import { emitEvent } from './events.js';
import { earn } from './engagement.js'; // wave 2 lane 9: engagement points
import { imapConfigured } from './email-out.js';
import { notifyReceived } from './messaging.js';
import { parseDsn } from './email-rules.js';
import { eOn, inboxOf } from './workflow-e13.js'; // lane E D-A3-038
import { applyBounceNotice } from './email-health.js'; // GHL lane 12 (294): bounce notices

export const EMAIL_IN_JOB = 'crm_email_in';
const POLL_MINUTES = 5;
const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');

// Workspace token from any recipient: <local>+<16 hex>@domain.
export function tokenFrom(addresses) {
  for (const a of addresses || []) { const m = /^[^@+]+\+([a-f0-9]{16})@/.exec(String(a).toLowerCase()); if (m) return m[1]; }
  return null;
}
// Pure: which threads get this message. users/contacts are this workspace's rows ({ id, email } / { id, project_id, email }).
export function inboundPlan(msg, { users, contacts }) {
  const byEmail = (list, addr) => list.filter((x) => String(x.email || '').toLowerCase() === addr);
  const fromUser = byEmail(users, msg.from)[0] || null;
  if (fromUser) {
    const targets = [...new Set([...msg.to, ...msg.cc])].flatMap((a) => byEmail(contacts, a));
    return { kind: 'logged', userId: fromUser.id, targets: targets.map((c) => ({ contact_id: c.id, project_id: c.project_id })) };
  }
  return { kind: 'inbound', userId: null, targets: byEmail(contacts, msg.from).map((c) => ({ contact_id: c.id, project_id: c.project_id })) };
}

async function workspaceFor(msg) {
  const token = tokenFrom([...msg.to, ...msg.cc, ...msg.deliveredTo]);
  if (token) { const w = await one('SELECT workspace_id FROM crm_workspace_settings WHERE inbound_token=?', [token]); if (w) return w.workspace_id; }
  const ids = [...msg.inReplyTo, ...msg.references].slice(0, 20);
  if (ids.length) {
    const m = await one(`SELECT workspace_id FROM crm_messages WHERE provider_message_id IN (${ids.map(() => '?').join(',')}) LIMIT 1`, ids);
    if (m) return m.workspace_id;
  }
  return null;
}

// Logs one parsed message. Returns { routed, logged, reason } — every outcome counts as handled (the mail is marked seen).
// forced workspaceId + source: a person's own mailbox (src/crm/personal-mailbox.js) already knows the workspace and says where the mail came from.
// Pure: a person's own mailbox. Only mail From the mailbox address counts as theirs (an outbound copy for the To/Cc contacts, attributed
// to the mailbox owner); every other message is inbound for the From contact. The author is never read from other headers.
export function mailboxPlan(msg, { address, userId, contacts }) {
  const byEmail = (addr) => contacts.filter((x) => String(x.email || '').toLowerCase() === addr);
  const mine = String(msg.from || '').toLowerCase() === String(address || '').toLowerCase();
  if (mine) return { kind: 'logged', userId, targets: [...new Set([...msg.to, ...msg.cc])].flatMap(byEmail).map((c) => ({ contact_id: c.id, project_id: c.project_id })) };
  return { kind: 'inbound', userId: null, targets: byEmail(msg.from).map((c) => ({ contact_id: c.id, project_id: c.project_id })) };
}
// mailbox: { projectId, userId, address } for a personal mailbox: contacts are matched only in that project and only if that user may see them.
export async function logParsed(msg, { onLogged, workspaceId: forced = null, source = null, mailbox = null } = {}) {
  const dsn = parseDsn(msg); // a bounce notice is handled, never logged as a conversation message
  if (dsn) { const r = await applyBounceNotice(dsn); return { routed: r.applied, logged: 0, reason: r.applied ? 'bounce notice' : r.reason }; }
  if (msg.loop?.loop) return { routed: false, logged: 0, reason: `mail loop: ${msg.loop.reasons[0]}` }; // W2.3 D-A1-117: a message bouncing around, or one of our own coming back, is never filed or answered
  if (msg.autoSubmitted) return { routed: false, logged: 0, reason: 'auto-reply or bulk mail' };
  if (!msg.from) return { routed: false, logged: 0, reason: 'no From address' };
  const workspaceId = forced || await workspaceFor(msg);
  if (!workspaceId) return { routed: false, logged: 0, reason: 'no workspace token or known reply' };
  const addrs = [...new Set([msg.from, ...msg.to, ...msg.cc])].slice(0, 50);
  const users = mailbox ? [] : await q(`SELECT id, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND LOWER(email) IN (${addrs.map(() => '?').join(',')})`, [workspaceId, ...addrs]);
  const own = mailbox ? await contactOwnSql({ workspaceId, userId: mailbox.userId }, 'crm_contacts') : { sql: '', args: [] }; // crm.assigned_only: only the contacts this person may see
  const contacts = await q(`SELECT id, project_id, email FROM crm_contacts WHERE workspace_id=?${mailbox ? ' AND project_id=?' : ''} AND merged_into_id IS NULL${mailbox ? ' AND deleted_at IS NULL' : ''} AND LOWER(email) IN (${addrs.map(() => '?').join(',')})${own.sql}`, [workspaceId, ...(mailbox ? [mailbox.projectId] : []), ...addrs, ...own.args]);
  const plan = mailbox ? mailboxPlan(msg, { address: mailbox.address, userId: mailbox.userId, contacts }) : inboundPlan(msg, { users, contacts });
  if (!plan.targets.length) return { routed: true, logged: 0, reason: 'no matching contact' };
  const body = (stripQuoted(msg.text) || msg.text || '(no text)').slice(0, 10000);
  let logged = 0;
  for (const t of plan.targets) {
    const scope = { workspaceId, projectId: t.project_id, userId: plan.userId };
    const out = await tx(async (db) => {
      let conv = await db.get("SELECT * FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel='email' FOR UPDATE", [t.project_id, t.contact_id]);
      const newThread = !conv; // W4.1 D-A3-038: the "new conversation" filter
      if (!conv) { const ins = await db.run("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [workspaceId, t.project_id, t.contact_id]); conv = { id: ins.insertId, assigned_to: null }; }
      if (msg.messageId && await db.get('SELECT 1 AS x FROM crm_messages WHERE workspace_id=? AND conversation_id=? AND external_id=?', [workspaceId, conv.id, msg.messageId])) return null;
      const inbound = plan.kind === 'inbound';
      const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, created_by, external_id, sent_at, source_type, source_name) VALUES (?,?,?,'email',?,?,?,?,?,?,?,?,?,?)",
        [workspaceId, t.project_id, conv.id, inbound ? 'inbound' : 'outbound', inbound ? '' : msg.to.concat(msg.cc).join(', ').slice(0, 254), msg.subject, body, inbound ? 'received' : 'logged', plan.userId, msg.messageId || null, inbound ? null : toMysql(Date.now()), source ? source.type : '', source ? String(source.name || '').slice(0, 120) : '']);
      await db.run("UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=?, status='open' WHERE id=?", [r.insertId, body.replace(/\s+/g, ' ').slice(0, 200), conv.id]);
      await activity(db, scope, inbound ? 'message.received' : 'message.logged', r.insertId, inbound ? 'Email received (mailbox)' : 'Email copy logged from BCC');
      if (inbound) {
        await emitEvent(db, scope, 'customer_replied', t.contact_id, { channel: 'email', conversation_id: conv.id, body: body.slice(0, 500), subject: String(msg.subject || '').slice(0, 200), has_attachment: msg.hasAttachment ? 1 : 0, new_conversation: newThread ? 1 : 0, ...(eOn('workflowInboxFilter') ? { inbox: inboxOf(msg, mailbox) } : {}) });
        await earn(db, scope, t.contact_id, 'reply');
        await notifyReceived(db, scope, { ...conv, channel: 'email', contact_id: t.contact_id }, body);
      }
      return { messageId: r.insertId, conversationId: conv.id, assignedTo: conv.assigned_to, inbound, scope, contactId: t.contact_id };
    });
    if (out) { logged++; if (onLogged) await onLogged(out, msg).catch((e) => console.error('email-in onLogged failed:', e.message)); }
  }
  return { routed: true, logged, reason: '' };
}

export async function pollMailbox({ connect, max = 25 } = {}) {
  if (!imapConfigured()) return { skipped: 'IMAP is not configured (IMAP_HOST, IMAP_USER, IMAP_PASS)' };
  const stats = { routed: 0, unrouted: 0, logged: 0 };
  const out = await fetchUnseen({ ...config.imap, max, connect, onMessage: async (raw) => {
    const r = await logParsed(parseEmail(raw));
    if (r.routed) stats.routed++; else stats.unrouted++;
    stats.logged += r.logged;
    return true;
  } });
  return { ...out, ...stats };
}

// One recurring job for the whole install (workspace NULL). Started from Email settings when IMAP is configured.
export async function startEmailIn() {
  if (!imapConfigured()) return null;
  return enqueue(EMAIL_IN_JOB, { key: 'email-in' }, { dedupe: true });
}
registerJob(EMAIL_IN_JOB, async () => {
  if (!imapConfigured()) return { done: true, result: { skipped: 'IMAP is not configured' } };
  const result = await pollMailbox();
  return { done: false, next: toMysql(Date.now() + POLL_MINUTES * 60000), result };
});
