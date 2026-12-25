import { emailHold } from '../launch/workspace-delivery.js';
// Gated document emails (JobNimbus batch 4, JN-083 / JN-099 / JN-100 / JN-106): the workflow actions send_invoice,
// send_estimate and send_receipt. A workspace switch, crm_workspace_settings.outbound_email, decides whether RankHub
// emails customers at all. It is OFF by default; while off the step is logged `blocked` ("Outbound email is off
// (Settings)") and nothing is written or sent. When on, the step writes the email into the contact's conversation
// (status queued) and, after it commits, crm_doc_email hands it to src/integrations/mail.js. The job checks the switch
// again, so turning it off stops anything still queued. Without SMTP_* the message ends `failed` with mail.js's reason.
import { q, one } from '../db.js';
import { registerJob } from '../jobs.js';
import { config } from '../config.js';
import { sendMail } from '../integrations/mail.js';
import { money } from '../field/store.js';
import { mintLink } from './public-links.js';

export const DOC_EMAIL_JOB = 'crm_doc_email';
export const OFF_DETAIL = 'Outbound email is off (Settings)';

export async function outboundEmailOn(db, workspaceId) {
  const r = await (db || { get: one }).get('SELECT outbound_email FROM crm_workspace_settings WHERE workspace_id=?', [workspaceId]);
  return Number(r?.outbound_email) === 1 && !await emailHold(workspaceId, null, db);
}
export async function setOutboundEmail(scope, on) {
  const v = ['1', 'true', 'on', 1, true].includes(on) ? 1 : 0;
  await q('INSERT INTO crm_workspace_settings (workspace_id, outbound_email) VALUES (?,?) ON DUPLICATE KEY UPDATE outbound_email=VALUES(outbound_email)', [scope.workspaceId, v]);
  return { outbound_email: v };
}

// Subject and text for one document email. kind: send_invoice | send_estimate | send_receipt | send_proposal. Integer cents in.
// send_proposal (Roofr re-audit RF-12, lane B): no amount in the mail; the proposal page shows every option.
export function composeDocEmail({ kind, doc, contact, business = '', amountCents = null, link, payOnline = false }) {
  const from = business ? ` from ${business}` : '';
  const hello = `Hello ${String(contact?.name || '').split(/\s+/)[0] || 'there'},`;
  const number = doc.number || `#${doc.id}`;
  const due = Number(doc.total_cents) - Number(doc.paid_cents || 0) - Number(doc.credited_cents || 0); // 109: credits applied
  if (kind === 'send_proposal') {
    return { subject: `Proposal ${number}${from}`, text: `${hello}\n\nYour proposal ${number} is ready. Open it here to review the options, choose the one you want and sign:\n${link}\n\nThank you,\n${business || 'Our team'}` };
  }
  if (kind === 'send_estimate') {
    return { subject: `Estimate ${number}${from}`, text: `${hello}\n\nYour estimate ${number} for ${money(doc.total_cents)} is ready. View and accept it here:\n${link}\n\nThank you,\n${business || 'Our team'}` };
  }
  if (kind === 'send_receipt') {
    const paid = amountCents != null ? Number(amountCents) : Number(doc.paid_cents || 0);
    return { subject: `Receipt for invoice ${number}${from}`, text: `${hello}\n\nWe received your payment of ${money(paid)} toward invoice ${number}. ${due > 0 ? `Balance remaining: ${money(due)}.` : 'This invoice is paid in full.'}\n\nYour invoice: ${link}\n\nThank you,\n${business || 'Our team'}` };
  }
  const late = doc.due_date ? ` It was due ${String(doc.due_date instanceof Date ? doc.due_date.toISOString().slice(0, 10) : doc.due_date).slice(0, 10)}.` : '';
  return { subject: `Invoice ${number}${from}`, text: `${hello}\n\nInvoice ${number} has a balance of ${money(due)}.${late} View it here:\n${link}\n\nThank you,\n${business || 'Our team'}` };
}
// The customer link for one message: a new link is made for it (hashed at rest, src/crm/public-links.js), and earlier links
// to the same document keep working. The message body is the only place the address is kept.
export async function docLink(doc, { run = null, path = '/d/', source = 'email' } = {}) {
  const token = await mintLink({ workspaceId: doc.workspace_id, projectId: doc.project_id, userId: null }, 'document', doc.id, { source, run });
  return `${config.appUrl}${path}${token}`;
}
// One short text (SMS) for a document: a proposal (lane B) or an invoice (RX-w4-16). The link goes last so a clipped preview still shows it.
export function composeDocText({ kind, doc, contact, business = '', link }) {
  const first = String(contact?.name || '').split(/\s+/)[0] || 'Hello';
  const number = doc.number || `#${doc.id}`;
  if (kind === 'send_invoice') {
    const due = Number(doc.total_cents || 0) - Number(doc.paid_cents || 0) - Number(doc.credited_cents || 0);
    const dueDate = doc.due_date ? String(doc.due_date instanceof Date ? doc.due_date.toISOString().slice(0, 10) : doc.due_date).slice(0, 10) : '';
    return `${first}, invoice ${number}${business ? ` from ${business}` : ''} has a balance of ${money(due)}${dueDate ? `, due ${dueDate}` : ''}. View and pay here: ${link}`.replace(/\s+/g, ' ').trim();
  }
  if (kind !== 'send_proposal') { const e = new Error('Only proposals and invoices are sent by text'); e.statusCode = 400; e.crm = true; throw e; }
  return `${first}, your proposal ${number}${business ? ` from ${business}` : ''} is ready. Review the options, choose one and sign here: ${link}`.replace(/\s+/g, ' ').trim();
}

// Sends one queued message. The switch is read again: off now = blocked, never sent.
export async function sendQueued(messageId, { send = sendMail, workspaceId = null } = {}) {
  const m = await one(`SELECT * FROM crm_messages WHERE id=? AND status='queued' AND direction='outbound' AND channel='email'
    ${workspaceId == null ? '' : 'AND workspace_id=?'}`, workspaceId == null ? [messageId] : [messageId, workspaceId]);
  if (!m) return { skipped: true };
  const paused = await emailHold(m.workspace_id, m.source_type);
  if (paused || !await outboundEmailOn(null, m.workspace_id)) {
    await q("UPDATE crm_messages SET status='blocked', blocked_reason=? WHERE id=? AND workspace_id=? AND status='queued'", [paused || OFF_DETAIL, m.id, m.workspace_id]);
    return { blocked: true };
  }
  // Claim first so a retried job never sends the same message twice.
  const claim = await q("UPDATE crm_messages SET status='sending' WHERE id=? AND workspace_id=? AND status='queued'", [m.id, m.workspace_id]);
  if (!claim.affectedRows) return { skipped: true };
  // Roofr L5 send dialogs: a typed email may carry Cc, Bcc and files from the job. The copies are screened again here (an address that
  // opted out or was blocked after the message was queued is dropped, never mailed), and the files on the message go out as attachments.
  const { splitList, screenCopies, skippedNote } = await import('./send-copies.js');
  const copies = splitList(m.cc).length || splitList(m.bcc).length ? await screenCopies(null, m.workspace_id, { cc: splitList(m.cc), bcc: splitList(m.bcc), to: m.destination }) : { cc: [], bcc: [], skipped: [] };
  let attachments = [];
  if (await one("SELECT 1 AS x FROM crm_message_files WHERE workspace_id=? AND message_id=? AND status='ready' LIMIT 1", [m.workspace_id, m.id])) {
    const { emailAttachments } = await import('./inbox-w21.js');
    attachments = await emailAttachments(m.workspace_id, m.id);
  }
  const r = await send({ to: m.destination, subject: m.subject, text: m.body, ...(m.body_html ? { html: m.body_html } : {}), ...(copies.cc.length ? { cc: copies.cc } : {}), ...(copies.bcc.length ? { bcc: copies.bcc } : {}), ...(attachments.length ? { attachments } : {}) });
  await q('UPDATE crm_messages SET status=?, blocked_reason=? WHERE id=? AND workspace_id=?', [r.sent ? 'sent' : 'failed', r.sent ? skippedNote(copies.skipped) : String(r.reason || 'Not sent').slice(0, 200), m.id, m.workspace_id]);
  return { sent: !!r.sent, reason: r.reason };
}
registerJob(DOC_EMAIL_JOB, async (job) => ({ done: true, result: await sendQueued(Number(job.payload.messageId), { workspaceId: Number(job.workspace_id) || 0 }) }));
