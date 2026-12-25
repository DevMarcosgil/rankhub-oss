// src/field/roofr-bulk-and-ids.js — Late-2026 Roofr parity:
// 1. Structured sequential Job IDs (e.g. JOB-2026-0042), unique per project.
// 2. Bulk Job Board actions (move stage, assign owner, archive) & Bulk Calendar
//    actions (shift dates by N days, cancel) with strict tenant scoping and max-batch guard.

import { requireJobAccess } from './job-access.js';
import { txRetry, fail, str, idOf } from '../crm/store.js';

export const MAX_BULK_ITEMS = 100;
export const BULK_JOB_ACTIONS = Object.freeze(['move_stage', 'assign', 'archive']);
export const BULK_CALENDAR_ACTIONS = Object.freeze(['shift_days', 'cancel']);

export function formatJobCode({ prefix = 'JOB', includeYear = true, padWidth = 4, seq = 1, year = new Date().getUTCFullYear() }) {
  const cleanPrefix = String(prefix || 'JOB').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'JOB';
  const width = Math.max(2, Math.min(8, Math.floor(Number(padWidth) || 4)));
  const num = String(Math.max(1, Math.floor(Number(seq) || 1))).padStart(width, '0');
  return includeYear ? `${cleanPrefix}-${year}-${num}` : `${cleanPrefix}-${num}`;
}

export function normalizeIdList(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[,\s]+/).filter(Boolean);
  const ids = [...new Set(arr.map((n) => idOf(n, 'Record')))];
  if (!ids.length) fail(400, 'Select at least one record.');
  if (ids.length > MAX_BULK_ITEMS) fail(400, `Bulk actions are limited to ${MAX_BULK_ITEMS} items at a time.`);
  return ids;
}

export async function mintJobCode(scope, fieldJobId, { db = null, year = new Date().getUTCFullYear() } = {}) {
  const mint = async tx => {
    const keys = [scope.workspaceId, scope.projectId, idOf(fieldJobId, 'Job')];
    const job = await tx.get('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE', keys);
    if (!job) fail(404, 'Job not found');
    if (!db) await requireJobAccess(scope, job.id, 'Job not found', tx);
    const existing = await tx.get('SELECT job_code FROM field_job_codes WHERE workspace_id=? AND project_id=? AND field_job_id=?', keys);
    if (existing) return existing.job_code;
    await tx.run('INSERT INTO field_job_id_sequences (workspace_id,project_id) VALUES (?,?) ON DUPLICATE KEY UPDATE id=id', keys.slice(0, 2));
    const seq = await tx.get('SELECT * FROM field_job_id_sequences WHERE workspace_id=? AND project_id=? FOR UPDATE', keys.slice(0, 2));
    const code = formatJobCode({ prefix: seq.prefix, includeYear: Number(seq.include_year) === 1, padWidth: seq.pad_width, seq: seq.next_number, year });
    await tx.run('INSERT INTO field_job_codes (workspace_id,project_id,field_job_id,job_code) VALUES (?,?,?,?)', [...keys, code]);
    await tx.run('UPDATE field_job_id_sequences SET next_number=next_number+1 WHERE id=? AND workspace_id=? AND project_id=?', [seq.id, scope.workspaceId, scope.projectId]);
    return code;
  };
  return db ? mint(db) : txRetry(mint);
}

export async function runBulkJobAction(scope, input) {
  const action = String(input.bulk_action || input.action || '');
  if (!BULK_JOB_ACTIONS.includes(action)) fail(400, 'Unsupported bulk job action');
  const ids = normalizeIdList(input.job_ids ?? input.jobIds).sort((a, b) => a - b);
  const { lockJob, moveJobIn, archiveJobIn } = await import('./store.js');
  const { requirePerm } = await import('./team.js');
  const { setJobDetails } = await import('./job-extras.js');
  await requirePerm(scope, 'jobs.edit', 'Editing jobs');
  const target = action === 'move_stage' ? str(input.stage || input.status, { min: 1, max: 64, label: 'Target stage' }) : '';
  return txRetry(async db => {
    const rows = [];
    for (const id of ids) rows.push(await lockJob(db, scope, id));
    for (const row of rows) {
      if (action === 'move_stage') await moveJobIn(db, scope, { job_id: row.id, status: target, expected_status: row.status });
      if (action === 'assign') await setJobDetails(scope, { job_id: row.id, owner_user_id: idOf(input.assignee_id ?? input.assigneeId, 'Owner') }, db);
      if (action === 'archive') await archiveJobIn(db, scope, { job_id: row.id });
    }
    return { action, updated: ids, blocked: [] };
  });
}

export function shiftIsoByDays(value, days) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) fail(400, 'Invalid event date');
  if (!Number.isInteger(Number(days)) || !Number(days) || Math.abs(Number(days)) > 365) fail(400, 'Shift days must be a non-zero integer between -365 and 365');
  return new Date(date.getTime() + Number(days) * 86400000).toISOString();
}

// A calendar day means a local date, including on a weekend when the clocks change.
function shiftedEventTime(value, days, allDay, timezone, localToIso) {
  if (!value) return null;
  const date = new Date(value);
  if (allDay) return new Date(shiftIsoByDays(date, days));
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(p => [p.type, p.value]));
  const day = shiftIsoByDays(`${parts.year}-${parts.month}-${parts.day}T12:00:00Z`, days).slice(0, 10);
  return new Date(localToIso(day, `${parts.hour}:${parts.minute}`, timezone));
}

export async function runBulkCalendarAction(scope, input) {
  const action = String(input.bulk_action || input.action || '');
  if (!BULK_CALENDAR_ACTIONS.includes(action)) fail(400, 'Unsupported bulk calendar action');
  const ids = normalizeIdList(input.event_ids ?? input.eventIds).sort((a, b) => a - b);
  const days = Number(input.days);
  if (action === 'shift_days' && (!Number.isInteger(days) || !days || Math.abs(days) > 365)) fail(400, 'Shift days must be a non-zero integer between -365 and 365');
  const { requirePerm } = await import('./team.js');
  const { emitCalendarEvent } = await import('../crm/calendar-event-triggers.js');
  const { localToIso } = await import('../crm/calendar.js');
  await requirePerm(scope, 'jobs.edit', 'Editing calendar events');
  return txRetry(async db => {
    const { workspaceId, projectId } = scope;
    for (const id of ids) {
      const params = [workspaceId, projectId, id];
      const row = await db.get('SELECT * FROM field_calendar_events WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE', params);
      if (!row) fail(404, 'Event not found');
      if (row.job_id != null) {
        const job = await db.get('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?', [workspaceId, projectId, row.job_id]);
        if (!job) fail(404, 'Event not found');
        await requireJobAccess(scope, row.job_id, 'Event not found', db);
      }
      if (action === 'cancel') {
        await db.run('DELETE FROM field_calendar_recurrences WHERE workspace_id=? AND project_id=? AND source_event_id=?', params);
        await db.run('DELETE FROM field_calendar_events WHERE workspace_id=? AND project_id=? AND id=?', params);
      } else {
        const when = date => shiftedEventTime(date, days, !!row.all_day, row.tz || 'America/New_York', localToIso);
        await db.run('UPDATE field_calendar_events SET start_at=?,end_at=?,repeat_until=DATE_ADD(repeat_until, INTERVAL ? DAY) WHERE workspace_id=? AND project_id=? AND id=?',
          [when(row.start_at), when(row.end_at), days, ...params]);
        const { shiftEventRecurrenceIn } = await import('./roofr-recurring-events.js');
        await shiftEventRecurrenceIn(db, scope, id, days);
      }
      db.after(() => emitCalendarEvent(scope, action === 'cancel' ? 'deleted' : 'updated', row));
    }
    return { action, updated: ids, ...(action === 'shift_days' ? { days } : {}) };
  });
}
