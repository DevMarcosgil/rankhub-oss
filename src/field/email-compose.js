// src/field/email-compose.js - Roofr walk lane L4 (RX-w4-15 invoice email, RX-w4-41 work order email): a typed email with dynamic
// fields, a button label and CC, written through the one gated door for customer mail (src/crm/pay-messages.js queueMoneyMessage).
// Nothing is sent from here: while the workspace's Outbound email switch is off the message is a blocked draft in the contact's
// conversation; while it is on it is queued and the existing crm_doc_email job sends it (sendQueued takes a stub in tests).
// Roofr L5 (RX-w5-28, RX-w4-15, RX-w4-41): a saved template from the email library can fill the subject and message. A template's
// category decides where it is offered: Invoices in the invoice email, Work orders in the work order email.
// Roofr L5 send dialogs: the shared helper (src/field/send-dialog.js) now gives both dialogs real Cc and Bcc (up to 10 each, validated,
// screened against opt-outs), the template picker (saved templates and snippets), dynamic fields, files from the job or uploaded, and a
// Preview that writes nothing. Invoice mail supports formatted and plain text styles.
import { tx, fail, idOf } from '../crm/store.js';
import { queueMoneyMessage } from '../crm/pay-messages.js';
import { docLink, outboundEmailOn } from '../crm/doc-email.js';
import { ownedDoc } from '../crm/payments.js';
import { documentBrand } from '../crm/doc-brand.js';
import { config } from '../config.js';
import { money } from './store.js';
import { q, one } from '../db.js';
import { readBlocks, renderText } from '../crm/email-builder.js';
import { FIELDS, MAX_COPIES, fillFields, cleanCopies, composeTyped, composeDialogMail, gatherAttachments, previewOf, templateChoices, attachableFiles, textTemplateChoices, resolveTextChoice, composeTextBody } from './send-dialog.js';
import { composeDocText } from '../crm/doc-email.js';
import { normalizeAddress } from '../crm/messaging.js';
import { textingConfigured, TEXTING_NOT_CONFIGURED } from '../crm/phone/provider.js';

export { FIELDS, fillFields };
export const MAX_CC = MAX_COPIES;

// Roofr L5 (RX-w5-28): which template category each composer offers.
export const COMPOSER_CATEGORY = Object.freeze({ invoice: 'Invoices', work_order: 'Work orders' });
export async function templatesFor(scope, kind) {
  const cat = COMPOSER_CATEGORY[kind];
  if (!cat) return [];
  const rows = await q('SELECT id, name FROM crm_email_templates WHERE workspace_id=? AND project_id=? AND category=? ORDER BY name, id LIMIT 100', [scope.workspaceId, scope.projectId, cat]);
  return rows.map(r => ({ id: Number(r.id), name: r.name }));
}
// The template's subject and plain text, with {{customer.*}} / {{job.*}} / {{contact.*}} filled for this contact and job.
// A template from another category is refused, so the picker cannot be bypassed.
export async function templateMail(scope, templateId, kind, { contactId = null, jobId = null, deps = {} } = {}) {
  const t = await one('SELECT id, subject, category, blocks FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(templateId, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  if (t.category !== COMPOSER_CATEGORY[kind]) fail(400, `Pick a template in the ${COMPOSER_CATEGORY[kind] || 'right'} category`);
  const mergerFor = deps.mergerFor || (await import('../crm/email-templates.js')).mergerFor;
  const merge = contactId ? await mergerFor(scope, contactId, {}, jobId) : async (x) => x;
  return { subject: await merge(String(t.subject || '')), body: await merge(renderText(readBlocks(t.blocks))) };
}

// Pure. CC addresses: lower case, valid, no repeats, at most MAX_CC; a bad one is a 400 so a typo is never silently dropped.
export const ccOf = (v) => cleanCopies(v, 'CC');
// Pure. The message body: the typed text with fields filled; the link goes last under the button label (a plain text "button"), once.
export function buildEmail({ subject, body, buttonLabel = '', values = {} }) {
  const m = composeTyped({ subject, body, buttonLabel, values });
  return { subject: m.subject, text: m.text };
}

const truthy = v => v === true || v === 'on' || v === '1' || v === 'true' || v === 'yes';
const PREVIEW_LINK = () => `${config.appUrl}/d/your-private-link`; // shown in a preview; the real link is made only when the email is queued

// What the dialog shows: its template choices, and the job's files that can be attached.
export async function dialogChoices(scope, kind, { jobId = null } = {}) {
  return { templates: await templateChoices(scope, kind), files: await attachableFiles(scope, { jobId }) };
}

const dueOf = d => Number(d.total_cents) - Number(d.paid_cents || 0) - Number(d.credited_cents || 0);
// Invoice (RX-w4-15): to the invoice's customer, with Cc / Bcc, a template, fields, a button label, files and a Preview.
export async function composeInvoiceEmail(scope, input) {
  const cc = cleanCopies(input.cc, 'CC');
  const bcc = cleanCopies(input.bcc, 'Bcc');
  const preview = truthy(input.preview);
  // Files are read and checked before the transaction opens (it holds the invoice row): an invoice of another project has no job here.
  const pre = await one('SELECT field_job_id FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.document_id, 'Invoice'), scope.workspaceId, scope.projectId]);
  const files = pre ? await gatherAttachments(scope, input, { jobId: pre.field_job_id ?? null }) : [];
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Only an invoice is emailed from here');
    if (['draft', 'void'].includes(d.status)) fail(409, d.status === 'draft' ? 'Issue the invoice first' : 'This invoice is void');
    const contact = await db.get('SELECT id, name, email FROM crm_contacts WHERE id=? AND workspace_id=?', [d.contact_id, scope.workspaceId]);
    if (!contact) fail(404, 'The invoice has no customer');
    const brand = await documentBrand(d).catch(() => ({}));
    const link = preview ? PREVIEW_LINK() : await docLink(d, { run: (sql, a) => db.run(sql, a) });
    const values = { customer_name: String(contact.name || '').split(/\s+/)[0] || 'there', business: brand.name || '', number: d.number || `#${d.id}`, amount_due: money(dueOf(d)), due_date: d.due_date ? new Date(d.due_date).toISOString().slice(0, 10) : '', link };
    const defaults = { subject: 'Invoice @number', body: 'Hello @customer_name,\n\nInvoice @number has a balance of @amount_due.', button: 'View and pay your invoice' };
    const mail = await composeDialogMail(scope, input, { kind: 'invoice', values, link, defaults, contactId: contact.id, jobId: d.field_job_id ?? null });
    if (preview) return { preview: true, html: mail.html, ...previewOf({ to: contact.email, cc, bcc, mail, files, outboundOn: await outboundEmailOn(db, scope.workspaceId) }) };
    const r = await queueMoneyMessage(db, scope, contact, { channel: 'email', subject: mail.subject, body: mail.text, html: mail.html, cc, bcc, files });
    const results = [{ to: contact.email, ...r }];
    return { document_id: Number(d.id), subject: mail.subject, results, cc, bcc, cc_skipped: r.copies_skipped.map(s => s.address), copies_skipped: r.copies_skipped, attachments: files.length, drafted: r.status === 'drafted' };
  });
}

// Invoice by text (RX-w4-16): the text twin of composeInvoiceEmail. The text is drafted in the customer's SMS thread
// by crm/phone draftText and goes through the phone send gate; it is never written through queueMoneyMessage (that
// door never sends SMS). Refused up front only when texting is not configured for the project; once configured, the
// gate decides and a blocked draft carries its reason. A typed message with @fields, or a picked text template
// (channel 'sms', no add-on gate), replaces the default one-line text; Preview returns the exact text, sends nothing.
export async function composeInvoiceText(scope, input) {
  const preview = truthy(input.preview);
  if (!(await textingConfigured(scope.workspaceId, scope.projectId))) fail(409, TEXTING_NOT_CONFIGURED);
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Only an invoice is texted from here');
    if (['draft', 'void'].includes(d.status)) fail(409, d.status === 'draft' ? 'Issue the invoice first' : 'This invoice is void');
    const contact = await db.get('SELECT id, name, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [d.contact_id, scope.workspaceId]);
    if (!contact) fail(404, 'The invoice has no customer');
    const to = normalizeAddress('sms', contact.phone);
    if (!to) fail(400, 'The customer has no phone number to text. Add one on the contact, then text the invoice.');
    const consent = await db.get("SELECT suppressed, status FROM crm_consent WHERE contact_id=? AND channel='sms' AND workspace_id=?", [contact.id, scope.workspaceId]);
    if (consent && (Number(consent.suppressed) === 1 || consent.status === 'revoked')) fail(409, 'The customer opted out of texts');
    const brand = await documentBrand(d).catch(() => ({}));
    const link = preview ? PREVIEW_LINK() : await docLink(d, { run: (sql, a) => db.run(sql, a) });
    const picked = String(input.template ?? '').trim() ? await resolveTextChoice(scope, input.template, { contactId: contact.id, jobId: d.field_job_id ?? null }) : null;
    const raw = picked ? picked.body : String(input.body ?? '').trim();
    const values = { customer_name: String(contact.name || '').split(/\s+/)[0] || 'there', business: brand.name || '', number: d.number || `#${d.id}`, amount_due: money(dueOf(d)), due_date: d.due_date ? new Date(d.due_date).toISOString().slice(0, 10) : '', link };
    const text = raw ? composeTextBody({ body: raw, values }) : composeDocText({ kind: 'send_invoice', doc: d, contact, business: brand.name || '', link });
    if (preview) return { preview: true, to, text };
    const { draftText } = await import('../crm/phone/messages.js'); // dynamic: messages.js imports the CRM store, never this module
    const messageId = Number(await draftText(db, scope, { id: contact.id, phone: to }, 'sms', text));
    return { document_id: Number(d.id), message_id: messageId, to, text };
  });
}
// What the invoice text dialog shows: the project's text templates (channel 'sms').
export async function textDialogChoices(scope) { return { templates: await textTemplateChoices(scope) }; }

// Work order (RX-w4-41): To is the crew lead, locked. Sending the link is the existing send (new private link); the email carries it.
export async function composeWorkOrderEmail(scope, input, deps = {}) {
  const cc = cleanCopies(input.cc, 'CC');
  const bcc = cleanCopies(input.bcc, 'Bcc');
  const preview = truthy(input.preview);
  const woStore = deps.workOrders || await import('./work-orders.js');
  const w = await woStore.readWorkOrder(scope, idOf(input.work_order_id, 'Work order'));
  const lead = w.crew_lead;
  if (!lead || !lead.email) fail(409, 'Pick a crew lead with an email address before emailing the work order');
  const brand = await documentBrand({ workspace_id: scope.workspaceId, project_id: scope.projectId }).catch(() => ({}));
  const baseValues = { customer_name: w.customer_name || '', crew_lead_name: String(lead.name || '').split(/\s+/)[0] || 'there', business: brand.name || '', number: `#${w.id}`, job_address: w.address || '' };
  const defaults = { subject: 'Work order @number', body: 'Hello @crew_lead_name,\n\nWork order @number for @job_address is ready.', button: 'Open the work order' };
  const ctx = { kind: 'work_order', defaults, contactId: lead.id, jobId: w.job_id, deps };
  // Check everything typed first: the send below marks the order sent and replaces its private link, so a bad message, a bad Cc or a bad
  // attachment must stop before it.
  const trial = await composeDialogMail(scope, input, { ...ctx, values: { ...baseValues, link: PREVIEW_LINK() }, link: PREVIEW_LINK() });
  const files = await gatherAttachments(scope, input, { jobId: w.job_id });
  if (preview) return { preview: true, ...previewOf({ to: lead.email, cc, bcc, mail: trial, files, outboundOn: await outboundEmailOn(null, scope.workspaceId) }) };
  const sendRes = await woStore.sendWorkOrder(scope, { work_order_id: w.id, revision: input.revision }, deps.send || {});
  const mail = await composeDialogMail(scope, input, { ...ctx, values: { ...baseValues, link: sendRes.url }, link: sendRes.url });
  return tx(async (db) => {
    const r = await queueMoneyMessage(db, scope, { id: lead.id, name: lead.name, email: lead.email }, { channel: 'email', subject: mail.subject, body: mail.text, html: mail.html, cc, bcc, files });
    return { work_order_id: w.id, subject: mail.subject, results: [{ to: lead.email, ...r }], cc, bcc, cc_skipped: r.copies_skipped.map(s => s.address), copies_skipped: r.copies_skipped, attachments: files.length, drafted: r.status === 'drafted', url: sendRes.url };
  });
}
