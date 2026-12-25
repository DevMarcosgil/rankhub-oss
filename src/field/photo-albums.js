// Job albums in ROS App View. A job with no pictures still has an album for its first visit.
import { q } from '../db.js';
import { notTrashed } from './boards.js';
import { jobFilterSql } from './job-access.js';
import { listPhotos, STAGES } from './photos.js';
import { permFlags, denied } from './team.js';

const PAGE_SIZE = 12;

async function albumRows(scope, { id, find, page }) {
  const visible = await jobFilterSql(scope, 'j.id');
  const args = [scope.workspaceId, scope.projectId, ...visible.args];
  let where = 'j.workspace_id=? AND j.project_id=?' + visible.sql + await notTrashed('j');
  if (id) { where += ' AND j.id=?'; args.push(id); }
  else { where += ' AND j.archived_at IS NULL'; }
  if (find) {
    where += ' AND (LOCATE(?,j.address)>0 OR LOCATE(?,c.name)>0 OR LOCATE(?,j.job_code)>0)';
    args.push(find, find, find);
  }
  // Bound the job list first. Counts and covers use only live media for those jobs.
  return q(`SELECT a.id,a.job_code,a.address,a.customer_name,a.archived_at,a.status,
      COUNT(CASE WHEN p.kind='photo' THEN 1 END) AS photos,
      COUNT(CASE WHEN p.kind='video' THEN 1 END) AS videos,
      MAX(CASE WHEN p.thumb IS NOT NULL THEN p.id END) AS cover_id
    FROM (SELECT j.id,j.workspace_id,j.project_id,j.job_code,j.address,j.updated_at,j.archived_at,j.status,c.name AS customer_name
      FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id
      WHERE ${where} ORDER BY j.updated_at DESC,j.id DESC LIMIT ? OFFSET ?) a
    LEFT JOIN field_photos p ON p.workspace_id=a.workspace_id AND p.project_id=a.project_id AND p.job_id=a.id AND p.deleted_at IS NULL
    GROUP BY a.id,a.job_code,a.address,a.customer_name,a.archived_at,a.status,a.updated_at
    ORDER BY a.updated_at DESC,a.id DESC`, [...args, id ? 1 : PAGE_SIZE + 1, (page - 1) * PAGE_SIZE]);
}

export async function photoAlbumsPage(ctx) {
  if (!ctx.project) return { state: 'empty', message: 'Choose a project to see its job photos.' };
  const scope = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const perms = await permFlags(scope);
  if (!perms.jobs_view) return denied('jobs.view', 'Photos');
  const query = ctx.req.query;
  const jobId = String(query.job || query.job_id || '');
  const unfiled = jobId === 'none';
  const recent = query.section === 'recent' || !!jobId || !!(query.stage || query.tag || query.q || query.cursor);
  const find = String(query.find || '').trim().slice(0, 160);
  const page = Math.min(1000000, Math.max(1, Number.parseInt(query.page, 10) || 1));
  let job = null;
  let albums = [];
  let moreAlbums = false;
  if (jobId && !unfiled) {
    if (/^\d{1,18}$/.test(jobId)) [job] = await albumRows(scope, { id: jobId, page: 1 });
    if (!job) return { state: 'error', statusCode: 404, message: 'This job album is unavailable.' };
  } else if (!recent) {
    const rows = await albumRows(scope, { page, find });
    albums = rows.slice(0, PAGE_SIZE);
    moreAlbums = rows.length > PAGE_SIZE;
  }
  const filters = { stage: String(query.stage || ''), tag: String(query.tag || ''), q: String(query.q || '').slice(0, 160) };
  const media = recent ? await listPhotos(scope, {
    job_id: jobId || undefined, ...filters, cursor: query.cursor, limit: 36,
  }) : { items: [], next: null };
  return { state: 'ok', view: 'field-photo-albums', extra: {
    albums, page, find, moreAlbums, recent, job, unfiled, media, filters, stages: STAGES,
    canEdit: perms.jobs_edit, canCapture: !job || (!job.archived_at && !['Paid', 'Canceled'].includes(job.status)),
  } };
}
