// src/field/job-task-list.js — Roofr RX-w1-33 (migration 509): the job page's inline task list. It sits on the existing task
// store (crm_tasks through src/crm/tasks-extra.js and tasks-w12.js), not a second one. Quick add ("What needs to get done?"),
// edit (due date, Blocking), delete (kept in the trash like the Tasks page), and ordering (drag, or Move up / Move down).
// Every statement carries workspace_id and project_id, and a task id must belong to the job in the form (404 otherwise), so a
// task of another job, project or workspace is never touched. An assigned-only login reaches only the jobs it may see
// (requireJobAccess); the permission (jobs.edit) is checked by the caller in src/tools/field-jn105.js.
import { q } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import * as tk from '../crm/tasks-extra.js';
import * as tw from '../crm/tasks-w12.js';
import { requireJobAccess } from './job-access.js';

const flag = v => ['1', 'true', 'on', 'yes', true, 1].includes(v);

// The job in this project (404 when it is elsewhere or the login may not see it) and, when taskId is given, the task on it.
// db: a transaction handle (the task row is then read FOR UPDATE).
export async function jobTaskRow(scope, jobId, taskId, db = null) {
  const get = db ? (sql, args) => db.get(sql, args) : async (sql, args) => (await q(sql, args))[0];
  const jid = idOf(jobId, 'Job');
  const job = await get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jid, scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, jid, 'Job not found', db);
  if (taskId === undefined || taskId === null || taskId === '') return { job };
  const task = await get(`SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? AND job_id=?${db ? ' FOR UPDATE' : ''}`, [idOf(taskId, 'Task'), scope.workspaceId, scope.projectId, jid]);
  if (!task) fail(404, 'Task not found');
  return { job, task };
}

// Quick add: a title, optionally a due date and Blocking. Goes to the bottom of the list. No customer needed (an internal task).
export async function quickAdd(scope, input = {}) {
  const jid = idOf(input.job_id, 'Job');
  await jobTaskRow(scope, jid);
  const made = await tk.createTaskFull(scope, { job_id: jid, title: input.title, due_date: input.due_date, internal: '1', assignee_id: input.assignee_id ?? '' });
  const [top] = await q('SELECT COALESCE(MAX(sort_order), 0) AS n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND job_id=?', [scope.workspaceId, scope.projectId, jid]);
  await q('UPDATE crm_tasks SET sort_order=?, is_blocking=? WHERE id=? AND workspace_id=? AND project_id=? AND job_id=?',
    [Number(top.n) + 1, flag(input.is_blocking) ? 1 : 0, made.id, scope.workspaceId, scope.projectId, jid]);
  return { id: made.id, job_id: jid };
}

// Pencil edit: due date (blank clears it), Blocking (1 / 0), and the title when sent. What is not sent is left as it is.
export async function editTask(scope, input = {}) {
  const { task } = await jobTaskRow(scope, input.job_id, input.task_id);
  const patch = { task_id: task.id };
  if (input.due_date !== undefined) patch.due_date = input.due_date;
  if (input.title !== undefined) patch.title = input.title;
  if (patch.due_date !== undefined || patch.title !== undefined) await tk.updateTaskFull(scope, patch);
  if (input.is_blocking !== undefined) {
    await q('UPDATE crm_tasks SET is_blocking=? WHERE id=? AND workspace_id=? AND project_id=? AND job_id=?',
      [flag(input.is_blocking) ? 1 : 0, task.id, scope.workspaceId, scope.projectId, task.job_id]);
  }
  return { id: task.id, job_id: Number(task.job_id) };
}

// Delete keeps a copy in the trash (restorable from the Tasks page). Owner or admin, or the task's assignee or creator.
export async function removeTask(scope, input = {}, { manager = false } = {}) {
  const { task } = await jobTaskRow(scope, input.job_id, input.task_id);
  return tw.deleteTaskKeep(scope, { task_id: task.id, confirm: '1' }, { manager });
}

// The job's open top-level tasks in display order (the same order tasksForJob lists them in). Locks the rows.
async function openTopIds(db, scope, jobId) {
  const rows = await db.all(`SELECT id FROM crm_tasks WHERE workspace_id=? AND project_id=? AND job_id=? AND completed_at IS NULL AND parent_task_id IS NULL
    ORDER BY sort_order IS NULL, sort_order, due_at IS NULL, due_at, id DESC FOR UPDATE`, [scope.workspaceId, scope.projectId, jobId]);
  return rows.map(r => Number(r.id));
}
async function renumber(db, scope, jobId, ids) {
  for (let i = 0; i < ids.length; i++) {
    await db.run('UPDATE crm_tasks SET sort_order=? WHERE id=? AND workspace_id=? AND project_id=? AND job_id=?', [i + 1, ids[i], scope.workspaceId, scope.projectId, jobId]);
  }
}

// Move up / Move down (the buttons that work without a script): swaps with the next open task on that side.
export async function moveTask(scope, input = {}) {
  const dir = String(input.direction ?? '');
  if (!['up', 'down'].includes(dir)) fail(400, 'Move up or down');
  return tx(async db => {
    const { task } = await jobTaskRow(scope, input.job_id, input.task_id, db);
    if (task.completed_at || task.parent_task_id) fail(400, 'Only an open task can be moved');
    const ids = await openTopIds(db, scope, task.job_id);
    const at = ids.indexOf(Number(task.id)); const to = dir === 'up' ? at - 1 : at + 1;
    if (at < 0 || to < 0 || to >= ids.length) return { id: task.id, moved: false };
    [ids[at], ids[to]] = [ids[to], ids[at]];
    await renumber(db, scope, task.job_id, ids);
    return { id: task.id, moved: true };
  });
}

// Drag: `order` lists the job's open top-level task ids in their new order. It must be exactly the set on the job now,
// otherwise the list changed under the page (409) and nothing moves.
export async function reorderTasks(scope, input = {}) {
  const raw = Array.isArray(input.order) ? input.order : String(input.order ?? '').split(',');
  const order = raw.map(x => String(x).trim()).filter(Boolean).map(x => idOf(x, 'Task'));
  if (!order.length) fail(400, 'Nothing to reorder');
  if (new Set(order).size !== order.length) fail(400, 'The order lists a task twice');
  return tx(async db => {
    const { job } = await jobTaskRow(scope, input.job_id, undefined, db);
    const now = await openTopIds(db, scope, job.id);
    if (now.length !== order.length || [...now].sort((a, b) => a - b).join() !== [...order].sort((a, b) => a - b).join()) fail(409, 'This task list changed. Refresh before reordering.');
    await renumber(db, scope, job.id, order);
    return { job_id: Number(job.id), count: order.length };
  });
}
