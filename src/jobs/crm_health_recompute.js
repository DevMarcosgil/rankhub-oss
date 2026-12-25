// crm_health_recompute job (KW Wave 1, F1): refreshes the cached database
// health score (crm_contacts.health_score) for one project. The nightly
// crm_health_recompute_all job fans out one of these per project that has
// contacts and re-queues itself for the next 04:10 UTC, so it survives
// restarts; ensureHealthRecompute() is called from the worker scheduler and
// is a no-op while a nightly run is already queued.
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import { recomputeProjectHealth } from '../crm/health.js';

export const HEALTH_JOB = 'crm_health_recompute';
export const HEALTH_NIGHTLY_JOB = 'crm_health_recompute_all';

export async function queueHealthRecompute(scope) {
  return enqueue(HEALTH_JOB, { key: `health:${scope.workspaceId}:${scope.projectId}`, workspaceId: scope.workspaceId, projectId: scope.projectId },
    { workspaceId: scope.workspaceId, dedupe: true });
}

registerJob(HEALTH_JOB, async (job) => {
  const { workspaceId, projectId } = job.payload || {};
  const out = await recomputeProjectHealth({ workspaceId: Number(workspaceId ?? job.workspace_id), projectId: Number(projectId), userId: null, role: 'system' });
  return { done: true, result: out };
});

export function nextHealthNight(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), 4, 10, 0));
  if (d.getTime() <= from.getTime()) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

registerJob(HEALTH_NIGHTLY_JOB, async () => {
  const projects = await q('SELECT DISTINCT workspace_id, project_id FROM crm_contacts WHERE workspace_id IS NOT NULL AND project_id IS NOT NULL AND deleted_at IS NULL AND merged_into_id IS NULL');
  for (const p of projects) {
    await enqueue(HEALTH_JOB, { key: `health:${p.workspace_id}:${p.project_id}`, workspaceId: Number(p.workspace_id), projectId: Number(p.project_id) },
      { workspaceId: Number(p.workspace_id), dedupe: true });
  }
  await enqueue(HEALTH_NIGHTLY_JOB, { key: 'health-nightly' }, { runAfter: nextHealthNight(), dedupe: true });
  return { done: true, result: { projects: projects.length } };
});

export async function ensureHealthRecompute() {
  const existing = await one('SELECT id FROM jobs WHERE type=? AND workspace_id IS NULL AND state IN (\'queued\',\'running\') LIMIT 1', [HEALTH_NIGHTLY_JOB]); // the nightly series is one global (workspace-less) job by design
  if (existing) return existing.id;
  return enqueue(HEALTH_NIGHTLY_JOB, { key: 'health-nightly' }, { runAfter: nextHealthNight(), dedupe: true });
}
