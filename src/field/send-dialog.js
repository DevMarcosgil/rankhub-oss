// src/field/send-dialog.js - Roofr L5 send dialogs (RX-w8-32 proposal email, RX-w4-15 invoice email, RX-w4-41 work order email,
// RX-w5-25 new message, and the change order / PDF Signer emails): ONE helper behind every dialog. It holds what the dialogs share and
// nothing that sends: the Cc / Bcc list rules, the template picker (saved email templates, snippets and the editable system emails of
// RX-w5-33), the typed subject and message with dynamic fields, and attachments chosen from the job's own files by id.
// Every message is then written through the existing gated door (src/crm/pay-messages.js queueMoneyMessage: the contact's consent, the
// workspace's Outbound email switch, Cc / Bcc screening, the queued crm_doc_email job). There is no new outbound path.
// Rules: an attachment id must belong to the job (or, in the inbox, to a job of the conversation's contact) in this workspace and project;
// a login without documents.view attaches nothing; owner-only documents stay owner-only; a subject is one line; every address is validated.
import { q, one } from '../db.js';
import { fail, str, createContact } from '../crm/store.js';
import { withFlags } from '../context.js';
import { storeUploads } from '../crm/inbox-w21.js';
import { attachmentError, snippetVisible, ATTACH_LIMITS } from '../crm/inbox-rules-w21.js';
import { DOC_TEMPLATES, composeFromTemplate, safeButtonHref } from '../crm/doc-templates.js';
import { mdEscape, richToHtml } from './rich-text.js';
import { escapeHtml, readBlocks, renderEmail, renderText } from '../crm/email-builder.js';
import { jobFilterSql } from './job-access.js';
import * as team from './team.js';

export const MAX_COPIES = 10;
export const MAX_ATTACHMENTS = ATTACH_LIMITS.email.files;
export const MAX_ATTACHMENT_BYTES = ATTACH_LIMITS.email.fileBytes;
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const BLOCKED_EXT = new Set(['html', 'md']); // the same two types a message never carries (src/crm/inbox-w21.js)

// What each dialog offers in its template picker. system = the editable default email of RX-w5-33 (Settings > System emails).
export const KINDS = Object.freeze({
  proposal: { category: 'Proposals', system: 'doc_proposal' },
  invoice: { category: 'Invoices', system: '' },
  work_order: { category: 'Work orders', system: '' },
  change_order: { category: 'Change orders', system: 'doc_change_order' },
  pdf_signer: { category: '', system: 'doc_pdf_signer' },
});

// ---------- dynamic fields ----------
export const FIELDS = Object.freeze(['customer_name', 'business', 'link', 'number', 'amount_due', 'due_date', 'job_address', 'crew_lead_name', 'cosigner_name', 'document_name', 'proposal_number']);
// Pure. "@customer_name" style tokens for the known fields only; anything else (an email address, "@home") is left alone.
export function fillFields(text, values = {}) {
  return String(text ?? '').replace(/(^|[^\w.])@([a-z_]+)\b/g, (m, pre, name) => (FIELDS.includes(name) ? `${pre}${values[name] ?? ''}` : m));
}

// ---------- recipients ----------
// Pure. Cc / Bcc addresses: lower case, valid, no repeats, at most MAX_COPIES; a bad one is a 400 so a typo is never silently dropped.
// A line break or a second header typed into the box ("a@x.com\nBcc: b@x.com") splits into words that are not addresses, so it is refused.
export function cleanCopies(v, label = 'Cc') {
  const list = [].concat(v || []).flatMap((x) => String(x ?? '').split(/[,;\s]+/)).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = list.find((s) => !EMAIL.test(s) || s.length > 190);
  if (bad) fail(400, `${label}: "${bad.slice(0, 80)}" is not an email address`);
  const out = [...new Set(list)];
  if (out.length > MAX_COPIES) fail(400, `At most ${MAX_COPIES} ${label} addresses`);
  return out;
}
// Pure. One line, never empty, at most 200 characters: no line break can start another header.
export const cleanSubject = (v) => str(String(v ?? '').split(/\s+/).join(' ').trim(), { max: 200, min: 1, label: 'Subject' });

// ---------- the typed message ----------
const paras = (s) => escapeHtml(s).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => `<p style="margin:0 0 16px">${p.replace(/\n/g, '<br>')}</p>`).join('');
// Pure. The HTML copy of a typed message: its paragraphs, then one button. Marketing layouts are out of scope: plain text plus this button.
export function htmlOf(text, label, link) {
  const href = safeButtonHref(link);
  if (!href) return '';
  const button = `<p style="margin:0 0 16px"><a href="${escapeHtml(href)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 24px;border-radius:6px" data-cta>${escapeHtml(label)}</a></p>`;
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#111827">${paras(text)}${button}</div>`;
}
// Pure. Subject, plain text and HTML for one typed email. The link goes last under the button label, once; a body that already holds
// the link ("@link" typed by the person) gets no button and no HTML copy.
export function composeTyped({ subject, body, buttonLabel = '', values = {} }) {
  const s = cleanSubject(fillFields(subject, values));
  const base = str(fillFields(body, values), { max: 8000, label: 'Message' });
  const link = String(values.link || '');
  if (!link || base.includes(link)) return { subject: s, text: base, html: '' };
  const label = str(buttonLabel, { max: 60, label: 'Button label' }) || 'Open it here';
  return { subject: s, text: `${base}${base ? '\n\n' : ''}${label}:\n${link}`, html: htmlOf(base, label, link) };
}

// Invoice mail keeps the same recipient and gated queue as the ordinary composer.
async function formatInvoice(message, style) {
  const standard = composeTyped(message);
  if (!style) return standard;
  if (style === 'plain') return { ...standard, html: '' };
  if (style !== 'marketing') fail(400, 'Choose a valid email style');

  const values = Object.fromEntries(Object.entries(message.values).map(([key, value]) => [key, mdEscape(value)]));
  const blocks = [{ type: 'html', html: richToHtml(fillFields(message.body, values)) }];
  const url = message.values.link;
  const label = message.buttonLabel || 'Open it here';
  if (url && !fillFields(message.body, message.values).includes(url)) {
    blocks.push(safeButtonHref(url)
      ? { type: 'button', align: 'left', label, url }
      : { type: 'text', align: 'left', text: label + ':\n' + url });
  }
  const { html } = await renderEmail(blocks, { subject: standard.subject });
  const text = renderText(blocks);
  // A Markdown link can hide the URL behind its label. Plain-text readers still need the invoice link.
  return { subject: standard.subject, text: url && !text.includes(url) ? text + '\n\n' + label + ':\n' + url : text, html };
}

// ---------- templates ----------
// The template picker: the editable default email (when the dialog has one), saved email templates of the dialog's category, and
// the snippets this login may use. value = "system:<key>", "saved:<id>" or "snippet:<id>".
export async function templateChoices(scope, kind) {
  const def = KINDS[kind];
  if (!def) return [];
  const out = [];
  if (def.system) out.push({ value: `system:${def.system}`, label: `${DOC_TEMPLATES[def.system].label} email (default wording)`, group: 'Default' });
  if (def.category) {
    const rows = await q('SELECT id, name FROM crm_email_templates WHERE workspace_id=? AND project_id=? AND category=? ORDER BY name, id LIMIT 100', [scope.workspaceId, scope.projectId, def.category]);
    for (const r of rows) out.push({ value: `saved:${Number(r.id)}`, label: r.name, group: 'Saved templates' });
  }
  const snippets = await q("SELECT id, name, shared, owner_id FROM crm_message_templates WHERE workspace_id=? AND project_id=? AND channel='email' ORDER BY name, id LIMIT 100", [scope.workspaceId, scope.projectId]);
  for (const r of snippets) if (snippetVisible(r, scope.userId, scope.role)) out.push({ value: `snippet:${Number(r.id)}`, label: r.name, group: 'Snippets' });
  return out;
}
// What a picked template says. A system choice is { system: key } (the caller renders it with its own link); a saved template or a
// snippet is { subject, body } with the {{customer.*}} / {{contact.*}} / {{job.*}} merge fields filled for this contact and job.
export async function resolveChoice(scope, kind, value, { contactId = null, jobId = null, deps = {} } = {}) {
  const def = KINDS[kind];
  const v = String(value ?? '').trim();
  if (!v || !def) return null;
  const at = v.indexOf(':');
  const src = at < 0 ? '' : v.slice(0, at);
  const ref = at < 0 ? '' : v.slice(at + 1);
  if (src === 'system') {
    if (!def.system || ref !== def.system) fail(400, 'That template is not offered here');
    return { system: ref };
  }
  const id = Number(ref);
  if (!Number.isSafeInteger(id) || id <= 0) fail(400, 'Template is invalid');
  let raw;
  if (src === 'saved') {
    if (!def.category) fail(400, 'This email has no saved templates');
    const t = await one('SELECT id, subject, category, blocks FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Template not found');
    if (t.category !== def.category) fail(400, `Pick a template in the ${def.category} category`);
    raw = { subject: String(t.subject || ''), body: renderText(readBlocks(t.blocks)) };
  } else if (src === 'snippet') {
    const t = await one("SELECT id, subject, body, shared, owner_id FROM crm_message_templates WHERE id=? AND workspace_id=? AND project_id=? AND channel='email'", [id, scope.workspaceId, scope.projectId]);
    if (!t || !snippetVisible(t, scope.userId, scope.role)) fail(404, 'Template not found');
    raw = { subject: String(t.subject || ''), body: String(t.body || '') };
  } else fail(400, 'Template is invalid');
  const mergerFor = deps.mergerFor || (await import('../crm/email-templates.js')).mergerFor;
  const merge = contactId ? await mergerFor(scope, contactId, {}, jobId) : async (x) => x;
  return { subject: await merge(raw.subject), body: await merge(raw.body) };
}
// The one composer every dialog uses. input: subject, body, button_label, template (or the older template_id = a saved template).
// ctx: kind, values (the @fields, with link), systemVars + link (the {{fields}} of the editable system email), defaults (the wording used when
// the person typed nothing), contactId, jobId.
// A saved template or snippet replaces the typed subject and message. The system email is used when nothing was typed; typed text wins.
export async function composeDialogMail(scope, input, ctx) {
  const { kind, values = {}, systemVars = null, link = '', defaults = {}, contactId = null, jobId = null, deps = {} } = ctx;
  const def = KINDS[kind] || {};
  const typed = String(input.body ?? '').trim();
  const idChoice = input.template_id != null && String(input.template_id).trim() !== '' ? `saved:${String(input.template_id).trim()}` : '';
  const choice = String(input.template ?? '').trim() || idChoice;
  const picked = choice ? await resolveChoice(scope, kind, choice, { contactId, jobId, deps }) : null;
  const label = input.button_label || defaults.button || '';
  const compose = (subject, body) => {
    const message = { subject, body, buttonLabel: label, values: { ...values, link } };
    return kind === 'invoice' ? formatInvoice(message, input.email_style) : composeTyped(message);
  };
  if (picked && !picked.system) return compose(picked.subject, picked.body);
  if (!typed && def.system && systemVars) {
    const m = await composeFromTemplate(scope.workspaceId, def.system, systemVars, link);
    return { subject: cleanSubject(m.subject), text: m.text, html: m.html || '' };
  }
  return compose(String(input.subject ?? '').trim() || defaults.subject || '', typed || defaults.body || '');
}

// ---------- text (SMS) ----------
// RX-w8-33 / RX-w4-16 / RX-w5-32: the text side of the send dialogs. Text templates are the channel='sms' rows of
// crm_message_templates - the same store the inbox composer uses - with NO add-on or plan gate (the $49/mo add-on is
// Roofr's; texting here is gated only by the Twilio configuration and the phone send gate in crm/phone).
export async function textTemplateChoices(scope) {
  const snippets = await q("SELECT id, name, shared, owner_id FROM crm_message_templates WHERE workspace_id=? AND project_id=? AND channel='sms' ORDER BY name, id LIMIT 100", [scope.workspaceId, scope.projectId]);
  return snippets.filter(r => snippetVisible(r, scope.userId, scope.role)).map(r => ({ value: `snippet:${Number(r.id)}`, label: r.name, group: 'Text templates' }));
}
// What a picked text template says: { body } with the {{customer.*}} / {{contact.*}} / {{job.*}} merge fields filled
// for this contact and job, or null when nothing was picked. Only channel='sms' snippets are offered or accepted.
export async function resolveTextChoice(scope, value, { contactId = null, jobId = null, deps = {} } = {}) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  const at = v.indexOf(':');
  const src = at < 0 ? '' : v.slice(0, at);
  const id = Number(at < 0 ? '' : v.slice(at + 1));
  if (src !== 'snippet' || !Number.isSafeInteger(id) || id <= 0) fail(400, 'Text template is invalid');
  const t = await one("SELECT id, body, shared, owner_id FROM crm_message_templates WHERE id=? AND workspace_id=? AND project_id=? AND channel='sms'", [id, scope.workspaceId, scope.projectId]);
  if (!t || !snippetVisible(t, scope.userId, scope.role)) fail(404, 'Text template not found');
  const mergerFor = deps.mergerFor || (await import('../crm/email-templates.js')).mergerFor;
  const merge = contactId ? await mergerFor(scope, contactId, {}, jobId) : async (x) => x;
  return { body: await merge(String(t.body || '')) };
}
// Pure: the text a dialog sends. @fields are filled from values; the document link goes last, on its own line, and
// is never duplicated when the typed text or template already carries it.
export function composeTextBody({ body, values = {} }) {
  const text = fillFields(str(body ?? '', { max: 8000, label: 'Text message' }), values).trim();
  const link = String(values.link || '').trim();
  return link && text && !text.includes(link) ? `${text}\n${link}` : text;
}

// ---------- attachments ----------
const idList = (v) => [...new Set([].concat(v || []).flatMap((x) => String(x ?? '').split(/[\s,]+/)).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
const extOf = (name) => ((/\.([A-Za-z0-9]{1,5})$/.exec(String(name || '')) || [])[1] || '').toLowerCase();
const ownerRole = (scope) => scope?.role === 'owner' || scope?.role === 'admin';
// The sql that limits a document to one job, or to the jobs a contact is the customer of. Every query also carries workspace and project.
async function jobScope(scope, { jobId, contactId }) {
  const only = await jobFilterSql(scope, 'd.job_id');
  if (jobId != null) return { sql: ` AND d.job_id=?${only.sql}`, args: [Number(jobId), ...only.args] };
  if (contactId != null) return { sql: ` AND d.job_id IN (SELECT j.id FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND j.contact_id=?)${only.sql}`, args: [scope.workspaceId, scope.projectId, Number(contactId), ...only.args] };
  return { sql: ' AND 1=0', args: [] };
}
// The job's files a person may attach, for the picker. [] without documents.view.
export async function attachableFiles(scope, { jobId = null, contactId = null } = {}) {
  if (!(await team.can(scope, 'documents.view'))) return [];
  const js = await jobScope(scope, { jobId, contactId });
  const rows = await q(`SELECT d.id, d.job_id, d.name, d.mime, d.size_bytes, d.access FROM field_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL${js.sql} ORDER BY d.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, ...js.args]);
  return rows.filter((r) => (r.access !== 'owner' || ownerRole(scope)) && !BLOCKED_EXT.has(extOf(r.name)) && Number(r.size_bytes) > 0 && Number(r.size_bytes) <= MAX_ATTACHMENT_BYTES)
    .map((r) => ({ id: Number(r.id), job_id: Number(r.job_id), name: r.name, mime: r.mime, size_bytes: Number(r.size_bytes) }));
}
// The files named by id, after every check. Returns [{ name, mime, size_bytes, storage_key }] (bytes are in the local cache; a file that
// is only on Drive is fetched back into it). Throws 400 / 403 / 404 / 409.
export async function pickJobFiles(scope, ids, { jobId = null, contactId = null } = {}) {
  const want = idList(ids);
  if (!want.length) return [];
  if (want.length > MAX_ATTACHMENTS) fail(400, `An email takes up to ${MAX_ATTACHMENTS} attachments`);
  if (!(await team.can(scope, 'documents.view'))) fail(403, 'Attaching job files needs the "documents.view" permission.');
  const js = await jobScope(scope, { jobId, contactId });
  const rows = await q(`SELECT d.id, d.name, d.mime, d.size_bytes, d.access, d.storage_key, d.sha256, d.drive_file_id, d.workspace_id FROM field_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL${js.sql} AND d.id IN (${want.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...js.args, ...want]);
  const ok = rows.filter((r) => r.access !== 'owner' || ownerRole(scope));
  if (ok.length !== want.length) fail(404, 'A file was not found on this job'); // another job, project or workspace answers the same as a missing id
  for (const r of ok) if (BLOCKED_EXT.has(extOf(r.name))) fail(400, `${r.name}: this file type cannot be attached to a message`);
  const why = attachmentError('email', ok.map((r) => ({ name: r.name, size: Number(r.size_bytes) })));
  if (why) fail(400, why);
  const { documentBytes } = await import('./documents.js'); // read only: the local copy, else the Drive copy
  const out = [];
  for (const r of ok) {
    const bytes = await documentBytes(r);
    if (!bytes) fail(409, `${r.name} is not available right now. Try again shortly.`);
    out.push({ name: r.name, mime: r.mime, size_bytes: Number(r.size_bytes), storage_key: r.storage_key });
  }
  return out;
}
// Job files plus files uploaded in the dialog (multipart parts named "upload"), checked together against the email limits.
export async function gatherAttachments(scope, input, { jobId = null, contactId = null } = {}) {
  const picked = await pickJobFiles(scope, input.attach ?? input.job_file_ids, { jobId, contactId });
  const stored = await storeUploads(scope, 'email', input.upload ?? input.uploads);
  const all = [...picked, ...stored];
  const why = attachmentError('email', all.map((f) => ({ name: f.name, size: f.size_bytes })));
  if (why) fail(400, why);
  return all;
}

// ---------- contacts ----------
// The contact that holds the conversation for one address (a co-signer, a signer): the contact of this project with that email, else
// a new one (no automation starts). Used inside a transaction.
export async function contactForAddress(db, scope, { name, email, contactId = null }) {
  const addr = String(email || '').trim().toLowerCase();
  if (contactId) {
    const c = await db.get('SELECT id, name, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [Number(contactId), scope.workspaceId, scope.projectId]);
    if (c) return { id: Number(c.id), name: c.name, email: c.email || addr };
  }
  if (!EMAIL.test(addr)) fail(400, 'That person has no valid email address');
  const found = await db.get('SELECT id, name, email FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, addr]);
  if (found) return { id: Number(found.id), name: found.name, email: found.email };
  const made = await withFlags({ skipAutomations: true }, () => createContact(db, scope, { name: String(name || addr).slice(0, 160), email: addr, phone: '', source: 'manual' }));
  return { id: Number(made.id), name: made.name || name, email: addr };
}

// What the Preview button shows: the final subject and text, who gets it, and what is attached. Nothing is written.
export function previewOf({ to, cc = [], bcc = [], mail, files = [], outboundOn }) {
  return { to, cc, bcc, subject: mail.subject, text: mail.text, has_button: !!mail.html, attachments: files.map((f) => ({ name: f.name, size_bytes: f.size_bytes })), outbound_on: !!outboundOn };
}
