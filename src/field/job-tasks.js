// src/field/job-tasks.js — round 12, track 2 (BQ-24, migration 129): a task pinned to one photo of its job.
// "Add task" on the photo page makes an ordinary job task (src/crm/tasks-extra.js createTaskFull: the same ownership,
// assigned-only rule (PR #119: requireJobAccess on the job), Job Log/activity line and the jn107 task_assigned
// notification through store.createTask) and then sets crm_tasks.photo_id. The task shows on the job's Tasks tab with
// a link back to the photo, and in /crm/tasks like any other job task. src/crm/store.js is not edited.
import { q } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import * as tk from '../crm/tasks-extra.js';
import { requirePhotoAccess } from './job-access.js';

// The photo a task is pinned to: in scope, not trashed, on a job, and one this login may see.
async function photoRow(scope, photoId) {
  const id = idOf(photoId, 'Photo');
  const [row] = await q('SELECT id, job_id FROM field_photos WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Photo not found');
  await requirePhotoAccess(scope, row.id); // an assigned-only login never pins to a photo of a job it is not on
  if (!row.job_id) fail(400, 'File this photo to a job first; a task belongs to a job');
  return row;
}

// input: photo_id, title, and any createTaskFull field (assignee_id, due_date, priority, task_type_id, description).
export async function addPhotoTask(scope, input = {}) {
  const photo = await photoRow(scope, input.photo_id);
  const { photo_id: _p, job_id: _j, parent_task_id: _pt, ...rest } = input;
  const t = await tk.createTaskFull(scope, { ...rest, job_id: photo.job_id });
  await q('UPDATE crm_tasks SET photo_id=? WHERE id=? AND workspace_id=? AND project_id=?', [photo.id, t.id, scope.workspaceId, scope.projectId]);
  return { id: t.id, job_id: Number(photo.job_id), photo_id: Number(photo.id) };
}

// Tasks pinned to one photo (the photo page list). Uses tasksForJob, so the job's access rule applies.
export async function tasksForPhoto(scope, photo) {
  if (!photo?.job_id) return [];
  const all = await tk.tasksForJob(scope, photo.job_id);
  return all.filter(t => Number(t.photo_id) === Number(photo.id));
}

export const photoHref = (projectId, photoId) => `/field/photo?project=${projectId}&id=${photoId}`;
