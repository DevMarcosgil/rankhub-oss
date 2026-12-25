// map_rank_schedule job (gap G104): one weekly Maps grid per active schedule row. The owner opts in on the
// Map Rank page, which shows the price per run and per month first. Payload { key: 'maprank:<id>:<date>', scheduleId }.
// Each run stores a normal map_rank_runs row, then queues the next run 7 days later (a new job row, so one
// failure never stops the series and attempts never pile up). A paused or deleted schedule ends the series.
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { makeClient } from '../data/dataforseo.js';
import { planFor } from '../plans.js';

export const MAP_RANK_INTERVAL_DAYS = 7;
export const mapRankJobDeps = {
  client: (opts) => makeClient(opts),
  local: () => import('../tools/local.js'),
};

const ymd = (d) => new Date(d).toISOString().slice(0, 10);

// Queues the run of a schedule at runAt (Date). Dedupe key carries the date, so re-queuing the same week is a no-op.
export async function queueScheduleRun(schedule, runAt) {
  const when = runAt instanceof Date ? runAt : new Date(runAt);
  // "Now" uses DB time (runAfter null -> NOW()) so app/DB clock skew can never push it into the future.
  const immediate = when.getTime() <= Date.now() + 60000;
  if (immediate) await q('UPDATE map_rank_schedules SET next_run_at = NOW() WHERE id = ?', [schedule.id]);
  else await q('UPDATE map_rank_schedules SET next_run_at = ? WHERE id = ?', [when, schedule.id]);
  return enqueue('map_rank_schedule', { key: `maprank:${schedule.id}:${ymd(when)}`, scheduleId: schedule.id }, { workspaceId: schedule.workspace_id, runAfter: immediate ? null : when, dedupe: true });
}

registerJob('map_rank_schedule', async (job) => {
  const sched = await one('SELECT * FROM map_rank_schedules WHERE id = ?', [job.payload.scheduleId]);
  if (!sched || !sched.active) return { done: true, result: { skipped: sched ? 'paused' : 'schedule gone' } };
  const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [sched.project_id, sched.workspace_id]);
  if (!project) return { done: true, result: { skipped: 'project gone' } };
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [sched.workspace_id]);
  const plan = planFor(workspace);
  const local = await mapRankJobDeps.local();
  const snap = await local.latestSnapshot(project.id);
  const biz = local.businessFor(project, sched.lat != null ? { lat: sched.lat, lon: sched.lon } : {}, snap);
  if (!biz.lat || !biz.lon) return { done: true, result: { skipped: 'no centre point' } };
  const dfs = mapRankJobDeps.client({ workspaceId: sched.workspace_id, workspace, plan });
  const r = await local.runGrid({ dfs, biz, keyword: sched.keyword, n: Number(sched.grid_n), radiusKm: Number(sched.radius_km) });
  if (r.needs) {
    // Credential or plan-cap wall: nothing is spent, the week is skipped and the series continues.
    const nextJob = await queueScheduleRun(sched, new Date(Date.now() + MAP_RANK_INTERVAL_DAYS * 86400000));
    return { done: true, result: { skipped: r.needs.message || 'DataForSEO not available', nextJob } };
  }
  r.grid.scheduled = sched.id;
  if (sched.grid_id) r.grid.gridId = sched.grid_id; // lane 9: a schedule made from a city grid tags its runs with that grid
  const ins = await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost, grid_id) VALUES (?, ?, ?, ?, ?)', [project.id, sched.keyword, JSON.stringify(r.grid), r.cost, sched.grid_id || null]);
  await q('UPDATE map_rank_schedules SET last_run_id = ? WHERE id = ?', [ins.insertId, sched.id]);
  const next = new Date(Date.now() + MAP_RANK_INTERVAL_DAYS * 86400000);
  const nextJob = await queueScheduleRun(sched, next);
  return { done: true, result: { runId: ins.insertId, cost: r.cost, cached: r.cachedAll, nextJob } };
});
