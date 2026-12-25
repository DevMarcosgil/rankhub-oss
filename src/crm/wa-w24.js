// WhatsApp, W2.4 (migration 357). Everything here sits on top of src/crm/whatsapp.js and the same send gates (consent, quiet hours,
// the daily cap, the 24-hour window): it never sends by itself. What is built:
//   templates      create, edit, submit to Meta, clone (D-A2-122); tracked-link and opt-out buttons (D-A2-126, 127)
//   scheduled      send an approved template at a set date and time (GHL-031)
//   rich sends     video, audio, document with captions (D-A2-123); reply buttons, list, link button, location, contact card (D-A2-124)
//   flows          a form sent as a WhatsApp Flow, answers stored (D-A2-125)
//   usernames      a contact known only by WhatsApp username or business-scoped user id (D-A2-128)
//   snapshots      template definitions travel in a snapshot as drafts (D-A2-129, src/agency/snapshots.js)
// The live calls to Meta need CRM_WA_ADVANCED=1 (default off) and a connected WhatsApp Business account. Meta's marketing endpoint
// (MM Lite) needs CRM_WA_MM_LITE=1. Without the flags templates can still be written, checked and saved as drafts.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, activity, idOf } from './store.js';
import { enqueue, registerJob } from '../jobs.js';
import { requireContactOwn, contactOwnSql } from '../field/job-access.js';
import { contactKey } from './sites.js';
import { parseWhen } from './campaign-run.js';
import { emailSettings } from './email-out.js';
import { createContact } from './store.js';
import { conversationFor, deliverText, enqueueTextSend } from './phone/messages.js';
import { normalizeAddress } from './messaging.js';
import * as WA from './whatsapp.js';
import * as R from './wa-rules-w24.js';

export const advancedOn = () => !!config.crm?.waAdvanced;
export const mmLiteOn = () => !!config.crm?.waMmLite;
const needAdvanced = () => { if (!advancedOn()) fail(409, 'WhatsApp advanced messages are off on this server (CRM_WA_ADVANCED is not set). Nothing was sent to Meta.'); };
const json = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
const toMysql = (d) => new Date(d).toISOString().slice(0, 23).replace('T', ' ');
const ownerOnly = (scope) => { if (!['owner', 'admin'].includes(scope.role)) fail(403, 'Only an owner or admin can change this.'); };

// ---------------------------------------------------------------------------------------------------------- templates
const TEMPLATE_COLS = 'id, name, language, category, body, status, remote_id, spec_json, rejected_reason, cloned_from, submitted_at, synced_at, created_at';
const viewOf = (r) => ({ ...r, id: Number(r.id), spec: json(r.spec_json) || { header: { format: 'none' }, examples: [], footer: '', buttons: [] }, spec_json: undefined, remote_id: r.remote_id || '' });
export async function listTemplates(scope) {
  const rows = await q(`SELECT ${TEMPLATE_COLS} FROM crm_whatsapp_templates WHERE workspace_id=? AND project_id=? ORDER BY name, language LIMIT 300`, [scope.workspaceId, scope.projectId]);
  return rows.map(viewOf);
}
export async function readTemplate(scope, id) {
  const r = await one(`SELECT ${TEMPLATE_COLS} FROM crm_whatsapp_templates WHERE id=? AND workspace_id=? AND project_id=?`, [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Template not found');
  return viewOf(r);
}
async function settingsOf(scope) {
  return (await one('SELECT optout_button_text, marketing_optout FROM crm_whatsapp_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])) || { optout_button_text: 'Stop promotions', marketing_optout: 1 };
}
export async function saveOptout(scope, input) {
  ownerOnly(scope);
  const text = String(input.optout_button_text ?? '').replace(/\s+/g, ' ').trim().slice(0, R.LIMITS.optoutText) || 'Stop promotions';
  await q('INSERT IGNORE INTO crm_whatsapp_settings (project_id, workspace_id) VALUES (?,?)', [scope.projectId, scope.workspaceId]);
  await q('UPDATE crm_whatsapp_settings SET optout_button_text=?, marketing_optout=? WHERE project_id=? AND workspace_id=?', [text, ['1', 'true', 'on', 1, true].includes(input.marketing_optout) ? 1 : 0, scope.projectId, scope.workspaceId]);
  return { optout_button_text: text };
}

/** Create a template (a draft), or edit one. A pending template is locked while Meta reviews it. */
// The template editor posts button_1_type, button_1_text, button_1_url, button_1_phone, button_1_link ... ; the API posts `buttons` as a list.
function buttonsOf(input) {
  if (input.buttons !== undefined) return input.buttons;
  const out = [];
  for (let i = 1; i <= 8; i++) {
    const type = String(input[`button_${i}_type`] ?? '');
    if (!type) continue;
    out.push({ type, text: input[`button_${i}_text`], url: input[`button_${i}_url`], example: input[`button_${i}_example`], phone: input[`button_${i}_phone`], link_code: input[`button_${i}_link`] });
  }
  return out;
}
export async function saveTemplate(scope, rawInput) {
  ownerOnly(scope);
  const input = { ...rawInput, buttons: buttonsOf(rawInput) };
  const st = await settingsOf(scope);
  const c = R.cleanTemplate(input, { optoutText: st.optout_button_text, marketingOptout: !!Number(st.marketing_optout), appUrl: config.appUrl });
  if (c.error) fail(400, c.error);
  const v = c.value;
  for (const b of v.spec.buttons.filter((x) => x.type === 'trigger_link')) { // a tracked link must be one of this project's own
    const l = await one('SELECT id FROM crm_trigger_links WHERE workspace_id=? AND project_id=? AND code=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId, b.link_code]);
    if (!l) fail(400, 'That trigger link is not in this project');
  }
  const spec = JSON.stringify(v.spec);
  try {
    if (input.template_id) {
      const cur = await readTemplate(scope, input.template_id);
      if (cur.status === 'pending') fail(409, 'Meta is reviewing this template. Edit it after the review.');
      if (cur.name !== v.name || cur.language !== v.language) fail(400, 'A template keeps its name and language. Clone it to start a new one.');
      await q("UPDATE crm_whatsapp_templates SET category=?, body=?, spec_json=?, status='draft', rejected_reason='' WHERE id=? AND workspace_id=? AND project_id=?", [v.category, v.body, spec, cur.id, scope.workspaceId, scope.projectId]);
      return { id: cur.id, status: 'draft', needs_submit: true };
    }
    const r = await q("INSERT INTO crm_whatsapp_templates (workspace_id, project_id, name, language, category, body, status, spec_json) VALUES (?,?,?,?,?,?,'draft',?)", [scope.workspaceId, scope.projectId, v.name, v.language, v.category, v.body, spec]);
    await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'whatsapp.template_saved',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, `${v.name} (${v.language})`]);
    return { id: Number(r.insertId), status: 'draft', needs_submit: true };
  } catch (e) { if (e.errno === 1062) fail(409, 'This project already has a template with that name and language'); throw e; }
}

const META_STATUS = { APPROVED: 'approved', REJECTED: 'rejected', PAUSED: 'rejected', DISABLED: 'rejected' };
/** Send one saved template to Meta for review (or resubmit it after an edit). */
export async function submitTemplate(scope, input, { http } = {}) {
  ownerOnly(scope);
  needAdvanced();
  const t = await readTemplate(scope, input.template_id);
  if (t.status === 'pending') fail(409, 'This template is already with Meta');
  const conn = await WA.getConnection(scope.workspaceId, scope.projectId);
  if (!conn) fail(400, 'Connect a WhatsApp Business account first (Settings > WhatsApp)');
  const components = R.buildComponents({ body: t.body, spec: t.spec });
  const call = async (path, body) => {
    const res = await (http || WA.httpFor())(`${WA.GRAPH}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${conn.access_token}` }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) throw new Error(`${j.error?.error_user_msg || j.error?.message || 'request failed'}`.slice(0, 240));
    return j;
  };
  let out;
  try {
    out = t.remote_id ? await call(`/${t.remote_id}`, { components, category: t.category.toUpperCase() })
      : await call(`/${conn.waba_id}/message_templates`, { name: t.name, language: t.language, category: t.category.toUpperCase(), components });
  } catch (e) {
    await q('UPDATE crm_whatsapp_templates SET rejected_reason=? WHERE id=? AND workspace_id=?', [String(e.message).slice(0, 255), t.id, scope.workspaceId]);
    fail(400, `Meta did not take this template: ${String(e.message).slice(0, 240)}`);
  }
  const status = META_STATUS[String(out.status || '').toUpperCase()] || 'pending';
  await q('UPDATE crm_whatsapp_templates SET status=?, remote_id=?, submitted_at=CURRENT_TIMESTAMP(3), rejected_reason=\'\' WHERE id=? AND workspace_id=? AND project_id=?', [status, String(out.id || t.remote_id || '').slice(0, 40), t.id, scope.workspaceId, scope.projectId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'whatsapp.template_submitted',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, t.id, t.name]);
  return { id: t.id, status, remote_id: String(out.id || '') };
}

/** A copy as a new draft (a new name, and a new language for a translation). */
export async function cloneTemplate(scope, input) {
  ownerOnly(scope);
  const t = await readTemplate(scope, input.template_id);
  const name = String(input.name || `${t.name}_copy`).toLowerCase().replace(/[\s-]+/g, '_').slice(0, 80);
  const language = String(input.language || t.language).slice(0, 10);
  const c = R.cleanTemplate({ ...t.spec, name, language, category: t.category, body: t.body, examples: t.spec.examples, header_format: t.spec.header?.format, header_text: t.spec.header?.text, header_example: t.spec.header?.example, header_example_url: t.spec.header?.example_url, footer: t.spec.footer, buttons: t.spec.buttons.filter((b) => !b.optout) }, { optoutText: (await settingsOf(scope)).optout_button_text, marketingOptout: true, appUrl: config.appUrl });
  if (c.error) fail(400, c.error);
  try {
    const r = await q("INSERT INTO crm_whatsapp_templates (workspace_id, project_id, name, language, category, body, status, spec_json, cloned_from) VALUES (?,?,?,?,?,?,'draft',?,?)", [scope.workspaceId, scope.projectId, c.value.name, c.value.language, c.value.category, c.value.body, JSON.stringify(c.value.spec), t.id]);
    return { id: Number(r.insertId), name: c.value.name, language: c.value.language, status: 'draft' };
  } catch (e) { if (e.errno === 1062) fail(409, 'A template with that name and language already exists. Pick another name.'); throw e; }
}

export async function deleteTemplate(scope, input) {
  ownerOnly(scope);
  const t = await readTemplate(scope, input.template_id);
  if (t.status !== 'draft' && t.status !== 'rejected') fail(409, 'Only a draft or rejected template can be removed here');
  await q('DELETE FROM crm_whatsapp_templates WHERE id=? AND workspace_id=? AND project_id=?', [t.id, scope.workspaceId, scope.projectId]);
  return { deleted: true };
}

// ---------------------------------------------------------------------------------------------------------- drafting a send
const fill = (body, vars) => String(body).replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => vars[Number(n) - 1] || '-');
const varsOf = (raw) => (Array.isArray(raw) ? raw : String(raw ?? '').split(/\r?\n|\|\|/)).map((x) => String(x).trim().slice(0, 1000));

/** A WhatsApp draft in the contact's thread (inside the caller's transaction). The send gate is tried after commit. */
async function draftWa(db, scope, contact, { body, template = null, payload = null }) {
  const conv = await conversationFor(db, scope, contact.id, 'whatsapp');
  const destination = normalizeAddress('sms', contact.phone);
  if (!destination && !payload?.recipient) fail(400, 'This contact has no valid WhatsApp number');
  const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason, wa_template, wa_payload, created_by) VALUES (?,?,?,'whatsapp','outbound',?,'',?,'blocked','Waiting for the send gate',?,?,?)",
    [scope.workspaceId, scope.projectId, conv.id, destination || String(payload.recipient).slice(0, 80), String(body).slice(0, 10000), template, payload ? JSON.stringify(payload) : null, scope.userId ?? null]);
  await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [r.insertId, `Draft: ${body}`.replace(/\s+/g, ' ').slice(0, 200), conv.id, scope.workspaceId]);
  return r.insertId;
}
async function approvedTemplate(scope, ref) {
  const [name, language = 'en_US'] = String(ref || '').split(':');
  const t = await one("SELECT id, name, language, category, body, spec_json FROM crm_whatsapp_templates WHERE workspace_id=? AND project_id=? AND name=? AND language=? AND status='approved'", [scope.workspaceId, scope.projectId, name, language]);
  if (!t) fail(400, 'That WhatsApp template is not approved for this business');
  return { ...t, spec: json(t.spec_json) || { header: { format: 'none' }, buttons: [] } };
}
async function liveContact(db, scope, contactId) {
  const c = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [contactId, scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  return c;
}
/** Draft and try one template send (no scheduling). Used by the page, the scheduler and the workflow step. */
export async function templateDraft(db, scope, contact, { template, variables = [], headerVariable = '', headerUrl = '' }) {
  const t = await approvedTemplate(scope, template);
  const vars = varsOf(variables);
  const components = R.sendComponents({ body: t.body, spec: t.spec }, { variables: vars, headerVariable, headerUrl, contactKey: contactKeyFor(t, contact.id) });
  const payload = { components, marketing: t.category === 'marketing' };
  const id = await draftWa(db, scope, contact, { body: fill(t.body, vars), template: `${t.name}:${t.language}`, payload });
  return id;
}
function contactKeyFor(t, contactId) {
  const b = (t.spec?.buttons || []).find((x) => x.type === 'trigger_link');
  return b ? contactKey(b.link_code, contactId) : '';
}

// ---------------------------------------------------------------------------------------------------------- scheduled template send
export const SCHEDULE_JOB = 'crm_wa_scheduled_send';
export async function scheduleTemplate(scope, input, { now = new Date() } = {}) {
  await requireContactOwn(scope, idOf(input.contact_id, 'Contact'));
  const tz = (await emailSettings(scope.workspaceId)).quiet_tz;
  const c = R.cleanSchedule(input, { now, when: (v) => parseWhen(v, tz) });
  if (c.error) fail(400, c.error);
  await approvedTemplate(scope, input.template);
  const vars = varsOf(input.variables);
  const r = await q('INSERT INTO crm_wa_scheduled (workspace_id, project_id, contact_id, template, variables, send_at, source, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, idOf(input.contact_id, 'Contact'), String(input.template).slice(0, 100), JSON.stringify(vars), toMysql(c.value.at), input.source === 'workflow' ? 'workflow' : 'person', scope.userId ?? null]);
  await enqueue(SCHEDULE_JOB, { key: `wasched:${r.insertId}`, id: Number(r.insertId), projectId: scope.projectId }, { workspaceId: scope.workspaceId, runAfter: toMysql(c.value.at).slice(0, 19), dedupe: true });
  return { id: Number(r.insertId), send_at: c.value.at.toISOString() };
}
export async function listScheduled(scope) {
  const own = await contactOwnSql(scope, 'c');
  return q(`SELECT s.id, s.contact_id, c.name AS contact_name, s.template, s.send_at, s.status, s.reason FROM crm_wa_scheduled s JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=?${own.sql} ORDER BY s.send_at DESC LIMIT 100`, [scope.workspaceId, scope.projectId, ...own.args]);
}
export async function cancelScheduled(scope, input) {
  const row = await one('SELECT id, contact_id FROM crm_wa_scheduled WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.id, 'Scheduled send'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Scheduled send not found');
  await requireContactOwn(scope, row.contact_id);
  const r = await q("UPDATE crm_wa_scheduled SET status='canceled' WHERE id=? AND workspace_id=? AND status='scheduled'", [row.id, scope.workspaceId]);
  if (!r.affectedRows) fail(409, 'That send already ran or was canceled');
  return { canceled: true };
}
/** Run one due row. Never throws for a closed gate: the row records why. */
export async function runScheduled(workspaceId, projectId, id) {
  const sc = { workspaceId, projectId, userId: null, role: 'owner' };
  const row = await one('SELECT * FROM crm_wa_scheduled WHERE id=? AND workspace_id=? AND project_id=?', [id, workspaceId, projectId]);
  if (!row || row.status !== 'scheduled') return { skipped: true };
  const claim = await q("UPDATE crm_wa_scheduled SET status='running' WHERE id=? AND workspace_id=? AND status='scheduled'", [row.id, workspaceId]);
  if (!claim.affectedRows) return { skipped: true };
  let messageId = null; let reason = '';
  try {
    messageId = await tx(async (db) => { const contact = await liveContact(db, sc, Number(row.contact_id)); return templateDraft(db, sc, contact, { template: row.template, variables: json(row.variables) || [] }); });
    const out = await deliverText(sc, messageId, {});
    if (out.status !== 'sent') reason = String(out.reason || out.status || '').slice(0, 255);
    await q('UPDATE crm_wa_scheduled SET status=?, reason=?, message_id=? WHERE id=? AND workspace_id=?', [out.status === 'sent' ? 'sent' : out.status === 'failed' ? 'failed' : 'blocked', reason, messageId, row.id, workspaceId]);
    return { status: out.status };
  } catch (e) {
    await q("UPDATE crm_wa_scheduled SET status='failed', reason=?, message_id=? WHERE id=? AND workspace_id=?", [String(e.message || 'failed').slice(0, 255), messageId, row.id, workspaceId]);
    return { status: 'failed' };
  }
}
registerJob(SCHEDULE_JOB, async (job) => ({ done: true, result: await runScheduled(job.workspace_id, Number(job.payload.projectId), Number(job.payload.id)) }));

// ---------------------------------------------------------------------------------------------------------- media and interactive sends
async function sendDraft(scope, contactId, build) {
  needAdvanced();
  await requireContactOwn(scope, contactId);
  const id = await tx(async (db) => { const contact = await liveContact(db, scope, contactId); return draftWa(db, scope, contact, await build(contact)); });
  const out = await deliverText(scope, id, {});
  return { id, status: out.status, sent: !!out.sent, reason: out.reason || '' };
}
export async function sendMedia(scope, input) {
  // Batch R2 D-A2-123: a file picked from the media library goes out through a fresh share link (the only public URL a
  // library file has), so the picker never needs a hand-pasted address.
  if (input.media_file_id && !input.link) {
    const mid = Number(input.media_file_id) || 0;
    const row = mid ? await one('SELECT id, kind, filename FROM crm_media WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [mid, scope.workspaceId, scope.projectId]) : null;
    if (!row) fail(404, 'That file was not found in the media library');
    const ml = await import('./media-library.js');
    const share = await ml.createShare(scope, { media_ids: [row.id], label: 'WhatsApp send' });
    input = { ...input, kind: input.kind || row.kind, link: `${config.appUrl}${share.path}/file/${row.id}`, filename: input.filename || row.filename };
  }
  const c = R.cleanMedia(input);
  if (c.error) fail(400, c.error);
  const label = { image: 'picture', video: 'video', audio: 'audio clip', document: 'document' }[c.value.kind];
  return sendDraft(scope, idOf(input.contact_id, 'Contact'), () => ({ body: c.value.caption || `[${label}]`, payload: { media: c.value } }));
}
export async function sendInteractive(scope, input) {
  const c = R.cleanInteractive(input);
  if (c.error) fail(400, c.error);
  let v = c.value;
  if (v.kind === 'flow') { // the flow must be one of this project's published forms
    const f = await one("SELECT id FROM crm_wa_flows WHERE workspace_id=? AND project_id=? AND flow_id=? AND status='published'", [scope.workspaceId, scope.projectId, v.flow_id]);
    if (!f) fail(400, 'Choose a published form');
    v = { ...v, flow_row_id: Number(f.id) };
  }
  const preview = v.kind === 'location' ? `[location ${v.name || ''}]`.trim() : v.kind === 'contact' ? `[contact card ${v.contact_name}]` : v.body;
  const flowToken = v.kind === 'flow' ? `rh${v.flow_row_id}.${crypto.randomBytes(6).toString('hex')}` : '';
  return sendDraft(scope, idOf(input.contact_id, 'Contact'), () => ({ body: preview, payload: { interactive: v, flowToken } }));
}

// ---------------------------------------------------------------------------------------------------------- flows
export async function saveFlow(scope, input) {
  ownerOnly(scope);
  const name = String(input.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) fail(400, 'Name the form');
  const f = R.cleanFlowFields(input.fields);
  if (f.error) fail(400, f.error);
  const cta = String(input.cta || 'Open form').trim().slice(0, R.LIMITS.cta) || 'Open form';
  try {
    const r = await q('INSERT INTO crm_wa_flows (workspace_id, project_id, name, cta, fields_json, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, cta, JSON.stringify(f.value), scope.userId ?? null]);
    return { id: Number(r.insertId) };
  } catch (e) { if (e.errno === 1062) fail(409, 'A form with that name already exists'); throw e; }
}
export async function publishFlow(scope, input, { http } = {}) {
  ownerOnly(scope);
  needAdvanced();
  const row = await one('SELECT * FROM crm_wa_flows WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.flow_row_id, 'Form'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Form not found');
  if (row.status === 'published') fail(409, 'This form is already published');
  const conn = await WA.getConnection(scope.workspaceId, scope.projectId);
  if (!conn) fail(400, 'Connect a WhatsApp Business account first (Settings > WhatsApp)');
  const fields = json(row.fields_json) || [];
  const res = await (http || WA.httpFor())(`${WA.GRAPH}/${conn.waba_id}/flows`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${conn.access_token}` },
    body: JSON.stringify({ name: row.name, categories: ['LEAD_GENERATION'], flow_json: JSON.stringify(R.flowJson(fields, { title: row.name, submit: row.cta })), publish: true }) });
  const j = await res.json().catch(() => ({}));
  const bad = !res.ok || j.error || (Array.isArray(j.validation_errors) && j.validation_errors.length);
  if (bad || !j.id) {
    const why = String(j.error?.error_user_msg || j.error?.message || j.validation_errors?.[0]?.message || 'Meta did not accept the form').slice(0, 240);
    await q("UPDATE crm_wa_flows SET status='error', last_error=? WHERE id=? AND workspace_id=?", [why, row.id, scope.workspaceId]);
    fail(400, `Meta did not publish this form: ${why}`);
  }
  await q("UPDATE crm_wa_flows SET status='published', flow_id=?, last_error='' WHERE id=? AND workspace_id=?", [String(j.id).slice(0, 40), row.id, scope.workspaceId]);
  return { id: Number(row.id), flow_id: String(j.id) };
}
export async function listFlows(scope) {
  const rows = await q('SELECT id, name, flow_id, cta, fields_json, status, last_error, created_at FROM crm_wa_flows WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), fields: json(r.fields_json) || [], fields_json: undefined }));
}
export async function listSubmissions(scope) {
  const own = await contactOwnSql(scope, 'c');
  const rows = await q(`SELECT s.id, s.flow_row_id, f.name AS flow_name, s.contact_id, c.name AS contact_name, s.answers_json, s.created_at FROM crm_wa_flow_submissions s
    JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id LEFT JOIN crm_wa_flows f ON f.id=s.flow_row_id AND f.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=?${own.sql} ORDER BY s.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId, ...own.args]);
  return rows.map((r) => ({ ...r, answers: json(r.answers_json) || {}, answers_json: undefined }));
}

// ---------------------------------------------------------------------------------------------------------- usernames
/** Remember the user id and username Meta sent for a contact (when the flag is on). */
export async function rememberIdentity(db, scope, contactId, { userId, username, at }) {
  if (!advancedOn() || !userId) return;
  await db.run(`INSERT INTO crm_wa_identities (workspace_id, project_id, contact_id, user_id, username, last_inbound_at) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE username=IF(VALUES(username)<>'', VALUES(username), username), last_inbound_at=VALUES(last_inbound_at)`,
    [scope.workspaceId, scope.projectId, contactId, String(userId).slice(0, 80), String(username || '').slice(0, 60), toMysql(at || Date.now())]);
}
/** The contact behind a user id (made when unknown, so a username-only sender still gets a thread). */
export async function contactForUserId(db, scope, { userId, username, name }) {
  const have = await db.get('SELECT i.contact_id FROM crm_wa_identities i JOIN crm_contacts c ON c.id=i.contact_id AND c.workspace_id=i.workspace_id WHERE i.workspace_id=? AND i.project_id=? AND i.user_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL', [scope.workspaceId, scope.projectId, userId]);
  if (have) return db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=?', [have.contact_id, scope.workspaceId]);
  const made = await createContact(db, scope, { name: String(name || username || 'WhatsApp contact').slice(0, 160), source: 'whatsapp' });
  return db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=?', [made.id, scope.workspaceId]);
}
export async function identityOf(scope, contactId) {
  return one('SELECT user_id, username, last_inbound_at FROM crm_wa_identities WHERE workspace_id=? AND project_id=? AND contact_id=? ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId, contactId]);
}
export async function listIdentities(scope) {
  const own = await contactOwnSql(scope, 'c');
  return q(`SELECT i.contact_id, c.name AS contact_name, c.phone, i.username, i.last_inbound_at FROM crm_wa_identities i JOIN crm_contacts c ON c.id=i.contact_id AND c.workspace_id=i.workspace_id
    WHERE i.workspace_id=? AND i.project_id=?${own.sql} ORDER BY i.last_inbound_at DESC LIMIT 100`, [scope.workspaceId, scope.projectId, ...own.args]);
}
/** A message to a contact by their user id: free text within 24 hours of their last message, else a template. */
export async function sendToUsername(scope, input) {
  needAdvanced();
  const contactId = idOf(input.contact_id, 'Contact');
  await requireContactOwn(scope, contactId);
  if (!await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [contactId, scope.workspaceId, scope.projectId])) fail(404, 'Contact not found');
  const ident = await identityOf(scope, contactId);
  if (!ident) fail(400, 'This contact has no WhatsApp username on file yet. They appear here after they message you.');
  const text = String(input.body || '').trim().slice(0, 4096);
  if (!text && !input.template) fail(400, 'Write the message');
  const payload = { recipient: ident.user_id };
  let template = null; let body = text;
  if (input.template) {
    const t = await approvedTemplate(scope, input.template);
    const vars = varsOf(input.variables);
    payload.components = R.sendComponents({ body: t.body, spec: t.spec }, { variables: vars, contactKey: contactKeyFor(t, contactId) });
    payload.marketing = t.category === 'marketing';
    template = `${t.name}:${t.language}`; body = fill(t.body, vars);
  }
  const id = await tx(async (db) => { const contact = await liveContact(db, scope, contactId); return draftWa(db, scope, { ...contact, phone: '' }, { body, template, payload }); });
  const out = await deliverText(scope, id, { reply: true }); // they wrote first, so no consent record is needed; an opt-out is still honored
  return { id, status: out.status, sent: !!out.sent, reason: out.reason || '' };
}

// ---------------------------------------------------------------------------------------------------------- inbound (called by whatsapp.js receive)
/** Button taps and Flow answers. Returns the extra fields for the customer_replied event, and whether it was an opt-out. */
export async function handleReply(db, scope, contact, m) {
  const rep = R.replyOf(m.raw || {});
  if (!rep) return { extra: {}, optout: false };
  if (rep.kind === 'flow') {
    const token = /^rh(\d+)\./.exec(rep.flowToken);
    const flowRow = token ? await db.get('SELECT id FROM crm_wa_flows WHERE id=? AND workspace_id=? AND project_id=?', [Number(token[1]), scope.workspaceId, scope.projectId]) : null;
    const ins = await db.run('INSERT IGNORE INTO crm_wa_flow_submissions (workspace_id, project_id, flow_row_id, contact_id, message_key, answers_json) VALUES (?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, flowRow ? flowRow.id : null, contact.id, `wa:${m.id}`.slice(0, 120), JSON.stringify(rep.answers)]);
    await activity(db, scope, 'whatsapp.flow_submitted', contact.id, 'form answers received');
    return { extra: { reply_kind: 'flow', flow_id: flowRow ? Number(flowRow.id) : null, answers: rep.answers, new_submission: !!ins.affectedRows }, optout: false };
  }
  const optout = rep.id === R.OPTOUT_PAYLOAD;
  return { extra: { reply_kind: 'choice', button_id: rep.id, button_title: rep.title }, optout };
}

// ---------------------------------------------------------------------------------------------------------- workflow step
const slugId = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'choice';
/**
 * The "WhatsApp" workflow step beyond plain text (GHL-031, D-A2-124): an approved template (optionally at a set date and time) or reply
 * buttons. A reply button raises customer_replied with button_id = the button text as a slug, so each button can start its own workflow.
 * Runs inside the workflow's transaction; the send gate is tried after commit. Returns { outcome, detail } for the step.
 */
export async function workflowSend(db, scope, contact, cfg, { variables = [], body = '' } = {}, { now = new Date() } = {}) {
  try {
    if (cfg.template) {
      if (cfg.send_at) {
        const tz = (await emailSettings(scope.workspaceId)).quiet_tz;
        const at = parseWhen(cfg.send_at, tz);
        if (at.getTime() > now.getTime() + 60000) {
          await approvedTemplate(scope, cfg.template);
          const r = await db.run("INSERT INTO crm_wa_scheduled (workspace_id, project_id, contact_id, template, variables, send_at, source) VALUES (?,?,?,?,?,?,'workflow')", [scope.workspaceId, scope.projectId, contact.id, String(cfg.template).slice(0, 100), JSON.stringify(variables), toMysql(at)]);
          db.after(() => enqueue(SCHEDULE_JOB, { key: `wasched:${r.insertId}`, id: Number(r.insertId), projectId: scope.projectId }, { workspaceId: scope.workspaceId, runAfter: toMysql(at).slice(0, 19), dedupe: true }));
          return { outcome: 'blocked', detail: `WhatsApp template scheduled for ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC; it goes out then only if the send gate is open` };
        }
      }
      const id = await templateDraft(db, scope, contact, { template: cfg.template, variables });
      db.after(() => enqueueTextSend(scope, id));
      return { outcome: 'blocked', detail: 'WhatsApp template drafted; it goes out only when the send gate is open' };
    }
    const titles = String(cfg.interactive_buttons || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    if (titles.length) {
      if (!advancedOn()) return { outcome: 'blocked', detail: 'Reply buttons are off on this server (CRM_WA_ADVANCED is not set)' };
      const c = R.cleanInteractive({ kind: 'buttons', body, buttons: titles.map((t) => ({ title: t, id: slugId(t) })) });
      if (c.error) return { outcome: 'blocked', detail: c.error };
      const id = await draftWa(db, scope, contact, { body, payload: { interactive: c.value } });
      db.after(() => enqueueTextSend(scope, id));
      return { outcome: 'blocked', detail: 'WhatsApp reply buttons drafted; they go out only when the send gate is open' };
    }
    return null;
  } catch (e) { if (e.crm) return { outcome: 'blocked', detail: e.message }; throw e; }
}
