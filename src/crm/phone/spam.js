// src/crm/phone/spam.js — D-A6-110 (W10.5): mark a caller as spam from the phone call log. Owner or admin only (the tool
// checks the role; API keys never hold admin). The table only records the mark; an inbound call from a marked number is
// rejected in calls.js only when config.crm.spamCallers is on, and that check fails open. Every query is scoped by workspace
// and project. Nothing here sends anything.
import { q, one } from '../../db.js';
import { config } from '../../config.js';
import { fail } from '../store.js';
import * as R from './rules.js';

export const spamOn = () => config.crm.spamCallers === true;

function requireOn() {
  if (!spamOn()) fail(403, 'Caller marking is switched off for this server (CRM_SPAM_CALLERS).');
}
function numberOf(peer) {
  const e164 = R.toE164(String(peer || ''));
  if (!e164) fail(400, 'That is not a valid phone number');
  return e164;
}
const tailOf = (e164) => R.digitsTail(e164, 10);

// Why a number may not be marked: the project's own numbers (tracking, pool and forward-to) and any staff phone always
// refuse; a number of an existing contact refuses unless the owner overrides it. Returns null when it may be marked.
export async function refusalFor(scope, e164) {
  const tail = tailOf(e164);
  const own = await q('SELECT e164, forward_to FROM crm_phone_numbers WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (own.some(r => tailOf(r.e164) === tail || (r.forward_to && tailOf(r.forward_to) === tail))) return { kind: 'own' };
  const staff = await q("SELECT p.phone FROM user_profiles p JOIN users u ON u.id=p.user_id AND u.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.phone IS NOT NULL AND p.phone<>''", [scope.workspaceId]);
  if (staff.some(r => tailOf(r.phone) === tail)) return { kind: 'staff' };
  const like = `%${tail}%`;
  // Compare digits only: phones are stored as typed ("+1 555-555-0155", "(555) 555-0155").
  const contact = await one("SELECT id, name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND (REGEXP_REPLACE(phone,'[^0-9]','') LIKE ? OR REGEXP_REPLACE(phone_mobile,'[^0-9]','') LIKE ? OR REGEXP_REPLACE(phone_work,'[^0-9]','') LIKE ? OR REGEXP_REPLACE(COALESCE(extra_phones,''),'[^0-9]','') LIKE ?) ORDER BY id LIMIT 1",
    [scope.workspaceId, scope.projectId, like, like, like, like]);
  if (contact) return { kind: 'contact', contact_id: Number(contact.id), name: contact.name };
  return null;
}

export async function markSpam(scope, input = {}) {
  requireOn();
  if (!['1', 1, true, 'true', 'on'].includes(input.confirm)) fail(400, 'Tick the confirm box to mark a caller as spam. Its next call will be rejected.');
  const e164 = numberOf(input.peer);
  // Lane C D-A2-018 (CRM_SPAM_SAFE_LIST): a number on the safe list cannot be marked. Off: no query.
  if (config.crm.spamSafeList === true && await one('SELECT 1 AS x FROM crm_spam_safe_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [scope.workspaceId, scope.projectId, e164])) {
    fail(409, 'That number is on the safe list, so it cannot be marked as spam. Remove it from the safe list first.');
  }
  const refusal = await refusalFor(scope, e164);
  if (refusal?.kind === 'own') fail(409, "That is one of this project's own phone numbers (tracking, pool or forward-to), so it cannot be marked as spam.");
  if (refusal?.kind === 'staff') fail(409, "That is a staff member's phone, so it cannot be marked as spam.");
  if (refusal?.kind === 'contact' && !['1', 1, true, 'true', 'on'].includes(input.contact_override)) {
    fail(409, `That number belongs to the contact ${refusal.name}. Marking it as spam needs the owner's second confirm (tick "mark anyway").`);
  }
  await q('INSERT INTO crm_spam_numbers (workspace_id, project_id, e164, marked_by) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE marked_at=CURRENT_TIMESTAMP(3), marked_by=VALUES(marked_by)',
    [scope.workspaceId, scope.projectId, e164, scope.userId ?? null]);
  return { e164, marked: true, contact_override: refusal?.kind === 'contact' };
}

export async function unmarkSpam(scope, input = {}) {
  requireOn();
  const e164 = numberOf(input.peer);
  await q('DELETE FROM crm_spam_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [scope.workspaceId, scope.projectId, e164]);
  return { e164, marked: false };
}

// The marks for the numbers on one page only (never a capped list of every mark). Returns a Set of E.164 numbers.
export async function markedAmong(scope, peers = []) {
  const list = [...new Set(peers.filter(Boolean))];
  if (!list.length) return new Set();
  const rows = await q(`SELECT e164 FROM crm_spam_numbers WHERE workspace_id=? AND project_id=? AND e164 IN (${list.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...list]);
  return new Set(rows.map(r => r.e164));
}

// Calls rejected as spam, newest first (the Calls tab lists them with an Unmark button).
export async function listRejected(scope, limit = 50) {
  return q("SELECT peer, started_at FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND status='rejected_spam' ORDER BY started_at DESC, id DESC LIMIT ?",
    [scope.workspaceId, scope.projectId, Math.max(1, Math.min(200, Number(limit) || 50))]);
}

// True only for a number marked in this workspace and project.
export async function isSpamPeer(workspaceId, projectId, e164) {
  if (!e164) return false;
  return !!(await one('SELECT 1 AS x FROM crm_spam_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [workspaceId, projectId, e164]));
}

// The inbound-call decision. Fails OPEN: with the flag off it answers false without a query; on ANY error (missing table,
// database hiccup) it logs the error type only (never the number) and answers false, so the call goes through as before.
export async function inboundRejects(scope, from, lookup = isSpamPeer) {
  if (!spamOn() || !from) return false;
  try {
    return !!(await lookup(scope.workspaceId, scope.projectId, from));
  } catch (e) {
    console.warn(`[crm-spam] mark check failed, call allowed (${e && e.code ? e.code : 'error'})`);
    return false;
  }
}

// Record a call rejected as spam so the owner sees it. Written only by the inbound handler, under the flag.
export async function recordRejected(scope, { numberId, sid, peer }) {
  await q("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, contact_id, direction, provider_call_sid, status, peer, started_at, ended_at) VALUES (?,?,?,NULL,'inbound',?,'rejected_spam',?,CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3))",
    [scope.workspaceId, scope.projectId, numberId ?? null, sid, peer]);
}
