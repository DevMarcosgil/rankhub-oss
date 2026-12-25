// Inbox page filters, Roofr RX-w5-23: All / Emails / Texts tabs and a per-job filter. No migration.
// A conversation belongs to a job through its contact: the job's primary customer (field_jobs.contact_id) plus the extra
// contacts on the job (field_job_contacts, migration 501). Messages carry no job id of their own.
// Everything is scoped by workspace and project; a job of another workspace or project, or one this login may not see
// (jobs.assigned_only), gives no conversations at all (never an error that would reveal the job exists).
import { q, one } from '../db.js';
import { canSeeJob } from '../field/job-access.js';

export const KIND_CHANNELS = { emails: ['email'], texts: ['sms'] };
export const KINDS = ['all', ...Object.keys(KIND_CHANNELS)];
// 'all' (or anything unknown) means no tab filter, stored as ''.
export function cleanKind(v) { const k = String(v ?? '').trim().toLowerCase(); return KIND_CHANNELS[k] ? k : ''; }
// A job id from the query string: a positive integer, or '' for none.
export function cleanJobId(v) { const s = String(v ?? '').trim(); return /^\d{1,12}$/.test(s) && Number(s) > 0 ? String(Number(s)) : ''; }

// Contact ids on a job this login may see, or null when the job does not exist / is not theirs (callers then match nothing).
export async function jobContactIds(scope, jobId) {
  const id = cleanJobId(jobId);
  if (!id) return null;
  if (!(await canSeeJob(scope, id))) return null;
  const job = await one('SELECT contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!job) return null;
  const extra = await q('SELECT contact_id FROM field_job_contacts WHERE job_id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  return [...new Set([job.contact_id, ...extra.map((r) => r.contact_id)].filter((v) => v != null).map(Number))];
}

// Jobs for the picker, newest first, only the ones this login may see.
export async function jobChoices(scope) {
  const { jobFilterSql } = await import('../field/job-access.js');
  const own = await jobFilterSql(scope, 'j.id');
  const rows = await q(`SELECT j.id, j.job_code, j.address FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${own.sql} ORDER BY j.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, ...own.args]);
  return rows.map((r) => ({ id: Number(r.id), label: [r.job_code, r.address].filter(Boolean).join(' · ') }));
}
