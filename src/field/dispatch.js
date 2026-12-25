// src/field/dispatch.js — OSS track (2026-10-05): the Dispatch Calendar (Jobs > Dispatch Calendar, /field/dispatch),
// a FullCalendar 6.1.21 standard-bundle view (vendored: public/vendor/fullcalendar.global.min.js) of who is where:
// crm_appointments, field_time_entries (crew hours on a job) and the job dates (field_jobs date_* columns, all-day),
// plus crew dispatch rows when the peer work-order table exists. Read-only except one move: dragging an appointment
// reschedules it through crm/calendar.js rescheduleAppointment (its expected_start_at revision guard, the calendar's
// opening hours, conflicts and the day cap all apply), behind jobs.edit. No money is ever part of an event: worker
// hourly rates stay out, so the page needs no money.view scrub.
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import * as cal from './calendar.js';
import { notTrashed } from './schema-probe.js';
import { jobFilterSql } from './job-access.js'; // r11: assigned-only roles

// r13-field: 'visit' = recurring maintenance plan visits (src/field/plans.js), read-only here (move one on /field/plans).
export const KINDS = ['appointment', 'time', 'milestone', 'dispatch', 'visit'];
export const KIND_LABELS = { appointment: 'Appointment', time: 'Time entry', milestone: 'Job date', dispatch: 'Crew dispatch', visit: 'Plan visit' };
// Token colours only (var(--chart-N)), never a literal colour.
export const KIND_COLORS = { appointment: 'var(--chart-1)', time: 'var(--chart-2)', milestone: 'var(--chart-3)', dispatch: 'var(--chart-4)', visit: 'var(--chart-5)' };
export const MAX_RANGE_DAYS = 62;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
// FullCalendar asks with ?start=&end= as ISO strings (with an offset); we take their Eastern dates. `to` is exclusive.
export function rangeOf(query = {}, today = cal.etParts(new Date()).date) {
  const asDay = (v) => {
    const s = String(v || '').trim();
    if (!s) return null;
    if (DAY.test(s)) return s;
    const ms = Date.parse(s);
    if (!Number.isFinite(ms)) fail(400, 'start and end must be dates like 2026-10-05');
    return cal.etParts(new Date(ms)).date;
  };
  const from = asDay(query.start) || cal.addDays(today, -7);
  const to = asDay(query.end) || cal.addDays(from, 35);
  if (to <= from) fail(400, 'end must be after start');
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > MAX_RANGE_DAYS) fail(400, `Ask for at most ${MAX_RANGE_DAYS} days at a time`);
  return { from, to };
}

// Time entries that start inside [from, to) Eastern. A running timer (no end yet) shows up to now.
export async function loadTimeEntries(scope, { from, to }) {
  const fromAt = new Date(Date.parse(`${from}T00:00:00Z`) - 14 * 3600000); const toAt = new Date(Date.parse(`${to}T00:00:00Z`) + 14 * 3600000);
  const trash = await notTrashed('j');
  const only = await jobFilterSql(scope, 't.job_id'); // r11: assigned-only roles
  return q(`SELECT t.id, t.job_id, t.started_at, t.ended_at, t.minutes, t.break_minutes, w.name AS worker_name, j.job_code, j.crew
    FROM field_time_entries t JOIN field_workers w ON w.id=t.worker_id JOIN field_jobs j ON j.id=t.job_id
    WHERE t.workspace_id=? AND t.project_id=? AND t.started_at>=? AND t.started_at<?${trash}${only.sql} ORDER BY t.started_at LIMIT 2000`,
  [scope.workspaceId, scope.projectId, fromAt, toAt, ...only.args]);
}

// Pure: merged calendar events (src/field/calendar.js mergeEvents shape) + time entry rows → FullCalendar event objects.
// canEdit decides whether an appointment may be dragged (the server checks again on the move).
export function toFullCalendar({ events = [], timeEntries = [] }, { from, to, projectId, canEdit = false, now = new Date() } = {}) {
  const out = [];
  for (const e of events) {
    if (!KINDS.includes(e.kind)) continue; // tasks live on the Calendar page, not here
    const editable = e.kind === 'appointment' && canEdit && !e.done; // done = not confirmed (showed, no-show)
    const base = { id: `${e.kind}:${e.id}`, title: e.title, url: e.href || undefined, backgroundColor: KIND_COLORS[e.kind], borderColor: KIND_COLORS[e.kind], classNames: [`fc-rh-${e.kind}`],
      startEditable: editable, durationEditable: false, extendedProps: { kind: e.kind, kind_label: KIND_LABELS[e.kind], sub: e.sub || '', crew: e.crew || '', record_id: e.kind === 'appointment' ? Number(e.id) : null, ...(e.recurring ? { recurring: true } : {}) } };
    if (e.all_day) out.push({ ...base, allDay: true, start: e.date, end: e.end && DAY.test(e.end) && e.end > e.date ? cal.addDays(e.end, 1) : undefined });
    else out.push({ ...base, allDay: false, start: e.start, end: e.end || undefined });
  }
  for (const t of timeEntries) {
    const start = new Date(t.started_at);
    const date = cal.etParts(start).date;
    if (date < from || date >= to) continue;
    const end = t.ended_at ? new Date(t.ended_at) : (t.minutes != null ? new Date(start.getTime() + (Number(t.minutes) + Number(t.break_minutes || 0)) * 60000) : now);
    const hours = t.minutes != null ? `${(Number(t.minutes) / 60).toFixed(2).replace(/\.?0+$/, '')} h` : 'running';
    out.push({ id: `time:${t.id}`, title: `${t.worker_name} · ${t.job_code} (${hours})`, allDay: false, start: start.toISOString(), end: (end > start ? end : new Date(start.getTime() + 15 * 60000)).toISOString(),
      url: `/field/job?project=${projectId}&job=${t.job_id}&tab=time`, backgroundColor: KIND_COLORS.time, borderColor: KIND_COLORS.time, classNames: ['fc-rh-time'], startEditable: false, durationEditable: false,
      extendedProps: { kind: 'time', kind_label: KIND_LABELS.time, sub: t.worker_name, crew: t.crew || '', record_id: null } });
  }
  return out.sort((a, b) => String(a.start).localeCompare(String(b.start)));
}

export async function loadDispatchEvents(scope, { from, to, canEdit = false, kinds = [] } = {}) {
  const [{ events, dispatch }, timeEntries] = await Promise.all([cal.loadEvents(scope, { from, to, showCompleted: true }), loadTimeEntries(scope, { from, to })]);
  // Work-order dispatch rows come from wo.calendarEvents on /field/dispatch (richer: status, link to the work order);
  // the calendar's copy of the same rows (dispatch.source 'work_orders') is dropped here so none shows twice.
  const own = dispatch.source === 'work_orders' ? events.filter(e => e.kind !== 'dispatch') : events;
  let list = toFullCalendar({ events: own, timeEntries }, { from, to, projectId: scope.projectId, canEdit });
  if (kinds.length) list = list.filter(e => kinds.includes(e.extendedProps.kind));
  return { events: list, dispatch };
}
