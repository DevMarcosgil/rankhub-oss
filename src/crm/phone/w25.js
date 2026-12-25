import { workspaceHold, emailHold } from '../../launch/workspace-delivery.js';
// W2.5 phone channel: number intelligence (D-A1-103, D-A1-109), guided port-in and number moves (D-A1-110), A2P filing (GHL-131).
// Owner/admin gating lives in the tool page (src/tools/crm-channels-w25.js); every query here is scoped by workspace (and project where the
// record belongs to one). Nothing calls a carrier unless CRM_TWILIO_ENABLED is on and the project has a Twilio connection (provider.js),
// and the billed or filing calls need their own flag too (CRM_NUMBER_LOOKUP, CRM_A2P_FILING). A lookup that fails never blocks a send.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { q, one } from '../../db.js';
import { config } from '../../config.js';
import { seal } from '../../vault.js';
import { tx, fail, idOf, activity } from '../store.js';
import { providerFor, getCredentials } from './provider.js';
import * as P from './store.js';
import * as R from './rules.js';
import * as W from './w25-rules.js';
import { channelSettings } from './w25-defaults.js';
import { readCachedLookup } from './lookup-cache.js';
import * as W92 from './w92.js';
import { validateAddress } from '../email-rules.js';

const flag = (v) => ['1', 'true', 'on', 1, true].includes(v);
export const lookupOn = () => !!config.crm?.numberLookup;
export const filingOn = () => !!config.crm?.a2pFiling;

// ---------- number intelligence ----------
export async function cachedLookup(workspaceId, e164) {
  return readCachedLookup({ get: one }, workspaceId, e164);
}
async function lookupsToday(workspaceId) {
  return Number((await one("SELECT COUNT(*) AS n FROM crm_number_lookups WHERE workspace_id=? AND looked_up_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 1 DAY)", [workspaceId])).n);
}
// Returns { row, fresh } or { skipped: 'reason' }. A cached answer under 30 days old is reused (no second charge).
export async function lookupNumber(scope, rawNumber, { force = false } = {}) {
  const e164 = R.toE164(rawNumber);
  if (!e164) fail(400, 'Enter the number with area code, such as (502) 555-0123');
  const cached = force ? null : await cachedLookup(scope.workspaceId, e164);
  if (cached) return { row: cached, fresh: false };
  if (!lookupOn()) return { skipped: 'Number lookups are off on this server (CRM_NUMBER_LOOKUP is not set)' };
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p || typeof p.lookupNumber !== 'function') return { skipped: 'Telephony is off or this project has no Twilio connection' };
  const st = await channelSettings(scope.workspaceId);
  if (await lookupsToday(scope.workspaceId) >= st.lookup_daily_cap) return { skipped: `The daily lookup limit (${st.lookup_daily_cap}) is reached` };
  let raw;
  try { raw = await p.lookupNumber({ e164 }); } catch (e) { return { skipped: `The lookup failed: ${String(e.message || 'error').slice(0, 120)}` }; }
  const v = W.lookupFromTwilio(raw);
  await q(`INSERT INTO crm_number_lookups (workspace_id, e164, valid, line_type, carrier, caller_name, caller_type, spam_risk, risk_score, looked_up_at) VALUES (?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE valid=VALUES(valid), line_type=VALUES(line_type), carrier=VALUES(carrier), caller_name=VALUES(caller_name), caller_type=VALUES(caller_type), spam_risk=VALUES(spam_risk), risk_score=VALUES(risk_score), looked_up_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, e164, v.valid, v.line_type, v.carrier, v.caller_name, v.caller_type, v.spam_risk, v.risk_score]);
  return { row: await one('SELECT * FROM crm_number_lookups WHERE workspace_id=? AND e164=?', [scope.workspaceId, e164]), fresh: true };
}
export const publicLookup = (r) => r && ({ e164: r.e164, display: R.pretty(r.e164), valid: !!Number(r.valid), line_type: r.line_type, carrier: r.carrier, caller_name: r.caller_name, caller_type: r.caller_type, spam_risk: r.spam_risk, risk_score: r.risk_score === null ? null : Number(r.risk_score), looked_up_at: r.looked_up_at });

// Recent inbound callers with what we know about them. Restricted logins (assigned-only) pass `own` ({ sql, args } on alias c) and see only their contacts' calls.
export async function recentCallers(scope, own = { sql: '', args: [] }) {
  const rows = await q(`SELECT s.peer, COUNT(*) AS calls, MAX(s.started_at) AS last_call, c.id AS contact_id, c.name AS contact_name, l.line_type, l.carrier, l.caller_name, l.spam_risk, l.risk_score
    FROM crm_call_sessions s LEFT JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id
    LEFT JOIN crm_number_lookups l ON l.workspace_id=s.workspace_id AND l.e164=s.peer
    WHERE s.workspace_id=? AND s.project_id=? AND s.direction='inbound' AND s.peer<>''${own.sql}
    GROUP BY s.peer, c.id, c.name, l.line_type, l.carrier, l.caller_name, l.spam_risk, l.risk_score ORDER BY last_call DESC LIMIT 100`, [scope.workspaceId, scope.projectId, ...own.args]);
  return rows.map((r) => ({ ...r, calls: Number(r.calls), display: R.pretty(r.peer), risk_score: r.risk_score === null ? null : Number(r.risk_score) }));
}

// ---------- first send (D-A1-103) ----------
async function priorSend(workspaceId, contactId, channels) {
  return !!(await one(`SELECT m.id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
    WHERE m.workspace_id=? AND v.contact_id=? AND m.direction='outbound' AND m.channel IN (${channels.map(() => '?').join(',')}) AND m.status IN ('sending','sent','delivered','read') LIMIT 1`, [workspaceId, contactId, ...channels]));
}
export async function holdMessage(scope, messageId, why) {
  await q("UPDATE crm_messages SET status='blocked', blocked_reason=?, queued_until=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND status IN ('draft','blocked','queued')", [String(why).slice(0, 200), messageId, scope.workspaceId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) SELECT workspace_id, project_id, ?, 'message.blocked', id, ? FROM crm_messages WHERE id=? AND workspace_id=?", [scope.userId ?? null, String(why).slice(0, 500), messageId, scope.workspaceId]);
  return { id: messageId, status: 'blocked', reason: why, sent: false };
}
// Before the first text to a contact. null = go ahead. Never calls a carrier unless the workspace switched the check on.
export async function firstTextCheck(scope, messageId) {
  const st = await channelSettings(scope.workspaceId);
  if (!st.phone_check) return null;
  const paused = await workspaceHold(scope.workspaceId, 'crm_outbound_sms');
  const m = await one(`SELECT m.id, m.destination, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
    WHERE m.id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND m.channel='sms' AND m.status IN ('draft','blocked')`, [messageId, scope.workspaceId, scope.projectId]);
  if (!m || await priorSend(scope.workspaceId, m.contact_id, ['sms', 'whatsapp'])) return null;
  if (paused) return paused;
  const e164 = R.toE164(m.destination) || m.destination;
  let row = await cachedLookup(scope.workspaceId, e164);
  if (!row) { try { row = (await lookupNumber(scope, e164)).row || null; } catch { row = null; } }
  const d = W.textDecision({ phone: m.destination, lookup: row, blockLandline: !!st.block_landline });
  return d.ok ? null : d.reason;
}

let resolveMx = (d) => dns.resolveMx(d);
export function setMxResolver(fn) { resolveMx = fn || ((d) => dns.resolveMx(d)); }
// Before the first email to a contact. The address is checked once (syntax, typos, a mail server for the domain) and the answer is kept 30 days.
export async function firstEmailCheck(workspaceId, messageId, projectId = null) {
  const st = await channelSettings(workspaceId);
  if (!st.email_check) return null;
  const m = await one(`SELECT m.id, m.destination, m.project_id, m.source_type, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
    WHERE m.id=? AND m.workspace_id=?${projectId ? ' AND m.project_id=?' : ''} AND m.direction='outbound' AND m.channel='email' AND m.status IN ('draft','blocked','queued')`, projectId ? [messageId, workspaceId, projectId] : [messageId, workspaceId]);
  if (!m || await priorSend(workspaceId, m.contact_id, ['email'])) return null;
  const paused = await emailHold(workspaceId, m.source_type);
  if (paused) return paused;
  const target = String(m.destination || '').trim().toLowerCase().slice(0, 254);
  let hit = await one(`SELECT result, reason FROM crm_send_checks WHERE workspace_id=? AND channel='email' AND target=? AND checked_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 30 DAY)`, [workspaceId, target]);
  if (!hit) {
    const r = await validateAddress(target, { resolveMx });
    // "unknown" (the domain could not be checked right now) is not stored, so the next send tries again.
    if (r.result !== 'unknown') await q("INSERT INTO crm_send_checks (workspace_id, channel, target, result, reason, checked_at) VALUES (?,?,?,?,?,CURRENT_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE result=VALUES(result), reason=VALUES(reason), checked_at=CURRENT_TIMESTAMP(3)", [workspaceId, 'email', target, r.result, String(r.reason || '').slice(0, 200)]);
    hit = r;
  }
  const d = W.emailDecision(hit);
  return d.ok ? null : d.reason;
}

// ---------- inbound caller lookup (D-A1-109) ----------
// Called from the inbound call handler; waits at most `waitMs` so a slow carrier never delays the call. Errors are swallowed.
export async function noteInboundCaller(number, from, { waitMs = 2500 } = {}) {
  try {
    const st = await channelSettings(number.workspace_id);
    if (!st.inbound_lookup || !from) return null;
    const work = lookupNumber({ workspaceId: number.workspace_id, projectId: number.project_id }, from).then((r) => r.row || null).catch(() => null);
    return await Promise.race([work, new Promise((r) => setTimeout(() => r(null), waitMs))]);
  } catch { return null; }
}

// ---------- port-in (D-A1-110) ----------
const portSeal = (workspaceId, id) => `crm_port:${workspaceId}:${id}`;
const PORT_COLS = 'id, e164, status, current_carrier, account_name, service_address, target_date, loa_name, loa_signed_at, provider_sid, provider_status, last_error, number_id, created_at, updated_at';
export async function listPorts(scope) {
  const rows = await q(`SELECT ${PORT_COLS}, (secret IS NOT NULL) AS has_secret FROM crm_port_requests WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), display: R.pretty(r.e164), has_secret: !!Number(r.has_secret) }));
}
const portRow = async (db, scope, id) => {
  const r = await db.get('SELECT * FROM crm_port_requests WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Port request'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Port request not found');
  return r;
};
export async function savePort(scope, input) {
  const c = W.cleanPort(input);
  if (c.error) fail(400, c.error);
  const v = c.value;
  return tx(async (db) => {
    let id;
    if (input.port_id) {
      const row = await portRow(db, scope, input.port_id);
      if (row.status !== 'draft') fail(409, 'Only a draft can be edited');
      id = Number(row.id);
      await db.run('UPDATE crm_port_requests SET e164=?, current_carrier=?, account_name=?, service_address=?, target_date=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [v.e164, v.current_carrier, v.account_name, v.service_address, v.target_date, id, scope.workspaceId]);
    } else {
      if (await db.get("SELECT id FROM crm_phone_numbers WHERE workspace_id=? AND e164=? AND status<>'released'", [scope.workspaceId, v.e164])) fail(409, 'That number is already on one of your projects');
      if (await db.get("SELECT id FROM crm_port_requests WHERE workspace_id=? AND e164=? AND status IN ('draft','submitted','in_review','scheduled')", [scope.workspaceId, v.e164])) fail(409, 'A port for that number is already open');
      const r = await db.run('INSERT INTO crm_port_requests (workspace_id, project_id, e164, current_carrier, account_name, service_address, target_date, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, v.e164, v.current_carrier, v.account_name, v.service_address, v.target_date, scope.userId ?? null]);
      id = Number(r.insertId);
    }
    if (v.secret) await db.run('UPDATE crm_port_requests SET secret=? WHERE id=? AND workspace_id=?', [JSON.stringify(seal(v.secret, portSeal(scope.workspaceId, id))), id, scope.workspaceId]);
    await activity(db, scope, input.port_id ? 'phone.port.updated' : 'phone.port.created', id, v.e164);
    return { id };
  });
}
// The owner has read the letter of authorization, typed their full name and filed the port in their Twilio account (RankHub does not
// upload the bill or the letter). The Twilio request SID lets RankHub read the status from then on.
export async function markPortFiled(scope, input) {
  const loa = String(input.loa_name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
  if (loa.length < 3) fail(400, 'Type your full name to authorize the move (letter of authorization)');
  const sid = String(input.provider_sid ?? '').trim();
  if (!/^[A-Za-z0-9]{20,40}$/.test(sid)) fail(400, 'Paste the port request SID that Twilio gave you (letters and digits)');
  return tx(async (db) => {
    const r = await portRow(db, scope, input.port_id);
    if (r.status !== 'draft') fail(409, 'This port was already marked as filed');
    await db.run("UPDATE crm_port_requests SET status='submitted', provider_sid=?, loa_name=?, loa_signed_at=CURRENT_TIMESTAMP, last_error='', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [sid, loa, r.id, scope.workspaceId]);
    await activity(db, scope, 'phone.port.filed', r.id, r.e164);
    return { id: Number(r.id), status: 'submitted' };
  });
}
export async function refreshPort(scope, input) {
  const r = await one('SELECT * FROM crm_port_requests WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.port_id, 'Port request'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Port request not found');
  if (!W.PORT_OPEN.has(r.status) || r.status === 'draft') return { id: Number(r.id), status: r.status, changed: false };
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p || typeof p.getPortStatus !== 'function') fail(409, 'Telephony is off or this project has no Twilio connection');
  let res;
  try { res = await p.getPortStatus(r.provider_sid); }
  catch (e) { await q('UPDATE crm_port_requests SET last_error=? WHERE id=? AND workspace_id=?', [String(e.message || '').slice(0, 255), r.id, scope.workspaceId]); fail(502, `Twilio did not answer: ${String(e.message || '').slice(0, 120)}`); }
  const status = W.portStateFrom(res.status);
  await q('UPDATE crm_port_requests SET status=?, provider_status=?, last_error=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [status, String(res.status || '').slice(0, 60), String(res.failure_reason || '').slice(0, 255), r.id, scope.workspaceId]);
  return { id: Number(r.id), status, provider_status: res.status || '', changed: status !== r.status };
}
// The number arrived: add it to the project like any existing number (default preferences apply) and point the owner at the webhook addresses.
export async function completePort(scope, input) {
  const r = await one('SELECT * FROM crm_port_requests WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.port_id, 'Port request'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Port request not found');
  if (r.number_id) fail(409, 'This number was already added');
  if (r.status !== 'completed') fail(409, 'Add the number once the carrier reports the move as completed. Press Check status.');
  const added = await P.addNumber(scope, { e164: r.e164, source: 'ported', label: input.label || '' });
  await q('UPDATE crm_port_requests SET number_id=? WHERE id=? AND workspace_id=?', [added.id, r.id, scope.workspaceId]);
  const n = await P.getNumber(scope, added.id);
  return { number_id: Number(added.id), urls: { sms: P.webhookUrl(n, 'sms'), voice: P.webhookUrl(n, 'voice'), status: P.webhookUrl(n, 'status') } };
}
export async function cancelPort(scope, input) {
  const res = await q("UPDATE crm_port_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND status IN ('draft','submitted','in_review','scheduled')", [idOf(input.port_id, 'Port request'), scope.workspaceId, scope.projectId]);
  if (!res.affectedRows) fail(404, 'Port request not found');
  return { cancelled: true };
}

// ---------- move a number to another project or sub-account (D-A1-110) ----------
// Within the workspace (project to project), or from an agency to one of its own sub-accounts. A move to a sub-account also moves the
// number between Twilio accounts, which Twilio allows only inside one account family; it needs the sub-account's own Twilio connection.
// The webhook address changes (new token), the number leaves its pool and phone menu (those belong to the old project), and past calls stay put.
export async function moveNumber(scope, input) {
  if (!flag(input.confirm)) fail(400, 'Confirm the move: calls and texts to this number start going to the other project');
  // The target must be a project of this workspace or of one of its own sub-accounts; anything else looks like no project at all.
  const target = await one('SELECT id, workspace_id FROM projects WHERE id=? AND (workspace_id=? OR workspace_id IN (SELECT id FROM workspaces WHERE parent_workspace_id=?))', [idOf(input.to_project_id, 'Project'), scope.workspaceId, scope.workspaceId]);
  if (!target) fail(404, 'Project not found');
  const toWs = Number(target.workspace_id);
  const n = await P.getNumber(scope, input.number_id);
  if (Number(target.id) === scope.projectId) fail(400, 'The number is already on that project');
  if (n.status !== 'active') fail(409, 'Only an active number can be moved');
  if (await one('SELECT id FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND e164=? AND status<>\'released\'', [toWs, target.id, n.e164])) fail(409, 'That number is already on the other project');
  let carrier = 'unchanged'; // the number stays in the same Twilio account
  const urlsFor = (token) => ({ smsUrl: P.webhookUrl({ token }, 'sms'), voiceUrl: P.webhookUrl({ token }, 'voice'), statusUrl: P.webhookUrl({ token }, 'status') });
  const token = crypto.randomBytes(16).toString('hex');
  if (toWs !== scope.workspaceId) {
    // Twilio: the number's account changes to the sub-account's. Both connections must exist, and it is done before our own rows change.
    if (!n.provider_sid) fail(409, 'This number has no Twilio number SID, so it cannot be moved between accounts here. Move it in Twilio and add it to the other account.');
    const src = await providerFor(scope.workspaceId, scope.projectId);
    const dstCreds = await getCredentials(toWs, Number(target.id));
    if (!src || typeof src.moveNumberToAccount !== 'function' || !dstCreds) fail(409, 'Both accounts need a Twilio connection (and telephony on) to move a number between them');
    try { await src.moveNumberToAccount({ sid: n.provider_sid, toAccountSid: dstCreds.account_sid }); } catch (e) { fail(502, `Twilio refused the move: ${String(e.message || '').slice(0, 160)}`); }
    carrier = 'moved';
  }
  await tx(async (db) => {
    const cur = await db.get('SELECT id FROM crm_phone_numbers WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [n.id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Number not found');
    await db.run("UPDATE crm_phone_numbers SET workspace_id=?, project_id=?, token=?, pool_id=NULL, ivr_id=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [toWs, target.id, token, n.id, scope.workspaceId, scope.projectId]);
    if (n.pool_id) await W92.logPoolChange(db, scope, n, n.pool_id, null); // W9.2 D-A2-066: the number leaves its pool (flag CRM_PHONE_POOL_LOG)
    await activity(db, scope, 'phone.number.moved', n.id, `${n.e164} -> project ${target.id}${toWs !== scope.workspaceId ? ' (sub-account)' : ''}`);
  });
  // Point the carrier's webhooks at the new address when we can; otherwise the owner does it by hand with the addresses shown.
  let webhooks = 'manual';
  try {
    const dst = await providerFor(toWs, Number(target.id));
    if (dst && n.provider_sid) { await dst.configureNumber({ sid: n.provider_sid, ...urlsFor(token) }); webhooks = 'updated'; }
  } catch { webhooks = 'manual'; }
  const u = urlsFor(token);
  return { moved: true, number_id: Number(n.id), carrier, webhooks, urls: { sms: u.smsUrl, voice: u.voiceUrl, status: u.statusUrl } };
}

// ---------- A2P filing (GHL-131) ----------
const needFiling = async (scope) => {
  if (!filingOn()) fail(409, 'Filing registrations from here is off on this server (CRM_A2P_FILING is not set). Register in Twilio and record the status on the Registration tab.');
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p || typeof p.submitBrand !== 'function') fail(409, 'Telephony is off or this project has no Twilio connection');
  return p;
};
export async function fileBrand(scope, input) {
  if (!flag(input.confirm)) fail(400, 'Confirm the filing: Twilio and the carriers charge registration fees');
  const c = W.cleanBrandFiling(input);
  if (c.error) fail(400, c.error);
  const p = await needFiling(scope);
  let res;
  try { res = await p.submitBrand(c.value); } catch (e) { fail(502, `Twilio refused the brand: ${String(e.message || '').slice(0, 200)}`); }
  await P.saveRegistration(scope, { kind: 'a2p_brand', status: R.regStatusFrom(res.status), provider_sid: res.sid, legal_name: String(input.legal_name || '').slice(0, 120), note: 'Filed from RankHub' });
  return { brand_sid: res.sid, status: R.regStatusFrom(res.status) };
}
export async function fileCampaign(scope, input) {
  if (!flag(input.confirm)) fail(400, 'Confirm the filing: Twilio and the carriers charge campaign fees');
  const c = W.cleanCampaignFiling(input);
  if (c.error) fail(400, c.error);
  const p = await needFiling(scope);
  let res;
  try { res = await p.submitCampaign(c.value); } catch (e) { fail(502, `Twilio refused the campaign: ${String(e.message || '').slice(0, 200)}`); }
  // The status refresh reads the campaign by messaging service, so that SID is what the registration keeps.
  await P.saveRegistration(scope, { kind: 'a2p_campaign', status: R.regStatusFrom(res.status), provider_sid: c.value.messaging_service_sid, use_case: c.value.use_case, sample_message: c.value.message_samples[0].slice(0, 320), note: 'Filed from RankHub' });
  return { campaign_sid: res.sid, status: R.regStatusFrom(res.status), messaging_service_sid: c.value.messaging_service_sid };
}
