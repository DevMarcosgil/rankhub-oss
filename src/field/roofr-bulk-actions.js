// src/field/roofr-bulk-actions.js — 2026 Roofr feature:
// Structured Job IDs + Bulk Job Board & Bulk Calendar actions (tenant-scoped, capped batch size).

import { fail } from '../crm/store.js';
import { evaluateStageBlockers } from './roofr-blocking-tasks.js';

export const MAX_BULK_ITEMS = 100;

export function formatStructuredJobId({ prefix = 'JOB', includeYear = true, year = new Date().getUTCFullYear(), sequenceNumber = 1 }) {
  const cleanPrefix = String(prefix || 'JOB').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 10) || 'JOB';
  const seq = String(Math.max(1, Math.floor(Number(sequenceNumber) || 1))).padStart(4, '0');
  return includeYear ? `${cleanPrefix}-${year}-${seq}` : `${cleanPrefix}-${seq}`;
}

export function normalizeBulkIds(ids = []) {
  const unique = [...new Set((Array.isArray(ids) ? ids : [ids]).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))];
  if (!unique.length) fail(400, 'Select at least one item for a bulk action');
  if (unique.length > MAX_BULK_ITEMS) fail(400, `Bulk actions are capped at ${MAX_BULK_ITEMS} items at a time`);
  return unique;
}

/**
 * Pure dry-run / planner for bulk stage changes on the Field Job Board.
 * Respects blocking tasks so blocked jobs are reported cleanly instead of failing silently.
 */
export function planBulkJobStageMove(jobs = [], targetStageKey, blockersByJobId = new Map()) {
  const movable = [];
  const blocked = [];
  for (const job of jobs) {
    const tasks = blockersByJobId.get(Number(job.id)) || [];
    const check = evaluateStageBlockers(tasks, targetStageKey);
    if (check.allowed) {
      movable.push(Number(job.id));
    } else {
      blocked.push({ job_id: Number(job.id), reason: check.message, blockers: check.blockers });
    }
  }
  return { movable, blocked, target_stage: targetStageKey };
}

/**
 * Shifts a batch of calendar events by `offsetDays` (e.g. rain-day reschedule).
 */
export function planBulkCalendarShift(events = [], offsetDays = 1) {
  const days = Math.trunc(Number(offsetDays));
  if (!Number.isInteger(days) || days === 0 || Math.abs(days) > 365) {
    fail(400, 'offsetDays must be a non-zero integer between -365 and 365');
  }
  const deltaMs = days * 86_400_000;
  return events.map((ev) => {
    const s = new Date(ev.starts_at);
    const e = ev.ends_at ? new Date(ev.ends_at) : null;
    if (Number.isNaN(s.getTime())) fail(400, `Event #${ev.id} has an invalid start date`);
    return {
      id: Number(ev.id),
      starts_at: new Date(s.getTime() + deltaMs).toISOString(),
      ends_at: e && !Number.isNaN(e.getTime()) ? new Date(e.getTime() + deltaMs).toISOString() : null,
    };
  });
}
