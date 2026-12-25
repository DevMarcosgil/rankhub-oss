import { workspaceHold } from '../../launch/workspace-delivery.js';
// Texts, MMS and WhatsApp on the existing inbox (lane 16). Inbound arrives from the signed webhook (webhooks.js); outbound goes
// through the SAME send gate as every other message: it is a draft until
//   CRM_TWILIO_ENABLED=1 (operator) AND CRM_SEND_ENABLED=1 AND the project has a Twilio connection AND the workspace's
//   "SMS live" (or "WhatsApp live") switch is ON AND the contact's consent/DND allows it AND quiet hours and the daily cap allow it.
// Any failed check leaves the draft in place with a plain reason (status "blocked"), exactly like an email draft while outbound
// email is off. Nothing here runs against a carrier today: no Twilio credentials exist (rows are built-needs-key).
import { q, one } from '../../db.js';
import { config } from '../../config.js';
import { enqueue, registerJob } from '../../jobs.js';
import { tx, activity, createContact } from '../store.js';
import { emitEvent } from '../events.js';
import { getToggles, zoneFor } from '../account-w16.js'; // W1.6 D-A1-102
import { smsSettings, composeSms, isFirstText } from '../sender-w24.js';
import { eligibility, emitDndChange, touch, notifyReceived, normalizeAddress } from '../messaging.js';
import { quietUntil, localDayStart, validZone, DEFAULTS } from '../comm-rules.js';
import { providerFor, hasCredentials } from './provider.js';
import * as W25 from './w25.js'; // W2.5 D-A1-103: first-text check
import { switches, activeNumbers, webhookUrl } from './store.js';
import * as R from './rules.js';
import * as WA from '../whatsapp.js'; // 2026-10-31: WhatsApp through Meta's Cloud API when the project connected one
import { workflowMediaError } from '../custom-webhook.js'; // W4.3 D-A3-062: the attachment check for a workflow text
import { readableSmsError } from './sms-errors.js'; // W9.1 D-A2-056: plain-language carrier errors (CRM_SMS_ERROR_TEXT)
import * as SQ from './sms-quality.js'; // lane C D-A2-011 / D-A2-053 (CRM_SMS_QUALITY, CRM_SMS_RAMP)
import * as FN from './from-number.js'; // lane C D-A2-015 (CRM_SMS_FROM_NUMBER)

export const TEXT_SEND_JOB = 'crm_phone_text_send';
const toMysql = (d) => new Date(d).toISOString().slice(0, 23).replace('T', ' ');
const MAX_MEDIA = 10;

// ---------- contact lookup ----------
// By phone (the last 10 digits must agree) among live contacts of the project. Never a merged-away or deleted one.
export async function contactByPhone(db, scope, e164) {
  const tail = R.digitsTail(e164, 10);
  if (tail.length < 7) return null;
  const rows = await db.all("SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND phone LIKE ? ORDER BY id LIMIT 50", [scope.workspaceId, scope.projectId, `%${tail.slice(-4)}`]);
  return rows.find((c) => R.digitsTail(c.phone, 10) === tail) || null;
}
export async function findOrCreateByPhone(db, scope, e164, { source = 'inbound_text', name = '' } = {}) {
  const c = await contactByPhone(db, scope, e164);
  if (c) return { contact: c, created: false };
  const created = await createContact(db, scope, { name: String(name || R.pretty(e164)).slice(0, 160), phone: e164, source });
  return { contact: created, created: true };
}
export async function conversationFor(db, scope, contactId, channel) {
  const have = await db.get('SELECT * FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=? AND workspace_id=?', [scope.projectId, contactId, channel, scope.workspaceId]);
  if (have) return have;
  const r = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, contactId, channel]);
  return db.get('SELECT * FROM crm_conversations WHERE id=? AND workspace_id=?', [r.insertId, scope.workspaceId]);
}

// The contact started this thread (they texted or called us), so a reply needs no consent on file; an address that opted out
// (STOP, unsubscribed, DND) is still refused, and so is a destination that is not a valid number.
export async function replyEligibility(db, scope, contactId, channel, destination) {
  if (!destination) return 'No valid mobile number';
  const consent = await db.get('SELECT status, suppressed, address FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=?', [contactId, channel, scope.workspaceId]);
  if (consent && (Number(consent.suppressed) === 1 || consent.status === 'revoked')) return 'The contact opted out (do not disturb)';
  return null;
}

// ---------- consent keywords (STOP / START) ----------
export async function applyKeyword(db, scope, contact, channel, keyword, e164) {
  const was = await db.get('SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=? FOR UPDATE', [contact.id, channel, scope.workspaceId]);
  const stop = keyword === 'stop';
  await db.run(`INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE address=VALUES(address), status=VALUES(status), suppressed=VALUES(suppressed), source=VALUES(source), updated_at=CURRENT_TIMESTAMP(3)`,
  [contact.id, channel, scope.workspaceId, scope.projectId, e164, stop ? 'revoked' : 'granted', stop ? 1 : 0, stop ? 'Replied STOP' : 'Replied START']);
  await emitDndChange(db, scope, contact.id, channel, was?.suppressed, stop ? 1 : 0, 'inbound_keyword');
}

// ---------- inbound ----------
// params: the form fields Twilio posted (From, To, Body, MessageSid, NumMedia, MediaUrl0..9, ProfileName). Idempotent on MessageSid.
export async function receiveText(number, params) {
  const scope = { workspaceId: number.workspace_id, projectId: number.project_id, userId: null };
  const channel = R.isWhatsApp(params.From) || R.isWhatsApp(params.To) ? 'whatsapp' : 'sms';
  const from = R.toE164(params.From);
  const sid = String(params.MessageSid || params.SmsSid || '').slice(0, 64);
  if (!from || !/^(SM|MM)[0-9a-f]{32}$/i.test(sid)) return { status: 400, body: { error: 'bad_message' } };
  const body = String(params.Body ?? '').slice(0, 10000);
  const media = [];
  for (let i = 0; i < Math.min(MAX_MEDIA, Number(params.NumMedia) || 0); i++) { const u = String(params[`MediaUrl${i}`] || ''); if (/^https:\/\/[^\s"'<>]{1,500}$/.test(u)) media.push(u); }
  if (!body.trim() && !media.length) return { status: 200, body: { received: true, empty: true } };
  return tx(async (db) => {
    try { await db.run("INSERT INTO crm_phone_events (workspace_id, event_key, kind) VALUES (?,?,'message')", [scope.workspaceId, `msg:${sid}`]); }
    catch (e) { if (e.errno === 1062) return { status: 200, body: { received: true, duplicate: true } }; throw e; }
    const { contact } = await findOrCreateByPhone(db, scope, from, { name: params.ProfileName });
    const conv = await conversationFor(db, scope, contact.id, channel);
    const keyword = R.keywordOf(body);
    const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, provider_message_id, media_urls) VALUES (?,?,?,?,'inbound',?,?,'received',?,?)",
      [scope.workspaceId, scope.projectId, conv.id, channel, from, body, sid, media.length ? JSON.stringify(media) : null]);
    // Lane C D-A2-015: with CRM_SMS_FROM_NUMBER on, remember which of the project's numbers the customer texted, so the reply keeps that number.
    if (config.crm?.smsFromNumber && channel === 'sms' && number.id) await db.run('UPDATE crm_messages SET from_number_id=? WHERE id=? AND workspace_id=? AND project_id=?', [number.id, r.insertId, scope.workspaceId, scope.projectId]);
    await touch(db, conv, r.insertId, body || `[${media.length} attachment${media.length === 1 ? '' : 's'}]`);
    await activity(db, scope, 'message.received', r.insertId, `${channel} from the contact`);
    if (keyword === 'stop' || keyword === 'start') await applyKeyword(db, scope, contact, channel, keyword, from);
    await emitEvent(db, scope, 'customer_replied', contact.id, { channel, conversation_id: conv.id, body: String(body || '').slice(0, 500), has_attachment: media.length ? 1 : 0 });
    await notifyReceived(db, scope, conv, body || '[attachment]');
    return { status: 200, body: { received: true } };
  });
}

// Carrier delivery report for a message we sent. A hard failure because the person opted out at the carrier (21610) also turns
// their do-not-disturb on, so we stop trying.
export async function messageStatus(number, params) {
  const scope = { workspaceId: number.workspace_id, projectId: number.project_id, userId: null };
  const sid = String(params.MessageSid || params.SmsSid || '').slice(0, 64);
  const st = String(params.MessageStatus || params.SmsStatus || '').toLowerCase();
  if (!sid || !st) return { status: 400, body: { error: 'bad_status' } };
  return tx(async (db) => {
    try { await db.run("INSERT INTO crm_phone_events (workspace_id, event_key, kind) VALUES (?,?,'status')", [scope.workspaceId, `st:${sid}:${st}`]); }
    catch (e) { if (e.errno === 1062) return { status: 200, body: { ok: true, duplicate: true } }; throw e; }
    const m = await db.get("SELECT m.id, m.channel, m.destination, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.project_id=? AND m.provider_message_id=? AND m.direction='outbound' FOR UPDATE", [scope.workspaceId, scope.projectId, sid]);
    if (!m) return { status: 200, body: { ok: true, unknown: true } };
    if (st === 'delivered') await db.run("UPDATE crm_messages SET provider_response='delivered', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [m.id, scope.workspaceId]);
    else if (st === 'failed' || st === 'undelivered') {
      const code = String(params.ErrorCode || '').replace(/\D/g, '').slice(0, 8);
      // W9.1 D-A2-056: with CRM_SMS_ERROR_TEXT on, a known code gets its plain-language cause and fix; otherwise the text is as before.
      const readable = config.crm?.smsErrorText ? readableSmsError(st, code) : null;
      await db.run("UPDATE crm_messages SET status='failed', delivery_error=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [readable || `Carrier ${st}${code ? ` (error ${code})` : ''}`, m.id, scope.workspaceId]);
      if (code === '21610') await applyKeyword(db, scope, { id: m.contact_id }, m.channel, 'stop', m.destination);
      if (m.channel === 'sms' && m.contact_id != null) await emitEvent(db, scope, 'messaging_error_sms', m.contact_id, { error_code: code, error_message: `Carrier ${st}`, message_id: String(m.id), object_key: `smserr:${m.id}` }); // W4.1 GHL-449: the carrier's own report starts the trigger
    }
    return { status: 200, body: { ok: true } };
  });
}

// ---------- outbound ----------
async function quietSettings(db, workspaceId) {
  const s = await db.get('SELECT quiet_start, quiet_end, quiet_tz FROM crm_workspace_settings WHERE workspace_id=?', [workspaceId]);
  return { quiet_start: s?.quiet_start || DEFAULTS.quiet_start, quiet_end: s?.quiet_end || DEFAULTS.quiet_end, quiet_tz: s?.quiet_tz || DEFAULTS.quiet_tz };
}

// One send of a drafted text (channel sms or whatsapp). Never throws for a gate: it records why the draft stays a draft.
// opts.reply = the contact started this conversation (missed-call text-back): consent need not be on file, but a revoked or
// suppressed address is still refused.
export async function deliverText(scope, messageId, { now = new Date(), reply = false } = {}) {
  if (!reply) { const hold = await W25.firstTextCheck(scope, messageId); if (hold) return W25.holdMessage(scope, messageId, hold); } // W2.5: off until the workspace turns it on
  const plan = await tx(async (db) => {
    const m = await db.get(`SELECT m.*, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
      WHERE m.id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND m.channel IN ('sms','whatsapp') FOR UPDATE`, [messageId, scope.workspaceId, scope.projectId]);
    if (!m || !['draft', 'blocked'].includes(m.status)) return { skip: true, id: messageId, status: m?.status || 'missing', sent: false };
    const block = async (why) => {
      await db.run("UPDATE crm_messages SET status='blocked', blocked_reason=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [why.slice(0, 200), m.id, scope.workspaceId]);
      await activity(db, scope, 'message.blocked', m.id, why);
      return { id: m.id, status: 'blocked', reason: why, sent: false };
    };
    const paused = await workspaceHold(scope.workspaceId, 'crm_outbound_' + m.channel, db);
    if (paused) return block(paused);
    const why = reply ? await replyEligibility(db, scope, m.contact_id, m.channel, m.destination) : await eligibility(db, scope, m.contact_id, m.channel, m.destination, now);
    if (why) return block(why);
    const sw = await switches(scope.workspaceId);
    const numbers = await db.all("SELECT * FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND status='active'", [scope.workspaceId, scope.projectId]);
    // A WhatsApp draft goes through Meta when the project connected a WhatsApp Business account (Settings > WhatsApp); the
    // Twilio number path stays for projects that only have Twilio's WhatsApp sender. Same consent, quiet-hours and cap gates.
    const viaMeta = m.channel === 'whatsapp' ? await WA.getConnection(scope.workspaceId, scope.projectId) : null;
    const g = viaMeta ? WA.gate({ whatsappEnabled: !!config.crm?.whatsappEnabled, sendEnabled: !!config.crm?.sendEnabled, switches: sw, connected: true }) : R.gate(m.channel, { twilioEnabled: !!config.crm?.twilioEnabled, sendEnabled: !!config.crm?.sendEnabled, switches: sw, hasCreds: await hasCredentials(scope.workspaceId, scope.projectId), hasNumber: numbers.some((n) => String(n.capabilities).split(',').includes(m.channel === 'whatsapp' ? 'whatsapp' : 'sms')) });
    if (!g.on) return block(g.reason);
    const qs = await quietSettings(db, scope.workspaceId);
    const contact = await db.get('SELECT timezone, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [m.contact_id, scope.workspaceId]);
    const tz = zoneFor(contact?.timezone, await getToggles(scope.workspaceId, db), qs.quiet_tz, validZone); // W1.6 D-A1-102
    if (!reply && quietUntil(now, { quiet_start: qs.quiet_start, quiet_end: qs.quiet_end, tz })) return block(`Quiet hours (${qs.quiet_start}-${qs.quiet_end} ${tz}); try again after they end`);
    const sentToday = Number((await db.get("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND channel IN ('sms','whatsapp') AND direction='outbound' AND status IN ('sending','sent') AND sent_at>=?", [scope.workspaceId, toMysql(localDayStart(now, qs.quiet_tz))])).n);
    if (sentToday >= sw.sms_daily_cap) return block(`Daily text limit (${sw.sms_daily_cap}) reached`);
    // Lane C D-A2-011 / D-A2-053: the owner's texting quality pause and new-sender ramp. Off unless CRM_SMS_QUALITY / CRM_SMS_RAMP; fails open.
    if (m.channel === 'sms' && (config.crm?.smsQuality || config.crm?.smsRamp)) { const hold = await SQ.textHold(db, scope, now); if (hold) return block(hold); }
    if (viaMeta && !m.wa_template && !WA.withinWindow(await WA.lastInboundAt(db, scope, m.conversation_id), now)) return block("Outside WhatsApp's 24-hour reply window; send an approved template instead");
    const cap = m.channel === 'whatsapp' ? 'whatsapp' : 'sms';
    // Lane C D-A2-015: with CRM_SMS_FROM_NUMBER on, the picked number, the conversation's number or the sender's own number first.
    const from = viaMeta ? { e164: viaMeta.display_number || '' } : ((config.crm?.smsFromNumber ? await FN.pickFrom(db, scope, m, numbers, cap) : null) || R.pickLocalPresence(numbers, m.destination, null, cap));
    if (!from) return block('No active number can send this');
    await db.run("UPDATE crm_messages SET status='sending', blocked_reason='', sent_at=CURRENT_TIMESTAMP(3), updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [m.id, scope.workspaceId]);
    // Lane C D-A2-015 / D-A2-055: the number it goes out from, kept for the next text in the thread and the by-number report.
    if (!viaMeta && from.id && (config.crm?.smsFromNumber || config.crm?.smsAnalyticsV2)) await db.run('UPDATE crm_messages SET from_number_id=? WHERE id=? AND workspace_id=? AND project_id=?', [from.id, m.id, scope.workspaceId, scope.projectId]);
    let sendBody = m.body; // W2.4 D-A1-104: the opt-out line and sender name, when the workspace turned them on
    if (m.channel === 'sms') { const cs = await smsSettings(scope.workspaceId, db); if (Number(cs.enabled)) sendBody = composeSms(m.body, cs, { first: await isFirstText(db, scope.workspaceId, m.conversation_id, m.id) }); }
    let media = []; try { media = m.media_urls ? JSON.parse(m.media_urls) : []; } catch { media = []; }
    let payload = null; try { payload = viaMeta && m.wa_payload ? JSON.parse(m.wa_payload) : null; } catch { payload = null; } // W2.4: components, media, interactive
    return { send: { id: m.id, channel: m.channel, to: m.destination, body: sendBody, media, from: from.e164, number: from, contactId: m.contact_id, meta: viaMeta, template: viaMeta ? m.wa_template : null, payload, workflow: m.source_type === 'workflow' } };
  });
  if (!plan.send) return plan;
  const p = plan.send;
  let res; let error = '';
  // W4.3 D-A3-062: a workflow text's attachments are checked just before the send (the file answers, is a JPEG, PNG or GIF, and is at most 5 MB).
  if (p.workflow && p.media?.length) { const mErr = await workflowMediaError(p.media, { flagOn: !!config.crm?.workflowSmsMedia }); if (mErr) error = mErr; }
  if (!error) error = await workspaceHold(scope.workspaceId, 'crm_outbound_' + p.channel);
  if (!error) try {
    if (p.meta) res = await WA.sendFor(p.meta, { to: p.to, body: p.body, media: p.media, template: p.template, payload: p.payload }, { http: WA.httpFor() });
    else {
    const provider = await providerFor(scope.workspaceId, scope.projectId);
    if (!provider) throw new Error('Telephony is off');
    res = await provider.sendMessage({ from: p.from, to: p.to, body: p.body, mediaUrls: p.media, channel: p.channel, statusCallback: webhookUrl(p.number, 'status') });
    }
  } catch (e) { error = String(e.message || 'Send failed').slice(0, 255); }
  if (error) {
    await q("UPDATE crm_messages SET status='failed', delivery_error=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND status='sending'", [error, p.id, scope.workspaceId]);
    await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'message.failed',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, p.id, error]);
    return { id: p.id, status: 'failed', sent: false, reason: error };
  }
  await q("UPDATE crm_messages SET status='sent', provider_message_id=?, provider_response=?, segments=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND status='sending'", [res.sid, String(res.status || '').slice(0, 255), Number(res.segments) || 0, p.id, scope.workspaceId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'message.sent',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, p.id, `${p.channel} sent`]);
  return { id: p.id, status: 'sent', sent: true, provider_message_id: res.sid };
}

// A drafted text made by a workflow (or the missed-call text-back) tries the gate once the transaction has committed.
export async function enqueueTextSend(scope, messageId, { reply = false } = {}) {
  return enqueue(TEXT_SEND_JOB, { key: `text:${messageId}`, projectId: scope.projectId, messageId, reply }, { workspaceId: scope.workspaceId, dedupe: true });
}
registerJob(TEXT_SEND_JOB, async (job) => {
  const out = await deliverText({ workspaceId: job.workspace_id, projectId: Number(job.payload.projectId), userId: null }, Number(job.payload.messageId), { reply: !!job.payload.reply });
  return { done: true, result: { status: out.status, reason: out.reason || '' } };
});

// Draft a text in the contact's thread inside the caller's transaction, then try to send it after commit. Used by the
// missed-call text-back and the workflow steps. Returns the draft id.
export async function draftText(db, scope, contact, channel, body, { reply = false, media = [] } = {}) {
  const conv = await conversationFor(db, scope, contact.id, channel);
  const destination = normalizeAddress(channel, contact.phone);
  const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason, media_urls) VALUES (?,?,?,?,'outbound',?,'',?,'blocked','Waiting for the send gate',?)",
    [scope.workspaceId, scope.projectId, conv.id, channel, destination, String(body).slice(0, 10000), media.length ? JSON.stringify(media.slice(0, MAX_MEDIA)) : null]);
  await db.run("UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?", [r.insertId, `Draft: ${body}`.replace(/\s+/g, ' ').slice(0, 200), conv.id, scope.workspaceId]);
  db.after(() => enqueueTextSend(scope, r.insertId, { reply }));
  return r.insertId;
}
