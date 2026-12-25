// SQL-backed, at-least-once jobs. Every claim has a renewable lease; updates are
// fenced by its random token. Handlers must still make external effects idempotent.
import crypto from 'node:crypto';
import { q, one, getPool, withAdvisoryLock, supportsSkipLocked } from './db.js';
import { withContext } from './context.js';

const handlers = new Map();
export function registerJob(type, fn) { handlers.set(type, fn); }
export function jobTypes() { return [...handlers.keys()]; }

export async function enqueue(type, payload = {}, { workspaceId = null, runAfter = null, dedupe = false } = {}) {
  const key = dedupe ? crypto.createHash('sha256').update(JSON.stringify([type, workspaceId, payload.key ?? null])).digest('hex') : null;
  const insert = async (connection) => {
    const run = async (sql, params) => (await connection.query(sql, params))[0];
    if (dedupe) {
      // Match pre-migration rows, which do not yet have a dedupe_key.
      const rows = await run('SELECT id FROM jobs WHERE type = ? AND state IN ("queued","running") AND workspace_id <=> ? AND (dedupe_key = ? OR JSON_EXTRACT(payload, "$.key") <=> ?) ORDER BY id LIMIT 1', [type, workspaceId, key, payload.key ?? null]);
      if (rows.length) return rows[0].id;
      // active_dedupe_key is a plain column (MariaDB cannot generate it): release a key still held by a job that
      // reached done/failed some other way (a manual UPDATE, an older build) before claiming it again.
      await run('UPDATE jobs SET active_dedupe_key = NULL WHERE active_dedupe_key = ? AND state NOT IN ("queued","running")', [key]);
    }
    const result = await run('INSERT INTO jobs (workspace_id, type, payload, run_after, dedupe_key, active_dedupe_key) VALUES (?, ?, ?, COALESCE(?, NOW()), ?, ?)', [workspaceId, type, JSON.stringify(payload), runAfter, key, key]);
    return result.insertId;
  };
  if (!dedupe) return insert(getPool());
  const lock = await withAdvisoryLock(`enqueue:${key}`, insert);
  if (!lock.acquired) throw new Error('Job enqueue lock unavailable; retry later.');
  return lock.value;
}

function parse(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

async function claimJob(id, leaseSeconds) {
  const lockClause = (await supportsSkipLocked()) ? 'FOR UPDATE SKIP LOCKED' : 'FOR UPDATE';
  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query(`SELECT * FROM jobs WHERE id = ? AND state = "queued" AND run_after <= NOW() ${lockClause}`, [id]);
    if (!rows.length) { await connection.commit(); return null; }
    const token = crypto.randomUUID();
    await connection.query('UPDATE jobs SET state = "running", attempts = attempts + 1, lease_token = ?, lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND) WHERE id = ?', [token, leaseSeconds, id]);
    await connection.commit();
    return { ...rows[0], lease_token: token, payload: parse(rows[0].payload) || {} };
  } catch (error) { await connection.rollback().catch(() => {}); throw error; }
  finally { connection.release(); }
}

export async function tick({ budgetMs = 20000, limit = 10, log = () => {}, signal, leaseSeconds = 120 } = {}) {
  leaseSeconds = Math.max(2, Math.min(3600, Math.floor(Number(leaseSeconds) || 120)));
  limit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 10)));
  const started = Date.now();
  const summary = { ran: 0, done: 0, failed: 0, requeued: 0, skipped: 0 };
  // Legacy running rows have no lease. Reclaim them with the old ten-minute rule.
  await q(`UPDATE jobs SET state = IF(failures + 1 >= 5, "failed", "queued"), active_dedupe_key = IF(failures + 1 >= 5, NULL, active_dedupe_key), failures = failures + 1,
    lease_token = NULL, lease_expires_at = NULL, last_error = "Worker lease expired; execution may need review"
    WHERE state = "running" AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= NOW())
      OR (lease_expires_at IS NULL AND updated_at < NOW() - INTERVAL 10 MINUTE))`);
  const known = jobTypes();
  if (!known.length) return summary;
  // Unsupported jobs remain visible for an operator without blocking the first
  // page of runnable jobs after a partial rollout or application rollback.
  const due = await q(`SELECT id, type FROM jobs WHERE state = "queued" AND run_after <= NOW() AND type IN (${known.map(() => '?').join(',')}) ORDER BY run_after ASC, id ASC LIMIT ?`, [...known, limit]);
  for (const candidate of due) {
    if (signal?.aborted || Date.now() - started > budgetMs) break;
    const fn = handlers.get(candidate.type);
    if (!fn) { summary.skipped++; continue; }
    const job = await claimJob(candidate.id, leaseSeconds);
    if (!job) continue;
    summary.ran++;
    const controller = new AbortController();
    let renewal = null;
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      if (renewal) return;
      renewal = q('UPDATE jobs SET lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND) WHERE id = ? AND state = "running" AND lease_token = ? AND lease_expires_at > NOW()', [leaseSeconds, job.id, job.lease_token])
        .then((r) => { if (!r.affectedRows) { leaseLost = true; controller.abort(); } })
        .catch(() => { leaseLost = true; controller.abort(); })
        .finally(() => { renewal = null; });
    }, Math.max(250, Math.floor(leaseSeconds * 1000 / 3)));
    heartbeat.unref();
    const owns = 'id = ? AND state = "running" AND lease_token = ? AND lease_expires_at > NOW()';
    try {
      const out = (await withContext({ workspaceId: job.workspace_id, projectId: job.payload.projectId || job.payload.project_id || job.payload.project || null, allowPaid: job.workspace_id != null },
        () => fn(job, { log, deadline: started + budgetMs, signal: controller.signal, shutdown: signal }))) || { done: true }; // shutdown: the tick's own signal, for a long job to stop starting new work (it does not abort the job)
      if (leaseLost) throw new Error('Job lease lost; completion was not recorded.');
      const result = out.done
        ? await q(`UPDATE jobs SET state = "done", active_dedupe_key = NULL, result = ?, payload = ?, lease_token = NULL, lease_expires_at = NULL WHERE ${owns}`, [JSON.stringify(out.result ?? null), JSON.stringify(out.payload ?? job.payload), job.id, job.lease_token])
        : await q(`UPDATE jobs SET state = "queued", payload = ?, run_after = COALESCE(?, NOW()), lease_token = NULL, lease_expires_at = NULL WHERE ${owns}`, [JSON.stringify(out.payload ?? job.payload), out.next || null, job.id, job.lease_token]);
      if (!result.affectedRows) { summary.skipped++; log('warn', `job ${job.id} completion ignored after lease loss`); }
      else if (out.done) summary.done++;
      else summary.requeued++;
    } catch (error) {
      // attempts counts chunks; failures counts actual failures, so a long crawl
      // does not exhaust its retry allowance just by making progress.
      await q(`UPDATE jobs SET state = IF(failures + 1 >= 5, "failed", "queued"), active_dedupe_key = IF(failures + 1 >= 5, NULL, active_dedupe_key), failures = failures + 1,
        last_error = ?, run_after = DATE_ADD(NOW(), INTERVAL 5 MINUTE), lease_token = NULL, lease_expires_at = NULL WHERE ${owns}`,
      [String(error.message || error).slice(0, 2000), job.id, job.lease_token]);
      summary.failed++;
      log('error', `job ${job.id} ${job.type} failed: ${error.message}`);
    } finally {
      clearInterval(heartbeat);
      if (renewal) await renewal;
    }
  }
  return summary;
}

export async function jobStats() {
  const rows = await q('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state');
  const out = { queued: 0, running: 0, done: 0, failed: 0 };
  for (const r of rows) out[r.state] = Number(r.n);
  return out;
}

export async function recordHeartbeat(id, { scheduled = false, stopped = false } = {}) {
  await q(`INSERT INTO runtime_heartbeats (id, kind, heartbeat_at, scheduler_at, stopped_at)
    VALUES (?, "worker", NOW(), IF(?, NOW(), NULL), IF(?, NOW(), NULL))
    ON DUPLICATE KEY UPDATE heartbeat_at = NOW(), scheduler_at = IF(?, NOW(), scheduler_at), stopped_at = IF(?, NOW(), NULL)`,
  [id, scheduled, stopped, scheduled, stopped]);
}

export async function runtimeStatus({ maxAgeSeconds = Number(process.env.WORKER_HEARTBEAT_MAX_SECONDS || 90) } = {}) {
  const row = await one(`SELECT SUM(heartbeat_at >= DATE_SUB(NOW(), INTERVAL ? SECOND)) AS workers, MIN(TIMESTAMPDIFF(SECOND, heartbeat_at, NOW())) AS heartbeatAgeSeconds,
    MIN(TIMESTAMPDIFF(SECOND, scheduler_at, NOW())) AS schedulerAgeSeconds FROM runtime_heartbeats WHERE kind = "worker" AND stopped_at IS NULL`, [maxAgeSeconds]);
  const heartbeatAgeSeconds = row?.heartbeatAgeSeconds == null ? null : Number(row.heartbeatAgeSeconds);
  const schedulerAgeSeconds = row?.schedulerAgeSeconds == null ? null : Number(row.schedulerAgeSeconds);
  const queue = await one('SELECT TIMESTAMPDIFF(SECOND, MIN(run_after), NOW()) AS overdueSeconds FROM jobs WHERE state = "queued" AND run_after <= NOW()');
  return { healthy: heartbeatAgeSeconds != null && heartbeatAgeSeconds <= maxAgeSeconds && schedulerAgeSeconds != null && schedulerAgeSeconds <= Math.max(180, maxAgeSeconds), workers: Number(row?.workers || 0), heartbeatAgeSeconds, schedulerAgeSeconds, overdueSeconds: Number(queue?.overdueSeconds || 0) };
}
