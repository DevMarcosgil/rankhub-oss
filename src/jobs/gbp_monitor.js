// gbp_monitor job (lane 9, handoff gap 6): one my_business_info call per week per opted-in project, stored as a
// GBP snapshot plus a normalized monitor snapshot, diffed against the previous one. The owner opts in on
// GBP Optimization > Edit monitor after seeing the price. Payload { key: 'gbpmon:<projectId>:<date>', scheduleId }.
// Each run queues the next one 7 days later as a new job row; a paused or deleted schedule ends the series.
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { makeClient } from '../data/dataforseo.js';
import { planFor } from '../plans.js';
import { recordGbpSnapshot } from '../engines/gbp-monitor.js';

export const GBP_MONITOR_INTERVAL_DAYS = 7;
export const gbpMonitorDeps = { client: (opts) => makeClient(opts) };
const ymd = (d) => new Date(d).toISOString().slice(0, 10);

export async function queueGbpMonitorRun(schedule, runAt) {
  const when = runAt instanceof Date ? runAt : new Date(runAt);
  const immediate = when.getTime() <= Date.now() + 60000;
  if (immediate) await q('UPDATE gbp_monitor_schedules SET next_run_at = NOW() WHERE id = ?', [schedule.id]);
  else await q('UPDATE gbp_monitor_schedules SET next_run_at = ? WHERE id = ?', [when, schedule.id]);
  return enqueue('gbp_monitor', { key: `gbpmon:${schedule.project_id}:${ymd(when)}`, scheduleId: schedule.id }, { workspaceId: schedule.workspace_id, runAfter: immediate ? null : when, dedupe: true });
}

registerJob('gbp_monitor', async (job) => {
  const sched = await one('SELECT * FROM gbp_monitor_schedules WHERE id = ?', [job.payload.scheduleId]);
  if (!sched || !sched.active) return { done: true, result: { skipped: sched ? 'paused' : 'schedule gone' } };
  const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [sched.project_id, sched.workspace_id]);
  if (!project) return { done: true, result: { skipped: 'project gone' } };
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [sched.workspace_id]);
  const next = () => queueGbpMonitorRun(sched, new Date(Date.now() + GBP_MONITOR_INTERVAL_DAYS * 86400000));
  const dfs = gbpMonitorDeps.client({ workspaceId: sched.workspace_id, workspace, plan: planFor(workspace) });
  const task = { keyword: sched.cid ? `cid:${sched.cid}` : sched.business, location_code: project.location_code, language_code: 'en' };
  let r;
  try {
    r = await dfs.call('business_data/google/my_business_info/live', task, { ttlDays: 1 });
  } catch (e) {
    // Credential, plan-cap or provider error: nothing stored, this week is skipped and the series continues.
    const nextJob = await next();
    return { done: true, result: { skipped: e.message, nextJob } };
  }
  const item = (r.result?.[0]?.items || []).find((x) => x.type === 'google_business_info') || null;
  if (!item) { const nextJob = await next(); return { done: true, result: { skipped: `no google_business_info for "${task.keyword}"`, nextJob } }; }
  const gs = await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [project.id, JSON.stringify({ profile: item, keyword: task.keyword, cost: r.cost, source: 'weekly monitor' })]);
  const rec = await recordGbpSnapshot({ projectId: project.id, profile: item, source: r.cached ? 'weekly (cached)' : 'weekly', gbpSnapshotId: gs.insertId, cost: r.cost });
  await q('UPDATE gbp_monitor_schedules SET last_run_at = NOW(), last_snapshot_id = ? WHERE id = ?', [rec.snapshotId, sched.id]);
  const nextJob = await next();
  return { done: true, result: { snapshotId: rec.snapshotId, changes: rec.changes.length, cost: r.cost, cached: !!r.cached, nextJob } };
});
