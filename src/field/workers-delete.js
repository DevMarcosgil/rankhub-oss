// src/field/workers-delete.js — BUG-057, worker half (round 12, track 2). "Delete" a worker (field_workers) that was
// added by mistake or by a test run, instead of only deactivating it.
// A worker is deletable only when nothing points at it: no time entries, no commissions, and (when the worker is tied to
// a login, field_workers.user_id) no job assignment of that login and no work order of a crew that login is in. Otherwise
// the delete is refused with the reason and the page offers Deactivate, which keeps every hour and dollar in place.
// The worker's own in-app reminders (field_time_reminders.worker_id) go with it; old notices keep their text.
// Every delete writes a Job Log line (field_log, no job) naming the worker. Needs time.edit (the Timesheets page gate).
import { tx, fail, idOf, activity } from '../crm/store.js';
import { writeLog } from './store.js';

const plural = (n, single, many) => `${n} ${n === 1 ? single : many}`;

// The reasons a worker cannot be deleted, as sentences ([] = deletable). db is a tx handle or { get }.
export async function workerBlockers(db, scope, w) {
  const out = [];
  const n = async (sql, args) => Number((await db.get(sql, args))?.n || 0);
  const time = await n('SELECT COUNT(*) AS n FROM field_time_entries WHERE worker_id=? AND workspace_id=?', [w.id, scope.workspaceId]);
  if (time) out.push(`${plural(time, 'time entry', 'time entries')} on jobs`);
  const comm = await n('SELECT COUNT(*) AS n FROM field_commissions WHERE worker_id=? AND workspace_id=?', [w.id, scope.workspaceId]);
  if (comm) out.push(plural(comm, 'commission', 'commissions'));
  if (w.user_id != null) {
    const asg = await n('SELECT COUNT(*) AS n FROM field_job_assignments WHERE user_id=? AND workspace_id=?', [w.user_id, scope.workspaceId]);
    if (asg) out.push(`${plural(asg, 'job assignment', 'job assignments')} of the linked login`);
    const wo = await n(`SELECT COUNT(DISTINCT o.id) AS n FROM field_work_orders o JOIN field_crew_members m ON m.crew_id=o.crew_id AND m.workspace_id=o.workspace_id
      WHERE m.user_id=? AND o.workspace_id=?`, [w.user_id, scope.workspaceId]);
    if (wo) out.push(`${plural(wo, 'work order', 'work orders')} of a crew the linked login is in`);
  }
  return out;
}

export async function deleteWorker(scope, input = {}) {
  return tx(async db => {
    const w = await db.get('SELECT * FROM field_workers WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.worker_id, 'Worker'), scope.workspaceId, scope.projectId]);
    if (!w) fail(404, 'Worker not found');
    const blockers = await workerBlockers(db, scope, w);
    if (blockers.length) {
      fail(409, `${w.name} cannot be deleted: ${blockers.join(', ')} point at this worker. Deactivate instead; it keeps their history and takes them off the Start timer list.`);
    }
    await db.run('DELETE FROM field_time_reminders WHERE worker_id=? AND workspace_id=? AND project_id=?', [w.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM field_workers WHERE id=?', [w.id]);
    await writeLog(db, scope, null, 'time', `Worker deleted: ${w.name} (no time, commissions, work orders or assignments)`, { source: 'app' });
    await activity(db, scope, 'field.worker.deleted', w.id, w.name);
    return { id: Number(w.id), name: w.name, deleted: true };
  });
}
