// GoHighLevel parity lane C (2026-11-13), D-A2-018: spam callers, the parts W10.5 (spam.js, D-A6-110) left out.
//   safe list      numbers that are never rejected as spam, even when marked, and that cannot be marked.
//   repeat rule    the owner's own rule "more than N calls in M minutes from one number": the next call from that number is rejected
//                  and the number is marked as spam (it shows on the Calls tab with Unmark). Blank = no rule; RankHub has no default.
//                  A project's own numbers, staff phones and contacts are never blocked by the rule (spam.js refusalFor). A contact the
//                  phone system itself made from an earlier unknown call (source inbound_call) is protected too once anyone has worked
//                  it (a deal, appointment, note, task, owner or an edit); every matching contact is checked, not only the first. Only
//                  calls that were let through count, and only those after the number's last rejection, so Unmark gives a clean start.
// Acts only when CRM_SPAM_CALLERS=1 (the reject path) AND CRM_SPAM_SAFE_LIST=1. Owner or admin changes (the page checks the role; API
// keys never hold admin). The inbound check FAILS OPEN: any error lets the call through as before. Every query names workspace and
// project. Nothing here places a call or sends anything.
import { config } from '../../config.js';
import { q, one } from '../../db.js';
import { fail, activity } from '../store.js';
import { refusalFor, spamOn } from './spam.js';
import * as R from './rules.js';

export const safeListOn = () => spamOn() && config.crm?.spamSafeList === true;
function requireOn() { if (!safeListOn()) fail(403, 'The spam safe list and repeat-caller rule are off on this server (CRM_SPAM_CALLERS and CRM_SPAM_SAFE_LIST).'); }
function numberOf(v) { const e = R.toE164(String(v || '')); if (!e) fail(400, 'That is not a valid phone number'); return e; }

// ---------- safe list ----------
export async function listSafe(scope) {
  return q('SELECT e164, added_at FROM crm_spam_safe_numbers WHERE workspace_id=? AND project_id=? ORDER BY added_at DESC LIMIT 500', [scope.workspaceId, scope.projectId]);
}
export async function addSafe(scope, input) {
  requireOn();
  const e164 = numberOf(input.peer);
  await q('INSERT IGNORE INTO crm_spam_safe_numbers (workspace_id, project_id, e164, added_by) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, e164, scope.userId ?? null]);
  await activity({ run: q }, scope, 'phone.spam.safe_added', null, e164);
  return { e164, safe: true };
}
export async function removeSafe(scope, input) {
  requireOn();
  const e164 = numberOf(input.peer);
  await q('DELETE FROM crm_spam_safe_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [scope.workspaceId, scope.projectId, e164]);
  await activity({ run: q }, scope, 'phone.spam.safe_removed', null, e164);
  return { e164, safe: false };
}
export async function isSafe(scope, e164) {
  if (!e164) return false;
  return !!(await one('SELECT 1 AS x FROM crm_spam_safe_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [scope.workspaceId, scope.projectId, e164]));
}

// ---------- repeat-caller rule ----------
export async function getRule(scope) {
  const r = await one('SELECT repeat_max_calls, repeat_window_minutes FROM crm_spam_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return { max_calls: r?.repeat_max_calls == null ? null : Number(r.repeat_max_calls), window_minutes: r?.repeat_window_minutes == null ? null : Number(r.repeat_window_minutes) };
}
// Both blank clears the rule. Otherwise: 2 to 100 calls in 1 to 1440 minutes.
export function cleanRule(input) {
  const a = String(input.max_calls ?? '').trim(); const b = String(input.window_minutes ?? '').trim();
  if (!a && !b) return { max_calls: null, window_minutes: null };
  const max = Number(a); const win = Number(b);
  if (!Number.isInteger(max) || max < 2 || max > 100) fail(400, 'Calls is a whole number from 2 to 100 (or leave both blank for no rule)');
  if (!Number.isInteger(win) || win < 1 || win > 1440) fail(400, 'Minutes is a whole number from 1 to 1440 (or leave both blank for no rule)');
  return { max_calls: max, window_minutes: win };
}
export async function saveRule(scope, input) {
  requireOn();
  const r = cleanRule(input);
  await q(`INSERT INTO crm_spam_settings (workspace_id, project_id, repeat_max_calls, repeat_window_minutes, updated_by) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE repeat_max_calls=VALUES(repeat_max_calls), repeat_window_minutes=VALUES(repeat_window_minutes), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, r.max_calls, r.window_minutes, scope.userId ?? null]);
  await activity({ run: q }, scope, 'phone.spam.rule_saved', null, r.max_calls ? `more than ${r.max_calls} calls in ${r.window_minutes} minutes` : 'no repeat-caller rule');
  return { saved: true, ...r };
}
// True when prior calls in the window already reached the rule's count, so this call is one too many. Pure.
export function repeatExceeded(priorCalls, rule) {
  return !!(rule && rule.max_calls && rule.window_minutes && Number(priorCalls) >= rule.max_calls);
}

// ---------- the inbound decision ----------
// { safe, repeat }: safe = never reject this caller; repeat = the rule rejects this call. With the flags off: no query at all.
// FAILS OPEN: on any error the answer is { safe: false, repeat: false } and the call goes on as before (spam.js still decides marks).
export async function inboundCheck(scope, from) {
  const none = { safe: false, repeat: false };
  if (!safeListOn() || !from) return none;
  try {
    if (await isSafe(scope, from)) return { safe: true, repeat: false };
    const rule = await getRule(scope);
    if (!rule.max_calls) return none;
    const prior = await one(`SELECT COUNT(*) AS n FROM crm_call_sessions s WHERE s.workspace_id=? AND s.project_id=? AND s.direction='inbound' AND s.peer=? AND s.status<>'rejected_spam'
        AND s.started_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? MINUTE)
        AND s.started_at > COALESCE((SELECT MAX(r.started_at) FROM crm_call_sessions r WHERE r.workspace_id=s.workspace_id AND r.project_id=s.project_id AND r.direction='inbound' AND r.peer=s.peer AND r.status='rejected_spam'), '1970-01-02')`,
    [scope.workspaceId, scope.projectId, from, rule.window_minutes]);
    if (!repeatExceeded(Number(prior?.n) || 0, rule)) return none;
    const refusal = await refusalFor(scope, from); // own numbers, staff phones and real contacts are never blocked by the rule
    if (refusal && (refusal.kind !== 'contact' || await protectedContact(scope, from))) return none;
    return { safe: false, repeat: true };
  } catch (e) {
    console.warn(`[crm-spam] safe list or repeat check failed, call allowed (${e && e.code ? e.code : 'error'})`);
    return none;
  }
}
// True when any contact with this number is one the rule must not block: added by a person, a form, an import or another source, or
// made by the phone system from an unknown call (source inbound_call) and worked since (owner, edit, deal, appointment, note, task, job, outbound call or message).
async function protectedContact(scope, e164) {
  const like = `%${R.digitsTail(e164, 10)}%`;
  const hit = await one(`SELECT c.id FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL
    AND (REGEXP_REPLACE(c.phone,'[^0-9]','') LIKE ? OR REGEXP_REPLACE(c.phone_mobile,'[^0-9]','') LIKE ? OR REGEXP_REPLACE(c.phone_work,'[^0-9]','') LIKE ? OR REGEXP_REPLACE(COALESCE(c.extra_phones,''),'[^0-9]','') LIKE ?)
    AND (c.source<>'inbound_call' OR c.owner_id IS NOT NULL OR c.revision>1
      OR EXISTS (SELECT 1 FROM crm_opportunities o WHERE o.workspace_id=c.workspace_id AND o.project_id=c.project_id AND o.contact_id=c.id)
      OR EXISTS (SELECT 1 FROM crm_appointments a WHERE a.workspace_id=c.workspace_id AND a.project_id=c.project_id AND a.contact_id=c.id)
      OR EXISTS (SELECT 1 FROM crm_notes n WHERE n.workspace_id=c.workspace_id AND n.contact_id=c.id)
      OR EXISTS (SELECT 1 FROM crm_tasks t WHERE t.workspace_id=c.workspace_id AND t.project_id=c.project_id AND t.contact_id=c.id)
      OR EXISTS (SELECT 1 FROM field_jobs j WHERE j.workspace_id=c.workspace_id AND j.project_id=c.project_id AND j.contact_id=c.id)
      OR EXISTS (SELECT 1 FROM crm_call_logs l WHERE l.workspace_id=c.workspace_id AND l.project_id=c.project_id AND l.contact_id=c.id AND l.direction='outbound')
      OR EXISTS (SELECT 1 FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE v.workspace_id=c.workspace_id AND v.project_id=c.project_id AND v.contact_id=c.id AND m.direction='outbound' AND m.status NOT IN ('draft','discarded','blocked')
        AND m.campaign_id IS NULL AND m.sequence_id IS NULL AND COALESCE(m.source_type,'')<>'workflow'
        AND NOT (m.created_by IS NULL AND EXISTS (SELECT 1 FROM crm_call_sessions s WHERE s.workspace_id=c.workspace_id AND s.project_id=c.project_id AND s.contact_id=c.id AND s.textback_sent=1 AND ABS(TIMESTAMPDIFF(SECOND, s.ended_at, m.created_at))<=60))))
    LIMIT 1`, [scope.workspaceId, scope.projectId, like, like, like, like]);
  return !!hit;
}
// The rule blocked a caller: mark the number (it shows on the Calls tab with Unmark). Written only by the inbound handler.
export async function autoMark(scope, e164) {
  await q('INSERT IGNORE INTO crm_spam_numbers (workspace_id, project_id, e164, marked_by) VALUES (?,?,?,NULL)', [scope.workspaceId, scope.projectId, e164]);
  await activity({ run: q }, scope, 'phone.spam.auto_marked', null, `${e164} passed the repeat-caller rule`);
}
