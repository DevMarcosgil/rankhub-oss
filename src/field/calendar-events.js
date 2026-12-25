// src/field/calendar-events.js - Roofr walk lane L4 (RC-G, RX-w1-34, 47, 48, 49; migration 347): events typed on the Jobs
// calendar itself. 13 event types in 6 groups (our own roofing taxonomy), the event form (type, title, start and end, repeat,
// all day, job or place, invitees, notes), click-to-create from a day slot, and a per-type visibility filter.
// Times are typed as Eastern wall time and stored as instants (an all-day event stores its dates). Invitees are recorded only:
// nothing is emailed or texted from here. A repeating event is one row expanded when the calendar is read.
import { q, one } from '../db.js';
import { fail, str, idOf, txRetry } from '../crm/store.js';
import { expandRecurringEvent, normalizeRecurrenceRule, writeEventRecurrenceIn, recurrenceLastDate, FREQUENCIES, MAX_EXPAND_OCCURRENCES } from './roofr-recurring-events.js';
import { localToIso } from '../crm/calendar.js';
import { writeLog } from './store.js';
import * as team from './team.js';
import { emitCalendarEvent } from '../crm/calendar-event-triggers.js'; // RX-w5-10

const TZ = 'America/New_York';
export const EVENT_GROUPS = Object.freeze([
  { key: 'sales', label: 'Sales', types: [{ key: 'inspection', label: 'Roof inspection' }, { key: 'estimate_visit', label: 'Estimate visit' }, { key: 'sales_meeting', label: 'Sales meeting' }] },
  { key: 'drops', label: 'Drop-offs and pickups', types: [{ key: 'material_delivery', label: 'Material delivery' }, { key: 'equipment_pickup', label: 'Equipment pickup' }] },
  { key: 'production', label: 'Production', types: [{ key: 'tear_off', label: 'Tear-off' }, { key: 'install', label: 'Install' }, { key: 'repair', label: 'Repair visit' }] },
  { key: 'post', label: 'After the work', types: [{ key: 'final_inspection', label: 'Final inspection' }, { key: 'cleanup', label: 'Cleanup and punch list' }] },
  { key: 'general', label: 'General', types: [{ key: 'meeting', label: 'Meeting' }, { key: 'other', label: 'Other' }] },
  { key: 'unavailable', label: 'Unavailable', types: [{ key: 'unavailable', label: 'Unavailable' }] },
]);
export const EVENT_TYPES = Object.freeze(Object.fromEntries(EVENT_GROUPS.flatMap(g => g.types.map(t => [t.key, { label: t.label, group: g.label, groupKey: g.key }]))));
export const typeOf = v => (Object.hasOwn(EVENT_TYPES, v) ? v : null);
export const REPEATS = Object.freeze({ none: 'Does not repeat', daily: 'Every day', weekdays: 'Every weekday', weekly: 'Every week', monthly: 'Every month', yearly: 'Every year' });
export const repeatOf = v => (Object.hasOwn(REPEATS, v) ? v : 'none');
const MAX_OCCURRENCES = 400; const MAX_INVITEES = 50;

// ---------- pure date helpers ----------
const DATE = /^\d{4}-\d{2}-\d{2}$/; const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const validDate = (v, label) => { const s = String(v ?? '').trim(); if (!DATE.test(s) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) fail(400, `${label} must be a date`); return s; };
const ET = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const etParts = (d) => { const p = Object.fromEntries(ET.formatToParts(d).filter(x => x.type !== 'literal').map(x => [x.type, x.value])); return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` }; };
const dayOfMonth = d => Number(d.slice(8)); const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const iso = v => (v instanceof Date ? v.toISOString() : String(v ?? ''));

export const inviteeUsers = (v) => [...new Set([].concat(v || []).flatMap(x => String(x).split(',')).map(s => s.trim()).filter(s => /^\d+$/.test(s)).map(Number))].slice(0, MAX_INVITEES);
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
const inviteeEmails = (v) => [...new Set([].concat(v || []).flatMap(x => String(x).split(/[,;\s]+/)).map(s => s.trim().toLowerCase()).filter(s => s.length <= 254 && EMAIL.test(s)))].slice(0, MAX_INVITEES);

// The event form -> a row. Throws a 400 (CrmError) with a plain message.
export function parseEventInput(b = {}) {
  const type = typeOf(String(b.type ?? '')) || fail(400, 'Choose an event type');
  const title = str(b.title, { max: 160, min: 1, label: 'Title' });
  const allDay = ['1', 'true', 'on', 1, true].includes(b.all_day);
  const start_date = validDate(b.start_date, 'Start date');
  const end_date = String(b.end_date ?? '').trim() ? validDate(b.end_date, 'End date') : start_date;
  let start_at; let end_at; let start_time = ''; let end_time = '';
  if (allDay) {
    if (end_date < start_date) fail(400, 'The end date cannot be before the start date');
    start_at = start_date; end_at = end_date;
  } else {
    start_time = TIME.test(String(b.start_time ?? '')) ? String(b.start_time) : fail(400, 'Choose a start time');
    start_at = localToIso(start_date, start_time, TZ);
    if (String(b.end_time ?? '').trim()) {
      end_time = TIME.test(String(b.end_time)) ? String(b.end_time) : fail(400, 'End time must look like 14:30');
      end_at = localToIso(end_date, end_time, TZ);
      if (Date.parse(end_at) <= Date.parse(start_at)) fail(400, 'The end must be after the start');
    } else end_at = new Date(Date.parse(start_at) + 3600000).toISOString();
  }
  // Legacy repeat submissions (including weekdays and yearly) remain valid.
  const frequency = b.recurrence_freq ?? b.frequency;
  const legacy = frequency === undefined ? b.repeat : frequency;
  const modern = FREQUENCIES.includes(frequency);
  if (frequency && !modern && !Object.hasOwn(REPEATS, frequency)) fail(400, 'Choose a valid repeat frequency');
  const repeat = modern ? 'none' : repeatOf(String(legacy || 'none'));
  const until = b.recurrence_until ?? b.repeat_until;
  let recurrence;
  if (modern) {
    recurrence = normalizeRecurrenceRule({ frequency, interval_count: b.interval_count, by_weekday: b.by_weekday, until_date: until,
      max_occurrences: b.max_occurrences, excluded_dates: b.excluded_dates });
    if (recurrence.until_date && recurrence.until_date < start_date) fail(400, 'Repeat until cannot be before the start date');
  } else if (frequency !== undefined || b.repeat !== undefined) recurrence = null;
  let repeat_until = null;
  if (repeat !== 'none') {
    if (!String(until ?? '').trim()) fail(400, 'Choose the date a repeating event repeats until');
    repeat_until = validDate(until, 'Repeat until');
    if (repeat_until < start_date) fail(400, 'Repeat until cannot be before the start date');
  }
  const job = String(b.job_id ?? '').trim();
  return {
    type, title, all_day: allDay, start_date, start_time, end_date, end_time, start_at, end_at, tz: TZ, repeat, repeat_until, recurrence,
    description: str(b.description, { max: 5000, label: 'Notes' }), location: str(b.location, { max: 255, label: 'Place' }),
    job_id: job ? idOf(job, 'Job') : null, invitee_emails: inviteeEmails(b.invitees), invitee_users: inviteeUsers(b.invitee_users),
  };
}

// Dates (Eastern, YYYY-MM-DD) the event falls on inside [from, to). A day-of-month that a short month lacks lands on that month's last day.
export function occurrenceDates(ev, from, to) {
  const out = []; const start = ev.start_date; const until = ev.repeat_until || null;
  const inWin = d => d >= from && d < to && (!until || d <= until);
  if (!ev.repeat || ev.repeat === 'none') return inWin(start) ? [start] : [];
  const [y0, m0] = start.split('-').map(Number); const dom = dayOfMonth(start);
  for (let i = 0; i < MAX_OCCURRENCES * 4 && out.length < MAX_OCCURRENCES; i++) {
    let d;
    if (ev.repeat === 'daily') d = addDays(start, i);
    else if (ev.repeat === 'weekly') d = addDays(start, i * 7);
    else if (ev.repeat === 'weekdays') { d = addDays(start, i); const w = new Date(`${d}T12:00:00Z`).getUTCDay(); if (w === 0 || w === 6) continue; }
    else if (ev.repeat === 'monthly') { const m = m0 - 1 + i; const y = y0 + Math.floor(m / 12); const mm = (m % 12) + 1; d = `${y}-${String(mm).padStart(2, '0')}-${String(Math.min(dom, lastDay(y, mm))).padStart(2, '0')}`; }
    else { const y = y0 + i; d = `${y}-${String(m0).padStart(2, '0')}-${String(Math.min(dom, lastDay(y, m0))).padStart(2, '0')}`; }
    if (d >= to || (until && d > until)) break;
    if (d >= from) out.push(d);
  }
  return out;
}

// DB rows -> calendar events (kind 'event'), one per occurrence.
export function eventsFromRows(rows, { from, to, projectId = '' } = {}) {
  const out = [];
  for (const r of rows) {
    const allDay = !!Number(r.all_day);
    const si = iso(r.start_at); const ei = r.end_at ? iso(r.end_at) : null;
    const startDate = allDay ? si.slice(0, 10) : etParts(new Date(si)).date;
    const startTime = allDay ? '' : etParts(new Date(si)).time;
    const rule = repeatOf(r.repeat_rule); const until = r.repeat_until ? iso(r.repeat_until).slice(0, 10) : null;
    const occurrences = r.frequency ? expandRecurringEvent(r, r, {
      windowStart: allDay ? from + 'T00:00:00Z' : localToIso(from, '00:00', TZ),
      windowEnd: new Date(Date.parse(allDay ? to + 'T00:00:00Z' : localToIso(to, '00:00', TZ)) - 1),
      limit: MAX_EXPAND_OCCURRENCES,
    }) : occurrenceDates({ start_date: startDate, repeat: rule, repeat_until: until }, from, to)
      .map(date => ({ occurrence_date: date }));
    const spanMs = ei ? Date.parse(ei) - Date.parse(si) : 3600000;
    const spanDays = allDay && ei ? Math.round((Date.parse(ei) - Date.parse(si)) / 86400000) : 0;
    for (const occurrence of occurrences) {
      const d = occurrence.occurrence_date;
      const start = allDay ? d : occurrence.starts_at ?? localToIso(d, startTime, TZ);
      const end = allDay ? addDays(d, spanDays) : new Date(Date.parse(start) + spanMs).toISOString();
      const t = EVENT_TYPES[r.type] || EVENT_TYPES.other;
      out.push({ kind: 'event', id: `${r.id}:${d}`, event_id: Number(r.id), event_type: r.type, ...(r.job_id != null ? { job_id: Number(r.job_id) } : {}), title: r.title, sub: [t.label, r.job_code, r.location].filter(Boolean).join(' · '),
        date: d, time: allDay ? '' : etParts(new Date(start)).time, start, end, all_day: allDay, user_id: r.created_by ?? null, crew: '', recurring: !!r.frequency || rule !== 'none',
        href: `/field/calendar?${new URLSearchParams({ project: String(projectId), view: 'day', date: d, edit: String(r.id) })}#event-form`, color_key: null, done: false });
    }
  }
  return out;
}

export const hiddenTypesOf = (v) => [...new Set([].concat(v || []).flatMap(x => String(x).split(',')).map(s => s.trim()).filter(s => typeOf(s)))];
export const filterByEventType = (events, hidden = []) => (hidden.length ? events.filter(e => e.kind !== 'event' || !hidden.includes(e.event_type)) : events);

// Click an empty slot in the day grid (or "+ Event") -> the page opens with a draft block and the form filled with that time.
export const slotLink = (projectId, date, hour) => `/field/calendar?${new URLSearchParams({ project: String(projectId), view: 'day', date, new: hour == null ? '1' : `${String(hour).padStart(2, '0')}:00` })}#event-form`;
export function draftOf(query = {}) {
  const date = String(query.date ?? ''); const n = String(query.new ?? '');
  if (!n || !DATE.test(date) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return null;
  const start_time = TIME.test(n) ? n : '09:00';
  const h = (Number(start_time.slice(0, 2)) + 1) % 24;
  return { start_date: date, start_time, end_date: h === 0 ? addDays(date, 1) : date, end_time: `${String(h).padStart(2, '0')}:${start_time.slice(3)}` };
}

// ---------- database ----------
async function checkLinks(scope, ev) {
  if (ev.job_id != null) {
    const rows = await q('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [ev.job_id, scope.workspaceId, scope.projectId]);
    if (!(await team.filterByJob(scope, rows, 'id')).length) fail(400, 'That job is not in this project'); // an assigned-only role can link only its own jobs
  }
  if (ev.invitee_users.length) {
    const rows = await q(`SELECT id FROM users WHERE workspace_id=? AND id IN (${ev.invitee_users.map(() => '?').join(',')})`, [scope.workspaceId, ...ev.invitee_users]);
    ev.invitee_users = rows.map(r => Number(r.id));
  }
}
const toDb = ev => ({ start: ev.all_day ? new Date(`${ev.start_at}T00:00:00Z`) : new Date(ev.start_at), end: ev.all_day ? new Date(`${ev.end_at}T00:00:00Z`) : new Date(ev.end_at) });
const invitesJson = ev => JSON.stringify({ users: ev.invitee_users, emails: ev.invitee_emails });
const cols = ev => { const t = toDb(ev); return [ev.type, ev.title, ev.description || null, ev.location, ev.job_id, ev.all_day ? 1 : 0, t.start, t.end, ev.tz, ev.repeat, ev.repeat_until, invitesJson(ev)]; };

export async function createEvent(scope, b) {
  const ev = parseEventInput(b); await checkLinks(scope, ev);
  const r = await txRetry(async db => {
    const row = await db.run(`INSERT INTO field_calendar_events (workspace_id, project_id, created_by, type, title, description, location, job_id, all_day, start_at, end_at, tz, repeat_rule, repeat_until, invitees)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, scope.userId ?? null, ...cols(ev)]);
    if (ev.recurrence) await writeEventRecurrenceIn(db, scope, row.insertId, ev.recurrence);
    return row;
  });
  if (ev.job_id != null) await writeLog({ run: q }, scope, ev.job_id, 'update_job', `Calendar: ${EVENT_TYPES[ev.type].label} "${ev.title}" on ${ev.start_date}`, {}).catch(() => {});
  await emitCalendarEvent(scope, 'created', { id: r.insertId, job_id: ev.job_id, type: ev.type, title: ev.title }); // RX-w5-10
  return { id: Number(r.insertId), date: ev.start_date };
}
const RULE_COLUMNS = 'cr.frequency, cr.interval_count, cr.by_weekday, cr.until_date, cr.max_occurrences, cr.excluded_dates_json';
const RULE_JOIN = 'LEFT JOIN field_calendar_recurrences cr ON cr.source_event_id=e.id AND cr.workspace_id=e.workspace_id AND cr.project_id=e.project_id AND cr.active=1';
// A single event is read through the same job gate as the rest of the calendar: an assigned-only role sees an event on a job
// only when the job is theirs (events with no job stay visible). null = not there for this viewer.
async function visibleRow(scope, id) {
  const n = Number(id); if (!Number.isSafeInteger(n) || n <= 0) return null;
  const rows = await q(`SELECT e.*, ${RULE_COLUMNS} FROM field_calendar_events e ${RULE_JOIN} WHERE e.id=? AND e.workspace_id=? AND e.project_id=?`, [n, scope.workspaceId, scope.projectId]);
  return (await team.filterByJob(scope, rows, 'job_id', { keepNull: true }))[0] || null;
}
export const maskEventText = (f) => ({ ...f, title: team.maskMoneyText(f.title), description: team.maskMoneyText(f.description), location: team.maskMoneyText(f.location) });
const canMoney = async (scope) => (scope.userId ? (await team.permissionsFor(scope).catch(() => new Set())).has('money.view') : true);
export async function updateEvent(scope, b) {
  const id = idOf(b.id, 'Event');
  const row = await visibleRow(scope, id);
  if (!row) fail(404, 'That event does not exist');
  const ev = parseEventInput(b); await checkLinks(scope, ev);
  await txRetry(async db => {
    const updated = await db.run(`UPDATE field_calendar_events SET type=?, title=?, description=?, location=?, job_id=?, all_day=?, start_at=?, end_at=?, tz=?, repeat_rule=?, repeat_until=?, invitees=? WHERE id=? AND workspace_id=? AND project_id=?`,
      [...cols(ev), id, scope.workspaceId, scope.projectId]);
    if (!updated.affectedRows) fail(404, 'That event does not exist');
    if (ev.recurrence !== undefined) await writeEventRecurrenceIn(db, scope, id, ev.recurrence);
  });
  await emitCalendarEvent(scope, 'updated', { id, job_id: ev.job_id ?? row.job_id, type: ev.type, title: ev.title }); // RX-w5-10
  return { id, date: ev.start_date };
}
export async function deleteEvent(scope, b) {
  const id = idOf(b.id, 'Event');
  const row = await visibleRow(scope, id);
  if (!row) fail(404, 'That event does not exist');
  await txRetry(async db => {
    const r = await db.run('DELETE FROM field_calendar_events WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'That event does not exist');
    await db.run('DELETE FROM field_calendar_recurrences WHERE source_event_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  });
  await emitCalendarEvent(scope, 'deleted', row); // RX-w5-10
  return { id };
}
export async function getEvent(scope, id) {
  const r = await visibleRow(scope, id);
  if (!r) return null;
  const f = formOf(r);
  return (await canMoney(scope)) ? f : maskEventText(f);
}
function formOf(r) {
  const allDay = !!Number(r.all_day); const si = iso(r.start_at); const ei = iso(r.end_at);
  const s = allDay ? { date: si.slice(0, 10), time: '' } : etParts(new Date(si)); const e = allDay ? { date: ei.slice(0, 10), time: '' } : etParts(new Date(ei));
  let inv = { users: [], emails: [] }; try { inv = { ...inv, ...JSON.parse(r.invitees || '{}') }; } catch { /* keep empty */ }
  const rec = r.frequency ? normalizeRecurrenceRule(r) : null;
  return { ...(rec ? { recurrence: rec } : {}), id: Number(r.id), type: r.type, title: r.title, description: r.description || '', location: r.location || '', job_id: r.job_id == null ? '' : String(r.job_id), all_day: allDay,
    start_date: s.date, start_time: s.time, end_date: e.date, end_time: e.time, repeat: rec?.frequency || repeatOf(r.repeat_rule), repeat_until: rec?.until_date || (r.repeat_until ? iso(r.repeat_until).slice(0, 10) : ''), invitee_users: (inv.users || []).map(String), invitees: (inv.emails || []).join(', ') };
}
// Raw rows that can touch [from, to) (Eastern dates): single events by start, repeating ones from their start until their end date.
export async function loadEventRows(scope, { from, to }) {
  const fromD = new Date(Date.parse(`${from}T00:00:00Z`) - 14 * 3600000); const toD = new Date(Date.parse(`${to}T00:00:00Z`) + 14 * 3600000);
  const rows = await q(`SELECT e.*, j.job_code, ${RULE_COLUMNS} FROM field_calendar_events e ${RULE_JOIN} LEFT JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id
    WHERE e.workspace_id=? AND e.project_id=? AND e.start_at < ? AND ((cr.id IS NOT NULL AND (cr.until_date IS NULL OR cr.until_date >= ?)) OR (cr.id IS NULL AND ((e.repeat_rule='none' AND e.start_at >= ?) OR (e.repeat_rule<>'none' AND (e.repeat_until IS NULL OR e.repeat_until >= ?))))) ORDER BY e.start_at LIMIT 2000`,
  [scope.workspaceId, scope.projectId, toD, from, fromD, from]);
  return team.filterByJob(scope, rows, 'job_id', { keepNull: true });
}
// RX-w1-34: a job's own events, split into upcoming and past (a repeating event counts as upcoming until its last day).
export async function eventsForJob(scope, jobId, { now = new Date() } = {}) {
  const all = await q(`SELECT e.*, j.job_code, ${RULE_COLUMNS} FROM field_calendar_events e ${RULE_JOIN} LEFT JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id WHERE e.workspace_id=? AND e.project_id=? AND e.job_id=? ORDER BY e.start_at LIMIT 500`, [scope.workspaceId, scope.projectId, idOf(jobId, 'Job')]);
  const rows = await team.filterByJob(scope, all, 'job_id', { keepNull: true });
  const money = await canMoney(scope);
  const today = etParts(now).date;
  const items = rows.map(r => {
    const f = money ? formOf(r) : maskEventText(formOf(r));
    let lastDate = f.repeat !== 'none' && f.repeat_until ? f.repeat_until : f.end_date;
    if (f.recurrence) {
      lastDate = recurrenceLastDate(r, f.recurrence);
      if (!lastDate && f.recurrence.max_occurrences) lastDate = f.start_date;
    }
    return { ...f, type_label: (EVENT_TYPES[r.type] || EVENT_TYPES.other).label, last_date: lastDate };
  });
  return { upcoming: items.filter(i => !i.last_date || i.last_date >= today), past: items.filter(i => i.last_date && i.last_date < today).reverse() };
}
