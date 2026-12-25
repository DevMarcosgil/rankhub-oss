// Inbound events that start workflows (GHL parity wave 2, lane 9). One door for everything that happens outside the app
// or in a provider RankHub has no account with yet:
//
//   lead forms        facebook_lead_form_submitted, tiktok_form_submitted, linkedin_lead_form_submitted, click_to_whatsapp_ads
//   tracking          video_tracking, funnel_website_pageview, external_tracking_event
//   apps and custom   custom_trigger (events the owner names), marketplace_app_trigger, prospect_generated
//   providers         tiktok_comment_s_on_a_video, conversation_ai_trigger, transcript_generated, messaging_error_sms,
//                     call_details, email_events (bounced / spam / delivered reported by a mail provider)
//
// They arrive on an inbound hook (src/crm/inbound-hooks.js: POST /hooks/in/<token> with "trigger": "<key>") or, for custom
// triggers, from the API / MCP tool. normalizeIngest() is pure: it checks the shape of what was posted and returns the
// payload a workflow's trigger filters read. Nothing here reaches a provider; the provider side (a Meta app, a TikTok app,
// a carrier) is what posts to the hook once a key exists, which is why those triggers are listed as built-needs-key.
import { q, one } from '../db.js';
import { tx, fail, str, activity } from './store.js';
import { emitEvent } from './events.js';
import { earn } from './engagement.js';
import { eOn, portalFileShape } from './workflow-e13.js';

const clean = (v, max = 200) => (v == null ? '' : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max));
const key64 = (v, label) => { const s = clean(v, 64); if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(s)) fail(400, `${label} is 1 to 64 letters, digits or _ . : -`); return s; };
const httpUrl = (v, label, required = false) => {
  const s = clean(v, 500);
  if (!s) { if (required) fail(400, `${label} is required`); return ''; }
  let u; try { u = new URL(s); } catch { fail(400, `${label} must be a full web address`); }
  if (!/^https?:$/.test(u.protocol)) fail(400, `${label} must start with http:// or https://`);
  return s;
};
const fieldsOf = (v) => {
  if (v == null || v === '') return {};
  if (typeof v !== 'object' || Array.isArray(v)) fail(400, 'fields must be an object');
  const out = {};
  for (const [k, val] of Object.entries(v).slice(0, 30)) if (/^[A-Za-z0-9_ .-]{1,40}$/.test(k) && (val == null || typeof val !== 'object')) out[k] = clean(val, 300);
  return out;
};

export const EMAIL_EVENTS = ['delivered', 'opened', 'clicked', 'bounced', 'spam', 'unsubscribed'];
export const CALL_DIRECTIONS = ['inbound', 'outbound'];

// Each: label, createsContact (a lead form makes the person if the hook is allowed to), and the shape check.
export const INGEST = {
  facebook_lead_form_submitted: { label: 'Facebook Lead Form Submitted', createsContact: true, shape: (d) => ({ form_id: clean(d.form_id, 80), page_id: clean(d.page_id, 80), campaign: clean(d.campaign, 120), ad_id: clean(d.ad_id, 80), fields: fieldsOf(d.fields) }) },
  tiktok_form_submitted: { label: 'TikTok Form Submitted', createsContact: true, shape: (d) => ({ form_id: clean(d.form_id, 80), campaign: clean(d.campaign, 120), ad_id: clean(d.ad_id, 80), fields: fieldsOf(d.fields) }) },
  linkedin_lead_form_submitted: { label: 'LinkedIn Lead Form Submitted', createsContact: true, shape: (d) => ({ form_id: clean(d.form_id, 80), campaign: clean(d.campaign, 120), ad_id: clean(d.ad_id, 80), fields: fieldsOf(d.fields) }) },
  click_to_whatsapp_ads: { label: 'Click To WhatsApp Ads', createsContact: true, shape: (d) => ({ ad_id: clean(d.ad_id, 80), campaign: clean(d.campaign, 120), source_url: httpUrl(d.source_url, 'source_url') }) },
  video_tracking: { label: 'Video Tracking', createsContact: false, shape: (d) => {
    const p = Number(d.percent);
    if (!Number.isInteger(p) || p < 0 || p > 100) fail(400, 'percent is a whole number from 0 to 100');
    return { video_id: key64(d.video_id, 'video_id'), video_title: clean(d.video_title, 120), percent: p, url: httpUrl(d.url, 'url') };
  } },
  funnel_website_pageview: { label: 'Funnel/Website PageView', createsContact: false, shape: (d) => ({ url: httpUrl(d.url, 'url', true), title: clean(d.title, 160), referrer: httpUrl(d.referrer, 'referrer'), utm_source: clean(d.utm_source, 80), utm_medium: clean(d.utm_medium, 80), utm_campaign: clean(d.utm_campaign, 120) }) },
  external_tracking_event: { label: 'External Tracking Event', createsContact: false, shape: (d) => ({ event_name: key64(d.event_name, 'event_name'), value: clean(d.value, 120), url: httpUrl(d.url, 'url') }) },
  custom_trigger: { label: 'Custom Trigger', createsContact: false, shape: (d) => ({ trigger_key: key64(d.trigger_key, 'trigger_key'), data: fieldsOf(d.data) }) },
  marketplace_app_trigger: { label: 'Marketplace app trigger', createsContact: false, shape: (d) => ({ app_key: key64(d.app_key, 'app_key'), event_key: key64(d.event_key, 'event_key'), data: fieldsOf(d.data) }) },
  rental_booking: { label: 'Rental Booking', createsContact: false, shape: (d) => ({ property: clean(d.property, 160), check_in: clean(d.check_in, 20), check_out: clean(d.check_out, 20), source: clean(d.source, 80) }) },
  client_portal_file_uploaded: { label: 'Client Portal File Uploaded', createsContact: false, shape: (d) => portalFileShape(d) }, // lane E D-A3-040, only while CRM_WORKFLOW_PORTAL_UPLOAD is on
  prospect_generated: { label: 'Prospect Generated', createsContact: true, shape: (d) => ({ source: clean(d.source, 80), prospect_id: clean(d.prospect_id, 80) }) },
  tiktok_comment_s_on_a_video: { label: 'TikTok Comment(s) On A Video', createsContact: false, shape: (d) => ({ video_id: key64(d.video_id, 'video_id'), comment: clean(d.comment, 1000), author: clean(d.author, 120) }) },
  conversation_ai_trigger: { label: 'Conversation AI Trigger', createsContact: false, shape: (d) => ({ bot: clean(d.bot, 80), ai_event: key64(d.ai_event, 'ai_event'), detail: clean(d.detail, 500) }) },
  transcript_generated: { label: 'Transcript Generated', createsContact: false, shape: (d) => ({ source: ['call', 'conversation'].includes(d.source) ? d.source : 'call', transcript_id: clean(d.transcript_id, 80), summary: clean(d.summary, 2000) }) },
  messaging_error_sms: { label: 'Messaging Error - SMS', createsContact: false, shape: (d) => ({ error_code: clean(d.error_code, 20), error_message: clean(d.error_message, 300), message_id: clean(d.message_id, 80) }) },
  call_details: { label: 'Call Details', createsContact: false, shape: (d) => {
    if (d.direction != null && d.direction !== '' && !CALL_DIRECTIONS.includes(d.direction)) fail(400, 'direction is inbound or outbound');
    return { direction: clean(d.direction, 10), status: clean(d.status, 40), outcome: clean(d.outcome, 60), duration_sec: Math.max(0, Math.trunc(Number(d.duration_sec) || 0)) };
  } },
  email_events: { label: 'Email Events', createsContact: false, shape: (d) => {
    if (!EMAIL_EVENTS.includes(d.event)) fail(400, `event is one of ${EMAIL_EVENTS.join(', ')}`);
    return { event: d.event, message_id: clean(d.message_id, 80), url: httpUrl(d.url, 'url') };
  } },
};
export const INGEST_KEYS = Object.keys(INGEST).filter((k) => k !== 'client_portal_file_uploaded');
export const isIngest = (k) => typeof k === 'string' && Object.hasOwn(INGEST, k) && (k !== 'client_portal_file_uploaded' || eOn('workflowPortalUpload'));

// Pure. `data` is the posted object. Returns the payload (without hook/contact fields).
export function normalizeIngest(trigger, data) {
  if (!isIngest(trigger)) fail(400, `Unknown trigger ${clean(trigger, 40)}`);
  const d = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  return INGEST[trigger].shape(d);
}

// ---------- custom triggers ----------
export async function listCustomTriggers(scope) {
  return q('SELECT id, trigger_key, label, created_at FROM crm_custom_triggers WHERE workspace_id=? AND project_id=? ORDER BY trigger_key LIMIT 200', [scope.workspaceId, scope.projectId]);
}
export async function createCustomTrigger(scope, input) {
  const key = clean(input.trigger_key, 40).toLowerCase();
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(key)) fail(400, 'The key is 2 to 40 lowercase letters, digits or underscores, starting with a letter');
  const label = str(input.label || key, { max: 80, min: 1, label: 'Label' });
  return tx(async (db) => {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_custom_triggers WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 100) fail(400, 'Use up to 100 custom triggers per project');
    if (await db.get('SELECT id FROM crm_custom_triggers WHERE project_id=? AND trigger_key=? AND workspace_id=?', [scope.projectId, key, scope.workspaceId])) fail(409, 'A custom trigger with that key already exists');
    const r = await db.run('INSERT INTO crm_custom_triggers (workspace_id, project_id, trigger_key, label, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, key, label, scope.userId ?? null]);
    await activity(db, scope, 'custom_trigger.created', r.insertId, key);
    return { id: r.insertId, trigger_key: key };
  });
}
export async function deleteCustomTrigger(scope, input) {
  const id = Number(input.id);
  if (!Number.isSafeInteger(id) || id < 1) fail(400, 'Custom trigger id is required');
  const r = await q('DELETE FROM crm_custom_triggers WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Custom trigger not found');
  return { deleted: true, id };
}

// ---------- recording and raising ----------
// Inside a transaction. Logs the inbound event and raises the workflow event. Returns whether a workflow listens.
export async function raiseIngest(db, scope, trigger, contactId, payload, { hookId = null, name = '', url = '' } = {}) {
  const props = JSON.stringify(payload).slice(0, 20000);
  await db.run('INSERT INTO crm_tracking_events (workspace_id, project_id, trigger_key, contact_id, name, url, props, hook_id) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, trigger, contactId ?? null, clean(name || payload.event_name || payload.video_id || payload.trigger_key || '', 120), clean(url || payload.url || '', 500), props, hookId]);
  if (trigger === 'custom_trigger') {
    const known = await db.get('SELECT id FROM crm_custom_triggers WHERE workspace_id=? AND project_id=? AND trigger_key=?', [scope.workspaceId, scope.projectId, payload.trigger_key]);
    if (!known) fail(404, 'No custom trigger has that key. Create it in Automation first.');
  }
  return emitEvent(db, scope, trigger, contactId ?? null, payload);
}

// API / MCP: fire one custom trigger for a contact (by id, email or phone) of the project.
export async function fireCustomTrigger(scope, input) {
  const payload = normalizeIngest('custom_trigger', { trigger_key: input.trigger_key ?? input.key, data: input.data });
  return tx(async (db) => {
    let c = null;
    if (input.contact_id) c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [Number(input.contact_id) || 0, scope.workspaceId, scope.projectId]);
    else if (input.email) c = await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [scope.projectId, scope.workspaceId, clean(input.email, 254).toLowerCase()]);
    if (!c) fail(404, 'Contact not found');
    const listening = await raiseIngest(db, scope, 'custom_trigger', c.id, payload);
    return { fired: true, contact_id: c.id, listening };
  });
}

// ---------- email events ----------
// For code that records an email event inside its own transaction.
export async function emailEventIn(db, scope, contactId, event, extra = {}) {
  if (contactId == null) return false;
  if (event === 'opened') await earn(db, scope, contactId, 'open');
  if (event === 'clicked') await earn(db, scope, contactId, 'click');
  return emitEvent(db, scope, 'email_events', contactId, { event, message_id: extra.message_id != null ? String(extra.message_id) : '', url: extra.url ? String(extra.url).slice(0, 500) : '' });
}
// For public requests (the open pixel, the click redirect, a delivery) that have only a message id. Never throws.
export async function raiseEmailEvent(event, messageId, extra = {}) {
  try {
    const m = await one('SELECT m.workspace_id, m.project_id, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.workspace_id>0', [messageId]);
    if (!m || m.contact_id == null) return false;
    return await tx((db) => emailEventIn(db, { workspaceId: m.workspace_id, projectId: m.project_id, userId: null }, m.contact_id, event, { ...extra, message_id: messageId }));
  } catch (e) { console.error('email event failed:', e.message); return false; }
}
