import { workspaceHold } from '../../launch/workspace-delivery.js';
// Calls (lane 16): inbound routing (forward, ring a user, IVR, voicemail, Voice AI), call forwarding with a whisper message and
// optional recording + notice, voicemail, missed-call text-back, recording metadata, the call log, outbound calls (click-to-call,
// workflow Call, voicemail drop) and the browser softphone token. Each webhook handler returns TwiML as a string.
// Every handler runs only after webhooks.js verified the carrier's signature for this number's project.
import { q, one } from '../../db.js';
import { config } from '../../config.js';
import { tx, fail, str, idOf, activity } from '../store.js';
import { emitEvent } from '../events.js';
import { touch, notifyReceived, normalizeAddress } from '../messaging.js';
import { providerFor, hasCredentials } from './provider.js';
import { inboundRejects, recordRejected } from './spam.js';
import * as SAFE from './spam-safe.js'; // lane C D-A2-018: safe list and repeat-caller rule (CRM_SPAM_SAFE_LIST), fails open
import { switches, webhookUrl, activeNumbers, getNumber, DEFAULT_RECORDING_NOTICE, DEFAULT_TEXTBACK } from './store.js';
import { findOrCreateByPhone, contactByPhone, conversationFor, draftText } from './messages.js';
import { runHandler } from './voice-ai.js';
import { noteInboundCaller } from './w25.js'; // W2.5 D-A1-109
import { normalizeTree, nodeAt, choose, renderNode, PATH_RE } from './ivr.js';
import * as T from './twiml.js';
import * as R from './rules.js';
import * as W92 from './w92.js'; // W9.2 D-A2-068: allowed calling countries, checked before any outbound call
import * as CT from './call-tracking.js'; // Call tracking (CALL_TRACKING): channel + DNI attribution on the session, carrier price at the end
import * as CH from './call-hours-db.js'; // W9.1 D-A2-016: working hours for inbound calls (CRM_CALL_HOURS), fails open
import * as DC from './dialer-c.js'; // lane C GHL-769: an outcome saved while the call was still up (CRM_DIALER_OUTCOMES)

const enc = encodeURIComponent;
const scopeOf = (n) => ({ workspaceId: n.workspace_id, projectId: n.project_id, userId: null });
const dur = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export function urlsFor(number, extra = {}) {
  const ivr = webhookUrl(number, 'ivr');
  return {
    status: webhookUrl(number, 'status'), recording: webhookUrl(number, 'recording'), dialStatus: webhookUrl(number, 'dial'),
    voicemail: webhookUrl(number, 'voicemail'), whisper: webhookUrl(number, 'whisper'),
    digits: (path) => `${ivr}?p=${enc(path)}`, render: (path, retry = 0) => `${ivr}?p=${enc(path)}&go=1&r=${retry}`, ...extra,
  };
}

// ---------- sessions ----------
async function sessionBySid(db, number, sid) {
  return db.get('SELECT * FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [number.workspace_id, number.project_id, sid]);
}
function sidOf(params) { const s = String(params.CallSid || '').slice(0, 64); return /^CA[0-9a-f]{32}$/i.test(s) ? s : ''; }

// One message in the contact's "call" thread per call (updated in place when a voicemail arrives afterwards).
async function ensureCallMessage(db, scope, session, contact, { body, inbound }) {
  if (!contact) return null;
  const conv = await conversationFor(db, scope, contact.id, 'call');
  if (session.message_id) {
    await db.run('UPDATE crm_messages SET body=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [body, session.message_id, scope.workspaceId]);
    return session.message_id;
  }
  const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, provider_message_id) VALUES (?,?,?,'call',?,?,?,?,?)",
    [scope.workspaceId, scope.projectId, conv.id, inbound ? 'inbound' : 'note', session.peer, body, inbound ? 'received' : 'note', session.provider_call_sid]);
  await touch(db, conv, r.insertId, body);
  await db.run('UPDATE crm_call_sessions SET message_id=? WHERE id=? AND workspace_id=?', [r.insertId, session.id, scope.workspaceId]);
  if (inbound) await notifyReceived(db, scope, conv, body);
  return r.insertId;
}

// ---------- inbound voice ----------
function voicemailTwiml(number, urls) {
  return T.response(T.say(number.voicemail_greeting || 'Please leave a message after the tone.'), T.record({ action: urls.voicemail, callback: `${urls.recording}?vm=1` }));
}
function forwardTwiml(number, urls) {
  const parts = [];
  if (number.record_calls) parts.push(T.say(number.recording_notice || DEFAULT_RECORDING_NOTICE));
  parts.push(T.dial({ number: number.forward_to, callerId: number.e164, timeout: number.forward_ring_seconds, action: urls.dialStatus, record: !!number.record_calls, recordingCallback: urls.recording, whisperUrl: number.whisper ? urls.whisper : undefined }));
  return T.response(...parts);
}

export async function inboundVoice(number, params) {
  const scope = scopeOf(number);
  const sid = sidOf(params);
  if (!sid) return { status: 400, twiml: T.empty() };
  const sw = await switches(scope.workspaceId);
  if (!sw.voice_live) return { status: 200, twiml: T.response(T.say('This number is not taking calls right now.'), T.hangup()) };
  const from = R.toE164(params.From);
  // D-A6-110 (W10.5): a caller marked as spam is rejected and the rejection is recorded. The check fails open (spam.js): any error lets the call through.
  // Lane C D-A2-018 (CRM_SPAM_SAFE_LIST): a safe-listed caller is never rejected; the owner's repeat-caller rule rejects and marks. Fails open.
  const lc = await SAFE.inboundCheck(scope, from);
  if (!lc.safe && (lc.repeat || await inboundRejects(scope, from))) {
    if (lc.repeat) { try { await SAFE.autoMark(scope, from); } catch (e) { console.warn(`[crm-spam] could not mark repeat caller (${e && e.code ? e.code : 'error'})`); } }
    try { await recordRejected(scope, { numberId: number.id, sid, peer: from }); } catch (e) { console.warn(`[crm-spam] could not record rejected call (${e && e.code ? e.code : 'error'})`); }
    return { status: 200, twiml: T.response(T.reject()) };
  }
  const urls = urlsFor(number);
  const ctx = await tx(async (db) => {
    let session = await sessionBySid(db, number, sid);
    let contact = null;
    if (from) contact = (await findOrCreateByPhone(db, scope, from, { source: 'inbound_call' })).contact;
    if (!session) {
      const r = await db.run("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, contact_id, direction, provider_call_sid, status, peer, ivr_id) VALUES (?,?,?,?,'inbound',?,'ringing',?,?)",
        [scope.workspaceId, scope.projectId, number.id, contact?.id ?? null, sid, from, number.route === 'ivr' ? number.ivr_id : null]);
      session = await db.get('SELECT * FROM crm_call_sessions WHERE id=? AND workspace_id=?', [r.insertId, scope.workspaceId]);
    }
    return { session, contact };
  });
  const { session, contact } = ctx;
  // Call tracking (CALL_TRACKING): snapshot the number's channel and the matched DNI visit's attribution onto the
  // session. Fails open like the hooks around it: attribution never delays or breaks a live call.
  if (config.crm?.callTracking) { try { await CT.attributeCall(scope, session.id, number); } catch (e) { console.error(`[call-tracking] attribution failed open (${e && e.code ? e.code : 'error'})`); } }
  await noteInboundCaller(number, from); // W2.5 D-A1-109: caller name and risk flag, only when the workspace switched it on; never delays the call past 2.5 s
  // W9.1 D-A2-016: after the set hours, the forward and voicemail routes give the after-hours answer. closedRoute fails open (null).
  // Any error here, or a voicemail answer on a number with voicemail off (a dead end), leaves the call on its normal route below.
  if (number.route !== 'ivr' && number.route !== 'voice_ai') {
    try {
      const after = await CH.closedRoute(number, new Date());
      if (after && after.action === 'message' && after.message) return { status: 200, twiml: T.response(T.say(after.message), T.hangup()) };
      if (after && after.action === 'voicemail' && number.voicemail_enabled) {
        await q("UPDATE crm_call_sessions SET status='voicemail' WHERE id=? AND workspace_id=? AND project_id=?", [session.id, scope.workspaceId, scope.projectId]);
        return { status: 200, twiml: voicemailTwiml(number, urls) };
      }
    } catch (e) { console.error(`[crm-hours] after-hours answer failed open (${e && e.code ? e.code : 'error'})`); }
  }
  if (number.route === 'ivr' && number.ivr_id) {
    const menu = await one('SELECT tree FROM crm_ivr_menus WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [number.ivr_id, scope.workspaceId, scope.projectId]);
    if (menu) return { status: 200, twiml: await renderIvr(number, session, contact, JSON.parse(menu.tree), '', 0) };
  }
  if (number.route === 'voice_ai') {
    const t = await runHandler('inbound', { scope, number, session, contact, params, urls });
    if (t) { await q("UPDATE crm_call_sessions SET answered_at=COALESCE(answered_at, CURRENT_TIMESTAMP(3)), status='in-progress' WHERE id=? AND workspace_id=? AND project_id=?", [session.id, scope.workspaceId, scope.projectId]); return { status: 200, twiml: t }; }
  }
  if ((number.route === 'forward' || number.route === 'ring_user') && number.forward_to) return { status: 200, twiml: forwardTwiml(number, urls) };
  await q("UPDATE crm_call_sessions SET status='voicemail' WHERE id=? AND workspace_id=? AND project_id=?", [session.id, scope.workspaceId, scope.projectId]);
  return { status: 200, twiml: number.voicemail_enabled ? voicemailTwiml(number, urls) : T.response(T.say('No one is available. Goodbye.'), T.hangup()) };
}

async function renderIvr(number, session, contact, tree, path, retry) {
  const urls = urlsFor(number, number.whisper ? {} : { whisper: undefined }); // a whisper plays only when the number has one
  const { twiml, enterWorkflow } = renderNode(tree, path, { urls, callerId: number.e164, record: !!number.record_calls }, { retry });
  if (path) await q('UPDATE crm_call_sessions SET ivr_path=? WHERE id=? AND workspace_id=? AND project_id=?', [path.slice(0, 120), session.id, number.workspace_id, number.project_id]);
  if (enterWorkflow && contact) { // "Start IVR Trigger": workflows listening for start_ivr_trigger enroll the caller
    await tx(async (db) => { await emitEvent(db, scopeOf(number), 'start_ivr_trigger', contact.id, { ivr_id: session.ivr_id, path, number_id: number.id, call_session_id: session.id }); });
  }
  return twiml;
}

// A caller pressed a key (digits) or Twilio asked us to render a step again (go=1).
export async function ivrStep(number, params, query) {
  const scope = scopeOf(number);
  const sid = sidOf(params);
  const path = String(query.p || '');
  if (!sid || !PATH_RE.test(path)) return { status: 400, twiml: T.empty() };
  const session = await sessionBySid({ get: one }, number, sid);
  if (!session || !session.ivr_id) return { status: 404, twiml: T.empty() };
  const menu = await one('SELECT tree FROM crm_ivr_menus WHERE id=? AND workspace_id=? AND project_id=?', [session.ivr_id, scope.workspaceId, scope.projectId]);
  if (!menu) return { status: 404, twiml: T.response(T.say('Sorry, this menu is unavailable.'), T.hangup()) };
  const tree = JSON.parse(menu.tree);
  const contact = session.contact_id ? await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [session.contact_id, scope.workspaceId, scope.projectId]) : null;
  if (String(query.go) === '1') {
    const retry = Math.max(0, Math.min(5, Number(query.r) || 0));
    return { status: 200, twiml: await renderIvr(number, session, contact, tree, path, retry) };
  }
  const next = choose(tree, path, params.Digits);
  if (next === null) { // not an option: say so and ask again
    const node = nodeAt(tree, path);
    const retry = Math.max(0, Math.min(5, Number(query.r) || 0));
    if (!node || node.type !== 'menu' || retry >= node.retries) return { status: 200, twiml: T.response(T.say('Sorry, that is not a valid choice. Goodbye.'), T.hangup()) };
    return { status: 200, twiml: T.response(T.say('Sorry, that is not a valid choice.'), T.redirect(urlsFor(number).render(path, retry + 1))) };
  }
  return { status: 200, twiml: await renderIvr(number, session, contact, tree, next, 0) };
}

// <Dial action>: the forwarded leg ended. Answered -> hang up. Not answered -> voicemail (when on).
export async function dialStatus(number, params) {
  const scope = scopeOf(number);
  const sid = sidOf(params);
  const st = String(params.DialCallStatus || '').toLowerCase();
  if (!sid) return { status: 400, twiml: T.empty() };
  const sess = await sessionBySid({ get: one }, number, sid);
  if (sess?.direction === 'outbound') return { status: 200, twiml: T.response(T.hangup()) }; // the agent's leg ended; no voicemail
  if (st === 'completed' || st === 'answered') {
    await q("UPDATE crm_call_sessions SET answered_at=COALESCE(answered_at, CURRENT_TIMESTAMP(3)), status='in-progress' WHERE workspace_id=? AND project_id=? AND provider_call_sid=?", [scope.workspaceId, scope.projectId, sid]);
    return { status: 200, twiml: T.response(T.hangup()) };
  }
  if (number.voicemail_enabled) {
    await q("UPDATE crm_call_sessions SET status='voicemail' WHERE workspace_id=? AND project_id=? AND provider_call_sid=? AND answered_at IS NULL", [scope.workspaceId, scope.projectId, sid]);
    return { status: 200, twiml: voicemailTwiml(number, urlsFor(number)) };
  }
  return { status: 200, twiml: T.response(T.hangup()) };
}
export async function voicemailDone() { return { status: 200, twiml: T.response(T.say('Thank you. Goodbye.'), T.hangup()) }; }
export async function whisper(number) { return { status: 200, twiml: T.response(T.say(number.whisper || 'Incoming call.')) }; }

// ---------- recording metadata ----------
// Twilio posts RecordingSid, RecordingUrl, RecordingDuration, RecordingStatus. We keep the metadata only (no audio bytes), and
// only a Twilio-hosted https URL.
export async function recordingStatus(number, params, query) {
  const scope = scopeOf(number);
  const sid = sidOf(params);
  const rsid = String(params.RecordingSid || '').slice(0, 64);
  const url = String(params.RecordingUrl || '');
  if (!sid || !/^RE[0-9a-f]{32}$/i.test(rsid) || String(params.RecordingStatus || 'completed') !== 'completed') return { status: sid ? 200 : 400, body: { ok: true } };
  if (url && !/^https:\/\/api\.twilio\.com\/[^\s"'<>?#]{1,250}$/.test(url)) return { status: 400, body: { error: 'bad_recording' } };
  const seconds = Math.max(0, Math.min(86400, Number(params.RecordingDuration) || 0));
  const vm = String(query.vm) === '1';
  return tx(async (db) => {
    try { await db.run("INSERT INTO crm_phone_events (workspace_id, event_key, kind) VALUES (?,?,'recording')", [scope.workspaceId, `rec:${rsid}`]); }
    catch (e) { if (e.errno === 1062) return { status: 200, body: { ok: true, duplicate: true } }; throw e; }
    const s = await db.get('SELECT * FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND provider_call_sid=? FOR UPDATE', [scope.workspaceId, scope.projectId, sid]);
    if (!s) return { status: 200, body: { ok: true, unknown: true } };
    await db.run('UPDATE crm_call_sessions SET recording_sid=?, recording_url=?, recording_sec=?, is_voicemail=?, status=IF(?=1, \'voicemail\', status) WHERE id=? AND workspace_id=?', [rsid, url, seconds, vm ? 1 : s.is_voicemail, vm ? 1 : 0, s.id, scope.workspaceId]);
    if (vm) {
      const contact = s.contact_id ? await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=?', [s.contact_id, scope.workspaceId]) : null;
      await ensureCallMessage(db, scope, s, contact, { body: `Voicemail (${dur(seconds)})`, inbound: true });
      await activity(db, scope, 'call.voicemail', s.id, `voicemail ${dur(seconds)}`);
      if (contact) await emitEvent(db, scope, 'customer_replied', contact.id, { channel: 'call', call_session_id: s.id });
    }
    return { status: 200, body: { ok: true } };
  });
}

// ---------- call status (end of call) ----------
export async function callStatus(number, params) {
  const scope = scopeOf(number);
  const sid = sidOf(params);
  const st = String(params.CallStatus || '').toLowerCase();
  if (!sid || !st) return { status: 400, body: { error: 'bad_status' } };
  if (!['completed', 'no-answer', 'busy', 'failed', 'canceled'].includes(st)) return { status: 200, body: { ok: true, interim: true } };
  // Call tracking (CALL_TRACKING): what the carrier charged for this call, asked for once at the end. Fails open:
  // no price (not settled yet, another currency, carrier unreachable) leaves price_cents NULL, never a guess.
  let priceCents = null;
  if (config.crm?.callTracking) { try { priceCents = await CT.fetchCallPriceCents(scope, sid); } catch (e) { console.error(`[call-tracking] price lookup failed open (${e && e.code ? e.code : 'error'})`); } }
  return tx(async (db) => {
    try { await db.run("INSERT INTO crm_phone_events (workspace_id, event_key, kind) VALUES (?,?,'call')", [scope.workspaceId, `call:${sid}:${st}`]); }
    catch (e) { if (e.errno === 1062) return { status: 200, body: { ok: true, duplicate: true } }; throw e; }
    const s = await db.get('SELECT * FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND provider_call_sid=? FOR UPDATE', [scope.workspaceId, scope.projectId, sid]);
    if (!s) return { status: 200, body: { ok: true, unknown: true } };
    const seconds = Math.max(0, Math.min(86400, Number(params.CallDuration) || 0));
    const missed = R.isMissed({ direction: s.direction, status: st, is_voicemail: s.is_voicemail, answered: !!s.answered_at });
    const final = s.is_voicemail ? 'voicemail' : missed ? 'missed' : st;
    const contact = s.contact_id ? await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [s.contact_id, scope.workspaceId, scope.projectId]) : null;
    const inbound = s.direction === 'inbound';
    let logId = s.call_log_id; let applied = null;
    if (contact && !logId) {
      const note = s.is_voicemail ? 'Voicemail left' : missed ? 'Missed call' : 'Phone system call';
      const r = await db.run('INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, direction, duration_sec, note, called_at, logged_by) VALUES (?,?,?,?,?,?,?,NULL)', [scope.workspaceId, scope.projectId, contact.id, s.direction, seconds, note, s.started_at]);
      logId = r.insertId;
      // Lane C GHL-769: the outcome, note and length a person saved while this call was still up go on this one log. Off: no query.
      const pending = await DC.pendingFor(db, scope, s);
      if (pending) applied = await DC.applyPending(db, scope, pending, logId, seconds);
    }
    await db.run('UPDATE crm_call_sessions SET status=?, duration_sec=?, ended_at=CURRENT_TIMESTAMP(3), call_log_id=?, price_cents=COALESCE(?, price_cents) WHERE id=? AND workspace_id=?', [final, seconds, logId, priceCents, s.id, scope.workspaceId]);
    if (contact && !s.is_voicemail) await ensureCallMessage(db, scope, s, contact, { body: missed ? 'Missed call' : `${inbound ? 'Incoming' : 'Outgoing'} call (${dur(seconds)})`, inbound: inbound && missed });
    if (contact) await emitEvent(db, scope, 'call_details', contact.id, { direction: s.direction, status: final, duration_sec: applied ? applied.duration_sec : seconds, ...(applied ? { outcome: applied.outcome } : {}), number_id: s.number_id, call_session_id: s.id });
    if (missed && !s.is_voicemail && contact && s.textback_sent === 0 && number.missed_call_textback) {
      await draftText(db, scope, contact, 'sms', number.textback_body || DEFAULT_TEXTBACK, { reply: true });
      await db.run('UPDATE crm_call_sessions SET textback_sent=1 WHERE id=? AND workspace_id=?', [s.id, scope.workspaceId]);
    }
    return { status: 200, body: { ok: true } };
  });
}

// ---------- outbound ----------
async function dndBlocksCall(scope, contactId) {
  const rows = await q('SELECT channel, suppressed, status FROM crm_consent WHERE workspace_id=? AND project_id=? AND contact_id=?', [scope.workspaceId, scope.projectId, contactId]);
  const off = (ch) => rows.some((r) => r.channel === ch && (Number(r.suppressed) === 1 || r.status === 'revoked'));
  return off('call') || (off('sms') && off('email')); // do-not-disturb "all" = text and email both off
}
async function outboundGate(scope) {
  const paused = await workspaceHold(scope.workspaceId, 'crm_outbound_calls');
  if (paused) return { numbers: [], gate: { on: false, reason: paused } };
  const sw = await switches(scope.workspaceId);
  const numbers = await activeNumbers(scope);
  return { numbers, gate: R.gate('call', { twilioEnabled: !!config.crm?.twilioEnabled, switches: sw, hasCreds: await hasCredentials(scope.workspaceId, scope.projectId), hasNumber: numbers.some((n) => String(n.capabilities).split(',').includes('voice')) }) };
}

// Dial the contact; when they answer, bridge them to bridge_to (the staff member's phone; default the number's forward-to).
// kind 'bridge' = click-to-call and the workflow Call action; 'drop' = leave a recorded message on voicemail (answering machine
// detection; it rings the phone, so it is not a carrier "ringless" drop); 'ai' = Voice AI (lane 14).
export async function placeCall(scope, input, { kind = 'bridge', detect = false } = {}) { // detect (Batch R1 D-A3-060): answering-machine detection on a bridge call too, not only on a voicemail drop
  const { numbers, gate } = await outboundGate(scope);
  if (!gate.on) return { placed: false, blocked: true, reason: gate.reason };
  const contact = await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!contact) fail(404, 'Contact not found');
  const to = normalizeAddress('sms', contact.phone);
  if (!to) return { placed: false, blocked: true, reason: 'The contact has no valid phone number' };
  const geo = await W92.callCountryCheck(scope, to);
  if (!geo.ok) return { placed: false, blocked: true, reason: geo.reason };
  if (await dndBlocksCall(scope, contact.id)) return { placed: false, blocked: true, reason: 'The contact is on do-not-disturb' };
  const from = input.number_id ? numbers.find((n) => String(n.id) === String(input.number_id)) : R.pickLocalPresence(numbers, to);
  if (!from) return { placed: false, blocked: true, reason: 'No active number can place this call' };
  let bridge = '';
  if (kind === 'bridge') {
    bridge = R.toE164(input.bridge_to) || from.forward_to;
    if (!bridge) return { placed: false, blocked: true, reason: 'Set a number to connect you to (Phone > Numbers > forward to)' };
  }
  const note = kind === 'bridge' ? `bridge=${bridge}` : kind === 'drop' ? `drop=${String(input.message || '').slice(0, 400)}` : `ai=${String(input.agent_ref || '').slice(0, 60)}`;
  const provider = await providerFor(scope.workspaceId, scope.projectId);
  if (!provider) return { placed: false, blocked: true, reason: 'Telephony is off' };
  let res;
  try { res = await provider.startCall({ from: from.e164, to, url: webhookUrl(from, kind), statusCallback: webhookUrl(from, 'status'), record: !!from.record_calls, machineDetection: kind === 'drop' || detect === true }); }
  catch (e) { return { placed: false, blocked: false, reason: `The carrier refused the call: ${String(e.message).slice(0, 200)}` }; }
  const id = await tx(async (db) => {
    const r = await db.run("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, contact_id, direction, provider_call_sid, status, peer, requested_by, note) VALUES (?,?,?,?,'outbound',?,'ringing',?,?,?)",
      [scope.workspaceId, scope.projectId, from.id, contact.id, res.sid, to, scope.userId ?? null, note.slice(0, 500)]);
    await activity(db, scope, 'call.placed', r.insertId, `${kind} call to ${contact.name}`);
    return r.insertId;
  });
  return { placed: true, session_id: id, provider_call_sid: res.sid };
}

// The agent's phone was reached and the contact answered: connect the two.
export async function bridge(number, params) {
  const sid = sidOf(params);
  const s = sid ? await sessionBySid({ get: one }, number, sid) : null;
  const to = /^bridge=(\+[1-9]\d{7,14})$/.exec(s?.note || '')?.[1];
  if (!s || !to) return { status: 404, twiml: T.response(T.hangup()) };
  await q("UPDATE crm_call_sessions SET answered_at=COALESCE(answered_at, CURRENT_TIMESTAMP(3)), status='in-progress' WHERE id=? AND workspace_id=? AND project_id=?", [s.id, number.workspace_id, number.project_id]);
  const parts = number.record_calls ? [T.say(number.recording_notice || DEFAULT_RECORDING_NOTICE)] : [];
  return { status: 200, twiml: T.response(...parts, T.dial({ number: to, callerId: number.e164, timeout: 30, record: !!number.record_calls, recordingCallback: urlsFor(number).recording, whisperUrl: number.whisper ? urlsFor(number).whisper : undefined })) };
}
// Voicemail drop: say the message only when a machine answered (AnsweredBy machine_end_*); a person gets a hang-up.
export async function dropMessage(number, params) {
  const sid = sidOf(params);
  const s = sid ? await sessionBySid({ get: one }, number, sid) : null;
  const msg = /^drop=([\s\S]{1,400})$/.exec(s?.note || '')?.[1];
  if (!s || !msg) return { status: 404, twiml: T.response(T.hangup()) };
  const machine = /^machine_end_/.test(String(params.AnsweredBy || ''));
  return { status: 200, twiml: machine ? T.response(T.pause(1), T.say(msg), T.hangup()) : T.response(T.hangup()) };
}
export async function aiOutbound(number, params) {
  const sid = sidOf(params);
  const s = sid ? await sessionBySid({ get: one }, number, sid) : null;
  if (!s || !String(s.note).startsWith('ai=')) return { status: 404, twiml: T.response(T.hangup()) };
  const contact = s.contact_id ? await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [s.contact_id, number.workspace_id, number.project_id]) : null;
  const t = await runHandler('outbound', { scope: scopeOf(number), number, session: s, contact, params, agentRef: s.note.slice(3), urls: urlsFor(number) });
  return { status: 200, twiml: t || T.response(T.hangup()) };
}
export async function endCall(scope, input) {
  const s = await one("SELECT * FROM crm_call_sessions WHERE id=? AND workspace_id=? AND project_id=?", [idOf(input.session_id, 'Call'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Call not found');
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p) fail(409, 'Telephony is off');
  try { await p.hangupCall(s.provider_call_sid); } catch (e) { fail(502, `The carrier refused: ${e.message}`); }
  return { ended: true };
}
// Transfer a live call to a number (Connect to Call from outside a menu).
export async function transferCall(scope, input) {
  const paused = await workspaceHold(scope.workspaceId, 'crm_outbound_calls');
  if (paused) return { transferred: false, blocked: true, reason: paused };
  const s = await one("SELECT * FROM crm_call_sessions WHERE id=? AND workspace_id=? AND project_id=?", [idOf(input.session_id, 'Call'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Call not found');
  const to = R.toE164(input.to); if (!to) fail(400, 'Transfer needs a full number');
  const geo = await W92.callCountryCheck(scope, to); // W9.2 D-A2-068: a staff transfer obeys the allowed countries (fails open)
  if (!geo.ok) return { transferred: false, blocked: true, reason: geo.reason };
  const number = s.number_id ? await getNumber(scope, s.number_id) : null;
  if (!number) fail(409, 'This call has no number');
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p) fail(409, 'Telephony is off');
  await q("UPDATE crm_call_sessions SET note=? WHERE id=? AND workspace_id=? AND project_id=?", [`bridge=${to}`, s.id, scope.workspaceId, scope.projectId]);
  try { await p.redirectCall(s.provider_call_sid, webhookUrl(number, 'bridge')); } catch (e) { fail(502, `The carrier refused: ${e.message}`); }
  return { transferred: true };
}

// ---------- browser softphone ----------
export async function softphoneToken(scope) {
  const { gate } = await outboundGate(scope);
  if (!gate.on) fail(409, gate.reason);
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p) fail(409, 'Telephony is off');
  try { return p.voiceAccessToken({ identity: `u${scope.userId}` }); } catch (e) { fail(409, e.message); }
}
// The TwiML app's voice URL (any number's /client URL). The agent's browser dials `To`; the other party sees `from`.
export async function clientVoice(number, params) {
  const scope = scopeOf(number);
  if (await workspaceHold(scope.workspaceId, 'crm_outbound_calls')) {
    return { status: 200, twiml: T.response(T.say('Calling is paused.'), T.hangup()) };
  }
  const to = R.toE164(params.To);
  const sid = sidOf(params);
  if (!to || !sid) return { status: 400, twiml: T.response(T.say('That number is not valid.'), T.hangup()) };
  const geo = await W92.callCountryCheck(scopeOf(number), to); // the browser softphone dials out too
  if (!geo.ok) return { status: 200, twiml: T.response(T.say(geo.reason), T.hangup()) };
  const sw = await switches(scope.workspaceId);
  if (!sw.voice_live) return { status: 200, twiml: T.response(T.say('Calling is not turned on.'), T.hangup()) };
  const identity = /^client:u(\d{1,10})$/.exec(String(params.From || ''))?.[1];
  await tx(async (db) => {
    const { contact } = await findOrCreateByPhone(db, scope, to, { source: 'outbound_call' });
    if (!await db.get('SELECT id FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [scope.workspaceId, scope.projectId, sid])) {
      await db.run("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, contact_id, direction, provider_call_sid, status, peer, requested_by) VALUES (?,?,?,?,'outbound',?,'ringing',?,?)", [scope.workspaceId, scope.projectId, number.id, contact?.id ?? null, sid, to, identity ? Number(identity) : null]);
    }
  });
  const urls = urlsFor(number);
  return { status: 200, twiml: T.dialOut({ to, callerId: number.e164, record: !!number.record_calls, recordingCallback: urls.recording, action: urls.dialStatus }) };
}

// Used by tests and reports: the sessions of one contact.
export { contactByPhone };
