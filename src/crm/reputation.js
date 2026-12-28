// Reputation (GHL lane batch B7): review requests, reviews, reply drafts and a public widget.
// A request is planned for (now + delay), respecting a daily cap; when due, the worker DRAFTS the message in the
// contact's conversation (blocked: sending is off) and plans a reminder if configured. Nothing is sent, and reply
// drafts are never posted anywhere: an owner approves them for copying by hand.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { tx, fail, str, idOf, activity, createTask } from './store.js';
import { BALANCE_MODES, parseLinks, linksToText, readLinks, pickLink, linkListText, classifySpam, isNegative, cleanWidgetSettings, widgetOptions, parseReminderTemplates, readReminderTemplates, reminderTemplatesText, pickEmailTemplate } from './reputation-rules.js'; // lane 5
import { config } from '../config.js';
import { renderMergeFields } from './depth.js';
import { normalizeAddress, sendingStatus } from './messaging.js';
import { deliver, emailSettings, canSend } from './email-out.js';
import { emailGate, GATE_OFF } from './comm-rules.js';
import { syncContactJobs } from '../journey-sync.js';
import { emitEvent } from './events.js'; // wave 2 lane 18: new_review_received
import { connectionFor } from '../connections.js'; // r11-crm BQ-12: the existing Facebook Page connector (Meta)

export const REQUEST_JOB = 'crm_review_request_due';
const reader = { all: q, get: one, run: q };
const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const DEFAULTS = {
  // House style (owner's rule, Closeout 3c #75): a review ask says "a repair", never "roof repair", and names the
  // actual job done via {{job.description}} (blank-safe: the default fallback keeps the sentence whole with no job).
  sms: 'Hi {{contact.first_name}}, thank you for choosing us. We did a repair at your place a while back — {{job.description | default: "a repair"}}. If we earned it, a quick review helps a local company more than you\'d think: {{review_link}} — thank you either way. Reply STOP to opt out.',
  subject: 'How did we do?',
  email: 'Hi {{contact.first_name}},\n\nThank you for your business. We did a repair at your place a while back — {{job.description | default: "a repair"}}. If we earned it, a short review helps neighbors find us and helps a local company more than you\'d think: {{review_link}}\n\nThank you!',
  // jn107 (JN-168): the referral ask rides the same request machinery with its own template and link.
  referral_subject: 'Know someone who needs us?',
  referral_email: 'Hi {{contact.first_name}},\n\nThank you again for trusting us with your project. If a friend or neighbor needs the same kind of help, send them our way: {{referral_link}}\n\nThank you!',
  referral_sms: 'Hi {{contact.first_name}}, thank you again! If a friend or neighbor needs help, send them here: {{referral_link}}',
};
export const KINDS = ['review', 'referral'];

// ---------- settings ----------
export async function settings(scope) {
  let s = await one('SELECT * FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (!s) {
    await q('INSERT IGNORE INTO crm_review_settings (project_id, workspace_id, widget_token) VALUES (?,?,?)', [scope.projectId, scope.workspaceId, crypto.randomBytes(16).toString('hex')]);
    s = await one('SELECT * FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  }
  const links = readLinks(s.review_links);
  const reminder_templates = readReminderTemplates(s.reminder_email_texts);
  return { ...s, links, links_text: linksToText(links), reminder_templates, reminder_templates_text: reminderTemplatesText(reminder_templates), reminder_rotation: !!config.crm?.reviewReminderRotation, balance_mode: BALANCE_MODES.includes(s.balance_mode) ? s.balance_mode : 'single', sms_text: s.sms_text || DEFAULTS.sms, email_subject: s.email_subject || DEFAULTS.subject, email_text: s.email_text || DEFAULTS.email,
    referral_url: s.referral_url || '', referral_subject: s.referral_subject || DEFAULTS.referral_subject, referral_text: s.referral_text || DEFAULTS.referral_email };
}
const intIn = (v, lo, hi, label) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${label} must be ${lo}-${hi}`); return n; };
export async function saveSettings(scope, input) {
  const prev = await settings(scope);
  let links = prev.links; // lane 5: validated before anything is written
  if (input.review_links !== undefined) { const p = parseLinks(input.review_links); if (p.error) fail(400, p.error); links = p.links; }
  let url = '';
  if (input.review_url) { try { const u = new URL(String(input.review_url)); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); url = u.toString().slice(0, 1000); } catch { fail(400, 'Review link must be a full https address'); } }
  const channel = ['sms', 'email'].includes(input.channel) ? input.channel : 'sms';
  let refUrl = '';
  if (input.referral_url) { try { const u = new URL(String(input.referral_url)); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); refUrl = u.toString().slice(0, 1000); } catch { fail(400, 'Referral link must be a full https address'); } }
  // W7.3 D-A5-060: extra reminder templates, only with CRM_REVIEW_REMINDER_ROTATION on; a form that did not send the box keeps them.
  if (config.crm?.reviewReminderRotation && input.reminder_email_texts !== undefined) {
    const rt = parseReminderTemplates(input.reminder_email_texts); if (rt.error) fail(400, rt.error);
    await q('UPDATE crm_review_settings SET reminder_email_texts=? WHERE project_id=? AND workspace_id=?', [rt.templates.length ? JSON.stringify(rt.templates) : null, scope.projectId, scope.workspaceId]);
  }
  await q('UPDATE crm_review_settings SET referral_url=?, referral_subject=?, referral_text=? WHERE project_id=? AND workspace_id=?', [refUrl, str(input.referral_subject, { max: 200, label: 'Referral subject' }), str(input.referral_text, { max: 5000, label: 'Referral email' }) || null, scope.projectId, scope.workspaceId]);
  await q(`UPDATE crm_review_settings SET review_url=?, channel=?, delay_hours=?, reminder_days=?, max_reminders=?, daily_cap=?, sms_text=?, email_subject=?, email_text=?, widget_min_rating=?, updated_at=CURRENT_TIMESTAMP(3) WHERE project_id=? AND workspace_id=?`, [
    url, channel, intIn(input.delay_hours ?? 2, 0, 720, 'Delay (hours)'), intIn(input.reminder_days ?? 3, 1, 60, 'Reminder after (days)'), intIn(input.max_reminders ?? 1, 0, 3, 'Reminders'),
    intIn(input.daily_cap ?? 20, 1, 500, 'Daily limit'), str(input.sms_text, { max: 600, label: 'Text message' }), str(input.email_subject, { max: 200, label: 'Email subject' }),
    str(input.email_text, { max: 5000, label: 'Email' }), intIn(input.widget_min_rating ?? 4, 1, 5, 'Widget minimum rating'), scope.projectId, scope.workspaceId]);
  // Lane 5: several review links + balancing, widget layout/filters, negative threshold. A field the form did not send keeps its value.
  const mode = input.balance_mode === undefined ? prev.balance_mode : BALANCE_MODES.includes(input.balance_mode) ? input.balance_mode : fail(400, 'Choose single, rotate or fewest reviews');
  const w = cleanWidgetSettings({ widget_layout: input.widget_layout ?? prev.widget_layout, widget_sources: input.widget_sources ?? prev.widget_sources, widget_max: input.widget_max ?? prev.widget_max });
  const neg = input.negative_max_rating === undefined ? prev.negative_max_rating : intIn(input.negative_max_rating, 1, 4, 'Negative rating');
  await q('UPDATE crm_review_settings SET review_links=?, balance_mode=?, widget_layout=?, widget_sources=?, widget_max=?, negative_max_rating=? WHERE project_id=? AND workspace_id=?', [JSON.stringify(links), mode, w.widget_layout, w.widget_sources, w.widget_max, neg, scope.projectId, scope.workspaceId]);
  // Batch S: the invite goal (GHL-355) and the request photo (D-A5-058). A field the form did not send keeps its value.
  if (input.invite_goal_monthly !== undefined || input.request_image_url !== undefined) {
    let img = prev.request_image_url || '';
    if (input.request_image_url) { try { const u = new URL(String(input.request_image_url)); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); img = u.toString().slice(0, 1000); } catch { fail(400, 'Request photo must be a full https address'); } }
    if (input.request_image_url === '') img = '';
    const goal = input.invite_goal_monthly === undefined ? Number(prev.invite_goal_monthly || 0) : intIn(input.invite_goal_monthly, 0, 100000, 'Monthly invite goal');
    await q('UPDATE crm_review_settings SET invite_goal_monthly=?, request_image_url=? WHERE project_id=? AND workspace_id=?', [goal, img, scope.projectId, scope.workspaceId]);
  }
  return { saved: true };
}

// ---------- requests ----------
// Plans one request per contact (an open request for the same contact is not duplicated). The daily cap pushes the
// overflow to following days, like a drip.
// GHL-338 (Batch S): input.channels (several) plans one request row PER channel for the same contact, all sharing
// a group_key; when a review from that contact lands, the group's other open requests are cancelled (see
// insertReview) so reminders are never doubled. D-A5-059: 'whatsapp' is a channel when CRM_REVIEW_WHATSAPP is on.
export const requestChannels = (input, cfg) => {
  const allowed = ['sms', 'email', ...(config.crm?.reviewWhatsapp ? ['whatsapp'] : [])];
  const many = (Array.isArray(input.channels) ? input.channels : []).filter((c) => allowed.includes(c));
  if (many.length) return [...new Set(many)];
  return [allowed.includes(input.channel) ? input.channel : cfg.channel];
};
export async function planRequests(scope, input) {
  const ids = (Array.isArray(input.contact_ids) ? input.contact_ids : String(input.contact_ids ?? input.contact_id ?? '').split(',')).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  if (!ids.length || ids.length > 500) fail(400, 'Choose 1-500 contacts');
  const cfg = await settings(scope);
  const kind = KINDS.includes(input.kind) ? input.kind : 'review';
  if (kind === 'review' && !cfg.review_url && !cfg.links.length) fail(400, 'Add your review link in Settings first');
  if (kind === 'referral' && !cfg.referral_url) fail(400, 'Add your referral link in Settings first');
  const channels = requestChannels(input, cfg);
  const groupKey = channels.length > 1 ? crypto.randomBytes(6).toString('hex') : '';
  return tx(async (db) => {
    const found = await db.all(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
    if (found.length !== new Set(ids).size) fail(404, 'Some contacts were not found');
    let planned = 0; let skipped = 0;
    // Lane 5: balance across the review links. Counts start from what earlier requests were given, then grow as we hand out.
    const links = cfg.links.length ? cfg.links : [];
    const assigned = {}; const have = {};
    if (kind === 'review' && links.length > 1) {
      for (const r of await db.all("SELECT link_key, COUNT(*) AS n FROM crm_review_requests WHERE workspace_id=? AND project_id=? AND kind='review' AND status<>'cancelled' AND link_key<>'' GROUP BY link_key", [scope.workspaceId, scope.projectId])) assigned[r.link_key] = Number(r.n);
      for (const r of await db.all("SELECT source, COUNT(*) AS n FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam' GROUP BY source", [scope.workspaceId, scope.projectId])) have[r.source] = Number(r.n);
    }
    const start = Date.now() + (Number.isInteger(Number(input.delay_hours)) && Number(input.delay_hours) >= 0 && Number(input.delay_hours) <= 720 ? Number(input.delay_hours) : cfg.delay_hours) * 3600000;
    for (const c of found) {
      if (await db.get("SELECT 1 AS x FROM crm_review_requests WHERE contact_id=? AND workspace_id=? AND kind=? AND status IN ('planned','drafted')", [c.id, scope.workspaceId, kind])) { skipped++; continue; }
      // Find the first day (from the start day) with room under the cap.
      let due = start;
      for (let d = 0; d < 60; d++) {
        const day = new Date(start + d * 86400000).toISOString().slice(0, 10);
        const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_review_requests WHERE project_id=? AND workspace_id=? AND status<>\'cancelled\' AND DATE(due_at)=?', [scope.projectId, scope.workspaceId, day])).n);
        if (n < cfg.daily_cap) { due = d === 0 ? start : Date.parse(`${day}T14:00:00Z`); break; }
      }
      const link = kind === 'review' ? pickLink(links, cfg.balance_mode, assigned, have) : null;
      if (link) assigned[link.key] = (assigned[link.key] || 0) + 1;
      // One row per channel (GHL-338): a single-channel ask keeps group_key '' exactly as before.
      for (const channel of channels) {
        const r = await db.run('INSERT INTO crm_review_requests (workspace_id, project_id, contact_id, channel, due_at, source, created_by, kind, link_key, link_url, group_key, field_job_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, channel, toMysql(due), input.source || 'manual', scope.userId ?? null, kind, link?.key || '', link?.url || '', groupKey, Number.isSafeInteger(Number(input.field_job_id)) && Number(input.field_job_id) > 0 ? Number(input.field_job_id) : null]);
        const id = r.insertId;
        db.after(() => enqueue(REQUEST_JOB, { key: `review:${id}`, requestId: id }, { workspaceId: scope.workspaceId, runAfter: toMysql(due), dedupe: true }));
        planned++;
      }
      await syncContactJobs(db, scope, c.id); // journey: the contact's Paid job is now review_asked
    }
    await activity(db, scope, 'review_request.planned', null, `${planned} ${kind} request(s) planned, ${skipped} already open`);
    return { planned, skipped };
  });
}
export async function cancelRequest(scope, input) {
  const r = await q("UPDATE crm_review_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND status IN ('planned','drafted')", [idOf(input.request_id, 'Request'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Open request not found');
  return { cancelled: true };
}
// Drafts the request (or a reminder) in the contact's conversation. Returns the next due time for a reminder or null.
// jn107: an EMAIL request goes out over SMTP when the workspace's outbound_email switch is ON (after commit, through
// email-out.deliver: consent, quiet hours and the daily cap still apply). Switch off: a blocked draft, as before.
export async function draftDue(requestId) {
  let sendId = null; let ws = null;
  const out = await tx(async (db) => {
    const r = await db.get('SELECT * FROM crm_review_requests WHERE id=? FOR UPDATE', [requestId]);
    if (!r || !['planned', 'drafted'].includes(r.status)) return { done: true };
    if (new Date(r.due_at).getTime() > Date.now() + 1000) return { next: r.due_at };
    const scope = { workspaceId: r.workspace_id, projectId: r.project_id, userId: null };
    const cfg = await settings(scope);
    const c = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=?', [r.contact_id, r.workspace_id]);
    if (!c) { await db.run("UPDATE crm_review_requests SET status='cancelled' WHERE id=?", [r.id]); return { done: true }; }
    const referral = r.kind === 'referral';
    const template = referral
      ? (r.channel === 'email' ? cfg.referral_text : DEFAULTS.referral_sms).replace(/\{\{\s*referral_link\s*\}\}/g, cfg.referral_url)
      : (r.channel === 'email' ? (config.crm?.reviewReminderRotation ? pickEmailTemplate(cfg.email_text, cfg.reminder_templates, r.status === 'drafted' ? r.reminders + 1 : 0) : cfg.email_text) : cfg.sms_text).replace(/\{\{\s*review_links\s*\}\}/g, () => (cfg.links.length > 1 ? linkListText(cfg.links) : r.link_url || cfg.review_url || cfg.links[0]?.url || '')).replace(/\{\{\s*review_link\s*\}\}/g, () => r.link_url || cfg.review_url || cfg.links[0]?.url || '');
    let body = (await renderMergeFields(scope, template, c.id)).slice(0, 10000);
    // D-A5-058 (Batch S): the optional request photo rides inline in the email and as media on the text draft.
    const image = String(cfg.request_image_url || '').trim();
    if (image && r.channel === 'email') body = `${body}\n\n<img src="${image.replace(/"/g, '')}" alt="" style="max-width:100%">`.slice(0, 10000);
    // The subject takes merge fields too ("How did we do, {{contact.first_name}}?"); it used to go out verbatim.
    const subject = r.channel === 'email' ? (await renderMergeFields(scope, referral ? cfg.referral_subject : cfg.email_subject, c.id)).slice(0, 200) : '';
    const reminder = r.status === 'drafted';
    let messageId = null; let live = false;
    if (r.channel === 'sms' || r.channel === 'whatsapp') {
      // GHL-335 + D-A5-059 (Batch S): a text/WhatsApp request is drafted through draftText, so the existing phone
      // gate decides (consent, quiet hours, carrier connected). No carrier / gate closed -> a blocked draft,
      // exactly as the hand-rolled insert behaved; nothing is sent from here.
      const { draftText } = await import('./phone/messages.js'); // dynamic: messages.js imports the CRM store
      messageId = Number(await draftText(db, scope, { id: c.id, phone: c.phone }, r.channel, body, { media: image ? [image] : [] }));
    } else {
      let conv = await db.get('SELECT * FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=?', [r.project_id, c.id, r.channel]);
      if (!conv) { const ins = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [r.workspace_id, r.project_id, c.id, r.channel]); conv = { id: ins.insertId }; }
      live = emailGate(await emailSettings(r.workspace_id, db), await canSend(r.workspace_id)).on;
      const m = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason) VALUES (?,?,?,?,'outbound',?,?,?,?,?)",
        [r.workspace_id, r.project_id, conv.id, r.channel, normalizeAddress(r.channel, c.email), subject, body, live ? 'draft' : 'blocked', live ? '' : GATE_OFF.slice(0, 200)]);
      messageId = m.insertId;
      if (live) { sendId = m.insertId; ws = r.workspace_id; }
      await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=?', [m.insertId, `Draft: ${body}`.slice(0, 200), conv.id]);
    }
    const reminders = reminder ? r.reminders + 1 : r.reminders;
    const next = reminders < cfg.max_reminders ? new Date(Date.now() + cfg.reminder_days * 86400000) : null;
    await db.run("UPDATE crm_review_requests SET status='drafted', reminders=?, last_message_id=?, due_at=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [reminders, messageId, toMysql(next || Date.now()), r.id]);
    await db.run("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,'review_request.drafted',?,?)", [r.workspace_id, r.project_id, c.id, `${referral ? 'Referral ' : ''}${reminder ? 'Reminder' : 'Request'} drafted (${r.channel}); ${live ? 'sending by email' : 'not sent'}`]);
    return next ? { next: toMysql(next) } : { done: true };
  });
  if (sendId) out.delivery = await deliver(ws, sendId).catch((e) => ({ status: 'error', reason: e.message }));
  return out;
}
registerJob(REQUEST_JOB, async (job) => {
  const out = await draftDue(Number(job.payload.requestId));
  return out.next ? { done: false, next: typeof out.next === 'string' ? out.next : toMysql(out.next) } : { done: true };
});
export async function listRequests(scope, { status, kind } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (status && ['planned', 'drafted', 'cancelled'].includes(status)) { w = ' AND r.status=?'; args.push(status); }
  if (kind && KINDS.includes(kind)) { w += ' AND r.kind=?'; args.push(kind); }
  return q(`SELECT r.*, c.name AS contact_name FROM crm_review_requests r JOIN crm_contacts c ON c.id=r.contact_id AND c.workspace_id=r.workspace_id WHERE r.workspace_id=? AND r.project_id=?${w} ORDER BY r.id DESC LIMIT 300`, args);
}

// ---------- reviews ----------
const SOURCES = ['manual', 'csv', 'google', 'facebook', 'yelp', 'other'];
function reviewInput(v) {
  const rating = Number(v.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) fail(400, 'Rating is 1 to 5');
  const day = String(v.reviewed_at || new Date().toISOString().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) fail(400, 'Review date must be YYYY-MM-DD');
  let url = '';
  if (v.source_url) { try { const u = new URL(String(v.source_url)); if (['http:', 'https:'].includes(u.protocol)) url = u.toString().slice(0, 1000); } catch { /* ignored */ } }
  return { source: SOURCES.includes(v.source) ? v.source : 'manual', external_id: str(v.external_id || crypto.randomUUID(), { max: 120, label: 'Review id' }), author: str(v.author, { max: 160, min: 1, label: 'Reviewer' }), rating, body: str(v.body, { max: 5000, label: 'Review text' }), reviewed_at: day, source_url: url,
    contact_id: v.contact_id == null || v.contact_id === '' ? null : idOf(v.contact_id, 'Contact') };
}
// Lane 5 spam rules (reputation-rules.js). A review typed by the owner is flagged the same way; the owner can clear it.
async function spamFlag(db, scope, r) {
  const same = r.body && r.body.trim().length >= 20 ? await db.get('SELECT 1 AS x FROM crm_reviews WHERE workspace_id=? AND project_id=? AND body=? AND author<>? LIMIT 1', [scope.workspaceId, scope.projectId, r.body, r.author]) : null;
  const v = classifySpam({ body: r.body, rating: r.rating, sameBodyOtherAuthor: !!same });
  return v.spam ? { spam_status: 'spam', spam_reason: v.reason } : { spam_status: '', spam_reason: '' };
}
// Identical re-imports are skipped; a conflicting row with the same source + id is refused, never overwritten.
async function insertReview(db, scope, r) {
  const prior = await db.get('SELECT * FROM crm_reviews WHERE project_id=? AND source=? AND external_id=?', [scope.projectId, r.source, r.external_id]);
  if (prior) {
    const same = prior.author === r.author && prior.rating === r.rating && prior.body === r.body;
    if (same) return 'duplicate';
    fail(409, `Review ${r.external_id} from ${r.source} already exists with different content`);
  }
  if (r.contact_id && !(await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [r.contact_id, scope.workspaceId, scope.projectId]))) fail(404, 'Contact not found');
  const flag = await spamFlag(db, scope, r);
  const ins = await db.run('INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at, source_url, contact_id, spam_status, spam_reason, show_in_widget) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.source, r.external_id, r.author, r.rating, r.body, r.reviewed_at, r.source_url, r.contact_id ?? null, flag.spam_status, flag.spam_reason, flag.spam_status === 'spam' ? 0 : 1]);
  // GHL-338: a review from this contact closes the other channels of any multi-channel ask still open for them.
  if (r.contact_id) await db.run("UPDATE crm_review_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE workspace_id=? AND project_id=? AND contact_id=? AND kind='review' AND group_key<>'' AND status IN ('planned','drafted')", [scope.workspaceId, scope.projectId, r.contact_id]);
  if (r.contact_id) await syncContactJobs(db, scope, r.contact_id); // journey: review_received
  // GHL-354: a new review (not spam) starts workflows that listen for it. A workflow enrolls a contact, so it needs the review's customer.
  if (r.contact_id && flag.spam_status !== 'spam') await emitEvent(db, scope, 'new_review_received', r.contact_id, { review_id: Number(ins.insertId), source: r.source, rating: String(r.rating) });
  // Lane 5: a negative review from a known customer opens a follow-up task (once; spam never does).
  if (r.contact_id && flag.spam_status !== 'spam') {
    const cfg = await settings(scope);
    if (isNegative(r.rating, cfg.negative_max_rating)) {
      const due = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const t = await createTask(db, scope, { contact_id: r.contact_id, title: `Respond to ${r.rating}-star review from ${r.author}`.slice(0, 160), due_date: due });
      await db.run('UPDATE crm_reviews SET task_id=? WHERE id=? AND workspace_id=? AND project_id=?', [t.id, ins.insertId, scope.workspaceId, scope.projectId]);
    }
  }
  return 'created';
}
export async function addReview(scope, input) {
  const r = reviewInput(input);
  return tx(async (db) => ({ result: await insertReview(db, scope, r) }));
}
export async function importReviews(scope, input) {
  const text = String(input.csv || '');
  if (!text.trim() || Buffer.byteLength(text) > 200000) fail(400, 'Paste up to 200 KB of CSV');
  const rows = text.split(/\r?\n/).filter((l) => l.trim());
  const head = rows.shift().split(',').map((h) => h.trim().toLowerCase());
  for (const need of ['author', 'rating']) if (!head.includes(need)) fail(400, 'CSV needs columns author and rating (optional: source, external_id, body, reviewed_at, source_url)');
  if (rows.length > 500) fail(400, 'Use up to 500 rows');
  const parse = (line) => { const out = []; let cur = ''; let qd = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (qd) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') qd = false; else cur += ch; } else if (ch === '"') qd = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; };
  const parsed = rows.map((l) => Object.fromEntries(parse(l).map((v, i) => [head[i], v.trim()])));
  const reviews = parsed.map((p) => reviewInput({ ...p, source: p.source || 'csv' }));
  return tx(async (db) => {
    const counts = { created: 0, duplicate: 0 };
    for (const r of reviews) counts[await insertReview(db, scope, r)]++;
    await activity(db, scope, 'reviews.imported', null, `${counts.created} created, ${counts.duplicate} duplicates`);
    return counts;
  });
}
export async function saveReply(scope, input) {
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM crm_reviews WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.review_id, 'Review'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Review not found');
    // Any edit clears an earlier approval; only owner/admin approve (checked by the caller).
    const approve = ['1', 'true', 'on'].includes(input.approve);
    const draft = input.reply_draft !== undefined ? str(input.reply_draft, { max: 4000, label: 'Reply' }) : r.reply_draft;
    if (approve && !draft) fail(400, 'Write a reply before approving it');
    if (approve && r.spam_status === 'spam') fail(409, 'This review is flagged as spam. Mark it as a real review first.'); // lane 5
    const changed = draft !== r.reply_draft;
    await db.run('UPDATE crm_reviews SET reply_draft=?, reply_approved_at=? WHERE id=?', [draft, approve && !changed ? new Date() : approve ? new Date() : null, r.id]);
    return { id: r.id, approved: approve };
  });
}
export async function setWidgetVisibility(scope, input) {
  const r = await q('UPDATE crm_reviews SET show_in_widget=? WHERE id=? AND workspace_id=? AND project_id=?', [['1', 'true', 'on'].includes(input.show) ? 1 : 0, idOf(input.review_id, 'Review'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Review not found');
  return { ok: true };
}
// ---------- lane 5: spam and negative-review handling ----------
export async function setSpam(scope, input) {
  const spam = ['1', 'true', 'on'].includes(input.spam);
  const r = await q("UPDATE crm_reviews SET spam_status=?, spam_reason=?, show_in_widget=IF(?, 0, show_in_widget) WHERE id=? AND workspace_id=? AND project_id=?", [spam ? 'spam' : 'clear', spam ? 'marked by hand' : '', spam ? 1 : 0, idOf(input.review_id, 'Review'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Review not found');
  return { ok: true, spam };
}
// A negative review is "handled" when someone has responded or decided; the note says what was done.
export async function handleReview(scope, input) {
  const done = !['0', 'false', 'off'].includes(String(input.handled ?? '1'));
  const note = str(input.note, { max: 500, label: 'Note' });
  const r = await q('UPDATE crm_reviews SET handled_at=?, handled_by=?, handled_note=? WHERE id=? AND workspace_id=? AND project_id=?', [done ? new Date() : null, done ? scope.userId ?? null : null, done ? note : '', idOf(input.review_id, 'Review'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Review not found');
  return { ok: true, handled: done };
}
export async function attention(scope) {
  const cfg = await settings(scope);
  const row = await one("SELECT SUM(spam_status<>'spam' AND rating<=? AND handled_at IS NULL) AS negative_open, SUM(spam_status='spam') AS spam FROM crm_reviews WHERE workspace_id=? AND project_id=?", [cfg.negative_max_rating, scope.workspaceId, scope.projectId]);
  return { negative_open: Number(row?.negative_open || 0), spam: Number(row?.spam || 0), negative_max_rating: cfg.negative_max_rating };
}
export async function listReviews(scope) {
  return q('SELECT * FROM crm_reviews WHERE workspace_id=? AND project_id=? ORDER BY reviewed_at DESC, id DESC LIMIT 500', [scope.workspaceId, scope.projectId]);
}
// Live fix 2026-10-12: the totals count every review this page lists, crm_reviews plus the Google reviews fetched on
// Local (the `reviews` table, read-only here, as in sourceStatus and unifiedReviews). Google ratings are rounded and
// clamped to 1-5 the way unifiedReviews shows them; an unrated Google row is listed but not counted.
export const GOOGLE_STARS = 'LEAST(5, GREATEST(1, ROUND(rating)))';
export async function overview(scope) {
  const own = await q("SELECT rating, COUNT(*) AS n FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam' GROUP BY rating", [scope.workspaceId, scope.projectId]);
  const google = await q(`SELECT ${GOOGLE_STARS} AS rating, COUNT(*) AS n FROM reviews WHERE project_id=? AND rating IS NOT NULL GROUP BY ${GOOGLE_STARS}`, [scope.projectId]).catch(() => []);
  const byRating = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of [...own, ...google]) { const k = Number(r.rating); if (k in byRating) byRating[k] += Number(r.n); }
  const total = Object.values(byRating).reduce((a, n) => a + n, 0);
  const avg = total ? Object.entries(byRating).reduce((a, [k, n]) => a + Number(k) * n, 0) / total : null;
  const ownMonths = await q("SELECT DATE_FORMAT(reviewed_at, '%Y-%m') AS month, COUNT(*) AS n, SUM(rating) AS s FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam' GROUP BY DATE_FORMAT(reviewed_at, '%Y-%m')", [scope.workspaceId, scope.projectId]);
  const googleMonths = await q(`SELECT DATE_FORMAT(review_time, '%Y-%m') AS month, COUNT(*) AS n, SUM(${GOOGLE_STARS}) AS s FROM reviews WHERE project_id=? AND rating IS NOT NULL AND review_time IS NOT NULL GROUP BY DATE_FORMAT(review_time, '%Y-%m')`, [scope.projectId]).catch(() => []);
  const months = new Map();
  for (const m of [...ownMonths, ...googleMonths]) { const t = months.get(m.month) || { n: 0, s: 0 }; t.n += Number(m.n); t.s += Number(m.s); months.set(m.month, t); }
  const byMonth = [...months.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 12).map(([month, t]) => ({ month, count: t.n, average: Math.round((t.s / t.n) * 100) / 100 }));
  const req = await q('SELECT status, COUNT(*) AS n FROM crm_review_requests WHERE workspace_id=? AND project_id=? GROUP BY status', [scope.workspaceId, scope.projectId]);
  return { total, average: avg == null ? null : Math.round(avg * 100) / 100, byRating, byMonth, requests: Object.fromEntries(req.map((r) => [r.status, Number(r.n)])), attention: await attention(scope) };
}
// Public widget: shown reviews at or above the minimum rating, never spam. Only author first name + initial is shown.
// Lane 5: layout (list, grid, carousel, badge), source filter and a cap, set by the owner in Settings; the embed URL may
// narrow them (?layout=&source=&max=&min=) but never widen them. The summary is a plain average and count, no AI.
export async function widget(token, query = {}) {
  if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
  const s = await one('SELECT * FROM crm_review_settings WHERE widget_token=?', [token]);
  if (!s) return null;
  const o = widgetOptions(s, query);
  const where = `project_id=? AND workspace_id=? AND show_in_widget=1 AND spam_status<>'spam' AND rating>=?${o.sources.length ? ` AND source IN (${o.sources.map(() => '?').join(',')})` : ''}`;
  const args = [s.project_id, s.workspace_id, o.min, ...o.sources];
  const rows = o.sourcesNarrowedToNothing ? [] : await q(`SELECT author, rating, body, reviewed_at, source FROM crm_reviews WHERE ${where} ORDER BY reviewed_at DESC, id DESC LIMIT ${o.max}`, args);
  const agg = o.sourcesNarrowedToNothing ? null : await one(`SELECT COUNT(*) AS n, AVG(rating) AS a FROM crm_reviews WHERE ${where}`, args);
  const short = (n) => { const p = String(n).trim().split(/\s+/); return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]; };
  return { reviews: rows.map((r) => ({ author: short(r.author), rating: r.rating, body: r.body, date: (r.reviewed_at instanceof Date ? r.reviewed_at.toISOString() : String(r.reviewed_at)).slice(0, 10), source: r.source })), min_rating: o.min, layout: o.layout, sources: o.sources, summary: { count: Number(agg?.n || 0), average: agg?.a == null ? null : Math.round(Number(agg.a) * 100) / 100 },
    ...(o.layout === 'summary' ? { ai_summary: (await one('SELECT body FROM crm_review_summaries WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [s.workspace_id, s.project_id]))?.body || '' } : {}) };
}
// ---------- multi-platform monitoring (r11-crm, BQ-12) ----------
// One list of reviews from every source on /crm/reputation, filterable by source:
//   google    the profile's reviews already fetched on Local > Review Management (DataForSEO queue; table `reviews`),
//             shown read-only here (reply on that page). Nothing is fetched from this page.
//   facebook  the connected Facebook Page (the existing Meta connector, the same Page token Social uses). "Sync
//             Facebook" is an explicit owner/admin action: one free Graph read of /{page}/ratings, stored as
//             crm_reviews rows (source facebook). Not connected -> a clear state and the CSV import.
//   yelp      RankHub has no Yelp connector and does not scrape Yelp: the state says so and points at the CSV import
//             (source=yelp). No credential workaround.
//   manual / csv / other  rows typed or imported here.
export const MONITOR_SOURCES = ['google', 'facebook', 'yelp', 'manual', 'csv', 'other'];
const GRAPH = 'https://graph.facebook.com/v21.0';
export function facebookConnection(override) {
  const c = override === undefined ? connectionFor('meta') : override;
  return c?.token && c?.pageId ? c : null;
}
export async function sourceStatus(scope, { meta } = {}) {
  const counts = Object.fromEntries((await q('SELECT source, COUNT(*) AS n, MAX(created_at) AS last FROM crm_reviews WHERE workspace_id=? AND project_id=? GROUP BY source', [scope.workspaceId, scope.projectId])).map((r) => [r.source, { n: Number(r.n), last: r.last }]));
  const google = await one('SELECT COUNT(*) AS n, MAX(fetched_at) AS last FROM reviews WHERE project_id=?', [scope.projectId]).catch(() => null);
  const fb = facebookConnection(meta);
  const n = (k) => counts[k]?.n || 0;
  return [
    { key: 'google', label: 'Google', connected: true, count: Number(google?.n || 0) + n('google'), last: google?.last || null, how: 'Fetched on Local > Review Management (DataForSEO). Reply there.', link: `/local/reviews?project=${scope.projectId}` },
    { key: 'facebook', label: 'Facebook', connected: !!fb, count: n('facebook'), last: counts.facebook?.last || null,
      how: fb ? 'Connected through the Facebook Page connector. Press Sync Facebook to read the Page\'s recommendations (free; nothing is posted).' : 'Not connected: no Facebook Page token for this workspace. Connect the Page on Social (Meta), or import Facebook reviews with the CSV below (source=facebook).' },
    { key: 'yelp', label: 'Yelp', connected: false, count: n('yelp'), last: counts.yelp?.last || null,
      how: 'Not connected: RankHub has no Yelp connector and does not scrape Yelp. Import Yelp reviews with the CSV below (source=yelp).' },
  ];
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 40);
// Facebook Page recommendations -> crm_reviews (source facebook). A recommendation has no stars: positive = 5,
// negative = 1 (an old star rating, when Meta returns one, wins). Identical rows are skipped; a row whose text changed
// on Facebook is counted as changed and left as first recorded (never overwritten).
export function mapFacebookRating(r, pageId) {
  const stars = Number.isInteger(Number(r.rating)) && Number(r.rating) >= 1 && Number(r.rating) <= 5 ? Number(r.rating) : r.recommendation_type === 'negative' ? 1 : 5;
  const when = String(r.created_time || '').slice(0, 10);
  const author = String(r.reviewer?.name || 'Facebook user').slice(0, 160);
  const body = String(r.review_text || '').slice(0, 5000);
  return { source: 'facebook', external_id: String(r.open_graph_story?.id || `fb-${sha(`${r.created_time}|${author}|${body}`)}`).slice(0, 120), author, rating: stars, body,
    reviewed_at: /^\d{4}-\d{2}-\d{2}$/.test(when) ? when : new Date().toISOString().slice(0, 10), source_url: pageId ? `https://www.facebook.com/${encodeURIComponent(pageId)}/reviews` : '' };
}
export async function syncFacebook(scope, { http = fetch, connection, limit = 200 } = {}) {
  const fb = facebookConnection(connection);
  if (!fb) fail(409, 'Facebook is not connected for this workspace. Connect the Facebook Page on Social, or import Facebook reviews with the CSV import (source=facebook).');
  const rows = []; let next = `${GRAPH}/${encodeURIComponent(fb.pageId)}/ratings?${new URLSearchParams({ fields: 'created_time,recommendation_type,rating,review_text,reviewer,open_graph_story', limit: '100' })}`;
  for (let page = 0; next && page < 5 && rows.length < limit; page++) {
    const res = await http(next, { headers: { Accept: 'application/json', Authorization: `Bearer ${fb.token}` }, signal: AbortSignal.timeout(15000) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error) fail(502, `Facebook answered ${res.status}: ${String(json.error?.message || 'no data').slice(0, 200)}`);
    rows.push(...(json.data || []));
    next = json.paging?.next && String(json.paging.next).startsWith(GRAPH) ? json.paging.next : null;
  }
  const mapped = rows.slice(0, limit).map((r) => mapFacebookRating(r, fb.pageId));
  return tx(async (db) => {
    const counts = { fetched: mapped.length, created: 0, duplicate: 0, changed: 0 };
    for (const r of mapped) {
      const prior = await db.get('SELECT author, rating, body FROM crm_reviews WHERE project_id=? AND source=? AND external_id=?', [scope.projectId, r.source, r.external_id]);
      if (prior) { counts[prior.author === r.author && prior.rating === r.rating && prior.body === r.body ? 'duplicate' : 'changed']++; continue; }
      const flag = await spamFlag(db, scope, r);
      await db.run('INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at, source_url, spam_status, spam_reason, show_in_widget) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.source, r.external_id, r.author, r.rating, r.body, r.reviewed_at, r.source_url, flag.spam_status, flag.spam_reason, flag.spam_status === 'spam' ? 0 : 1]);
      counts.created++;
    }
    await activity(db, scope, 'reviews.facebook_synced', null, `${counts.created} new, ${counts.duplicate} unchanged, ${counts.changed} changed on Facebook`);
    return counts;
  });
}
// The unified list: crm_reviews plus the Google reviews fetched on Local (read-only rows: external = true, no id).
export async function unifiedReviews(scope, { source = '', rating = 0, filter = '' } = {}) {
  const which = MONITOR_SOURCES.includes(source) ? source : '';
  const cfg = await settings(scope);
  const star = Number(rating) >= 1 && Number(rating) <= 5 ? Number(rating) : 0;
  const keep = (r) => (!which || r.source === which) && (!star || r.rating === star)
    && (filter === 'spam' ? r.spam_status === 'spam' : r.spam_status !== 'spam')
    && (filter === 'negative' ? isNegative(r.rating, cfg.negative_max_rating) : filter === 'needs_response' ? isNegative(r.rating, cfg.negative_max_rating) && !r.handled_at : filter === 'no_reply' ? !r.reply_draft : true);
  const own = (await listReviews(scope)).filter(keep).map((r) => ({ ...r, external: false }));
  let google = [];
  if ((!which || which === 'google') && !['spam', 'negative', 'needs_response', 'no_reply'].includes(filter)) {
    google = (await q('SELECT id, review_id, author, rating, text, review_time, owner_answer, replied FROM reviews WHERE project_id=? ORDER BY review_time DESC, id DESC LIMIT 200', [scope.projectId]).catch(() => []))
      .map((g) => ({ id: null, external: true, source: 'google', external_id: g.review_id, author: g.author || 'Google user', rating: g.rating == null ? null : Math.max(1, Math.min(5, Math.round(Number(g.rating)))), body: g.text || '', reviewed_at: g.review_time, replied: !!(g.owner_answer || g.replied), reply_link: `/local/reviews?project=${scope.projectId}` }))
      .filter((g) => !star || g.rating === star);
  }
  const at = (r) => new Date(r.reviewed_at || 0).getTime() || 0;
  return [...own, ...google].sort((a, b) => at(b) - at(a));
}
// ---------- GHL-355 (W7.3): Overview date range and sentiment split (behind CRM_REPUTATION_OVERVIEW) ----------
// Counts the same rows as overview(), limited to the dates given (YYYY-MM-DD; anything else is ignored). Sentiment:
// 4-5 positive, 3 neutral, 1-2 negative. The latest panels are not filtered by the range: they show what came in last.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const span = (col, f, t) => ({ sql: ` AND (?='' OR DATE(${col})>=?) AND (?='' OR DATE(${col})<=?)`, args: [f, f, t, t] });
export async function overviewRange(scope, { from = '', to = '' } = {}) {
  const f = DAY.test(String(from)) ? String(from) : ''; const t = DAY.test(String(to)) ? String(to) : '';
  const own = span('reviewed_at', f, t); const goog = span('review_time', f, t);
  const ownRows = await q(`SELECT rating, COUNT(*) AS n FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam'${own.sql} GROUP BY rating`, [scope.workspaceId, scope.projectId, ...own.args]);
  const googRows = await q(`SELECT ${GOOGLE_STARS} AS rating, COUNT(*) AS n FROM reviews WHERE project_id=? AND rating IS NOT NULL${goog.sql} GROUP BY ${GOOGLE_STARS}`, [scope.projectId, ...goog.args]).catch(() => []);
  const byRating = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of [...ownRows, ...googRows]) { const k = Number(r.rating); if (k in byRating) byRating[k] += Number(r.n); }
  const total = Object.values(byRating).reduce((a, n) => a + n, 0);
  const sum = Object.entries(byRating).reduce((a, [k, n]) => a + Number(k) * n, 0);
  const sentiment = { positive: byRating[4] + byRating[5], neutral: byRating[3], negative: byRating[1] + byRating[2] };
  const latest = (await unifiedReviews(scope)).slice(0, 5).map((r) => ({ author: r.author || '', rating: r.rating, body: r.body || '', source: r.source, reviewed_at: r.reviewed_at }));
  const latestRequests = (await listRequests(scope)).slice(0, 5).map((r) => ({ contact_name: r.contact_name, kind: r.kind, channel: r.channel, status: r.status, due_at: r.due_at }));
  return { from: f, to: t, total, average: total ? Math.round((sum / total) * 100) / 100 : null, sentiment, latestReviews: latest, latestRequests };
}

// ---------- GHL-342 (W7.3): guided review setup (behind CRM_REVIEW_WIZARD) ----------
// Five steps. Each one is ticked only from this project's own rows; nothing is stored and nothing is sent.
export async function wizardSteps(scope) {
  const W = scope.workspaceId; const P = scope.projectId;
  const cfg = await settings(scope);
  const googleN = Number((await one('SELECT COUNT(*) AS n FROM reviews WHERE project_id=?', [P]).catch(() => null))?.n || 0);
  const fb = facebookConnection();
  const ownSources = (await q("SELECT DISTINCT source FROM crm_reviews WHERE workspace_id=? AND project_id=? AND source IN ('google','facebook','yelp')", [W, P])).map((r) => r.source);
  const platforms = new Set(ownSources); if (googleN > 0) platforms.add('google'); if (fb) platforms.add('facebook');
  const has = async (sql, args) => !!(await one(sql, args));
  const base = `/crm/reputation?project=${P}`;
  const steps = [
    { key: 'page', label: 'Connect a review page', why: 'Google reviews come from Local > Review Management; Facebook from the Page connection.', href: `/settings/connectors?project=${P}`, done: googleN > 0 || !!fb },
    { key: 'link', label: 'Set your review link', why: 'Customers are sent to this link in every request.', href: `${base}&tab=settings`, done: !!cfg.review_url },
    { key: 'request', label: 'Send the first review request', why: 'Plan one for a finished customer. It is drafted, never sent by this page.', href: `${base}&tab=requests`, done: await has('SELECT 1 AS x FROM crm_review_requests WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P]) },
    { key: 'widget', label: 'Show a review on your website', why: 'Mark a review as shown in the widget so the embed has something to display.', href: `${base}&tab=widgets`, done: await has('SELECT 1 AS x FROM crm_reviews WHERE workspace_id=? AND project_id=? AND show_in_widget=1 LIMIT 1', [W, P]) },
    { key: 'platforms', label: 'Add a second review platform', why: 'Reviews from Google, Facebook or Yelp in one list.', href: `${base}&tab=reviews`, done: platforms.size >= 2 },
  ];
  return { steps, done: steps.filter((s) => s.done).length, total: steps.length };
}

// ---------- Batch S (W7.3/W7.4) ----------

// GHL-355 remainder: the monthly invite goal, this month's requests against it, and the invites-per-week trend.
export async function inviteProgress(scope) {
  const cfg = await settings(scope);
  const month = await one("SELECT COUNT(*) AS n FROM crm_review_requests WHERE workspace_id=? AND project_id=? AND kind='review' AND status<>'cancelled' AND created_at >= DATE_FORMAT(NOW(), '%Y-%m-01')", [scope.workspaceId, scope.projectId]);
  const weeks = await q("SELECT DATE_FORMAT(DATE_SUB(created_at, INTERVAL WEEKDAY(created_at) DAY), '%Y-%m-%d') AS week, COUNT(*) AS n FROM crm_review_requests WHERE workspace_id=? AND project_id=? AND kind='review' AND status<>'cancelled' AND created_at >= DATE_SUB(NOW(), INTERVAL 8 WEEK) GROUP BY week ORDER BY week", [scope.workspaceId, scope.projectId]);
  const sent = Number(month?.n || 0); const goal = Number(cfg.invite_goal_monthly || 0);
  return { goal, sent_this_month: sent, pct: goal > 0 ? Math.min(100, Math.round((sent / goal) * 100)) : null, weekly: weeks.map((w) => ({ week: String(w.week).slice(0, 10), n: Number(w.n) })) };
}

// GHL-342 remainder: "send a test request to me" — plans a real request for the signed-in user's own contact
// (matched by their account email; created if missing) through the same planRequests path and gate as any ask.
export async function planTestRequest(scope, user) {
  const email = String(user?.email || '').trim().toLowerCase();
  if (!email) fail(400, 'Your account has no email to send the test to');
  let contact = await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND LOWER(email)=? AND merged_into_id IS NULL', [scope.workspaceId, scope.projectId, email]);
  if (!contact) {
    const ins = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, String(user?.name || 'Test request').slice(0, 160), email]);
    contact = { id: ins.insertId };
  }
  // A test must not be swallowed by the "already open" rule for the user's real ask: cancel their open test first.
  await q("UPDATE crm_review_requests SET status='cancelled' WHERE workspace_id=? AND project_id=? AND contact_id=? AND source='wizard-test' AND status IN ('planned','drafted')", [scope.workspaceId, scope.projectId, contact.id]);
  return planRequests(scope, { contact_ids: [contact.id], source: 'wizard-test', delay_hours: 0 });
}

// GHL-344: one tracked QR per review link, through the CRM QR module (a trigger link counts the scans). Brand
// colour/logo are render options the Reputation page passes to the QR renderer; the code itself is the counted link.
export async function reviewQrCodes(scope) {
  const cfg = await settings(scope);
  const codes = await q(`SELECT c.id, c.name, c.target_url, COALESCE(l.clicks, 0) AS scans FROM crm_qr_codes c LEFT JOIN crm_trigger_links l ON l.id = c.link_id WHERE c.workspace_id=? AND c.project_id=? AND c.kind='review' ORDER BY c.id`, [scope.workspaceId, scope.projectId]);
  return { links: cfg.links, codes: codes.map((c) => ({ ...c, scans: Number(c.scans) })) };
}
export async function createReviewQr(scope, input) {
  const cfg = await settings(scope);
  const link = cfg.links.find((l) => l.key === String(input.link_key || '')) || (cfg.review_url ? { key: '', url: cfg.review_url, label: 'Review link' } : null);
  if (!link) fail(400, 'Add a review link first');
  const { saveLink } = await import('./sites.js');
  const l = await saveLink(scope, { name: `Review QR: ${link.label || link.key || 'main'}`, target_url: link.url });
  const name = `Review: ${link.label || link.key || 'main'}`.slice(0, 120);
  const r = await q("INSERT INTO crm_qr_codes (workspace_id, project_id, name, target_url, link_id, kind) VALUES (?,?,?,?,?,'review')", [scope.workspaceId, scope.projectId, name, l.url, l.id]);
  return { id: Number(r.insertId), target_url: l.url, scans: 0, color: String(input.color || '').slice(0, 16) || null, logo: String(input.logo || '').slice(0, 300) || null };
}

// GHL-345: several review widgets per project. The settings widget stays the default; these carry their own token,
// layout, mode, colours, header and filters, and render through the same widget() rules.
export async function listReviewWidgets(scope) {
  if (!config.crm?.reviewWidgets) return [];
  return q('SELECT id, name, token, layout, mode, colors, header_text, filters, created_at FROM crm_review_widgets WHERE workspace_id=? AND project_id=? ORDER BY id', [scope.workspaceId, scope.projectId]);
}
export async function saveReviewWidget(scope, input) {
  if (!config.crm?.reviewWidgets) fail(404, 'Multiple review widgets are not turned on for this install.');
  const w = cleanWidgetSettings({ widget_layout: input.layout ?? 'list', widget_sources: input.sources ?? '', widget_max: input.max ?? 10 });
  const name = str(input.name, { max: 120, min: 1, label: 'Widget name' });
  const mode = ['light', 'dark'].includes(input.mode) ? input.mode : 'light';
  const colors = input.colors && typeof input.colors === 'object' ? JSON.stringify(input.colors).slice(0, 1000) : null;
  const header = str(input.header_text || '', { max: 200, label: 'Header text' });
  const filters = JSON.stringify({ sources: w.widget_sources, max: w.widget_max, min_rating: intIn(input.min_rating ?? 4, 1, 5, 'Minimum rating') });
  if (input.id) {
    const r = await q('UPDATE crm_review_widgets SET name=?, layout=?, mode=?, colors=?, header_text=?, filters=? WHERE id=? AND workspace_id=? AND project_id=?', [name, w.widget_layout, mode, colors, header, filters, idOf(input.id, 'Widget'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Widget not found');
    return { id: Number(input.id) };
  }
  const token = crypto.randomBytes(16).toString('hex');
  const r = await q('INSERT INTO crm_review_widgets (workspace_id, project_id, name, token, layout, mode, colors, header_text, filters) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, token, w.widget_layout, mode, colors, header, filters]);
  return { id: Number(r.insertId), token };
}
export async function widgetByToken(token) {
  if (!config.crm?.reviewWidgets) return null;
  if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
  const w = await one('SELECT * FROM crm_review_widgets WHERE token=?', [token]);
  if (!w) return null;
  const f = (() => { try { return JSON.parse(w.filters || '{}'); } catch { return {}; } })();
  // Same rules as the settings widget() (spam never shows, min rating, source filter, cap), read from this row.
  const o = { min: Number(f.min_rating || 4), sources: String(f.sources || '').split(',').filter(Boolean), max: Number(f.max || 10) };
  const where = `project_id=? AND workspace_id=? AND show_in_widget=1 AND spam_status<>'spam' AND rating>=?${o.sources.length ? ` AND source IN (${o.sources.map(() => '?').join(',')})` : ''}`;
  const args = [w.project_id, w.workspace_id, o.min, ...o.sources];
  const rows = await q(`SELECT author, rating, body, reviewed_at, source FROM crm_reviews WHERE ${where} ORDER BY reviewed_at DESC, id DESC LIMIT ${Math.min(50, Math.max(1, o.max))}`, args);
  const agg = await one(`SELECT COUNT(*) AS n, AVG(rating) AS a FROM crm_reviews WHERE ${where}`, args);
  const short = (n) => { const p = String(n).trim().split(/\s+/); return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]; };
  return { reviews: rows.map((r) => ({ author: short(r.author), rating: r.rating, body: r.body, date: (r.reviewed_at instanceof Date ? r.reviewed_at.toISOString() : String(r.reviewed_at)).slice(0, 10), source: r.source })), layout: w.layout, mode: w.mode, header_text: w.header_text, colors: (() => { try { return JSON.parse(w.colors || 'null'); } catch { return null; } })(), summary: { count: Number(agg?.n || 0), average: agg?.a == null ? null : Math.round(Number(agg.a) * 100) / 100 } };
}

// D-A5-061: report a Google review and track the dispute. Google takes reports only through its own form (there is
// no GBP API access), so filing records the dispute here with its report link; the status is tracked by hand.
export const DISPUTE_STATUSES = ['filed', 'in_review', 'removed', 'kept', 'closed'];
export async function fileDispute(scope, input) {
  if (!config.crm?.reviewDisputes) fail(404, 'Review disputes are not turned on for this install.');
  const ref = str(input.review_ref, { max: 191, min: 1, label: 'Review' });
  const reason = str(input.reason, { max: 300, min: 1, label: 'Reason' });
  const r = await q('INSERT INTO crm_review_disputes (workspace_id, project_id, review_ref, source, reason) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, ref, SOURCES.includes(input.source) ? input.source : 'google', reason]);
  return { id: Number(r.insertId), status: 'filed', report_url: 'https://support.google.com/business/answer/4596773' };
}
export async function listDisputes(scope) {
  if (!config.crm?.reviewDisputes) return [];
  return q('SELECT * FROM crm_review_disputes WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 200', [scope.workspaceId, scope.projectId]);
}
export async function setDisputeStatus(scope, input) {
  if (!config.crm?.reviewDisputes) fail(404, 'Review disputes are not turned on for this install.');
  if (!DISPUTE_STATUSES.includes(input.status)) fail(400, `Status must be one of ${DISPUTE_STATUSES.join(', ')}`);
  const r = await q('UPDATE crm_review_disputes SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [input.status, idOf(input.dispute_id, 'Dispute'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Dispute not found');
  return { ok: true, status: input.status };
}

// D-A5-062 (Facebook half): post an owner-approved reply to a Facebook recommendation as a comment on it, with the
// Page token. This is a publish-class action: the caller (the tool route) requires owner/admin + an explicit
// confirm. Google replies stay copy-only (no GBP API), exactly as before.
export async function postFacebookReply(scope, input, { http = fetch } = {}) {
  const r = await one('SELECT * FROM crm_reviews WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.review_id, 'Review'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Review not found');
  if (r.source !== 'facebook') fail(400, 'Only Facebook recommendations can be replied to from here; other sources stay copy-only.');
  if (!r.reply_draft || !r.reply_approved_at) fail(409, 'Approve the reply first');
  if (r.reply_posted_at) fail(409, 'This reply was already posted');
  const fb = facebookConnection();
  if (!fb) fail(409, 'Facebook is not connected for this workspace.');
  const res = await http(`${GRAPH}/${encodeURIComponent(r.external_id)}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fb.token}` }, body: JSON.stringify({ message: r.reply_draft }) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) fail(502, `Facebook answered ${res.status}: ${String(json.error?.message || 'no data').slice(0, 200)}`);
  await q('UPDATE crm_reviews SET reply_posted_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [r.id, scope.workspaceId, scope.projectId]);
  return { id: r.id, posted: true, comment_id: String(json.id || '') };
}

// GHL-354 remainder: the Local reviews job has stored a NEW Google review (the caller passes only genuinely new
// rows). Match its author to a contact in the same project by exact name and emit new_review_received for them;
// no name match -> no event (a workflow needs a contact), exactly as the row specifies.
export async function noteGoogleReview(scope, review) {
  const author = String(review?.author || '').trim();
  if (!author) return { matched: false };
  const contact = await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND LOWER(name)=LOWER(?) LIMIT 1', [scope.workspaceId, scope.projectId, author]);
  if (!contact) return { matched: false };
  return tx(async (db) => {
    await emitEvent(db, scope, 'new_review_received', contact.id, { review_id: String(review.review_id || ''), source: 'google', rating: String(review.rating ?? '') });
    return { matched: true, contact_id: contact.id };
  });
}

export { reader };
