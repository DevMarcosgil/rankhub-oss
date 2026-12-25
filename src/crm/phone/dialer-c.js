// GoHighLevel parity lane C (2026-11-13), the power dialer.
//   GHL-769   CRM_DIALER_OUTCOMES: finish a queue item with a call outcome (the workspace's call outcome labels, Contacts > Call Log), a
//             note and minutes. They go on the call log: on the phone-system call this person placed to the contact since it was queued
//             (at once when it ended, or by the end-of-call webhook when it is still up), or on a new call log row when there is none (the
//             same logCall as Contacts > Call Log). The Call Details trigger fires with the outcome on each path. The page then shows the next contact as "Up next"; nothing dials by itself, the person
//             presses Call (or Call from my phone). Workflow "Manual action" call tasks can be put in the queue; finishing the queue item
//             closes the task (done or skipped) with the outcome as its note.
//   D-A2-067  CRM_SIM_CALL_LOG: log a call made from the person's own phone (a tel: link on the page); see logSimCall.
// Every query is scoped by workspace and project. Nothing here places a call, sends anything or calls a carrier.
import { config } from '../../config.js';
import { q, one } from '../../db.js';
import { tx, fail, str, idOf } from '../store.js';
import * as CL from '../calls.js';
import { emitEvent } from '../events.js';
import * as MA from '../manual-actions.js';
import * as R from './rules.js';

export const outcomesOn = () => config.crm?.dialerOutcomes === true;
export const simCallOn = () => config.crm?.simCallLog === true;

async function outcomeId(scope, value) {
  if (value === undefined || value === null || value === '') return null;
  const d = await one('SELECT id, label FROM crm_call_dispositions WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(value, 'Outcome'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Outcome not found');
  return d;
}

// The queue as the page shows it with outcomes on: each item with its workflow task script, and the first one as "up next".
export async function queueView(scope, rows) {
  const ids = rows.map((r) => Number(r.manual_action_id)).filter(Boolean);
  const tasks = new Map();
  if (ids.length) {
    const found = await q(`SELECT a.id, a.script, a.due_at, w.name AS workflow_name FROM crm_manual_actions a LEFT JOIN crm_workflows w ON w.id=a.workflow_id AND w.workspace_id=a.workspace_id
      WHERE a.workspace_id=? AND a.project_id=? AND a.id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
    for (const t of found) tasks.set(Number(t.id), t);
  }
  return rows.map((r) => ({ ...r, tel: R.toE164(r.contact_phone) || '', task: r.manual_action_id ? tasks.get(Number(r.manual_action_id)) || null : null }));
}

// Same rule as logCall (Contacts > Call Log), checked here first so a bad value is refused before anything changes.
export function minutesOf(v) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 600) fail(400, 'Call length is 0 to 600 minutes');
  return n;
}

// Finish one queue item with an outcome. status: done or skipped. Returns the next queued item (or null).
// A call is written down when the person says they made one: an outcome, a note or minutes with status done.
//   - a phone-system call they placed that already ended has its log: the outcome, note and (when the carrier gave none) the length go on it,
//     and the Call Details trigger fires once more with the outcome;
//   - one still up (the end-of-call webhook has not come yet): the outcome waits on the queue item and the webhook writes it on the one log it
//     creates (applyPending), so a call is never logged twice;
//   - no phone-system call (their own phone, or a call made elsewhere): a new log, the same logCall as Contacts > Call Log.
export async function finishWithOutcome(scope, input, { manager = false } = {}) {
  if (!outcomesOn()) fail(409, 'Call outcomes in the dialer are off on this server (CRM_DIALER_OUTCOMES is not set).');
  const status = ['done', 'skipped'].includes(input.status) ? input.status : fail(400, 'Status is done or skipped');
  const note = str(input.note, { max: 500, label: 'Note' });
  const minutes = status === 'done' ? minutesOf(input.duration_minutes) : 0;
  const item = await one("SELECT * FROM crm_dial_queue WHERE id=? AND workspace_id=? AND project_id=? AND status='queued'", [idOf(input.queue_id, 'Queue item'), scope.workspaceId, scope.projectId]);
  if (!item) fail(404, 'Queue item not found');
  const outcome = await outcomeId(scope, input.disposition_id);
  const logIt = status === 'done' && !!(outcome || note || minutes > 0);
  if (logIt) {
    const c = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [item.contact_id, scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'The contact of this queue item no longer exists. Skip it instead.');
  }
  // A workflow call task closes only for its assignee or an owner/admin (manual-actions.js finish). Refuse before the item is used up, so it
  // is never consumed while the task stays open (and queued again for a second call).
  if (item.manual_action_id && !manager) {
    const a = await one('SELECT assignee_id FROM crm_manual_actions WHERE id=? AND workspace_id=? AND project_id=?', [item.manual_action_id, scope.workspaceId, scope.projectId]);
    if (a && Number(a.assignee_id) !== Number(scope.userId)) fail(403, 'This is a workflow call task for someone else. Only the assignee or an owner/admin can finish it.');
  }
  // Claim the item first, so two presses cannot log the call twice.
  const claimed = await q("UPDATE crm_dial_queue SET status=?, attempts=attempts+1, last_attempt_at=CURRENT_TIMESTAMP(3), outcome_id=?, outcome_note=?, outcome_sec=? WHERE id=? AND workspace_id=? AND project_id=? AND status='queued'",
    [status, outcome ? outcome.id : null, note, logIt && minutes > 0 ? Math.round(minutes * 60) : null, item.id, scope.workspaceId, scope.projectId]);
  if (!claimed.affectedRows) fail(409, 'This queue item was already finished.');
  let callLogId = null; let waits = false;
  if (logIt) {
    try {
      let placed;
      if (item.session_id) { // the call the Call button placed for this item: only that one, however long ago it ended
        placed = await one('SELECT id, call_log_id, status, ended_at, duration_sec, TIMESTAMPDIFF(SECOND, ended_at, CURRENT_TIMESTAMP(3)) AS since_end FROM crm_call_sessions WHERE id=? AND workspace_id=? AND project_id=? AND contact_id=? AND direction=\'outbound\' AND requested_by=?', [item.session_id, scope.workspaceId, scope.projectId, item.contact_id, scope.userId ?? 0]);
        if (placed && !placed.call_log_id && placed.ended_at) placed = null; // ended and never logged: nothing to tag
      } else {
        placed = await one(`SELECT id, call_log_id, status, ended_at, duration_sec, TIMESTAMPDIFF(SECOND, ended_at, CURRENT_TIMESTAMP(3)) AS since_end FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND contact_id=? AND direction='outbound' AND requested_by=? AND started_at>=?
          AND ((call_log_id IS NOT NULL AND COALESCE(ended_at, started_at) >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 30 MINUTE)) OR (call_log_id IS NULL AND ended_at IS NULL AND started_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 4 HOUR))) ORDER BY id DESC LIMIT 1`,
        [scope.workspaceId, scope.projectId, item.contact_id, scope.userId ?? 0, item.created_at]);
      }
      // A call nobody answered cannot have lasted the minutes the person typed: that was another call (their own phone). Log it as its own.
      if (placed && minutes > 0 && ['no-answer', 'busy', 'failed', 'canceled', 'missed'].includes(String(placed.status))) placed = null;
      // An answered call much shorter than the typed minutes (voicemail picked up, then the person rang from their own phone) is not that call
      // either, but only when the own-phone call fits between this call's end and the save. Saved right after the call, the typed minutes are
      // the person's rounding of this call's length (the form has whole minutes and shows no call length): the outcome goes on this call.
      if (placed && minutes > 0 && placed.ended_at && minutes * 60 > (Number(placed.duration_sec) || 0) + 60 && Number(placed.since_end) >= minutes * 60 - 60) placed = null;
      if (placed && placed.call_log_id) {
        callLogId = Number(placed.call_log_id);
        await tagLog(scope, callLogId, outcome, note, minutes);
      } else if (placed) {
        await q('UPDATE crm_dial_queue SET session_id=? WHERE id=? AND workspace_id=? AND project_id=?', [placed.id, item.id, scope.workspaceId, scope.projectId]);
        // The webhook may have made the log between the lookup and the line above: then it is tagged here instead.
        const now = await one('SELECT call_log_id FROM crm_call_sessions WHERE id=? AND workspace_id=? AND project_id=?', [placed.id, scope.workspaceId, scope.projectId]);
        if (now?.call_log_id) {
          const done = await one('SELECT call_log_id FROM crm_dial_queue WHERE id=? AND workspace_id=? AND project_id=?', [item.id, scope.workspaceId, scope.projectId]);
          callLogId = Number(now.call_log_id);
          if (!done?.call_log_id) await tagLog(scope, callLogId, outcome, note, minutes); // else the webhook already applied it
        } else waits = true;
      } else {
        callLogId = Number((await CL.logCall(scope, { contact_id: item.contact_id, direction: 'outbound', disposition_id: outcome ? outcome.id : undefined, note, duration_minutes: input.duration_minutes })).id);
      }
      if (callLogId) await q('UPDATE crm_dial_queue SET call_log_id=? WHERE id=? AND workspace_id=? AND project_id=?', [callLogId, item.id, scope.workspaceId, scope.projectId]);
    } catch (e) { // nothing was written down: give the item back so it can be retried
      await q("UPDATE crm_dial_queue SET status='queued', attempts=GREATEST(attempts-1,0), outcome_id=NULL, outcome_note='', outcome_sec=NULL, session_id=? WHERE id=? AND workspace_id=? AND project_id=? AND call_log_id IS NULL", [item.session_id ?? null, item.id, scope.workspaceId, scope.projectId]);
      throw e;
    }
  }
  let task = null;
  if (item.manual_action_id) {
    try {
      task = await MA.finish(scope, { action_id: item.manual_action_id, outcome: status, note: [outcome?.label, note].filter(Boolean).join(': ').slice(0, 500) }, { manager });
    } catch (e) { if (!e.crm) throw e; task = { id: Number(item.manual_action_id), error: e.message }; }
  }
  const next = await one(`SELECT d.id, d.contact_id, c.name AS contact_name FROM crm_dial_queue d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.status='queued' ORDER BY d.position LIMIT 1`, [scope.workspaceId, scope.projectId]);
  return { status, outcome: outcome ? outcome.label : '', call_log_id: callLogId, ...(waits ? { waits_for_call_end: true } : {}), task, next: next || null };
}

// The dialer's Call button: tie the placed call to the first queued item of that contact (the latest press wins), so the outcome goes on this call only.
export async function linkCall(scope, contactId, sessionId) {
  await q("UPDATE crm_dial_queue SET session_id=? WHERE workspace_id=? AND project_id=? AND contact_id=? AND status='queued' ORDER BY position, id LIMIT 1", [sessionId, scope.workspaceId, scope.projectId, Number(contactId) || 0]);
}

// The call this person placed has ended and its log exists: put the outcome and note on it, and fire the Call Details trigger with the outcome.
async function tagLog(scope, logId, outcome, note, minutes) {
  await tx(async (db) => {
    const l = await db.get('SELECT * FROM crm_call_logs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [logId, scope.workspaceId, scope.projectId]);
    if (!l) return;
    const sec = Number(l.duration_sec) > 0 ? Number(l.duration_sec) : Math.round(minutes * 60);
    await db.run("UPDATE crm_call_logs SET disposition_id=?, note=LEFT(CONCAT_WS(': ', NULLIF(note,''), NULLIF(?,'')), 1000), duration_sec=? WHERE id=? AND workspace_id=? AND project_id=?",
      [outcome ? outcome.id : l.disposition_id, note, sec, l.id, scope.workspaceId, scope.projectId]);
    await emitEvent(db, scope, 'call_details', l.contact_id, { direction: l.direction, status: 'completed', outcome: outcome ? outcome.label : '', duration_sec: sec });
  });
}

// callStatus (phone/calls.js), inside its transaction: the outcome a person saved while this call was still up. pendingFor finds it before the
// log is made; applyPending writes it on the log the webhook created and returns what the Call Details event should carry.
export async function pendingFor(db, scope, session) {
  if (!outcomesOn() || session.direction !== 'outbound') return null;
  return db.get(`SELECT d.id, d.outcome_id, d.outcome_sec, o.label FROM crm_dial_queue d LEFT JOIN crm_call_dispositions o ON o.id=d.outcome_id AND o.workspace_id=d.workspace_id AND o.project_id=d.project_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.session_id=? AND d.status='done' AND d.call_log_id IS NULL ORDER BY d.id DESC LIMIT 1 FOR UPDATE`, [scope.workspaceId, scope.projectId, session.id]);
}
export async function applyPending(db, scope, pending, logId, carrierSec) {
  const sec = Number(carrierSec) > 0 ? Number(carrierSec) : Number(pending.outcome_sec) || 0;
  const d = await db.get('SELECT outcome_note FROM crm_dial_queue WHERE id=? AND workspace_id=? AND project_id=?', [pending.id, scope.workspaceId, scope.projectId]);
  await db.run("UPDATE crm_call_logs SET disposition_id=?, note=LEFT(CONCAT_WS(': ', NULLIF(note,''), NULLIF(?,'')), 1000), duration_sec=? WHERE id=? AND workspace_id=? AND project_id=?",
    [pending.outcome_id, d?.outcome_note || '', sec, logId, scope.workspaceId, scope.projectId]);
  await db.run('UPDATE crm_dial_queue SET call_log_id=? WHERE id=? AND workspace_id=? AND project_id=?', [logId, pending.id, scope.workspaceId, scope.projectId]);
  return { outcome: pending.label || '', duration_sec: sec };
}

// GHL-769: the open Manual action call tasks of workflows into the queue. A member queues their own; an owner or admin queues every
// open call task of the project. A task already in the queue, or whose contact has no phone, is skipped.
export async function queueManualCalls(scope, { manager = false } = {}) {
  if (!outcomesOn()) fail(409, 'Workflow call tasks in the dialer are off on this server (CRM_DIALER_OUTCOMES is not set).');
  const items = (await MA.listQueue(scope, { manager, who: manager ? 'all' : 'mine', status: 'open', limit: 500 })).filter((a) => a.kind === 'call');
  return tx(async (db) => {
    let pos = Number((await db.get('SELECT COALESCE(MAX(position),0) AS p FROM crm_dial_queue WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).p);
    let added = 0;
    for (const a of items) {
      if (!String(a.phone || '').trim()) continue;
      if (await db.get("SELECT id FROM crm_dial_queue WHERE workspace_id=? AND project_id=? AND manual_action_id=? AND status='queued'", [scope.workspaceId, scope.projectId, a.id])) continue;
      await db.run('INSERT INTO crm_dial_queue (workspace_id, project_id, contact_id, script_id, assignee_id, position, manual_action_id) VALUES (?,?,?,NULL,?,?,?)',
        [scope.workspaceId, scope.projectId, a.contact_id, a.assignee_id ?? scope.userId ?? null, ++pos, a.id]);
      added++;
    }
    return { added, skipped: items.length - added, open_call_tasks: items.length };
  });
}

// The latest finished queue items, for the "Recent outcomes" list.
export async function recentOutcomes(scope, limit = 20) {
  return q(`SELECT d.id, d.status, d.outcome_note, d.last_attempt_at, d.call_log_id, c.name AS contact_name, o.label AS outcome
    FROM crm_dial_queue d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
    LEFT JOIN crm_call_dispositions o ON o.id=d.outcome_id AND o.workspace_id=d.workspace_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.status IN ('done','skipped') ORDER BY d.last_attempt_at DESC, d.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Math.max(1, Math.min(100, Number(limit) || 20))]);
}

// D-A2-067: a call the person made from their own phone (tel: link), logged after they come back to the page. Same logCall as
// Contacts > Call Log (outbound, outcome, minutes, note). Nothing is dialled by RankHub.
export async function logSimCall(scope, input) {
  if (!simCallOn()) fail(409, 'Logging calls from your own phone is off on this server (CRM_SIM_CALL_LOG is not set).');
  const out = await CL.logCall(scope, { contact_id: input.contact_id, direction: 'outbound', disposition_id: input.disposition_id, duration_minutes: input.duration_minutes, note: str(input.note, { max: 1000, label: 'Note' }) || 'Called from my own phone' });
  return { id: Number(out.id), logged: true };
}
