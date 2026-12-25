// src/crm/bulk-jobs-w48.js - GHL parity W4.7 lane H: bulk "add contacts to a workflow" jobs (flag CRM_BULK_JOBS, default off).
//   D-A3-095  send all now, or start at a chosen time
//   D-A3-096  drip mode: a batch of N contacts every M minutes, up to 365 days out, state kept in the database so a restart loses nothing
//   D-A3-093  the job list: progress, the contacts that were skipped or failed (with the reason), pause, resume and cancel
// Each contact goes through enrollManual (src/crm/workflows.js), so re-entry rules, folder rights and "publish first" apply exactly as for the
// immediate Bulk tab. Nothing here sends a message itself: a workflow does that only through its own gated steps.
// Every query carries workspace and project. A tenant id is never read from request input.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from './store.js';
import { queryContacts, readSmartList } from './depth.js';
import { enrollManual, ownedWorkflow } from './workflows.js';
import { pausedFor } from './workflow-pauses.js';
import { registerJob, enqueue } from '../jobs.js';
import { config } from '../config.js';

export const TICK_JOB = 'crm_bulk_job_tick';
export const bulkJobsOn = () => config.crm?.bulkJobs === true;
export const MAX_CONTACTS = 1000;
export const MAX_BATCH = 500;
export const MAX_INTERVAL = 1440;
export const MAX_DAYS_AHEAD = 365;
const OPEN = ['scheduled', 'running', 'paused'];
const LIVE = ['scheduled', 'running'];
const CANCELLABLE = [...OPEN, 'failed']; // a job stopped by its workflow can be cancelled, or resumed once the workflow is back

// Pure: the number of contacts per batch and the minutes between batches. Interval 0 means "all now": one batch of everyone.
export function pace(total, batchSize, intervalMinutes) {
  const interval = Math.min(MAX_INTERVAL, Math.max(0, Math.trunc(Number(intervalMinutes) || 0)));
  if (interval === 0) return { batch: Math.max(1, total), interval: 0 };
  const batch = Math.min(MAX_BATCH, Math.max(1, Math.trunc(Number(batchSize) || 0) || 50));
  if (interval < 5) fail(400, 'Wait at least 5 minutes between batches, or choose 0 to add everyone now');
  return { batch, interval };
}
// Pure: when the first batch is due. Blank = now. The time must carry its zone so "9 am" cannot mean two things.
export function startTime(startAt, now = Date.now()) {
  if (startAt == null || startAt === '') return now;
  if (!/(Z|[+-]\d\d:\d\d)$/.test(String(startAt))) fail(400, 'Choose a start time with its time zone');
  const t = Date.parse(String(startAt));
  if (!Number.isFinite(t)) fail(400, 'Choose a valid start time');
  if (t > now + MAX_DAYS_AHEAD * 86400000) fail(400, `Start within ${MAX_DAYS_AHEAD} days`);
  return Math.max(t, now);
}
// Pure: minutes left for the contacts still waiting (null when nothing is waiting or the job is not moving).
export function minutesLeft(pending, batch, interval) {
  if (!pending) return 0;
  if (!batch || !interval) return 0;
  return Math.ceil(pending / batch - 1) * interval;
}

export async function createJob(scope, input) {
  let ids;
  if (input.list_id) {
    const got = await queryContacts(scope, (await readSmartList(scope, input.list_id)).filters, { limit: MAX_CONTACTS });
    if (got.total > MAX_CONTACTS) fail(400, `This list has ${got.total} contacts; a job holds up to ${MAX_CONTACTS}. Narrow the list or split it into smaller lists.`);
    ids = got.items.map((c) => Number(c.id));
  }
  else {
    const raw = Array.isArray(input.contact_ids) ? input.contact_ids : String(input.contact_ids ?? '').split(',');
    ids = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean).map((x) => idOf(x, 'Contact')))];
  }
  if (!ids.length) fail(400, 'Choose a smart list or at least one contact');
  if (ids.length > MAX_CONTACTS) fail(400, `A job can hold up to ${MAX_CONTACTS} contacts`);
  const start = startTime(input.start_at);
  const p = pace(ids.length, input.batch_size, input.interval_minutes);
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, false, { need: 'view' });
    if (w.status !== 'published' || !w.published_version_id) fail(409, 'Publish this workflow before adding contacts');
    const found = await db.all(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, [scope.workspaceId, scope.projectId, ...ids]);
    if (found.length !== ids.length) fail(404, 'Some contacts were not found in this project');
    const name = String(input.name || '').trim().slice(0, 120) || `Add to ${w.name}`.slice(0, 120);
    const r = await db.run("INSERT INTO crm_bulk_jobs (workspace_id, project_id, kind, name, workflow_id, status, batch_size, interval_minutes, start_at, next_at, total, created_by) VALUES (?,?,'add_to_workflow',?,?,'scheduled',?,?,?,?,?,?)",
      [scope.workspaceId, scope.projectId, name, w.id, p.batch, p.interval, new Date(start), new Date(start), found.length, scope.userId ?? null]);
    for (const c of found) await db.run('INSERT INTO crm_bulk_job_items (workspace_id, project_id, job_id, contact_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, r.insertId, c.id]);
    await activity(db, scope, 'bulk_job.created', r.insertId, `${name}: ${found.length} contacts, ${p.interval ? `${p.batch} every ${p.interval} min` : 'all at once'}`);
    db.after(() => enqueue(TICK_JOB, { key: `bulk-job:${scope.workspaceId}:${Math.floor(Date.now() / 60000)}` }, { workspaceId: scope.workspaceId, dedupe: true }));
    return { id: Number(r.insertId), total: found.length, batch_size: p.batch, interval_minutes: p.interval, start_at: new Date(start).toISOString() };
  });
}

const num = (r) => ({ ...r, id: Number(r.id), workflow_id: Number(r.workflow_id), total: Number(r.total), enrolled: Number(r.enrolled), skipped: Number(r.skipped), failed: Number(r.failed),
  batch_size: Number(r.batch_size), interval_minutes: Number(r.interval_minutes), pending: Number(r.pending ?? 0) });
export async function listJobs(scope, { status = '', limit = 100 } = {}) {
  const st = ['scheduled', 'running', 'paused', 'done', 'cancelled', 'failed'].includes(status) ? status : '';
  const rows = await q(`SELECT j.*, w.name AS workflow_name, u.name AS by_name,
      (SELECT COUNT(*) FROM crm_bulk_job_items i WHERE i.job_id=j.id AND i.workspace_id=j.workspace_id AND i.status='pending') AS pending
    FROM crm_bulk_jobs j LEFT JOIN crm_workflows w ON w.id=j.workflow_id AND w.workspace_id=j.workspace_id
    LEFT JOIN users u ON u.id=j.created_by AND u.workspace_id=j.workspace_id
    WHERE j.workspace_id=? AND j.project_id=? ${st ? 'AND j.status=?' : ''} ORDER BY j.id DESC LIMIT ?`,
  [scope.workspaceId, scope.projectId, ...(st ? [st] : []), Math.min(200, Math.max(1, Number(limit) || 100))]);
  return rows.map((r) => { const j = num(r); return { ...j, minutes_left: LIVE.includes(j.status) ? minutesLeft(j.pending, j.batch_size, j.interval_minutes) : null }; });
}
// KPI strip: how many jobs are moving, waiting or stopped, and the contacts still to go across the live ones.
export function jobStats(jobs) {
  const by = (s) => jobs.filter((j) => j.status === s).length;
  return { total: jobs.length, live: jobs.filter((j) => LIVE.includes(j.status)).length, paused: by('paused'), done: by('done'), problems: jobs.filter((j) => j.failed > 0 || j.status === 'failed').length,
    waiting: jobs.filter((j) => CANCELLABLE.includes(j.status)).reduce((n, j) => n + j.pending, 0) };
}
// The contacts of one job that did not enroll (skipped or failed) with the reason: the error log of that job.
export async function jobProblems(scope, jobId) {
  const j = await one('SELECT id, status, last_error FROM crm_bulk_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!j) fail(404, 'Job not found');
  // A job stopped by its workflow leaves contacts nobody reached: they are listed too, with the reason the job stopped.
  const reached = j.status === 'failed' ? " OR i.status IN ('pending','working')" : '';
  const rows = await q(`SELECT i.status, i.reason, i.processed_at, c.id AS contact_id, c.name FROM crm_bulk_job_items i LEFT JOIN crm_contacts c ON c.id=i.contact_id AND c.workspace_id=i.workspace_id
    WHERE i.job_id=? AND i.workspace_id=? AND i.project_id=? AND (i.status IN ('skipped','failed')${reached}) ORDER BY i.id LIMIT 500`, [j.id, scope.workspaceId, scope.projectId]);
  return rows.map((r) => (r.status === 'pending' || r.status === 'working' ? { ...r, status: 'not reached', reason: `Job stopped: ${j.last_error || 'its workflow cannot take contacts'}`.slice(0, 200) } : r));
}

async function setStatus(scope, jobId, from, to, word) {
  return tx(async (db) => {
    const j = await db.get('SELECT * FROM crm_bulk_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
    if (!j) fail(404, 'Job not found');
    if (!from.includes(j.status)) fail(409, `This job is ${j.status}; it cannot be ${word}`);
    let skipped = 0;
    if (to === 'cancelled') {
      const x = await db.run("UPDATE crm_bulk_job_items SET status='skipped', reason='Job cancelled', processed_at=CURRENT_TIMESTAMP(3) WHERE job_id=? AND workspace_id=? AND status='pending'", [j.id, scope.workspaceId]);
      skipped = Number(x.affectedRows);
      await db.run("UPDATE crm_bulk_jobs SET status='cancelled', skipped=skipped+?, finished_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [skipped, j.id, scope.workspaceId]);
    } else if (to === 'resume') {
      await db.run("UPDATE crm_bulk_jobs SET status='scheduled', last_error=IF(status='failed','',last_error), finished_at=NULL, next_at=GREATEST(next_at, CURRENT_TIMESTAMP(3)) WHERE id=? AND workspace_id=?", [j.id, scope.workspaceId]);
      db.after(() => enqueue(TICK_JOB, { key: `bulk-job:${scope.workspaceId}:${Math.floor(Date.now() / 60000)}` }, { workspaceId: scope.workspaceId, dedupe: true }));
    } else await db.run('UPDATE crm_bulk_jobs SET status=? WHERE id=? AND workspace_id=?', [to, j.id, scope.workspaceId]);
    await activity(db, scope, `bulk_job.${to === 'resume' ? 'resumed' : to}`, j.id, j.name);
    return { id: Number(j.id), status: to === 'resume' ? 'scheduled' : to, ...(to === 'cancelled' ? { cancelled: skipped } : {}) };
  });
}
export const pauseJob = (scope, input) => setStatus(scope, input.job_id, LIVE, 'paused', 'paused');
export const resumeJob = (scope, input) => setStatus(scope, input.job_id, ['paused', 'failed'], 'resume', 'resumed');
export const cancelJob = (scope, input) => setStatus(scope, input.job_id, CANCELLABLE, 'cancelled', 'cancelled');

// One workspace's due jobs: each takes its next batch. A job is claimed by moving its next_at forward in one UPDATE, so two workers
// cannot run the same batch. Each contact is marked as soon as it is handled; if the process dies mid-batch the contacts still
// 'pending' are picked up next pass, and one already enrolled is skipped by the workflow's own re-entry rule, never enrolled twice.
export async function processDue(workspaceId, { now = Date.now() } = {}) {
  const jobs = await q("SELECT * FROM crm_bulk_jobs WHERE workspace_id=? AND status IN ('scheduled','running') AND next_at<=? ORDER BY id LIMIT 20", [workspaceId, new Date(now)]);
  const out = { jobs: 0, enrolled: 0, skipped: 0, failed: 0 };
  for (const j of jobs) {
    const lease = new Date(now + 5 * 60000);
    const claimed = await q("UPDATE crm_bulk_jobs SET status='running', next_at=? WHERE id=? AND workspace_id=? AND status IN ('scheduled','running') AND next_at<=?", [lease, j.id, workspaceId, new Date(now)]);
    if (!Number(claimed.affectedRows)) continue;
    out.jobs++;
    const urow = j.created_by == null ? null : await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [j.created_by, workspaceId]);
    const scope = { workspaceId: Number(j.workspace_id), projectId: Number(j.project_id), userId: j.created_by == null ? null : Number(j.created_by), role: urow?.role };
    // Contacts a dead worker left 'working' go back to the queue; this worker holds the job's lease.
    await q("UPDATE crm_bulk_job_items SET status='pending' WHERE job_id=? AND workspace_id=? AND status='working'", [j.id, workspaceId]);
    const hold = await pausedFor({ all: q }, scope, j.workflow_id);
    if (hold) { // a date pause: keep every contact waiting and look again later (never skip them)
      await q("UPDATE crm_bulk_jobs SET last_error=?, next_at=? WHERE id=? AND workspace_id=? AND status='running'", [`Waiting: date pause "${hold.name}"`.slice(0, 200), new Date(now + Math.max(60, Number(j.interval_minutes)) * 60000), j.id, workspaceId]);
      continue;
    }
    const items = await q("SELECT id, contact_id FROM crm_bulk_job_items WHERE job_id=? AND workspace_id=? AND status='pending' ORDER BY id LIMIT ?", [j.id, workspaceId, Number(j.batch_size)]);
    let enrolled = 0; let skipped = 0; let failed = 0; let lastError = ''; let stop = false; let held = false;
    for (const it of items) {
      // A pause or cancel pressed mid-batch stops the next contact; a cancelled contact is already 'skipped' and the claim below fails.
      const live = await one('SELECT status FROM crm_bulk_jobs WHERE id=? AND workspace_id=?', [j.id, workspaceId]);
      if (live?.status !== 'running') break;
      const claim = await q("UPDATE crm_bulk_job_items SET status='working' WHERE id=? AND workspace_id=? AND status='pending'", [it.id, workspaceId]);
      if (!Number(claim.affectedRows)) continue;
      const release = () => q("UPDATE crm_bulk_job_items SET status='pending' WHERE id=? AND workspace_id=? AND status='working'", [it.id, workspaceId]);
      try {
        const r = await enrollManual(scope, { workflow_id: j.workflow_id, contact_ids: [it.contact_id], source: 'bulk-job' });
        const ok = r.enrolled > 0;
        let why = 'Already in this workflow';
        if (!ok) {
          const p = await pausedFor({ all: q }, scope, j.workflow_id);
          if (p) { await release(); lastError = `Waiting: date pause "${p.name}"`.slice(0, 200); held = true; break; }
        }
        await q("UPDATE crm_bulk_job_items SET status=?, reason=?, processed_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND status='working'", [ok ? 'done' : 'skipped', ok ? '' : why, it.id, workspaceId]);
        if (ok) enrolled++; else skipped++;
      } catch (e) {
        await release();
        if (!e.crm) { await q("UPDATE crm_bulk_jobs SET next_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [j.id, workspaceId]); throw e; }
        lastError = String(e.message).slice(0, 200);
        // A workflow that is no longer published, or that this person cannot use, ends the job; one bad contact only marks that contact.
        if (e.statusCode === 409 || e.statusCode === 403 || (e.statusCode === 404 && /Workflow/.test(e.message))) { stop = true; break; }
        await q("UPDATE crm_bulk_job_items SET status='failed', reason=?, processed_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND status='pending'", [lastError, it.id, workspaceId]);
        failed++;
      }
    }
    const left = Number((await one("SELECT COUNT(*) AS n FROM crm_bulk_job_items WHERE job_id=? AND workspace_id=? AND status='pending'", [j.id, workspaceId])).n);
    const status = stop ? 'failed' : left ? 'running' : 'done';
    const next = held ? new Date(now + Math.max(60, Number(j.interval_minutes)) * 60000) : new Date(now + Number(j.interval_minutes) * 60000);
    // One UPDATE: the counts always land (even if a pause or cancel came meanwhile); the status moves on only for a job still 'running'.
    await q(`UPDATE crm_bulk_jobs SET enrolled=enrolled+?, skipped=skipped+?, failed=failed+?,
        last_error=IF(status='running', ?, last_error), next_at=IF(status='running', ?, next_at),
        finished_at=IF(status='running', ${status === 'running' ? 'NULL' : 'CURRENT_TIMESTAMP(3)'}, finished_at), status=IF(status='running', ?, status)
      WHERE id=? AND workspace_id=?`, [enrolled, skipped, failed, lastError, next, status, j.id, workspaceId]);
    out.enrolled += enrolled; out.skipped += skipped; out.failed += failed;
  }
  return out;
}
export async function ensureBulkJobTicks({ now = Date.now() } = {}) {
  const rows = await q("SELECT DISTINCT workspace_id FROM crm_bulk_jobs WHERE workspace_id > 0 AND status IN ('scheduled','running') AND next_at<=? LIMIT 200", [new Date(now)]).catch(() => []);
  for (const r of rows) await enqueue(TICK_JOB, { key: `bulk-job:${r.workspace_id}:${Math.floor(now / 60000)}` }, { workspaceId: r.workspace_id, dedupe: true });
  return rows.length;
}
registerJob(TICK_JOB, async (job) => ({ done: true, result: bulkJobsOn() ? await processDue(job.workspace_id) : { skipped: 'flag off' } }));
