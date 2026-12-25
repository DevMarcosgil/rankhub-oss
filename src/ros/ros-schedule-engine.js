/**
 * RankHub ROS — App 3: Schedule & Dispatch Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Replaces cramped 28px calendar grids on 390px phones with:
 * - Stacked Day / Week Agenda Cards (>= 48x48px tap targets)
 * - Unscheduled Approved Jobs Drawer (assign in 2 taps)
 * - Quick-Preset Date Assignment (Tomorrow Morning, Tomorrow Afternoon, Pick Date)
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export const SCHEDULE_VIEW_MODES = Object.freeze([
  { key: 'day', label: 'Day' },
  { key: 'week', label: 'Week' },
  { key: 'unscheduled', label: 'Needs a Date' },
]);

export function validDay(day) {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(String(day || ''))) return false;
  const date = new Date(day + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

export function validateScheduleJobPayload(input = {}) {
  const jobId = Number(input.job_id);
  const project = Number(input.project);
  const date = String(input.date || '').trim();
  const startTime = String(input.start_time || '08:00').trim();
  const endTime = String(input.end_time || '12:00').trim();

  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'Pick a job to schedule.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!validDay(date)) {
    return { valid: false, error: 'Pick a valid date (YYYY-MM-DD).' };
  }
  const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (!validTime.test(startTime) || !validTime.test(endTime)) {
    return { valid: false, error: 'Pick valid start and end times.' };
  }
  if (endTime <= startTime) {
    return { valid: false, error: 'End time must be after start time.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      job_id: jobId,
      project,
      date,
      start_time: startTime,
      end_time: endTime,
      crew_note: sanitizeContractorCopy(input.crew_note || '').slice(0, 300),
    },
  };
}

export function buildScheduleViewModel({
  events = [],
  jobs = [],
  viewMode = 'day',
  selectedDate = null,
  projectId = null,
} = {}) {
  const safeMode = SCHEDULE_VIEW_MODES.some((m) => m.key === viewMode) ? viewMode : 'day';
  const safeProjectId = Number(projectId || 0) || null;
  const activeDate = validDay(selectedDate) ? String(selectedDate)
    : new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

  const projectFilter = (item) => {
    if (!safeProjectId || item?.project_id === undefined || item?.project_id === null) return true;
    return Number(item.project_id) === safeProjectId;
  };

  const normalizedEvents = (Array.isArray(events) ? events : [])
    .filter(projectFilter)
    .map((ev) => ({
      id: ev.id ?? null,
      job_id: ev.job_id ?? null,
      title: sanitizeContractorCopy(ev.title || 'Scheduled Stop'),
      customer_name: sanitizeContractorCopy(ev.customer_name || ''),
      address: sanitizeContractorCopy(ev.address || ''),
      phone: sanitizeContractorCopy(ev.phone || ''),
      date: String(ev.date || ev.start_at || '').slice(0, 10),
      time_label: sanitizeContractorCopy(ev.time_label || `${ev.start_time || '08:00'} – ${ev.end_time || '12:00'}`),
      status: sanitizeContractorCopy(ev.status || 'scheduled'),
      href: ev.job_id ? `/field/board?job=${encodeURIComponent(String(ev.job_id))}` : '/library/app/schedule',
    }))
    .sort((a, b) => `${a.date} ${a.time_label}`.localeCompare(`${b.date} ${b.time_label}`));

  // F1/B17: a job with a calendar event is not "needs a date" — the queue and the calendar
  // used to disagree because the queue only looked at the job's scheduled_date field.
  const jobsWithEvents = new Set(normalizedEvents.map((e) => Number(e.job_id)).filter((n) => n > 0));
  const unscheduledJobs = (Array.isArray(jobs) ? jobs : [])
    .filter(projectFilter)
    .filter((j) => {
      const st = String(j.stage || j.status || '').toLowerCase();
      return (st === 'approved' || st === 'needs_schedule') && !j.scheduled_date && !jobsWithEvents.has(Number(j.id));
    })
    .map((j) => ({
      id: j.id ?? null,
      title: sanitizeContractorCopy(j.title || 'Approved Job'),
      customer_name: sanitizeContractorCopy(j.customer_name || ''),
      address: sanitizeContractorCopy(j.address || ''),
    }));

  const dayEvents = normalizedEvents.filter((e) => e.date === activeDate);
  const monday = new Date(activeDate + 'T00:00:00Z');
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const weekStart = monday.toISOString().slice(0, 10);
  monday.setUTCDate(monday.getUTCDate() + 7);
  const weekEnd = monday.toISOString().slice(0, 10);
  const weekEvents = normalizedEvents.filter((e) => e.date >= weekStart && e.date < weekEnd);

  return {
    project_id: safeProjectId,
    view_mode: safeMode,
    modes: SCHEDULE_VIEW_MODES.map((m) => ({
      ...m,
      active: m.key === safeMode,
      badge_count: m.key === 'unscheduled' ? unscheduledJobs.length : (m.key === 'day' ? dayEvents.length : weekEvents.length),
    })),
    selected_date: activeDate,
    day_events: dayEvents,
    week_events: weekEvents,
    unscheduled_jobs: unscheduledJobs,
    stays_in_ros: true,
  };
}
