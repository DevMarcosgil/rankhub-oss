// App status (JobNimbus parity batch 6, migration 109: JN-269). The same facts as /healthz, as a page anyone can
// open: is the database up, how many migrations ran, how deep the job queue is, when the worker and its scheduler
// last ticked. No secrets, no workspace data, no hostnames or versions of the database server.
import { ping, one } from '../db.js';
import { jobStats, runtimeStatus } from '../jobs.js';
import { readStatusNotices } from './status-notices.js';

// Live check 10/12: the verdict said 'All systems normal' with 9 failed background jobs. A failure in the last
// FAILED_WINDOW_HOURS now makes it Degraded; older, already-handled failures stay in the all-time count only.
export const FAILED_WINDOW_HOURS = 24;
export function statusVerdict({ db, worker, queue = null, notices = null }) {
  if (!db) return { label: 'Down', tone: 'bad', why: 'The database is not answering.' };
  const incident = notices?.active.find(n => n.kind === 'incident');
  if (incident) return { label: 'Degraded', tone: 'warn', why: incident.title };
  if (!worker || !worker.healthy) return { label: 'Degraded', tone: 'warn', why: 'Pages work; background jobs (audits, imports, scheduled sends) are waiting for the worker.' };
  const recent = Number(queue?.failed_recent || 0);
  if (recent > 0) return { label: 'Degraded', tone: 'warn', why: `${recent} background job${recent === 1 ? '' : 's'} failed in the last ${FAILED_WINDOW_HOURS} h; see the job log.` };
  const maintenance = notices?.active.find(n => n.kind === 'maintenance');
  if (maintenance) return { label: 'Under maintenance', tone: 'warn', why: maintenance.title };
  return { label: 'All systems normal', tone: 'good', why: 'Database, worker and scheduler are answering.' };
}
const ago = s => (s == null ? 'never' : s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`);

export async function statusData() {
  let db = false; let migrations = null; let queue = null; let worker = null; let failedRecent = null;
  try {
    db = await ping();
    migrations = Number((await one('SELECT COUNT(*) AS n FROM schema_migrations'))?.n ?? 0);
    queue = await jobStats().catch(() => null);
    failedRecent = await one(`SELECT COUNT(*) AS n FROM jobs WHERE state='failed' AND updated_at >= NOW() - INTERVAL ${FAILED_WINDOW_HOURS} HOUR`).then(r => Number(r?.n ?? 0)).catch(() => null);
    worker = await runtimeStatus().catch(() => null);
  } catch { db = false; }
  const q2 = queue ? { queued: queue.queued, running: queue.running, failed: queue.failed, failed_recent: failedRecent, failed_window_hours: FAILED_WINDOW_HOURS } : null;
  const notices = await readStatusNotices();
  const verdict = statusVerdict({ db, worker, queue: q2, notices });
  return {
    ok: verdict.tone === 'good', verdict, time: new Date().toISOString(),
    db, migrations, notices,
    queue: q2,
    worker: worker ? { healthy: !!worker.healthy, workers: worker.workers, last_heartbeat: ago(worker.heartbeatAgeSeconds), last_cron_tick: ago(worker.schedulerAgeSeconds), oldest_overdue_seconds: worker.overdueSeconds } : null,
  };
}
export function statusVm(data) {
  return {
    state: 'ok', view: 'field-status', headStyle: 'crm', head: { title: 'Status', tabs: [], actions: [] }, verdict: data.verdict,
    kpis: [
      { label: 'Overall', value: data.verdict.label },
      { label: 'Database', value: data.db ? 'Up' : 'Down' },
      { label: 'Migrations run', value: data.migrations ?? '—' },
      { label: 'Jobs queued', value: data.queue ? data.queue.queued : '—', sub: data.queue ? `${data.queue.running} running` : undefined },
      { label: `Jobs failed (${FAILED_WINDOW_HOURS} h)`, value: data.queue?.failed_recent ?? '—', sub: data.queue ? `${data.queue.failed} failed all time` : undefined },
      { label: 'Last cron tick', value: data.worker ? data.worker.last_cron_tick : 'never' },
    ],
    source: { name: 'RankHub runtime (database, job queue, worker heartbeats)', fetchedAt: data.time, cost: 0 },
    extra: { status: data },
  };
}
