// src/field/receptionist.js — the AI Receptionist (Roofr Voice parity RX-w7-01/02/03, migration 525).
//
// A per-project add-on: it answers the project's phone number with the owner's greeting, records the call,
// transfers to the owner's number (or takes a recorded message), transcribes and summarizes what was said,
// and lands the caller on the job board as a lead. It is built on the Phone System's provider interface
// (src/crm/phone/provider.js): nothing here imports a carrier directly, credentials stay in the sealed
// 'twilio' project connection, and until a provider is connected the surface says so and names what is
// missing — it never pretends a call was answered. Inbound webhooks only: this module places no calls.
import crypto from 'node:crypto';
import { TRIAL_DAYS, receptionistAccess, verifiedPlan } from './receptionist-plan.js';
import { q, one } from '../db.js';
import { PLANS } from '../plans.js';
import { appsFor } from '../entitlements.js';
import { config } from '../config.js';
import { fail, tx, str, createContact, createOpportunity, insertNote, ensurePipeline } from '../crm/store.js';
import { createJobTx } from './store.js';
import { providerFor, hasCredentials } from '../crm/phone/provider.js';
import { esc, response, hangup } from '../crm/phone/twiml.js';
import { runLlm } from '../ai/llm.js';
import { captureLead } from '../leads/store.js';
import { classifyTown } from '../leads/tracking.js';

export const LEAD_SOURCE = 'ai receptionist';
export { TRIAL_DAYS };
export const VOICES = ['Polly.Joanna', 'Polly.Matthew', 'Polly.Kimberly', 'Polly.Justin', 'alice'];
export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const DAY_LABELS = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
const TOKEN = /^[a-f0-9]{32}$/;
const jsonOf = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const onOf = (v) => v === true || v === 1 || v === '1' || v === 'on' || v === 'true';

// ---------- pure: the wizard's answers ----------
const timeOf = (v, label) => {
  const t = String(v ?? '').trim();
  if (!t) return '';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) fail(400, `${label}: use a 24-hour time like 09:00.`);
  return t;
};
export function cleanHours(input) {
  let raw = input;
  if (typeof raw === 'string' && raw.trim()) { try { raw = JSON.parse(raw); } catch { fail(400, 'Hours could not be read. Set the opening hours again.'); } }
  const out = {};
  for (const d of DAYS) {
    const row = (raw && typeof raw === 'object' ? raw[d] : null) || {};
    const closed = onOf(row.closed);
    out[d] = { open: timeOf(row.open, DAY_LABELS[d]), close: timeOf(row.close, DAY_LABELS[d]), closed };
    if (!closed && out[d].open && out[d].close && out[d].close <= out[d].open) fail(400, `${DAY_LABELS[d]}: closing time must be after opening time.`);
  }
  return out;
}
export function cleanServices(input) {
  const lines = Array.isArray(input) ? input : String(input ?? '').split('\n');
  const out = lines.map((s) => String(s).trim()).filter(Boolean).slice(0, 40);
  for (const s of out) if (s.length > 120) fail(400, 'Services: keep each service under 120 characters.');
  return out;
}
const phoneOf = (v, label, required = false) => {
  const t = String(v ?? '').replace(/[\s().-]/g, '');
  if (!t) { if (required) fail(400, `${label} is required.`); return ''; }
  if (!/^\+?[1-9]\d{6,14}$/.test(t)) fail(400, `${label}: type a full phone number with country code, for example +18595550123.`);
  return t.startsWith('+') ? t : `+${t}`;
};
export function validateSettings(input) {
  return {
    business_name: str(input.business_name, { max: 160, min: 1, label: 'Business name' }),
    hours: cleanHours(input.hours),
    services: cleanServices(input.services),
    greeting: str(input.greeting, { max: 600, min: 1, label: 'Greeting' }),
    voice: VOICES.includes(String(input.voice)) ? String(input.voice) : 'Polly.Joanna',
    transfer_number: phoneOf(input.transfer_number, 'Transfer number'),
  };
}

// ---------- pure: plan / trial state ----------
// The stored plan_status is what the owner chose; the effective state also knows a trial ends. An expired
// trial answers nothing until a plan is chosen — the state is computed, never silently extended.
export function planState(row, now = new Date()) {
  const stored = row?.plan_status || 'not_started';
  if (stored === 'trial' && row.trial_ends_at && new Date(row.trial_ends_at) <= now) return { status: 'trial_expired', stored, trial_ends_at: row.trial_ends_at };
  return { status: stored, stored, trial_ends_at: row?.trial_ends_at || null };
}
export const planAnswers = (state) => state.status === 'trial' || state.status === 'active';

// ---------- pure: what is missing before a call can be answered ----------
// Every entry names the exact thing to fix. Empty array = ready (given a provider answers the webhook).
export function missingConfig({ settings, plan, providerReady, twilioEnabled }) {
  const missing = [];
  if (!settings) missing.push('Save the setup wizard (business name, hours, greeting) on the Setup tab.');
  if (settings && !settings.phone_number && !settings.port_number) missing.push('Pick or buy a phone number, or request a port, on the Setup tab.');
  if (settings && settings.port_status && settings.port_status !== 'complete' && !settings.phone_number) missing.push(`The port of ${settings.port_number} is still ${settings.port_status.replace(/_/g, ' ')}; the receptionist answers once it completes.`);
  if (!planAnswers(plan) && plan.included !== undefined) {
    if (settings) missing.push(plan.included ? 'Ask the workspace owner to turn on the receptionist.' :
      plan.canStart ? 'Ask the workspace owner to start the free trial or choose a plan.' : 'Check the workspace subscription in Billing.');
  }
  else if (['past_due', 'inactive'].includes(plan.status)) missing.push('Ask the workspace owner to restore Field access in Billing.');
  else if (!planAnswers(plan)) missing.push(plan.status === 'trial_expired' ? 'The free trial has ended. Choose a plan to keep the receptionist answering.' : 'Start the free trial or choose a plan on the Overview tab.');
  if (!twilioEnabled) missing.push('The phone system is switched off on this server (CRM_TWILIO_ENABLED). Ask the operator to switch it on.');
  else if (!providerReady) missing.push('Connect Twilio in Settings > Phone (the account SID and auth token are stored sealed; they are never shown again).');
  return missing;
}

// ---------- pure: the call itself ----------
// The TwiML the carrier plays. With a transfer number the call is bridged and recorded from the answer; the
// recording callback feeds the call log. Without one, the caller leaves a recorded message that Twilio
// transcribes (transcribeCallback) — the transcript is what the summary and the lead note are built from.
export function answerTwiml(settings, { statusUrl, recordingUrl, transcriptionUrl }) {
  const voice = VOICES.includes(settings.voice) ? settings.voice : 'Polly.Joanna';
  const greet = `<Say voice="${esc(voice)}">${esc(settings.greeting)}</Say>`;
  if (settings.transfer_number) {
    const dial = `<Dial timeout="25" answerOnBridge="true" record="record-from-answer-dual" recordingStatusCallback="${esc(recordingUrl)}" recordingStatusCallbackMethod="POST" action="${esc(statusUrl)}" method="POST"><Number>${esc(settings.transfer_number)}</Number></Dial>`;
    return response(greet, dial, `<Say voice="${esc(voice)}">Sorry, we could not connect you. Please leave a message after the tone and we will call you back.</Say>`, `<Record maxLength="180" playBeep="true" transcribe="true" transcribeCallback="${esc(transcriptionUrl)}" action="${esc(statusUrl)}" method="POST"/>`);
  }
  return response(greet, `<Say voice="${esc(voice)}">Please leave your name, address and what you need after the tone, and we will call you back.</Say>`, `<Record maxLength="180" playBeep="true" transcribe="true" transcribeCallback="${esc(transcriptionUrl)}" recordingStatusCallback="${esc(recordingUrl)}" recordingStatusCallbackMethod="POST" action="${esc(statusUrl)}" method="POST"/>`, hangup());
}
// Carrier form fields -> the call-log row's shape. Unknown fields are ignored; nothing here trusts a value
// beyond its column (the route checks the carrier signature before this runs).
export function parseCallEvent(kind, params = {}) {
  const base = { sid: String(params.CallSid || '').slice(0, 64), from: String(params.From || '').slice(0, 24), to: String(params.To || '').slice(0, 24) };
  if (!base.sid) return null;
  if (kind === 'status') {
    const status = String(params.CallStatus || '').slice(0, 24);
    const duration = Number(params.CallDuration ?? params.Duration);
    return { ...base, status, duration_sec: Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : null };
  }
  if (kind === 'recording') return { ...base, recording_sid: String(params.RecordingSid || '').slice(0, 64), recording_url: String(params.RecordingUrl || '').slice(0, 500) };
  if (kind === 'transcription') return { ...base, transcript: String(params.TranscriptionText || '').slice(0, 20000) };
  return base;
}
export function summaryPrompt(transcript, businessName) {
  return {
    system: `You summarize a phone call answered by the AI receptionist for ${businessName || 'a local service business'}. Answer with 2-3 plain sentences: who called, what they need, and anything urgent or time-bound. Use only what the transcript says; if it is empty or unclear, say the call could not be understood. No greeting, no sign-off.`,
    user: String(transcript || '').slice(0, 12000),
  };
}

// ---------- stored settings ----------
const rowOf = (r) => (r ? {
  ...r, id: Number(r.id),
  hours: r.hours ? jsonOf(r.hours) : cleanHours({}),
  services: r.services ? jsonOf(r.services) : [],
} : null);
export async function getSettings(scope, db = null) {
  const sql = 'SELECT * FROM field_receptionist_settings WHERE workspace_id=? AND project_id=?';
  const params = [scope.workspaceId, scope.projectId];
  return rowOf(db ? await db.get(sql + ' FOR UPDATE', params) : await one(sql, params));
}
export async function saveSettings(scope, input, db = null) {
  const v = validateSettings(input);
  const existing = await getSettings(scope, db);
  const token = existing?.webhook_token && TOKEN.test(existing.webhook_token) ? existing.webhook_token : crypto.randomBytes(16).toString('hex');
  const run = db ? db.run : q;
  await run(`INSERT INTO field_receptionist_settings (workspace_id, project_id, business_name, hours, services, greeting, voice, transfer_number, webhook_token, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE business_name=VALUES(business_name), hours=VALUES(hours), services=VALUES(services), greeting=VALUES(greeting), voice=VALUES(voice), transfer_number=VALUES(transfer_number)`,
    [scope.workspaceId, scope.projectId, v.business_name, JSON.stringify(v.hours), JSON.stringify(v.services), v.greeting, v.voice, v.transfer_number, token, scope.userId ?? null]);
  return getSettings(scope, db);
}
async function planOwner(scope) {
  const access = await receptionistAccess(scope);
  if (!access.owner || !access.field) fail(403, 'A verified workspace owner with Field access is required.');
  return access;
}

export async function startTrial(scope) {
  if (config.receptionistPaidPlan) {
    const access = await planOwner(scope);
    if (!access.trialEligible) fail(409, 'This workspace is not eligible for a trial.');
    await q(`UPDATE field_receptionist_settings SET plan_status='trial', trial_started_at=NOW(3),
      trial_ends_at=DATE_ADD(NOW(3),INTERVAL ? DAY) WHERE workspace_id=? AND project_id=?
      AND plan_status IN ('not_started','off') AND trial_started_at IS NULL AND trial_ends_at IS NULL`,
      [TRIAL_DAYS, scope.workspaceId, scope.projectId]);
    const stored = await getSettings(scope);
    if (!stored) fail(400, 'Save the setup wizard before starting a trial.');
    if (verifiedPlan(stored, planState(stored), access).status !== 'trial') fail(409, 'This project cannot start another trial.');
    return stored;
  }
  const s = await getSettings(scope);
  if (!s) fail(400, 'Save the setup wizard first, then start the trial.');
  const plan = planState(s);
  if (plan.status === 'active') fail(409, 'A plan is already active.');
  if (plan.status === 'trial') return s;
  await tx(async db => {
    const ends = new Date(Date.now() + TRIAL_DAYS * 86400000);
    const result = await db.run(`UPDATE field_receptionist_settings SET plan_status='trial', trial_started_at=NOW(3), trial_ends_at=?
      WHERE workspace_id=? AND project_id=? AND trial_started_at IS NULL AND trial_ends_at IS NULL AND plan_status<>'active'`, [ends, scope.workspaceId, scope.projectId]);
    if (!result.affectedRows) fail(409, 'This project has already used its free trial. Check Billing to continue.');
    if (process.env.BILLING_EMAIL_ENABLED === '1') {
      await db.run("INSERT INTO jobs(workspace_id,type,payload,run_after) VALUES (?, 'billing_notice', ?, ?)", [
        scope.workspaceId, JSON.stringify({ kind: 'trial', projectId: scope.projectId, endsAt: ends.toISOString() }), new Date(ends.getTime() - 3 * 86400000),
      ]);
    }
  });
  return getSettings(scope);
}
async function paidReceptionist(workspaceId) {
  const ws = await one('SELECT plan FROM workspaces WHERE id=?', [workspaceId]);
  return !!PLANS[ws?.plan]?.apps?.includes('field') && (await appsFor(workspaceId, { plan: ws.plan })).has('field');
}
export async function setPlanStatus(scope, status) {
  if (config.receptionistPaidPlan) {
    const access = await planOwner(scope);
    if (status === 'active' && !access.included) fail(409, 'A current paid subscription with Field is required.');
  }
  if (status === 'active' && !await paidReceptionist(scope.workspaceId)) fail(403, 'A paid plan with Field access is required. Ask the owner to check Billing.');
  if (!['active', 'off'].includes(status)) fail(400, 'Unknown plan state.');
  const s = await getSettings(scope);
  if (!s) fail(400, 'Save the setup wizard first.');
  await q('UPDATE field_receptionist_settings SET plan_status=? WHERE workspace_id=? AND project_id=?', [status, scope.workspaceId, scope.projectId]);
  return getSettings(scope);
}
export async function setPhoneNumber(scope, { e164, sid }) {
  const number = phoneOf(e164, 'Phone number', true);
  await q('UPDATE field_receptionist_settings SET phone_number=?, phone_sid=? WHERE workspace_id=? AND project_id=?', [number, sid ? String(sid).slice(0, 64) : null, scope.workspaceId, scope.projectId]);
  return getSettings(scope);
}
export async function requestPort(scope, numberIn) {
  const number = phoneOf(numberIn, 'Number to port', true);
  const s = await getSettings(scope);
  if (!s) fail(400, 'Save the setup wizard first, then request the port.');
  await q("UPDATE field_receptionist_settings SET port_number=?, port_status='requested' WHERE workspace_id=? AND project_id=?", [number, scope.workspaceId, scope.projectId]);
  return getSettings(scope);
}
export async function settingsByToken(token) {
  if (!TOKEN.test(String(token || ''))) return null;
  const row = await one('SELECT * FROM field_receptionist_settings WHERE webhook_token=?', [token]);
  return rowOf(row);
}
// The whole readiness picture for the page: settings, effective plan, provider, and the named missing pieces.
export async function receptionistStatus(scope) {
  const settings = await getSettings(scope);
  let plan = planState(settings);
  let paid;
  if (config.receptionistPaidPlan) {
    const access = await receptionistAccess(scope);
    plan = verifiedPlan(settings, plan, access);
    paid = access.included;
  } else {
    paid = await paidReceptionist(scope.workspaceId);
    if (!paid && plan.status === 'active') {
      const subscription = await one("SELECT status FROM billing_subscriptions WHERE workspace_id=? AND status='past_due' LIMIT 1", [scope.workspaceId]);
      plan.status = subscription ? 'past_due' : 'inactive';
    }
  }
  const providerReady = config.crm?.twilioEnabled ? !!(await providerFor(scope.workspaceId, scope.projectId).catch(() => null)) : false;
  const missing = missingConfig({ settings, plan, providerReady, twilioEnabled: !!config.crm?.twilioEnabled });
  return { settings, plan, paid, providerReady, twilioEnabled: !!config.crm?.twilioEnabled, missing, ready: missing.length === 0 };
}

// ---------- the call log + lead creation ----------
export async function listCalls(scope, limit = 100) {
  const rows = await q('SELECT * FROM field_receptionist_calls WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT ?', [scope.workspaceId, scope.projectId, Math.min(200, Math.max(1, Number(limit) || 100))]);
  return rows.map((r) => ({ ...r, id: Number(r.id), job_id: r.job_id ? Number(r.job_id) : null, contact_id: r.contact_id ? Number(r.contact_id) : null }));
}
// One carrier event in. Idempotent by call SID: a re-delivered event updates the same row. When a call
// completes (or a transcript lands) and no lead exists yet, the caller becomes a lead — contact, deal and a
// job card — exactly once. A lead failure never fails the webhook: the call row is already saved.
export async function ingestEvent(settings, kind, params, { summarize = true } = {}) {
  const ev = parseCallEvent(kind, params);
  if (!ev) return null;
  const scope = { workspaceId: settings.workspace_id, projectId: settings.project_id, userId: null };
  if (config.receptionistPaidPlan) {
    const current = await getSettings(scope);
    if (!planAnswers(verifiedPlan(current, planState(current), await receptionistAccess(scope)))) return null;
  }
  await q(`INSERT INTO field_receptionist_calls (workspace_id, project_id, provider_call_sid, from_number, to_number, status)
    VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE from_number=IF(project_id=VALUES(project_id) AND from_number='', VALUES(from_number), from_number), to_number=IF(project_id=VALUES(project_id) AND to_number='', VALUES(to_number), to_number)`,
    [scope.workspaceId, scope.projectId, ev.sid, ev.from, ev.to, kind === 'status' ? (ev.status || 'in-progress') : 'in-progress']);
  // Migration 525 makes the SID unique across the workspace. A conflict
  // outside this project must never schedule a summary or disclose a call.
  if (!await one('SELECT id FROM field_receptionist_calls WHERE workspace_id=? AND project_id=? AND provider_call_sid=?',
    [scope.workspaceId, scope.projectId, ev.sid])) return null;
  if (kind === 'status' && ev.status) await q('UPDATE field_receptionist_calls SET status=?, duration_sec=COALESCE(?, duration_sec) WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [ev.status, ev.duration_sec, scope.workspaceId, scope.projectId, ev.sid]);
  if (kind === 'recording' && ev.recording_url) await q('UPDATE field_receptionist_calls SET recording_sid=?, recording_url=? WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [ev.recording_sid, ev.recording_url, scope.workspaceId, scope.projectId, ev.sid]);
  if (kind === 'transcription' && ev.transcript) {
    await q('UPDATE field_receptionist_calls SET transcript=? WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [ev.transcript, scope.workspaceId, scope.projectId, ev.sid]);
    if (summarize) {
      try {
        const p = summaryPrompt(ev.transcript, settings.business_name);
        const out = await runLlm(scope, { feature: 'receptionist-summary', system: p.system, user: p.user, maxTokens: 220 });
        const text = String(out?.text || out || '').trim();
        if (text) await q('UPDATE field_receptionist_calls SET summary=? WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [text.slice(0, 2000), scope.workspaceId, scope.projectId, ev.sid]);
      } catch { /* no LLM configured: the transcript still shows; the summary stays empty, never invented */ }
    }
  }
  const done = kind === 'transcription' || (kind === 'status' && ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(ev.status || ''));
  if (done) await ensureLead(settings, ev.sid).catch(() => {});
  return one('SELECT * FROM field_receptionist_calls WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [scope.workspaceId, scope.projectId, ev.sid]);
}
async function ensureLead(settings, sid) {
  const scope = { workspaceId: settings.workspace_id, projectId: settings.project_id, userId: null };
  const call = await one('SELECT * FROM field_receptionist_calls WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [scope.workspaceId, scope.projectId, sid]);
  if (!call || call.contact_id || !call.from_number) return;
  const pipelineId = await ensurePipeline(scope);
  const made = await tx(async (db) => {
    const again = await db.get('SELECT * FROM field_receptionist_calls WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [call.id, scope.workspaceId, scope.projectId]);
    if (!again || again.contact_id) return null;
    const existing = await db.get('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND phone=? ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, call.from_number]);
    const contact = existing || await createContact(db, scope, { name: `Caller ${call.from_number}`, phone: call.from_number, source: LEAD_SOURCE });
    const stage = await db.get('SELECT s.id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE p.workspace_id=? AND p.project_id=? AND p.id=? ORDER BY s.position, s.id LIMIT 1', [scope.workspaceId, scope.projectId, pipelineId]);
    if (!stage) return null;
    const deal = await createOpportunity(db, scope, { contact_id: contact.id, stage_id: stage.id, title: `AI receptionist call: ${call.from_number}`.slice(0, 160) });
    const lines = [`Call answered by the AI receptionist for ${settings.business_name || 'this business'}.`, `Caller: ${call.from_number}`, call.summary ? `Summary: ${call.summary}` : '', call.transcript ? `Transcript: ${String(call.transcript).slice(0, 1500)}` : 'No transcript was captured for this call.'].filter(Boolean);
    await insertNote(db, scope, contact.id, lines.join('\n').slice(0, 4000), { note_type: 'general', contactName: contact.name });
    await db.run('INSERT IGNORE INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, LEAD_SOURCE]);
    await db.run('UPDATE field_receptionist_calls SET contact_id=?, opportunity_id=? WHERE id=? AND workspace_id=? AND project_id=?', [contact.id, deal.id, call.id, scope.workspaceId, scope.projectId]);
    return { contact, deal, isNew: !existing };
  });
  if (!made) return;
  let leadJobId = null;
  try {
    const job = await createJobTx(scope, { contact_id: made.contact.id, opportunity_id: made.deal.id, lead_source: LEAD_SOURCE, creation_source: 'voice', source: 'app', description: `Lead from an AI receptionist call (${call.from_number}).` });
    leadJobId = job.id;
    await q('UPDATE field_receptionist_calls SET job_id=? WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [job.id, scope.workspaceId, scope.projectId, sid]);
  } catch { /* the lead and deal exist; the owner can make the job from the deal */ }
  // Lead Tracking (migration 530): a caller who was not already a contact is a new measured lead.
  // A returning caller is not counted again — their first call already made the lead. The town is
  // read from what the caller said (summary / transcript); captureLead is best-effort and no-ops
  // while CRM_LEAD_TRACKING is off, so this can never cost the call its lead.
  if (made.isNew) await captureLead(scope, { source: 'phone_receptionist', town: classifyTown(`${call.summary || ''} ${call.transcript || ''}`), channel: 'call', contactId: made.contact.id, opportunityId: made.deal.id, jobId: leadJobId, refType: 'receptionist_call', refId: call.id });
}
export async function hasTwilioConnection(scope) { return hasCredentials(scope.workspaceId, scope.projectId); }
