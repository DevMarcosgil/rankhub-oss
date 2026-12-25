// src/field/roofr-blocking-tasks.js — 2026 Roofr feature:
// Blocking tasks that prevent a Field job from advancing stages until completed.

import { requireJobAccess } from './job-access.js';
import { CrmError, fail, idOf, str, txRetry } from '../crm/store.js';

export const OPEN_TASK_STATUSES = Object.freeze(['open', 'pending', 'in_progress', 'todo', 'doing']);

export function isTaskOpen(task) {
  if (!task) return false;
  if (task.completed_at) return false;
  const s = String(task.status || 'open').toLowerCase();
  return OPEN_TASK_STATUSES.includes(s);
}

/**
 * Pure gate check: determines whether a job can advance to `targetStageKey`.
 * A blocking rule with `blocks_stage_key === '*'` blocks any stage advance;
 * otherwise it blocks entering that specific stage key (case-insensitive).
 */
export function evaluateStageBlockers(tasks = [], targetStageKey = '') {
  const target = String(targetStageKey || '').trim().toLowerCase();
  const blockers = [];
  for (const t of tasks) {
    if (!t || ![true, 1, '1'].includes(t.is_blocking ?? true)) continue;
    if (!isTaskOpen(t)) continue;
    const rule = String(t.blocks_stage_key || t.blocks_stage || '*').trim().toLowerCase();
    if (rule === '*' || (target && rule === target)) {
      blockers.push({
        id: Number(t.id ?? t.task_id), task_id: t.task_id == null ? null : Number(t.task_id),
        title: String(t.title || `Task #${t.task_id ?? t.id}`),
        blocks_stage_key: rule, blocks_stage: t.blocks_stage || t.blocks_stage_key || '*',
      });
    }
  }
  return {
    allowed: blockers.length === 0, blocked: blockers.length > 0,
    blockers,
    message: blockers.length
      ? `Complete ${blockers.length} blocking task${blockers.length === 1 ? '' : 's'} before moving this job: ${blockers.map((b) => b.title).join(', ')}`
      : '',
  };
}

async function lockBlockerJob(db, scope, jobId) {
  const job = await db.get('SELECT id,archived_at,deleted_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE',
    [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id, 'Job not found', db);
  if (job.deleted_at || job.archived_at) fail(409, 'Restore this job before changing its blocking tasks.');
}

export async function setTaskBlockingRule(scope, { fieldJobId, taskId, isBlocking = true, blocksStageKey = '*' }) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Workspace and project scope are required');
  const jobId = Number(fieldJobId);
  const tId = Number(taskId);
  if (!Number.isInteger(jobId) || jobId <= 0 || !Number.isInteger(tId) || tId <= 0) {
    fail(400, 'Valid fieldJobId and taskId are required');
  }
  const stageKey = str(blocksStageKey || '*', { max: 64 }).trim() || '*';
  const blocking = [true, 1, '1', 'on', 'true'].includes(isBlocking);
  return txRetry(async db => {
    await lockBlockerJob(db, scope, jobId);
    const task = await db.get(
      `SELECT t.id FROM crm_tasks t JOIN field_jobs j
         ON j.id=t.job_id AND j.workspace_id=t.workspace_id AND j.project_id=t.project_id
       WHERE t.id=? AND t.job_id=? AND t.workspace_id=? AND t.project_id=? FOR UPDATE`,
      [tId, jobId, scope.workspaceId, scope.projectId]);
    if (!task) fail(404, 'Task not found on this job');
    await db.run(
      `INSERT INTO field_blocking_tasks (workspace_id, project_id, field_job_id, task_id, blocks_stage_key, is_blocking)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE field_job_id=VALUES(field_job_id), blocks_stage_key=VALUES(blocks_stage_key), is_blocking=VALUES(is_blocking)`,
      [scope.workspaceId, scope.projectId, jobId, tId, stageKey, blocking ? 1 : 0]);
    return db.get('SELECT * FROM field_blocking_tasks WHERE workspace_id=? AND project_id=? AND task_id=?',
      [scope.workspaceId, scope.projectId, tId]);
  });
}

async function blockerRows(db, scope, jobId) {
  return db.all(
    `SELECT b.id,b.field_job_id,b.task_id,b.blocks_stage_key,b.blocks_stage_key AS blocks_stage,b.is_blocking,
            COALESCE(NULLIF(b.title,''),t.title,'') AS title,
            CASE WHEN b.status<>'open' THEN b.status WHEN t.completed_at IS NOT NULL THEN 'done' ELSE COALESCE(t.board_status,'open') END AS status,
            COALESCE(b.completed_at,t.completed_at) AS completed_at,b.waived_reason
       FROM field_blocking_tasks b
       LEFT JOIN crm_tasks t ON t.id=b.task_id AND t.workspace_id=b.workspace_id AND t.project_id=b.project_id AND t.job_id=b.field_job_id
      WHERE b.workspace_id=? AND b.project_id=? AND b.field_job_id=? AND b.is_blocking=1
        AND (b.task_id IS NULL OR t.id IS NOT NULL) ORDER BY b.id`,
    [scope.workspaceId, scope.projectId, jobId]);
}

export async function listBlockingTasksForJob(scope, jobId) {
  return txRetry(async db => {
    const job = await db.get('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?', [scope.workspaceId, scope.projectId, jobId]);
    if (!job) return [];
    await requireJobAccess(scope, job.id, 'Job not found', db);
    return blockerRows(db, scope, jobId);
  });
}

export async function checkJobStageBlockers(scope, jobId, stage, db = null) {
  const tasks = db ? await blockerRows(db, scope, jobId) : await listBlockingTasksForJob(scope, jobId);
  return evaluateStageBlockers(tasks, stage);
}

export async function requireClearStage(db, scope, jobId, stage) {
  const result = await checkJobStageBlockers(scope, jobId, stage, db);
  if (result.blocked) {
    const error = new CrmError(409, result.message);
    error.blockers = result.blockers.map(b => ({ ...b, job_id: Number(jobId) }));
    throw error;
  }
}

export async function addBlockingTask(scope, { fieldJobId, title, blocksStage = '*', taskId = null }) {
  const jobId = idOf(fieldJobId, 'Job');
  const stage = str(blocksStage || '*', { max: 64, label: 'Stage' });
  if (taskId) return setTaskBlockingRule(scope, { fieldJobId: jobId, taskId, blocksStageKey: stage });
  const name = str(title, { min: 2, max: 180, label: 'Blocking task' });
  return txRetry(async db => {
    await lockBlockerJob(db, scope, jobId);
    const result = await db.run(
      'INSERT INTO field_blocking_tasks (workspace_id,project_id,field_job_id,title,blocks_stage_key) VALUES (?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, jobId, name, stage]);
    return { id: result.insertId, field_job_id: jobId, title: name, blocks_stage: stage, status: 'open' };
  });
}

async function resolveBlocker(scope, blockerId, fieldJobId, status, reason) {
  const id = idOf(blockerId, 'Blocking task');
  return txRetry(async db => {
    const where = 'id=? AND workspace_id=? AND project_id=?';
    const params = [id, scope.workspaceId, scope.projectId];
    const ref = await db.get(`SELECT field_job_id FROM field_blocking_tasks WHERE ${where}`, params);
    if (!ref || (fieldJobId != null && Number(ref.field_job_id) !== Number(fieldJobId))) fail(404, 'Blocking task not found');
    await lockBlockerJob(db, scope, ref.field_job_id);
    const row = await db.get(`SELECT * FROM field_blocking_tasks WHERE ${where} FOR UPDATE`, params);
    if (!row || !row.is_blocking) fail(404, 'Blocking task not found');
    if (row.task_id != null) {
      const linked = await db.get('SELECT id,completed_at FROM crm_tasks WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? FOR UPDATE',
        [row.task_id, row.field_job_id, scope.workspaceId, scope.projectId]);
      if (!linked) fail(404, 'Blocking task not found');
      if (row.status === 'open' && status === 'done' && !linked.completed_at) {
        const { completeTaskFull } = await import('../crm/tasks-extra.js');
        await completeTaskFull(scope, { task_id: linked.id, expected_job_id: row.field_job_id }, db);
      }
    }
    if (row.status !== 'open') {
      if (row.status !== status) fail(409, 'This blocking task was already resolved.');
      return row;
    }
    await db.run(`UPDATE field_blocking_tasks SET status=?,completed_at=NOW(),waived_by=?,waived_reason=? WHERE ${where}`,
      [status, status === 'waived' ? scope.userId : null, reason, ...params]);
    return db.get(`SELECT * FROM field_blocking_tasks WHERE ${where}`, params);
  });
}

export const completeBlockingTask = (scope, blockerId, fieldJobId) => resolveBlocker(scope, blockerId, fieldJobId, 'done', '');
export const waiveBlockingTask = (scope, blockerId, reason, fieldJobId) =>
  resolveBlocker(scope, blockerId, fieldJobId, 'waived', str(reason, { min: 3, max: 255, label: 'Waiver reason' }));
