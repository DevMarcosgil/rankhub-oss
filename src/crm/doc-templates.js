// Roofr L5 RX-w5-33: default system templates for the emails that carry a document link: Proposal, Change order and PDF Signer
// document. Each has a subject, a message with merge fields and one call-to-action button. The button label is fixed per template
// ("View Proposal", "View Change Order", "View and Sign"); its address is always the document's own public link, built by the
// server (docLink, src/crm/doc-email.js) and never typed by a person. The workspace can reword the subject and message (owner or
// admin, Settings > System emails) and go back to the built-in wording; the wording is stored in crm_system_templates under the keys
// below (the table that already holds the sign-in system emails). Nothing here sends: the caller passes the result to the guarded
// door (outbound switch, consent, queued job). While the workspace has not reworded a template, the built-in wording is used.
import { one, q } from '../db.js';
import { fail } from './store.js';
import { escapeHtml } from './email-builder.js';

const TOKEN = /\{\{\s*([a-z_]+)\s*\}\}/g;
const URLISH = /(?:https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|co|info|biz|xyz|ru|cn|top|click|link)\b)/i;

export const DOC_TEMPLATES = Object.freeze({
  doc_proposal: { label: 'Proposal', when: 'A proposal is emailed to the customer from the proposal page.', button: 'View Proposal', vars: ['customer_name', 'business', 'number'],
    subject: 'Proposal {{number}} from {{business}}',
    body: 'Hello {{customer_name}},\n\nYour proposal {{number}} is ready. Review the options, choose the one you want and sign.\n\n{{button}}\n\nThank you,\n{{business}}' },
  doc_change_order: { label: 'Change order', when: 'A change order is emailed to the customer.', button: 'View Change Order', vars: ['customer_name', 'business', 'number', 'proposal_number'],
    subject: 'Change order {{number}} on proposal {{proposal_number}} from {{business}}',
    body: 'Hello {{customer_name}},\n\nChange order {{number}} on proposal {{proposal_number}} is ready for your review. Open it to see what changed and approve it.\n\n{{button}}\n\nThank you,\n{{business}}' },
  doc_pdf_signer: { label: 'PDF Signer document', when: 'A document that needs a signature is emailed to the signer.', button: 'View and Sign', vars: ['customer_name', 'business', 'document_name'],
    subject: '{{document_name}} is ready to sign - {{business}}',
    body: 'Hello {{customer_name}},\n\n{{document_name}} is ready for your signature. Open it, review it and sign.\n\n{{button}}\n\nThank you,\n{{business}}' },
});
export const DOC_KEYS = Object.freeze(Object.keys(DOC_TEMPLATES));

// Pure. Checks what a person typed: plain text, known merge fields only, {{button}} exactly once, no web addresses (the link is the button).
export function cleanDocTemplate(key, input) {
  const def = DOC_TEMPLATES[key];
  if (!def) fail(404, 'That email cannot be edited');
  const subject = String(input?.subject ?? '').replace(/[\r\n]+/g, ' ').trim();
  const body = String(input?.body ?? '').replace(/\r\n/g, '\n').trim();
  if (!subject) fail(400, 'The subject cannot be empty');
  if (subject.length > 200) fail(400, 'The subject is at most 200 characters');
  if (body.length < 10 || body.length > 2000) fail(400, 'The message must be 10 to 2000 characters');
  if (/<[a-z!/][^>]*>/i.test(`${subject}\n${body}`)) fail(400, 'Write the message as plain text; HTML is not allowed here');
  for (const m of `${subject}\n${body}`.matchAll(TOKEN)) {
    if (m[1] === 'button') { if (subject.includes(m[0])) fail(400, '{{button}} goes in the message, not the subject'); continue; }
    if (!def.vars.includes(m[1])) fail(400, `{{${m[1]}}} is not available in this email. You can use: ${def.vars.map(v => `{{${v}}}`).join(', ')}, and {{button}}`);
  }
  const buttons = [...body.matchAll(TOKEN)].filter(m => m[1] === 'button').length;
  if (buttons !== 1) fail(400, `The message must keep {{button}} once: it is the "${def.button}" button the customer clicks.`);
  if (URLISH.test(body.replace(TOKEN, '')) || URLISH.test(subject.replace(TOKEN, ''))) fail(400, 'Do not type web addresses here. The link is added by the button.');
  return { subject, body };
}

// Only an https address or one on this site is ever a button address.
export const safeButtonHref = (link) => { const s = String(link || ''); return /^https:\/\/[^\s"'<>]+$/i.test(s) || /^\/(?!\/)[^\s"'<>]*$/.test(s) ? s : ''; };

// Pure. The subject, the plain text and the HTML for one email. `saved` = {subject, body} or null (built-in wording).
// vars: only the template's own merge fields; anything else is ignored. Customer values never reach the HTML unescaped.
export function renderDocTemplate(key, saved, vars = {}, link = '') {
  const def = DOC_TEMPLATES[key];
  if (!def) throw new Error(`unknown document email ${key}`);
  const t = saved && saved.subject && saved.body ? saved : { subject: def.subject, body: def.body };
  const clean = v => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
  const val = (name, forBody) => (name === 'business' && forBody ? clean(vars.business) || 'Our team' : clean(vars[name]));
  const fill = (s, forBody) => String(s).replace(TOKEN, (m, n) => (n === 'button' ? m : def.vars.includes(n) ? val(n, forBody) : ''));
  let subject = fill(t.subject, false).replace(/[\r\n]+/g, ' ').trim();
  if (!clean(vars.business)) subject = subject.replace(/\s*(?:from|-)\s*$/i, '').trim(); // "Proposal P-1 from" -> "Proposal P-1"
  subject = subject.slice(0, 200);
  const body = fill(t.body, true);
  const href = safeButtonHref(link);
  const textLink = String(link || '').replace(/[\r\n\s]+/g, '');
  const parts = body.split(/\{\{\s*button\s*\}\}/);
  if (parts.length === 1) parts.push(''); // wording saved without {{button}} (not possible through the editor): the button still goes at the end
  const text = parts.join(`${def.button}:\n${textLink}`).replace(/\n{3,}/g, '\n\n').trim();
  const paras = s => escapeHtml(s).split(/\n\s*\n/).map(p => p.trim()).filter(Boolean).map(p => `<p style="margin:0 0 16px">${p.replace(/\n/g, '<br>')}</p>`).join('');
  const button = href ? `<p style="margin:0 0 16px"><a href="${escapeHtml(href)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 24px;border-radius:6px" data-cta>${escapeHtml(def.button)}</a></p>` : '';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#111827">${paras(parts[0] || '')}${button}${paras(parts.slice(1).join('') || '')}</div>`;
  return { subject, text, html: href ? html : '' };
}

// The workspace's saved wording for one template, or null. A database hiccup never stops a customer email: the built-in wording goes out.
export async function savedDocTemplate(workspaceId, key) {
  if (!workspaceId || !DOC_TEMPLATES[key]) return null;
  try { return (await one('SELECT subject, body FROM crm_system_templates WHERE workspace_id=? AND tmpl_key=?', [workspaceId, key])) || null; } catch { return null; }
}
// What goes out for one document email in this workspace.
export async function composeFromTemplate(workspaceId, key, vars, link) {
  return renderDocTemplate(key, await savedDocTemplate(workspaceId, key), vars, link);
}

// ---- settings (owner/admin; the caller checks the role) ----
export async function listDocTemplates(scope) {
  const rows = await q('SELECT tmpl_key, subject, body, updated_at FROM crm_system_templates WHERE workspace_id=? AND tmpl_key IN (?,?,?)', [scope.workspaceId, ...DOC_KEYS]);
  const by = new Map(rows.map(r => [r.tmpl_key, r]));
  return DOC_KEYS.map(key => { const d = DOC_TEMPLATES[key]; const s = by.get(key); return { key, label: d.label, when: d.when, button: d.button, vars: d.vars, subject: s?.subject || d.subject, body: s?.body || d.body, customised: !!s, default_subject: d.subject, default_body: d.body, updated_at: s?.updated_at || null }; });
}
export async function saveDocTemplate(scope, input) {
  const key = String(input.key || '');
  const t = cleanDocTemplate(key, input);
  await q('INSERT INTO crm_system_templates (workspace_id, tmpl_key, subject, body, updated_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE subject=VALUES(subject), body=VALUES(body), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)', [scope.workspaceId, key, t.subject, t.body, scope.userId ?? null]);
  return { key, subject: t.subject };
}
export async function resetDocTemplate(scope, input) {
  const key = String(input.key || '');
  if (!DOC_TEMPLATES[key]) fail(404, 'That email cannot be edited');
  await q('DELETE FROM crm_system_templates WHERE workspace_id=? AND tmpl_key=?', [scope.workspaceId, key]);
  return { key, reset: true };
}
const SAMPLE = { customer_name: 'Dana', business: 'Acme Roofing', number: 'P-0001', proposal_number: 'P-0001', document_name: 'Work authorization' };
export function previewDocTemplate(input) {
  const key = String(input.key || '');
  if (!DOC_TEMPLATES[key]) fail(404, 'That email cannot be edited');
  return renderDocTemplate(key, cleanDocTemplate(key, input), SAMPLE, 'https://example.com/p/sample-link');
}
