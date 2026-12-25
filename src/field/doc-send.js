// src/field/doc-send.js - Roofr L5 send dialogs: "Send by email" for a change order and for a PDF Signer document.
// PR #594 made the Change order and PDF Signer emails editable (src/crm/doc-templates.js) but nothing sent them. These two functions are
// that send path. They reuse the pieces the proposal email uses and add nothing outbound of their own:
//   * the template: composeFromTemplate / composeDialogMail (src/field/send-dialog.js), so the workspace's edited wording goes out;
//   * the guarded door: queueMoneyMessage (src/crm/pay-messages.js): the contact's consent, the Outbound email switch, Cc / Bcc screening,
//     the queued crm_doc_email job (src/crm/doc-email.js sendQueued).
// Nothing is sent automatically: only on the person's click. While the Outbound email switch is off the click is refused with the same
// words the proposal email uses (OFF_DETAIL) and nothing is created: no change order is made ready, no signature request is made.
// Permissions are the ones the existing actions need: money.edit for a change order (checked by the tool, like send-change-order),
// documents.edit for a PDF Signer request (checked again here and by requestSignature).
import { one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, idOf } from '../crm/store.js';
import { OFF_DETAIL, outboundEmailOn } from '../crm/doc-email.js';
import { mintLink } from '../crm/public-links.js';
import { queueMoneyMessage } from '../crm/pay-messages.js';
import { documentBrand } from '../crm/doc-brand.js';
import { writeLog } from './store.js';
import { requireJobAccess } from './job-access.js';
import * as team from './team.js';
import { cleanCopies, composeDialogMail, gatherAttachments, previewOf, contactForAddress } from './send-dialog.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const truthy = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);
const first = (name) => String(name || '').split(/\s+/)[0] || 'there';
const optedOut = async (scope, contactId) => {
  const c = await one("SELECT suppressed, status FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=?", [contactId, scope.workspaceId]);
  return !!c && (Number(c.suppressed) === 1 || c.status === 'revoked');
};

// ---------- change order ----------
export async function emailChangeOrder(scope, input) {
  const proposals = await import('./proposals.js');
  const id = idOf(input.co_id ?? input.id, 'Change order');
  const co = await proposals.readChangeOrder(scope, id); // 404 for another project or workspace, and for a job this login may not see
  if (['signed', 'declined'].includes(co.status)) fail(409, `This change order is ${co.status}; it is not sent again`);
  const row = await one(`SELECT d.contact_id, c.name, c.email FROM field_change_orders co JOIN field_proposals p ON p.id=co.proposal_id AND p.workspace_id=co.workspace_id AND p.project_id=co.project_id
    JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id LEFT JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
    WHERE co.id=? AND co.workspace_id=? AND co.project_id=?`, [id, scope.workspaceId, scope.projectId]);
  if (!row || row.contact_id == null) fail(400, 'This job has no customer contact to send to. Set the customer on the Job page.');
  const to = String(row.email || '').trim().toLowerCase();
  if (!EMAIL.test(to)) fail(400, 'This customer has no email address on file. Add one on the Job page, then send.');
  const preview = truthy(input.preview);
  if (!preview && !(await outboundEmailOn(null, scope.workspaceId))) fail(409, OFF_DETAIL);
  if (!preview && (await optedOut(scope, row.contact_id))) fail(409, 'The customer opted out of email');
  const cc = cleanCopies(input.cc, 'CC'); const bcc = cleanCopies(input.bcc, 'Bcc');
  const brand = await documentBrand({ workspace_id: scope.workspaceId, project_id: scope.projectId }).catch(() => ({}));
  const number = String(co.number); const propNo = co.proposal_number || '';
  const ctxFor = (link) => ({ kind: 'change_order', link, values: { customer_name: first(row.name), business: brand.name || '', number, proposal_number: propNo, job_address: co.job.address || '', link },
    systemVars: { customer_name: first(row.name), business: brand.name || '', number, proposal_number: propNo },
    defaults: { subject: 'Change order @number on proposal @proposal_number from @business', body: 'Hello @customer_name,\n\nChange order @number on proposal @proposal_number is ready for your review.', button: 'View Change Order' }, contactId: row.contact_id, jobId: co.job.id });
  const placeholder = `${config.appUrl}/c/your-private-link`;
  const trial = await composeDialogMail(scope, input, ctxFor(placeholder)); // a bad subject or message stops here, before anything changes
  const files = await gatherAttachments(scope, input, { jobId: co.job.id });
  if (preview) return { preview: true, ...previewOf({ to, cc, bcc, mail: trial, files, outboundOn: await outboundEmailOn(null, scope.workspaceId) }) };
  if (co.status === 'draft') await proposals.sendChangeOrder(scope, { id }); // a draft is made ready first (PDF, number), as for a proposal
  return tx(async (db) => {
    const token = await mintLink(scope, 'change_order', id, { source: 'email', run: (sql, args) => db.run(sql, args) });
    const link = `${config.appUrl}/c/${token}`;
    const mail = await composeDialogMail(scope, input, ctxFor(link));
    const r = await queueMoneyMessage(db, scope, { id: row.contact_id, name: row.name, email: to }, { channel: 'email', subject: mail.subject, body: mail.text, html: mail.html, cc, bcc, files });
    if (r.status !== 'queued') fail(409, r.reason || OFF_DETAIL);
    await writeLog(db, scope, co.job.id, 'change_order', `Change order #${number} on ${propNo} emailed to ${to}`);
    return { id, number: co.number, to, message_id: r.message_id, cc, bcc, copies_skipped: r.copies_skipped, attachments: files.length };
  });
}

// ---------- PDF Signer document ----------
// Sends a signing link by email: makes a NEW signature request (the link of an earlier one is not kept, only its hash) and queues the
// email that carries it. The signer is the contact of this project with that email, or a new one (no automation starts).
export async function emailSignatureRequest(scope, input) {
  const signing = await import('./doc-signing.js');
  if (!(await team.can(scope, 'documents.edit'))) fail(403, 'Requesting a signature needs the "documents.edit" permission. Ask the workspace owner to change your role on Team.');
  const docId = idOf(input.document_id, 'Document');
  const d = await one('SELECT id, job_id, name, access, archived_at FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [docId, scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Document not found');
  if (d.job_id != null) await requireJobAccess(scope, d.job_id, 'Document not found');
  if (d.access === 'owner' && !(scope.role === 'owner' || scope.role === 'admin')) fail(403, 'Only the owner can use an owner-only document');
  if (d.archived_at) fail(409, 'This document is archived.');
  const name = String(input.signer_name ?? '').trim();
  if (name.length < 2) fail(400, 'Signer name must be at least 2 characters');
  const email = String(input.signer_email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email)) fail(400, 'Enter the signer\'s email address to send the link');
  const preview = truthy(input.preview);
  if (!preview && !(await outboundEmailOn(null, scope.workspaceId))) fail(409, OFF_DETAIL);
  const known = await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, email]);
  if (!preview && known && (await optedOut(scope, known.id))) fail(409, 'The signer opted out of email');
  const cc = cleanCopies(input.cc, 'CC'); const bcc = cleanCopies(input.bcc, 'Bcc');
  const brand = await documentBrand({ workspace_id: scope.workspaceId, project_id: scope.projectId }).catch(() => ({}));
  const ctxFor = (link) => ({ kind: 'pdf_signer', link, values: { customer_name: first(name), business: brand.name || '', document_name: d.name, job_address: '', link },
    systemVars: { customer_name: first(name), business: brand.name || '', document_name: d.name },
    defaults: { subject: '@document_name is ready to sign - @business', body: 'Hello @customer_name,\n\n@document_name is ready for your signature. Open it, review it and sign.', button: 'View and Sign' }, contactId: known?.id ?? null, jobId: d.job_id ?? null });
  const trial = await composeDialogMail(scope, input, ctxFor(`${config.appUrl}/sign/your-private-link`));
  const files = d.job_id != null ? await gatherAttachments(scope, input, { jobId: d.job_id }) : await gatherAttachments(scope, { ...input, attach: [] }, {});
  if (preview) return { preview: true, ...previewOf({ to: email, cc, bcc, mail: trial, files, outboundOn: await outboundEmailOn(null, scope.workspaceId) }) };
  const request = await signing.requestSignature(scope, { document_id: docId, signer_name: name, signer_email: email, expires_days: input.expires_days });
  try {
    const mail = await composeDialogMail(scope, input, ctxFor(request.url));
    return await tx(async (db) => {
      const who = await contactForAddress(db, scope, { name, email });
      const r = await queueMoneyMessage(db, scope, who, { channel: 'email', subject: mail.subject, body: mail.text, html: mail.html, cc, bcc, files });
      if (r.status !== 'queued') fail(409, r.reason || OFF_DETAIL);
      await writeLog(db, scope, d.job_id ?? null, 'document', `Signature link for "${d.name}" emailed to ${name} <${email}>`, { source: 'app' });
      return { id: request.id, document_id: docId, job_id: d.job_id, signer_name: name, to: email, message_id: r.message_id, cc, bcc, copies_skipped: r.copies_skipped, attachments: files.length };
    });
  } catch (e) {
    // The email was refused after the request was made (the signer opted out in between, a database error): the request is canceled so no
    // live signing link exists that nobody was sent.
    await signing.cancelSignature(scope, { request_id: request.id }).catch(() => null);
    throw e;
  }
}
