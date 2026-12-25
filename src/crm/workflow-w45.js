// src/crm/workflow-w45.js - GHL parity W4.5 (workflow settings and logs): the enrollment history date and status filters
// (GHL-399) and Stop on response (GHL-406). src/crm/workflows.js calls these from the history list, the definition check,
// the message send steps and the event loop. Flags in config.crm: CRM_WORKFLOW_HISTORY_FILTERS (the filter controls) and
// CRM_WORKFLOW_STOP_ON_REPLY (the setting's checkbox). The flags only show the controls. The engine reads a stored
// setting whatever the flag says, so a setting that was saved stays in force after its flag is turned off.
import { config } from '../config.js';
import { REPLY_EVENT } from './workflow-waits.js';
import { txRetry } from './store.js';

export const w45On = (key) => config.crm?.[key] === true;

// ---------- enrollment history filters (GHL-399) ----------
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
export const RUN_STATUSES = ['active', 'waiting', 'done', 'failed', 'cancelled'];
// A YYYY-MM-DD date that is a real calendar day, or null. Anything else is ignored rather than guessed.
function dayOf(v) {
  const m = DAY.exec(String(v ?? '').trim());
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== `${m[1]}-${m[2]}-${m[3]}` ? null : `${m[1]}-${m[2]}-${m[3]}`;
}
// The filters the history tab sends: from and to are UTC calendar days (inclusive), status is one of RUN_STATUSES.
export function historyFilterOf(query = {}) {
  const from = dayOf(query.from);
  let to = dayOf(query.to);
  if (from && to && to < from) to = null; // a backwards range shows nothing useful; drop the end
  const status = RUN_STATUSES.includes(String(query.status || '')) ? String(query.status) : '';
  return { from: from || '', to: to || '', status };
}
// SQL bounds for the history query: started at or after `from` 00:00, before the day after `to`.
export function historyBounds(f) {
  const out = {};
  if (f.from) out.fromTs = `${f.from} 00:00:00`;
  if (f.to) {
    const next = new Date(`${f.to}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    out.toTs = `${next.toISOString().slice(0, 10)} 00:00:00`;
  }
  return out;
}

// ---------- Stop on response (GHL-406) ----------
// Stored as definition.settings.stop_on_response = true. Only a real true counts.
export const stopOnReplyOf = (def) => def?.settings?.stop_on_response === true;
// The stop_on_response value a saved definition keeps. Flag on: the definition's own value. Flag off: only a value the stored
// definition already had is kept, so the setting stays in force and nothing with the flag off can switch it on.
// Flag off: a stored true stays true unless the save says false explicitly (an owner may turn the setting off); nothing switches it on.
export const stopValueKept = (def, priorKept) => (w45On('workflowStopOnReply') ? stopOnReplyOf(def) : priorKept === true && def?.settings?.stop_on_response !== false);

// Called when a message goes out from a run. Links the message to the run: for a workflow with the Stop on response setting (so a
// reply can be traced to it), and for every workflow run when CRM_WORKFLOW_RUN_LINKS is on (D-A3-016). Otherwise it does nothing, so
// the SQL for those workflows is unchanged.
export async function linkRunMessage(db, workspaceId, messageId, run, def) {
  if (!messageId || !(stopOnReplyOf(def) || w45On('workflowRunLinks'))) return;
  await db.run('UPDATE crm_messages SET workflow_run_id=?, workflow_step_seq=? WHERE id=? AND workspace_id=?', [run.id, Number(run.seq) || 0, messageId, workspaceId]);
}

// The stop for a reply. Called inside the reply's own transaction, it only registers the work: the check runs after that
// transaction commits, in its own transaction (db.after, as resumeWaiters does). So nothing here can hold a lock the inbound
// message needs, and an error here can never roll back or hide the inbound message. Calls and replies from no one are skipped.
export function stopOnReplyAfterCommit(db, scope, contactId, payload) {
  if (contactId == null || payload?.channel === 'call') return undefined;
  const job = async () => {
    try {
      // txRetry: under innodb_snapshot_isolation a run committed between the unlocked read and the locking read gives 1020; the job is database-only and safe to repeat
      await txRetry((t) => stopRunsOnReply(t, scope, contactId, payload));
    } catch (e) {
      console.error('workflow stop-on-response failed:', e.message);
    }
    return 0;
  };
  if (typeof db?.after === 'function') { db.after(job); return undefined; }
  return job();
}

// The check itself. Runs in its own transaction (see stopOnReplyAfterCommit). Each candidate run is locked before it is read,
// so the status change and the step-log sequence number come from the same locked row. A run is stopped only when it wrote a
// message to the contact that was not blocked or discarded. A wait that this reply satisfied is not stopped.
export async function stopRunsOnReply(db, scope, contactId, payload) {
  if (contactId == null || payload?.channel === 'call') return 0;
  const runs = await db.all(`SELECT r.id, v.definition
    FROM crm_workflow_runs r JOIN crm_workflow_versions v ON v.id=r.version_id AND v.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.contact_id=? AND r.status IN ('active','waiting') ORDER BY r.id LIMIT 200`,
  [scope.workspaceId, scope.projectId, contactId]);
  let stopped = 0;
  for (const c of runs) {
    const def = typeof c.definition === 'string' ? JSON.parse(c.definition || '{}') : (c.definition || {});
    if (!stopOnReplyOf(def)) continue;
    const r = await db.get('SELECT id, seq, current_step, status, wait_event, wait_result FROM crm_workflow_runs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE',
      [c.id, scope.workspaceId, scope.projectId]);
    if (!r || !['active', 'waiting'].includes(r.status)) continue;
    if (r.wait_event === REPLY_EVENT && r.wait_result === 'event') continue;
    const sent = await db.get("SELECT id FROM crm_messages WHERE workspace_id=? AND project_id=? AND workflow_run_id=? AND direction='outbound' AND status NOT IN ('blocked','discarded') LIMIT 1",
      [scope.workspaceId, scope.projectId, r.id]);
    if (!sent) continue;
    const upd = await db.run(`UPDATE crm_workflow_runs SET status='cancelled', wait_event=NULL, wait_step_id=NULL, wait_timeout_step=NULL, wait_result=NULL, next_run_at=NULL, seq=seq+1, updated_at=CURRENT_TIMESTAMP(3)
      WHERE id=? AND workspace_id=? AND project_id=? AND status IN ('active','waiting')`, [r.id, scope.workspaceId, scope.projectId]);
    if (!upd.affectedRows) continue;
    await db.run('INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, r.id, Number(r.seq) || 0, r.current_step || '', 'stop_on_response', 'stopped', 'The contact replied to a message from this workflow, so the run stopped']);
    stopped++;
  }
  return stopped;
}

// The Settings form sends stop_on_response (a hidden 0 plus the checkbox 1) only when the flag is on. With the flag off, or the
// field absent, the draft is returned unchanged, so a save from an older page keeps the stored setting.
export function stopOnReplySetting(def, input) {
  const raw = input?.stop_on_response;
  if (!w45On('workflowStopOnReply') || raw === undefined) return def;
  const last = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  const on = last === true || String(last) === '1';
  const { stop_on_response: prior, ...rest } = def?.settings || {};
  void prior;
  const settings = on ? { ...rest, stop_on_response: true } : rest;
  return { ...def, settings: Object.keys(settings).length ? settings : undefined };
}
