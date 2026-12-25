// The optional Twilio inbound adapter is registered only when both operator switches are on.
//   adapter = {
//     name: 'twilio',
//     configured(): boolean,                       // false until its keys exist
//     attachNumber?(agent): { number },            // routes a number to this agent on deploy
//     placeCall?({ agent, contact, to }): { provider_call_id },
//     transfer?({ providerCallId, to }): void,
//   }
//   registerVoiceAdapter(adapter)
//
// The adapter reports finished calls with ingestCall(scope, call); the post-call actions (summary note, follow-up task, tag,
// custom webhook) run once per call. Until an adapter is registered and configured, deploying an agent leaves it in
// `needs_telephony`, outbound calls refuse with the reason, and nothing dials or answers. Text tests of an agent work now.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail, str, idOf, addNote, createTaskTx, setTags, tx } from '../crm/store.js';
import { normalizeAddress } from '../crm/messaging.js';
import { enqueue } from '../jobs.js';
import { tzFor } from '../field/settings.js';
import { WEBHOOK_JOB, webhookBody } from '../crm/webhooks.js';
import * as kb from './knowledge.js';
import { runLlm } from './llm.js';
import { brandHits } from './text.js';

export const SPEECH_MODES = ['pipeline', 'speech_to_speech'];
let adapter = null;
export function registerVoiceAdapter(a) {
  if (!a || typeof a.name !== 'string' || typeof a.configured !== 'function') throw new Error('A voice adapter needs a name and configured()');
  adapter = a;
}
export function clearVoiceAdapter() { adapter = null; }
export function voiceStatus() {
  if (!adapter) return { adapter: null, ready: false, reason: 'No telephony provider is connected. The Twilio adapter (Phone System) has not been installed, so voice agents can be written and tested in text but cannot answer or place calls.' };
  if (!adapter.configured()) return { adapter: adapter.name, ready: false, reason: `${adapter.name} is installed but its keys are not set on the server.` };
  return { adapter: adapter.name, ready: true, reason: '' };
}

const flag = (v) => ['1', 'true', 'on', 1, true].includes(v) ? 1 : 0;
export async function listVoiceAgents(scope) {
  return q('SELECT * FROM crm_ai_voice_agents WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 50', [scope.workspaceId, scope.projectId]);
}
export async function readVoiceAgent(scope, id, db = null) {
  const sql = 'SELECT * FROM crm_ai_voice_agents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL'; const args = [idOf(id, 'Voice agent'), scope.workspaceId, scope.projectId];
  const a = db ? await db.get(sql, args) : await one(sql, args);
  if (!a) fail(404, 'Voice agent not found');
  return a;
}
export async function saveVoiceAgent(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Name' });
  const greeting = str(input.greeting, { max: 300, label: 'Greeting' });
  const instructions = str(input.instructions, { max: 4000, min: 10, label: 'Instructions' });
  const speech = input.speech_mode === undefined || input.speech_mode === '' ? 'pipeline' : (SPEECH_MODES.includes(input.speech_mode) ? input.speech_mode : fail(400, `Speech mode is ${SPEECH_MODES.join(' or ')}`));
  let transfer = '';
  if (str(input.transfer_number, { max: 30 })) { transfer = normalizeAddress('sms', input.transfer_number); if (!transfer) fail(400, 'Enter the hand-off number as a full phone number'); }
  const when = str(input.transfer_when, { max: 300, label: 'When to hand off' });
  const booking = flag(input.booking);
  let calendarId = null;
  if (input.calendar_id) {
    const cal = await one('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.calendar_id, 'Calendar'), scope.workspaceId, scope.projectId]);
    if (!cal) fail(404, 'Calendar not found');
    calendarId = cal.id;
  }
  if (booking && !calendarId) fail(400, 'Pick the calendar this agent may book into');
  let endpointId = null;
  if (input.endpoint_id) {
    const ep = await one('SELECT id FROM crm_webhook_endpoints WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.endpoint_id, 'Endpoint'), scope.workspaceId, scope.projectId]);
    if (!ep) fail(404, 'Webhook endpoint not found');
    endpointId = ep.id;
  }
  const tag = str(input.post_tag, { max: 50, label: 'Tag' }).toLowerCase();
  const vals = [name, greeting, instructions, input.use_kb === undefined ? 1 : flag(input.use_kb), str(input.voice, { max: 40, label: 'Voice' }), speech, transfer, when, booking, calendarId, flag(input.outbound_enabled), input.post_summary === undefined ? 1 : flag(input.post_summary), flag(input.post_task), tag, endpointId];
  return tx(async (db) => {
    if (input.agent_id) {
      const a = await readVoiceAgent(scope, input.agent_id, db);
      const changed = a.instructions !== instructions || a.greeting !== greeting || a.speech_mode !== speech ||
        (adapter?.deployInbound && (a.transfer_number !== transfer || a.transfer_when !== when || Number(a.use_kb) !== vals[3]));
      await db.run(`UPDATE crm_ai_voice_agents SET name=?, greeting=?, instructions=?, use_kb=?, voice=?, speech_mode=?, transfer_number=?, transfer_when=?, booking=?, calendar_id=?, outbound_enabled=?, post_summary=?, post_task=?, post_tag=?, endpoint_id=?,
        status=IF(?, 'draft', status), tested_at=IF(?, NULL, tested_at), updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?`, [...vals, changed ? 1 : 0, changed ? 1 : 0, a.id, scope.workspaceId, scope.projectId]);
      return { id: a.id };
    }
    const n = await db.get('SELECT COUNT(*) AS n FROM crm_ai_voice_agents WHERE workspace_id=? AND project_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId]);
    if (Number(n.n) >= 20) fail(400, 'Use up to 20 voice agents per project');
    const r = await db.run(`INSERT INTO crm_ai_voice_agents (name, greeting, instructions, use_kb, voice, speech_mode, transfer_number, transfer_when, booking, calendar_id, outbound_enabled, post_summary, post_task, post_tag, endpoint_id, workspace_id, project_id, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...vals, scope.workspaceId, scope.projectId, scope.userId ?? null]);
    return { id: r.insertId };
  });
}
export async function archiveVoiceAgent(scope, input) {
  const r = await q("UPDATE crm_ai_voice_agents SET archived_at=CURRENT_TIMESTAMP(3), status='draft' WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL", [idOf(input.agent_id, 'Voice agent'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Voice agent not found');
  return { ok: true };
}

// A text test: what the caller says in, what the agent would say back. Uses the same instructions and knowledge base.
export async function testVoiceAgent(scope, input) {
  const a = await readVoiceAgent(scope, input.agent_id);
  const said = str(input.caller_says, { max: 600, min: 2, label: 'What the caller says' });
  const found = a.use_kb ? await kb.search(scope, said, { limit: 4, origin: 'agent' }) : { hits: [] };
  const out = await runLlm(scope, { feature: 'voice', maxTokens: 250, brandFacing: true, ref: `voice-test:${a.id}`,
    system: [`You are a phone agent. Speak in short, natural sentences, under 40 words, with no lists or symbols.`, a.greeting ? `Your greeting is: ${a.greeting}` : '',
      'Use only facts in the instructions and knowledge passages. If you do not know, offer to have a team member call back. Never make up prices, times or availability.', a.transfer_when ? `Hand off to a person when: ${a.transfer_when}` : '', `Instructions:\n${a.instructions}`].filter(Boolean).join('\n'),
    user: `${found.hits.length ? `Knowledge passages:\n${kb.contextBlock(found.hits)}\n\n` : ''}The caller says: ${said}` });
  if (out.held.length) return { reply: '', held: out.held, tested: false };
  const guarded = !!adapter?.deployInbound;
  const updated = await q("UPDATE crm_ai_voice_agents SET tested_at=CURRENT_TIMESTAMP(3), status=IF(status='draft','tested',status) WHERE id=? AND workspace_id=? AND project_id=?" +
    (guarded ? ' AND updated_at=? AND archived_at IS NULL' : ''), [a.id, scope.workspaceId, scope.projectId, ...(guarded ? [a.updated_at] : [])]);
  if (guarded && !updated.affectedRows) fail(409, 'The agent changed during the test. Test the current settings again.');
  return { reply: out.text, held: [], tested: true };
}
export async function deployVoiceAgent(scope, input, auth) {
  const a = await readVoiceAgent(scope, input.agent_id);
  if (!a.tested_at) fail(409, 'Run a text test of this version of the agent first.');
  const st = voiceStatus();
  if (!st.ready) {
    await q("UPDATE crm_ai_voice_agents SET status='needs_telephony' WHERE id=? AND workspace_id=? AND project_id=?", [a.id, scope.workspaceId, scope.projectId]);
    return { status: 'needs_telephony', reason: st.reason };
  }
  if (adapter.deployInbound) return adapter.deployInbound(scope, input, auth);
  let number = a.number;
  if (adapter.attachNumber) number = String((await adapter.attachNumber(a))?.number || '').slice(0, 20) || number;
  await q("UPDATE crm_ai_voice_agents SET status='deployed', number=?, deployed_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [number, a.id, scope.workspaceId, scope.projectId]);
  return { status: 'deployed', number };
}

// Outbound: only a deployed agent that allows it, a contact with a real number who has not opted out, and a sensible hour.
export const CALL_HOURS = { from: 8, to: 21 };
export function inCallHours(date, tz) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false }).format(date)) % 24;
  return h >= CALL_HOURS.from && h < CALL_HOURS.to;
}
export async function placeOutboundCall(scope, input, { now = new Date() } = {}) {
  const a = await readVoiceAgent(scope, input.agent_id);
  if (!Number(a.outbound_enabled)) fail(409, 'Outbound calling is turned off for this agent.');
  if (a.status !== 'deployed') fail(409, `This agent is ${a.status.replace('_', ' ')}, not deployed.`);
  const st = voiceStatus();
  if (!st.ready || !adapter.placeCall) fail(409, st.ready ? `${adapter.name} cannot place outbound calls.` : st.reason);
  const c = await one('SELECT id, name, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  const to = normalizeAddress('sms', c.phone);
  if (!to) fail(400, 'This contact has no valid phone number.');
  const optOut = await one("SELECT contact_id FROM crm_consent WHERE contact_id=? AND workspace_id=? AND channel='sms' AND (suppressed=1 OR status='revoked')", [c.id, scope.workspaceId]);
  if (optOut) fail(409, 'This contact opted out (do not disturb). No call was placed.');
  const tz = await tzFor(scope);
  if (!inCallHours(now, tz)) fail(409, `Calls are placed between ${CALL_HOURS.from}:00 and ${CALL_HOURS.to}:00 in the workspace time zone only.`);
  const r = await adapter.placeCall({ agent: a, contact: c, to });
  const id = String(r?.provider_call_id || '').slice(0, 80) || `local-${crypto.randomUUID()}`;
  await q("INSERT INTO crm_ai_calls (workspace_id, project_id, agent_id, contact_id, direction, to_number, provider, provider_call_id, status, started_at) VALUES (?,?,?,?,'out',?,?,?,'initiated',?)", [scope.workspaceId, scope.projectId, a.id, c.id, to, adapter.name.slice(0, 16), id, now]);
  return { provider_call_id: id };
}
export async function transferCall(scope, input) {
  const call = await one('SELECT * FROM crm_ai_calls WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.call_id, 'Call'), scope.workspaceId, scope.projectId]);
  if (!call) fail(404, 'Call not found');
  const a = call.agent_id ? await readVoiceAgent(scope, call.agent_id) : null;
  if (!a?.transfer_number) fail(409, 'This agent has no hand-off number.');
  const st = voiceStatus();
  if (!st.ready || !adapter.transfer) fail(409, st.ready ? `${adapter.name} cannot transfer calls.` : st.reason);
  await adapter.transfer({ providerCallId: call.provider_call_id, to: a.transfer_number });
  await q("UPDATE crm_ai_calls SET outcome='transferred' WHERE id=? AND workspace_id=?", [call.id, scope.workspaceId]);
  return { transferred: true };
}

// ---------- calls ----------
const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
export async function ingestCall(scope, call) {
  const provider = str(call.provider, { max: 16, min: 1, label: 'Provider' });
  const pid = str(call.provider_call_id, { max: 80, min: 1, label: 'Call id' });
  const direction = call.direction === 'out' ? 'out' : 'in';
  let agentId = null;
  if (call.agent_id) { const a = await one('SELECT id FROM crm_ai_voice_agents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(call.agent_id, 'Voice agent'), scope.workspaceId, scope.projectId]); if (!a) fail(404, 'Voice agent not found'); agentId = a.id; }
  const remote = direction === 'in' ? call.from : call.to;
  let contactId = null;
  if (call.contact_id) { const c = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(call.contact_id, 'Contact'), scope.workspaceId, scope.projectId]); contactId = c?.id ?? null; }
  else if (digits(remote).length >= 7) {
    const tail = digits(remote).slice(-4);
    const rows = await q('SELECT id, phone FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND phone LIKE ? ORDER BY id LIMIT 50', [scope.workspaceId, scope.projectId, `%${tail}`]);
    contactId = rows.find((r) => digits(r.phone) === digits(remote))?.id ?? null;
  }
  const status = ['initiated', 'ringing', 'in_progress', 'completed', 'missed', 'failed', 'transferred'].includes(call.status) ? call.status : 'completed';
  const started = call.started_at && !Number.isNaN(new Date(call.started_at).getTime()) ? new Date(call.started_at) : new Date();
  await q(`INSERT INTO crm_ai_calls (workspace_id, project_id, agent_id, contact_id, direction, from_number, to_number, provider, provider_call_id, status, started_at, duration_s, recording_url, transcript, outcome)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE status=VALUES(status), duration_s=VALUES(duration_s), recording_url=IF(VALUES(recording_url)<>'', VALUES(recording_url), recording_url),
      transcript=COALESCE(VALUES(transcript), transcript), outcome=IF(VALUES(outcome)<>'', VALUES(outcome), outcome), contact_id=COALESCE(contact_id, VALUES(contact_id))`,
  [scope.workspaceId, scope.projectId, agentId, contactId, direction, String(call.from || '').slice(0, 24), String(call.to || '').slice(0, 24), provider, pid, status, started, Math.max(0, Math.min(86400, Math.floor(Number(call.duration_s)) || 0)),
    /^https:\/\/\S{1,980}$/.test(String(call.recording_url || '')) ? String(call.recording_url) : '', call.transcript ? String(call.transcript).slice(0, 200000) : null, String(call.outcome || '').slice(0, 40)]);
  const row = await one('SELECT * FROM crm_ai_calls WHERE workspace_id=? AND provider=? AND provider_call_id=?', [scope.workspaceId, provider, pid]);
  if (row.transcript && ['completed', 'transferred'].includes(row.status)) await postCall(scope, row.id);
  return one('SELECT * FROM crm_ai_calls WHERE id=? AND workspace_id=?', [row.id, scope.workspaceId]);
}
// Post-call actions, once per call. The claim UPDATE is the lock: a second run changes no row and stops.
export async function postCall(scope, callId) {
  const claim = await q('UPDATE crm_ai_calls SET post_call_done=1 WHERE id=? AND workspace_id=? AND project_id=? AND post_call_done=0 AND transcript IS NOT NULL', [callId, scope.workspaceId, scope.projectId]);
  if (!claim.affectedRows) return { ran: false };
  const call = await one('SELECT * FROM crm_ai_calls WHERE id=? AND workspace_id=? AND project_id=?', [callId, scope.workspaceId, scope.projectId]);
  const agent = call.agent_id ? await one('SELECT * FROM crm_ai_voice_agents WHERE id=? AND workspace_id=? AND project_id=?', [call.agent_id, scope.workspaceId, scope.projectId]) : null;
  const done = [];
  let summary = '';
  if (agent && Number(agent.post_summary)) {
    try {
      const out = await runLlm(scope, { feature: 'voice', maxTokens: 300, ref: `call:${call.id}`,
        system: 'You summarize a phone call between a business assistant and a caller in 2 to 4 sentences: what the caller wanted, what was agreed, and any follow-up needed. Use only what the transcript says.', user: String(call.transcript).slice(0, 12000) });
      summary = out.text; await q('UPDATE crm_ai_calls SET summary=? WHERE id=? AND workspace_id=?', [summary, call.id, scope.workspaceId]); done.push('summary');
    } catch (e) { done.push(`summary skipped: ${String(e.message).slice(0, 80)}`); }
  }
  if (call.contact_id) {
    const c = await one('SELECT id, name, email, phone, company, source FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [call.contact_id, scope.workspaceId, scope.projectId]);
    if (c && summary && !brandHits(summary).length) { await addNote(scope, { contact_id: c.id, body: `AI call summary: ${summary}`.slice(0, 2000) }); done.push('note'); }
    if (c && agent && Number(agent.post_task)) { await createTaskTx(scope, { contact_id: c.id, title: 'Follow up on AI phone call', due_date: new Date().toISOString().slice(0, 10) }); done.push('task'); }
    if (c && agent?.post_tag) { const have = (await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [c.id, scope.workspaceId])).map((t) => t.tag); await setTags(scope, { contact_id: c.id, tags: [...have, agent.post_tag] }); done.push('tag'); }
    if (c && agent?.endpoint_id) {
      const ep = await one('SELECT id FROM crm_webhook_endpoints WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [agent.endpoint_id, scope.workspaceId, scope.projectId]);
      if (ep) {
        const body = JSON.stringify({ ...webhookBody({ event: 'voice_ai.call_completed', contact: c }), call: { id: call.id, direction: call.direction, duration_s: Number(call.duration_s), outcome: call.outcome, summary } });
        const key = `voice:${call.id}`;
        await enqueue(WEBHOOK_JOB, { key, endpointId: ep.id, deliveryKey: key, body, attempt: 1, runId: null, event: 'voice_ai.call_completed', projectId: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
        done.push('webhook');
      }
    }
  }
  return { ran: true, done };
}
export async function listCalls(scope) {
  return q(`SELECT k.id, k.direction, k.from_number, k.to_number, k.status, k.started_at, k.duration_s, k.recording_url, k.outcome, k.summary, k.transcript, k.agent_id, c.name AS contact_name, a.name AS agent_name
    FROM crm_ai_calls k LEFT JOIN crm_contacts c ON c.id=k.contact_id AND c.workspace_id=k.workspace_id LEFT JOIN crm_ai_voice_agents a ON a.id=k.agent_id AND a.workspace_id=k.workspace_id
    WHERE k.workspace_id=? AND k.project_id=? ORDER BY k.id DESC LIMIT 50`, [scope.workspaceId, scope.projectId]);
}
