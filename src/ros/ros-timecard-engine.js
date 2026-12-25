/**
 * RankHub ROS — Crew Timecard Clock-In / Clock-Out Engine
 * Node 22 ESM | Zero external dependencies | Job-linked labor tracking
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export function validateClockEventPayload(input = {}) {
  const project = Number(input.project);
  const jobId = Number(input.job_id);
  const action = String(input.action || '').trim().toLowerCase();
  const workerName = String(input.worker_name ?? '').trim();
  if ((input.worker_name != null && typeof input.worker_name !== 'string') || workerName.length > 120) {
    return { valid: false, error: 'Pick a worker from the current project.' };
  }

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'Pick a job before clocking in or out.' };
  }
  if (!['clock_in', 'clock_out'].includes(action)) {
    return { valid: false, error: 'Action must be clock_in or clock_out.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      job_id: jobId,
      action,
      worker_name: workerName,
      note: sanitizeContractorCopy(input.note || '').slice(0, 200),
    },
  };
}

export function computeTimecardSummary({ entries = [], projectId = null } = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const scoped = (Array.isArray(entries) ? entries : []).filter((e) => {
    if (!safeProjectId || e?.project_id === undefined) return true;
    return Number(e.project_id) === safeProjectId;
  });

  let totalMinutes = 0;
  const openShifts = [];

  for (const e of scoped) {
    if (e.clock_in && !e.clock_out) {
      openShifts.push({
        id: e.id ?? null,
        job_id: e.job_id ?? null,
        worker_name: sanitizeContractorCopy(e.worker_name || 'Crew'),
        clock_in: e.clock_in,
      });
      continue;
    }
    // The field timer already subtracts breaks and applies timesheet edits.
    if (Number.isSafeInteger(e.minutes) && e.minutes >= 0) {
      totalMinutes += e.minutes;
      continue;
    }
    const start = Date.parse(e.clock_in);
    const end = Date.parse(e.clock_out);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      totalMinutes += Math.round((end - start) / 60000);
    }
  }

  const hours = Math.round((totalMinutes / 60) * 100) / 100;
  return {
    project_id: safeProjectId,
    total_minutes: totalMinutes,
    total_hours: hours,
    total_hours_display: `${hours.toFixed(2)} hrs`,
    open_shifts_count: openShifts.length,
    open_shifts: openShifts,
  };
}
