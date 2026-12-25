// src/field/job-picker.js — the "New proposal" job picker (Roofr lane L3, RX-w3-14): a server-side job search that
// works on any account size, and the inline "New job" that goes through the one job-create path (createJobTx).
// A result is the job code, customer, address and status. The forms picker also requests the job name.
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { createJobTx } from './store.js';
import { notTrashed } from './boards.js';
import { jobFilterSql, requireJobAccess } from './job-access.js';
import { requirePerm } from './team.js';

export const PICKER_MIN_CHARS = 2;
export const PICKER_LIMIT = 20;

// Jobs of this workspace and project whose job number, job name, customer name or address contains the text. Archived and trashed
// jobs are left out; an assigned-only role sees only its assigned jobs (jobFilterSql), as everywhere else.
export async function searchJobsForPicker(scope, text, { limit = PICKER_LIMIT, recent = false, includeJobName = false } = {}) {
  const term = String(text ?? '').trim().slice(0, 80);
  if (term.length < PICKER_MIN_CHARS && !(recent && !term)) return [];
  const like = `%${term.replace(/[%_\\]/g, '\\$&')}%`;
  const match = term ? ' AND (j.job_code LIKE ? OR j.job_name LIKE ? OR j.address LIKE ? OR c.name LIKE ?)' : '';
  const matchArgs = term ? [like, like, like, like] : [];
  const only = await jobFilterSql(scope, 'j.id');
  const rows = await q(
    `SELECT j.id, j.job_code, j.job_name, j.status, j.address, c.name AS customer_name
      FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
      WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${await notTrashed('j')}${only.sql}${match}
      ORDER BY j.updated_at DESC, j.id DESC LIMIT ?`,
    [scope.workspaceId, scope.projectId, ...only.args, ...matchArgs, Math.min(Math.max(Number(limit) || PICKER_LIMIT, 1), PICKER_LIMIT)]);
  return rows.map(r => ({
    id: Number(r.id), job_code: r.job_code, ...(includeJobName ? { job_name: r.job_name || '' } : {}), customer_name: r.customer_name || '',
    address: r.address || '', status: r.status || '',
  }));
}

// An existing selection (including an archived job reached by its own link).
export async function selectedJobForPicker(scope, jobId) {
  const job = await one(`SELECT j.id, j.job_code, j.job_name, j.address, c.name AS customer_name,
      (j.archived_at IS NOT NULL OR j.deleted_at IS NOT NULL) AS inactive
    FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
    WHERE j.id=? AND j.workspace_id=? AND j.project_id=?`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  return job;
}

// The picker's "New job": the same createJobTx the Jobs board's New job form posts to (validation, job number, customer
// find-or-create, default workflow status and folders all live there). Only the minimum fields pass through: a customer
// name (the one required field) and optionally a phone, an email and an address. A price is never taken from here.
export async function createJobFromPicker(scope, input = {}) {
  await requirePerm(scope, 'jobs.edit', 'Creating a job');
  const name = String(input.customer_name ?? '').trim();
  if (!name) fail(400, 'Customer name is required');
  const made = await createJobTx(scope, { customer_name: name, customer_email: input.customer_email, customer_phone: input.customer_phone, address: input.address, source: 'app', creation_source: input.creation_source }); // RX-w1-15: 'api' from REST API v1 / MCP (the tool passes it), else user
  return { id: Number(made.id), job_code: made.job_code, customer_name: name, address: made.address || '', status: made.status || '' };
}
