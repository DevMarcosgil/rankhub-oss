// Durable DB Scheduler for RankHub Flows (n8n 2.45+ Durable Scheduler parity)
// Designed to be ticked by RankHub's existing src/jobs.js background worker loop.
// Zero external cron dependencies; uses lock leases (locked_by / locked_until) to prevent double-firing.

const PRESETS = Object.freeze({
  '@hourly': '0 * * * *',
  '@daily': '0 9 * * *',
  '@weekly': '0 9 * * 1',
});

function matchField(fieldExpr, value, min, max) {
  if (fieldExpr === '*') return true;
  const parts = String(fieldExpr).split(',');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith('*/')) {
      const step = Number(trimmed.slice(2));
      if (Number.isInteger(step) && step > 0 && (value - min) % step === 0) return true;
    } else if (trimmed.includes('-')) {
      const [a, b] = trimmed.split('-').map(Number);
      if (Number.isInteger(a) && Number.isInteger(b) && value >= a && value <= b) return true;
    } else {
      const num = Number(trimmed);
      if (Number.isInteger(num) && num >= min && num <= max && num === value) return true;
    }
  }
  return false;
}

export function parseCronNextRun(cronExpr, fromDate = new Date()) {
  const normalized = PRESETS[String(cronExpr || '').trim().toLowerCase()] || String(cronExpr || '').trim();
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`invalid_cron_expression:${cronExpr}`);
  }
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;

  // Start checking from the next whole minute (UTC deterministic)
  const cursor = new Date(fromDate.getTime());
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);

  // Bounded scan up to 32 days (46,080 minutes) so malformed impossible crons never hang
  const maxIterations = 46080;
  for (let i = 0; i < maxIterations; i += 1) {
    const min = cursor.getUTCMinutes();
    const hour = cursor.getUTCHours();
    const dom = cursor.getUTCDate();
    const mon = cursor.getUTCMonth() + 1;
    const dow = cursor.getUTCDay();

    if (
      matchField(monExpr, mon, 1, 12) &&
      matchField(domExpr, dom, 1, 31) &&
      matchField(dowExpr, dow, 0, 6) &&
      matchField(hourExpr, hour, 0, 23) &&
      matchField(minExpr, min, 0, 59)
    ) {
      return cursor;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  throw new Error(`cron_no_next_run_within_32d:${cronExpr}`);
}

export function createDurableScheduler({ pool = null, inMemory = false, workerId = 'rankhub-flows-worker' } = {}) {
  if (!pool && !inMemory) {
    const err = new Error('scheduler_requires_mysql_pool_or_explicit_in_memory_flag');
    err.code = 'SCHEDULER_POOL_REQUIRED';
    throw err;
  }

  if (!pool && inMemory) {
    let seq = 1;
    const schedules = new Map(); // workflow_id -> schedule row

    return {
      isInMemory: true,

      async upsertSchedule(scope, { workflow_id, cron_expr, timezone = 'America/New_York', enabled = true, now = new Date() }) {
        const existing = schedules.get(Number(workflow_id));
        // Preserve rule (Dec 15 missed-runs fix): if the cron is unchanged
        // and the stored next_run_at is already due/past-due, leave it
        // untouched so tickDueSchedules() can still fire this slot.
        // Recomputing from `now` would roll the row to its next slot and
        // the run would be silently swallowed. Recompute only for new
        // rows, cron changes, or a missing next_run_at.
        const preserveDue = Boolean(existing)
          && existing.cron_expr === String(cron_expr).trim()
          && existing.next_run_at
          && Date.parse(existing.next_run_at) <= now.getTime();
        const nextRun = preserveDue
          ? new Date(Date.parse(existing.next_run_at))
          : parseCronNextRun(cron_expr, now);
        const rec = {
          id: existing ? existing.id : seq++,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          workflow_id: Number(workflow_id),
          cron_expr: String(cron_expr).trim(),
          timezone: String(timezone || 'America/New_York').slice(0, 64),
          enabled: enabled ? 1 : 0,
          next_run_at: nextRun.toISOString(),
          last_run_at: existing?.last_run_at || null,
          last_execution_id: existing?.last_execution_id || null,
          locked_by: null,
          locked_until: null,
          updated_at: now.toISOString(),
        };
        schedules.set(Number(workflow_id), rec);
        return rec;
      },

      async listSchedules(scope) {
        return Array.from(schedules.values())
          .filter((s) => s.workspace_id === scope.workspaceId && s.project_id === scope.projectId)
          .sort((a, b) => a.id - b.id);
      },

      async tickDueSchedules({ now = new Date(), onTrigger, leaseMs = 60_000 } = {}) {
        const nowMs = now.getTime();
        const triggered = [];
        for (const s of schedules.values()) {
          if (!s.enabled) continue;
          const dueMs = Date.parse(s.next_run_at);
          const lockMs = s.locked_until ? Date.parse(s.locked_until) : 0;
          if (dueMs > nowMs || lockMs > nowMs) continue;

          s.locked_by = workerId;
          s.locked_until = new Date(nowMs + leaseMs).toISOString();

          let execId = null;
          if (typeof onTrigger === 'function') {
            const out = await onTrigger(s);
            execId = out?.execution?.id ?? null;
          }

          s.last_run_at = now.toISOString();
          s.last_execution_id = execId;
          s.next_run_at = parseCronNextRun(s.cron_expr, now).toISOString();
          s.locked_by = null;
          s.locked_until = null;
          triggered.push({ schedule_id: s.id, workflow_id: s.workflow_id, execution_id: execId, next_run_at: s.next_run_at });
        }
        return triggered;
      },
    };
  }

  return {
    isInMemory: false,

    async upsertSchedule(scope, { workflow_id, cron_expr, timezone = 'America/New_York', enabled = true, now = new Date() }) {
      const [existingRows] = await pool.query(
        `SELECT * FROM va_flow_schedules WHERE workflow_id = ? AND workspace_id = ? AND project_id = ? LIMIT 1`,
        [Number(workflow_id), scope.workspaceId, scope.projectId]
      );
      const existing = existingRows[0] || null;
      // Preserve rule (Dec 15 missed-runs fix): same rule as the in-memory
      // scheduler above — an unchanged cron whose stored next_run_at is
      // due/past-due keeps that next_run_at (and its lock lease) so the
      // tick can still fire the slot; anything else recomputes.
      const existingNextMs = existing?.next_run_at ? new Date(existing.next_run_at).getTime() : NaN;
      const preserveDue = Boolean(existing)
        && String(existing.cron_expr).trim() === String(cron_expr).trim()
        && Number.isFinite(existingNextMs)
        && existingNextMs <= now.getTime();
      if (preserveDue) {
        await pool.query(
          `UPDATE va_flow_schedules SET cron_expr = ?, timezone = ?, enabled = ? WHERE id = ? AND workspace_id = ? AND project_id = ?`,
          [String(cron_expr).trim(), String(timezone || 'America/New_York').slice(0, 64), enabled ? 1 : 0, existing.id, scope.workspaceId, scope.projectId]
        );
      } else {
        const nextRun = parseCronNextRun(cron_expr, now);
        await pool.query(
          `INSERT INTO va_flow_schedules
             (workspace_id, project_id, workflow_id, cron_expr, timezone, enabled, next_run_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             cron_expr = VALUES(cron_expr),
             timezone = VALUES(timezone),
             enabled = VALUES(enabled),
             next_run_at = VALUES(next_run_at),
             locked_by = NULL,
             locked_until = NULL`,
          [scope.workspaceId, scope.projectId, Number(workflow_id), String(cron_expr).trim(), String(timezone).slice(0, 64), enabled ? 1 : 0, nextRun]
        );
      }
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_schedules WHERE workflow_id = ? AND workspace_id = ? AND project_id = ? LIMIT 1`,
        [Number(workflow_id), scope.workspaceId, scope.projectId]
      );
      return rows[0] || null;
    },

    async listSchedules(scope) {
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_schedules WHERE workspace_id = ? AND project_id = ? ORDER BY id ASC`,
        [scope.workspaceId, scope.projectId]
      );
      return rows;
    },

    async tickDueSchedules({ now = new Date(), onTrigger, leaseMs = 60_000 } = {}) {
      const leaseUntil = new Date(now.getTime() + leaseMs);
      const [dueRows] = await pool.query(
        `SELECT * FROM va_flow_schedules
         WHERE enabled = 1 AND next_run_at <= ? AND (locked_until IS NULL OR locked_until <= ?)
         ORDER BY next_run_at ASC
         LIMIT 25`,
        [now, now]
      );

      const triggered = [];
      for (const row of dueRows) {
        const [claim] = await pool.query(
          `UPDATE va_flow_schedules
           SET locked_by = ?, locked_until = ?
           WHERE id = ? AND (locked_until IS NULL OR locked_until <= ?)`,
          [workerId, leaseUntil, row.id, now]
        );
        if (!claim?.affectedRows) continue;

        let execId = null;
        if (typeof onTrigger === 'function') {
          const out = await onTrigger(row);
          execId = out?.execution?.id ?? null;
        }

        const nextRun = parseCronNextRun(row.cron_expr, now);
        await pool.query(
          `UPDATE va_flow_schedules
           SET last_run_at = ?, last_execution_id = ?, next_run_at = ?, locked_by = NULL, locked_until = NULL
           WHERE id = ?`,
          [now, execId, nextRun, row.id]
        );
        triggered.push({ schedule_id: row.id, workflow_id: row.workflow_id, execution_id: execId, next_run_at: nextRun.toISOString() });
      }
      return triggered;
    },
  };
}
