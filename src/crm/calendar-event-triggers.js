// src/crm/calendar-event-triggers.js - Roofr RX-w5-10: workflow triggers on the Jobs calendar's own events
// (src/field/calendar-events.js, migration 347). Created, updated and deleted fire where the event is written; upcoming
// and finished come from the hourly time-trigger pass (src/crm/time-triggers.js). Only an event linked to a job fires:
// the job (and its customer) is who the workflow runs for. Every trigger can be narrowed to one or more event types
// (calendar_type, "a|b"; event_type is taken by the appointment filter); upcoming also reads hours_left_max ("starts within N hours", default 24).
// Nothing is sent from here: the event enrolls a workflow like any other.
import { one } from '../db.js';
import { tx } from './store.js';
import { emitEvent } from './events.js';

export const CAL_TRIGGERS = Object.freeze({
  'calendar_event.created': 'Calendar event created',
  'calendar_event.updated': 'Calendar event updated',
  'calendar_event.deleted': 'Calendar event deleted',
  'calendar_event.upcoming': 'Calendar event coming up',
  'calendar_event.finished': 'Calendar event finished',
});
export const CAL_TRIGGER_FILTERS = Object.freeze({
  'calendar_event.created': ['calendar_type'], 'calendar_event.updated': ['calendar_type'], 'calendar_event.deleted': ['calendar_type'],
  'calendar_event.upcoming': ['calendar_type', 'hours_left_max'], 'calendar_event.finished': ['calendar_type'],
});
export const CAL_TIME_TRIGGERS = ['calendar_event.upcoming', 'calendar_event.finished'];
export const UPCOMING_DEFAULT_HOURS = 24;
export const UPCOMING_MAX_HOURS = 24 * 14;

// Pure: the payload an event carries.
export function calPayload(row, extra = {}) {
  return { event_id: Number(row.event_id ?? row.id), job_id: row.job_id == null || row.job_id === '' ? null : Number(row.job_id), calendar_type: row.type ?? row.event_type, title: row.title || '', ...extra };
}
// Pure: the widest "starts within N hours" among the published workflows (blank = the default), capped.
export function maxHoursLeftOf(definitions) {
  let max = 0;
  for (const d of definitions || []) {
    let def = d;
    if (typeof d === 'string') { try { def = JSON.parse(d || '{}'); } catch { def = {}; } }
    const n = Number(def?.trigger?.filters?.hours_left_max);
    max = Math.max(max, Number.isFinite(n) && n > 0 ? Math.min(n, UPCOMING_MAX_HOURS) : UPCOMING_DEFAULT_HOURS);
  }
  return max || UPCOMING_DEFAULT_HOURS;
}
// Pure: which occurrences (from eventsFromRows) fire now. upcoming: starts after now and within `hours`; finished: ended
// in the last 24 hours (the hourly pass sees each one at least once). Only occurrences on a job.
export function dueOccurrences(type, occurrences, { now = new Date(), hours = UPCOMING_DEFAULT_HOURS } = {}) {
  const t = now.getTime();
  const at = (v, allDay) => Date.parse(allDay && /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? `${v}T05:00:00Z` : v); // an all-day date counts from Eastern midnight (EST)
  return (occurrences || []).filter(o => o.job_id != null).flatMap(o => {
    if (type === 'calendar_event.upcoming') {
      const s = at(o.start, o.all_day);
      if (!(s > t && s - t <= hours * 3600000)) return [];
      return [{ o, hours_left: Math.max(0, Math.ceil((s - t) / 3600000)) }];
    }
    const e = at(o.end || o.start, o.all_day);
    return e <= t && t - e <= 24 * 3600000 ? [{ o, hours_left: null }] : [];
  });
}

// Raised by createEvent / updateEvent / deleteEvent. Never throws into the calendar write.
export async function emitCalendarEvent(scope, kind, row) {
  if (!row || row.job_id == null || row.job_id === '') return false;
  try {
    const job = await one('SELECT id, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [Number(row.job_id), scope.workspaceId, scope.projectId]);
    if (!job) return false;
    return await tx(db => emitEvent(db, scope, `calendar_event.${kind}`, { contactId: job.contact_id ?? null, jobId: Number(job.id) }, calPayload(row)));
  } catch { return false; }
}
