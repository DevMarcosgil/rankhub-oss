// One door for a message about money (text-to-pay link, order confirmation, gift card). It goes through the same gates as every
// other customer message: through THIS door an SMS is always written as a blocked draft (this door never calls the phone sender;
// document texts go through crm/phone draftText/deliverText instead), and email is queued only while the
// workspace's Outbound email switch is on, otherwise it is a blocked draft in the contact's conversation. Nothing is sent here.
import { enqueue } from '../jobs.js';
import { normalizeAddress, sendingStatus } from './messaging.js';
import { DOC_EMAIL_JOB, OFF_DETAIL, outboundEmailOn } from './doc-email.js';
import { screenCopies } from './send-copies.js';

// db is a transaction handle (src/crm/store.js tx). Returns { message_id, status, reason, copies_skipped }.
// Roofr L5 send dialogs (RX-w8-32, RX-w4-15, RX-w4-41): an email may also carry real Cc and Bcc addresses (screened: an opted-out or blocked
// address is dropped and listed in copies_skipped), an HTML copy with the call-to-action button, and files (already stored and checked by
// src/field/send-dialog.js: [{ name, mime, size_bytes, storage_key }]). With the switch off the same message is a blocked draft.
export async function queueMoneyMessage(db, scope, contact, { channel, subject = '', body, cc = [], bcc = [], html = '', files = [] }) {
  const ch = channel === 'sms' ? 'sms' : 'email';
  const destination = normalizeAddress(ch, ch === 'email' ? contact.email : contact.phone);
  if (!destination) return { message_id: null, status: 'skipped', reason: `The contact has no ${ch === 'email' ? 'email address' : 'phone number'}` };
  const consent = await db.get("SELECT suppressed, status FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=?", [contact.id, ch, scope.workspaceId]);
  if (consent && (Number(consent.suppressed) === 1 || consent.status === 'revoked')) return { message_id: null, status: 'skipped', reason: `The contact opted out of ${ch}` };
  const live = ch === 'email' && await outboundEmailOn(db, scope.workspaceId);
  const reason = live ? '' : ch === 'email' ? OFF_DETAIL : sendingStatus().reason;
  const copies = ch === 'email' && ((cc || []).length || (bcc || []).length) ? await screenCopies(db, scope.workspaceId, { cc, bcc, to: destination }) : { cc: [], bcc: [], skipped: [] };
  let conv = await db.get('SELECT id FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=? AND workspace_id=?', [scope.projectId, contact.id, ch, scope.workspaceId]);
  if (!conv) { const ins = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, contact.id, ch]); conv = { id: ins.insertId }; }
  const clean = String(subject).replace(/[\r\n]+/g, ' ').trim(); // a subject is one line: no header can be injected through it
  const m = await db.run('INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, body_html, status, blocked_reason, cc, bcc, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, conv.id, ch, 'outbound', destination, ch === 'email' ? clean.slice(0, 200) : '', String(body).slice(0, 10000), ch === 'email' && html ? String(html) : null, live ? 'queued' : 'blocked', reason, copies.cc.join(', '), copies.bcc.join(', '), scope.userId ?? null]);
  if (ch === 'email') {
    for (const f of files || []) {
      await db.run("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel, created_by) VALUES (?,?,?,?,?,?,?,'ready','email',?)",
        [scope.workspaceId, scope.projectId, m.insertId, String(f.name).slice(0, 200), String(f.mime).slice(0, 100), Number(f.size_bytes) || 0, f.storage_key, scope.userId ?? null]);
    }
  }
  await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [m.insertId, `${live ? '' : 'Draft: '}${subject || body}`.slice(0, 200), conv.id, scope.workspaceId]);
  if (live) { const mid = m.insertId; db.after(() => enqueue(DOC_EMAIL_JOB, { key: `mail:${mid}`, messageId: mid }, { workspaceId: scope.workspaceId, dedupe: true })); }
  return { message_id: Number(m.insertId), status: live ? 'queued' : 'drafted', reason, copies_skipped: copies.skipped };
}
