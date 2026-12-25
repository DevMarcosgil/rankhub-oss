// Harness Wave 2 — the daily signed checkpoint job (spec §3.4). Rides the existing job scheduler:
// registerJob handler + an enqueue helper the worker's scheduleJobs() calls once per tick; the
// jobs table's dedupe key makes it one run per workspace per day. Flag off: enqueues nothing.
//
// Dec 16, 2026 poison-loop fix: the handler MUST return done:true on every path — tick() treats
// any other result as unfinished work and requeues it at run_after=NOW(), so the old
// { checkpoints: n } / { skipped } returns recycled forever (2,100+ immortal rows, queue starved).
// And ensure must dedupe for real: enqueue() ignores a `dedupeKey` option; dedupe works via
// { dedupe: true } with the key in the payload — plus the books/recurring.js daily pattern of
// skipping when today's dedupe key already exists in ANY state, because dedupe alone only
// matches queued/running rows and would mint a fresh job the minute after today's completes.
import crypto from 'node:crypto';
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { archiveWorkspaceCheckpoint, createCheckpoint } from './worklog.js';

export async function harnessCheckpointDailyHandler() {
  if (!config.harness?.worklog) return { done: true, result: { skipped: 'flag_off' } };
  const external = process.env.HARNESS_ANCHOR === '1';
  const workspaces = await q('SELECT workspace_id FROM harness_work_log WHERE workspace_id > 0 GROUP BY workspace_id');
  const now = new Date();
  let failures = 0;
  for (const row of workspaces) {
    const ws = Number(row.workspace_id);
    try {
      await createCheckpoint(ws,now);
      if (external) await archiveWorkspaceCheckpoint(ws);
    } catch (e) {
      if (!external) throw e;
      // Publish unaffected tenants. A thrown error follows the queue's bounded
      // retry policy. Returning an unfinished job would hot-loop indefinitely.
      failures++;
    }
  }
  if (failures) {
    throw Object.assign(new Error('External checkpoint failed for '+failures+' workspace(s). Check the archive and local history.'), {code:'external_checkpoint_failed'});
  }
  return { done: true, result: { checkpoints: workspaces.length, ...(external ? {anchored:workspaces.length} : {}) } };
}

registerJob('harness_checkpoint_daily', harnessCheckpointDailyHandler);

export async function ensureHarnessCheckpointJobs() {
  if (!config.harness?.worklog) return;
  const day = new Date().toISOString().slice(0, 10);
  const key = `harness_checkpoint_daily:${day}`;
  const dedupeKey = crypto.createHash('sha256').update(JSON.stringify(['harness_checkpoint_daily', null, key])).digest('hex');
  if (await one('SELECT id FROM jobs WHERE workspace_id IS NULL AND dedupe_key = ? LIMIT 1', [dedupeKey])) return;
  await enqueue('harness_checkpoint_daily', { key }, { dedupe: true });
}
