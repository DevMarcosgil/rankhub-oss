// Calendars + public booking (GHL lane batch B2), ported from the ghl-clone starter (src/tools/calendar.js) to MySQL.
// Times are UTC epoch ms. Availability is weekly windows in the calendar's IANA time zone, checked instant by instant
// so DST changes never invent or drop wall-clock minutes. A booking locks its calendar row (SELECT ... FOR UPDATE), so
// two visitors can never take the same slot. Public receipts carry an HMAC capability for cancel/reschedule; only its
// digest is stored. No email, SMS or calendar sync is sent from here.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, txRetry, fail, str, idOf, activity, createContact, formFields, validateAnswers } from './store.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from './placeholder-email.js';
import { emitEvent } from './events.js';
import { earn } from './engagement.js'; // wave 2 lane 9
import { requireJobAccess } from '../field/job-access.js'; // field quick wins (150): a booking on a job the login may see
import { zonedParts, expandRecurrence, FREQS, MAX_OCCURRENCES, freeMembers, chooseMember, parseQuestions, questionsToText, checkAnswers } from './calendar-rules.js'; // parity lane 4: pure rules
import { loadPlan, serviceMenuExists, resourcesFree, reserveResources, resourceHolds, eventSeatsTaken, addonIdsOf } from './calendar-services.js'; // wave 2 lane 18: services, staff, rooms, events
import { parseGuests, maxGuestsIn, normalizeMeeting, idList, resourceFits, RuleError } from './service-rules.js';
import { enqueue } from '../jobs.js';
import { MEETING_JOB, zoomReady } from './calendar-meetings.js';
import { externalBusy, writeBackJob } from './calendar-connections.js';
import * as W31 from './calendar-w31-rules.js'; // W3.1: slugs, look, durations, places, embed, consent, cut-off, messages
import * as W32 from './calendar-w32-rules.js'; // W3.2: date-specific hours, separate buffers

export const NOTICE_JOB = 'crm_calendar_notice'; // W3.1 GHL-066: handled in calendar-notify.js (loaded by src/jobs/index.js)

const digest = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
export const DEFAULT_WEEK = [1, 2, 3, 4, 5].map((day) => ({ day, start: 540, end: 1020 }));
export const TYPES = ['personal', 'event', 'round_robin', 'class', 'collective', 'service'];
export const STATUSES = ['confirmed', 'showed', 'noshow', 'cancelled'];
const reader = { all: q, get: one, run: q };

const parseWeek = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
const parseJson = (v, fallback) => { try { return v ? JSON.parse(v) : fallback; } catch { return fallback; } };
export const RR_MODES = ['least_recent', 'equal'];
export const TEAM_TYPES = ['round_robin', 'collective'];
const isClass = (cal) => cal.calendar_type === 'class' && Number(cal.capacity) > 1;
export function safeCalendar(row) {
  const { booking_secret, page_head_code, page_body_code, ...rest } = row; // the secret never leaves the server; the page code (Batch R2 D-A2-048) is exposed only while CRM_BOOKING_PAGE_CODE is on
  const questions = Array.isArray(row.questions) ? row.questions : parseJson(row.questions, []);
  const locations = W31.parseLocationsJson(row.meeting_locations);
  let durationList = []; try { durationList = W31.parseDurations(row.durations ?? ''); } catch { durationList = []; }
  let origins = []; try { origins = W31.parseOrigins(row.embed_origins ?? ''); } catch { origins = []; }
  const { deleted_at, meeting_locations, ...keep } = rest;
  return { ...keep, active: !!row.active, availability: parseWeek(row.availability), questions, questions_text: questionsToText(questions), path: `/b/${row.token}`,
    deleted: !!deleted_at, deleted_at: deleted_at ? new Date(deleted_at).toISOString() : null, show_tz_picker: row.show_tz_picker === undefined ? true : !!Number(row.show_tz_picker), count_open_days: !!Number(row.count_open_days || 0), show_seats: row.show_seats === undefined ? true : !!Number(row.show_seats),
    slug: row.slug || null, layout: row.layout || 'standard', widget_order: row.widget_order || 'date_first', widget_color: row.widget_color || '', button_text: row.button_text || '', look_busy_pct: Number(row.look_busy_pct || 0), change_cutoff_hours: Number(row.change_cutoff_hours || 0),
    durations_list: durationList, durations_text: W31.durationsText(durationList), locations, locations_text: W31.locationsText(locations), consent_text: row.consent_text || '', embed_origin_list: origins, embed_origins_text: W31.originsText(origins), form_id: row.form_id != null ? Number(row.form_id) : null,
    page_head_code: page_head_code || '', page_body_code: page_body_code || '' }; // Batch R2 D-A2-048: carried so a save keeps it; rendered on the public page only while CRM_BOOKING_PAGE_CODE is on (routes/booking.js gates it)
}

// ---------- validation ----------
function intIn(v, lo, hi, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${label} must be a whole number from ${lo} to ${hi}`);
  return n;
}
export function validTimezone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(); return true; } catch { return false; }
}
// Accepts [{day,start,end}] (minutes from midnight) or the HTML form fields day_<n>_start / day_<n>_end as HH:MM.
export function weekFrom(input) {
  let week = input.availability;
  if (typeof week === 'string') week = JSON.parse(week || '[]');
  if (!Array.isArray(week)) {
    week = [];
    const mins = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
    for (let d = 0; d < 7; d++) {
      const s = mins(input[`day_${d}_start`]); const e = mins(input[`day_${d}_end`]);
      if (s != null && e != null) week.push({ day: d, start: s, end: e });
    }
  }
  if (week.length > 28) fail(400, 'Use up to 28 opening windows');
  const out = week.map((w) => ({ day: intIn(w.day, 0, 6, 'Day'), start: intIn(w.start, 0, 1435, 'Start'), end: intIn(w.end, 5, 1440, 'End') }))
    .sort((a, b) => a.day - b.day || a.start - b.start);
  out.forEach((w, i) => {
    if (w.start >= w.end || w.start % 5 || w.end % 5) fail(400, 'Opening hours must end after they start and use five-minute steps');
    if (i && out[i - 1].day === w.day && out[i - 1].end > w.start) fail(400, 'Opening hours on the same day cannot overlap');
  });
  return out;
}
function questionsFrom(v) {
  try { return parseQuestions(v); } catch (e) { if (e instanceof RangeError || e instanceof SyntaxError) fail(400, e instanceof SyntaxError ? 'Questions are not valid' : e.message); throw e; }
}
// W3.1: the page, the window and the booking choices of a calendar. A key left out keeps what the calendar has.
const cleanPageCode = (v, label) => { const s = String(v ?? ''); if (s.length > 20000) fail(400, `${label} is at most 20,000 characters`); return s; }; // Batch R2 D-A2-048
const W31_BASE = { slug: null, layout: 'standard', widget_color: '', button_text: '', widget_order: 'date_first', show_tz_picker: true, look_busy_pct: 0, count_open_days: false, show_seats: true, durations_list: [], locations: [], consent_text: '', change_cutoff_hours: 0, embed_origin_list: [], form_id: null, buffer_before_minutes: null, page_head_code: '', page_body_code: '' };
function w31Input(input, base0) {
  const base = { ...W31_BASE, ...base0 };
  const has = (k) => input[k] !== undefined;
  const wrap = (fn) => { try { return fn(); } catch (e) { if (e instanceof RuleError) fail(e.statusCode, e.message); throw e; } };
  return wrap(() => ({
    slug: has('slug') ? W31.cleanSlug(input.slug) : base.slug,
    layout: has('layout') && input.layout !== '' ? (W31.LAYOUTS.includes(input.layout) ? input.layout : fail(400, 'Choose standard or compact')) : base.layout,
    widget_order: has('widget_order') && input.widget_order !== '' ? (W31.ORDERS.includes(input.widget_order) ? input.widget_order : fail(400, 'Choose date first or form first')) : base.widget_order,
    widget_color: has('widget_color') ? W31.cleanColor(input.widget_color) : base.widget_color,
    button_text: has('button_text') ? W31.cleanButtonText(input.button_text) : base.button_text,
    show_tz_picker: has('show_tz_picker') && input.show_tz_picker !== '' ? !!W31.flag(input.show_tz_picker) : base.show_tz_picker,
    look_busy_pct: has('look_busy_pct') ? W31.cleanLookBusy(input.look_busy_pct) : base.look_busy_pct,
    count_open_days: has('count_open_days') && input.count_open_days !== '' ? !!W31.flag(input.count_open_days) : base.count_open_days,
    show_seats: has('show_seats') && input.show_seats !== '' ? !!W31.flag(input.show_seats) : base.show_seats,
    durations_list: has('durations') ? W31.parseDurations(input.durations) : base.durations_list,
    locations: has('meeting_locations') ? W31.parseLocations(input.meeting_locations) : base.locations,
    consent_text: has('consent_text') ? W31.cleanConsent(input.consent_text) : base.consent_text,
    change_cutoff_hours: has('change_cutoff_hours') ? W31.cleanCutoff(input.change_cutoff_hours) : base.change_cutoff_hours,
    embed_origin_list: has('embed_origins') ? W31.parseOrigins(input.embed_origins) : base.embed_origin_list,
    form_id: has('form_id') ? (input.form_id === '' || input.form_id === null ? null : idOf(input.form_id, 'Form')) : base.form_id,
    buffer_before_minutes: has('buffer_before_minutes') ? W32.cleanBuffer(input.buffer_before_minutes) : (base.buffer_before_minutes ?? null), // W3.2 D-A2-088: blank = same as the buffer after
    // Batch R2 D-A2-048: the owner's own tracking/custom code for this calendar's public booking page. Read and written only while
    // CRM_BOOKING_PAGE_CODE is on; off, what is stored is kept untouched and never rendered. It is the owner's code on their own
    // page, kept raw (length-capped only) — the page's content policy is relaxed for that calendar alone when code is present.
    page_head_code: config.crm?.bookingPageCode && has('page_head_code') ? cleanPageCode(input.page_head_code, 'Head code') : (base.page_head_code || ''),
    page_body_code: config.crm?.bookingPageCode && has('page_body_code') ? cleanPageCode(input.page_body_code, 'Body code') : (base.page_body_code || ''),
  }));
}
function calendarInput(input, existing = null) {
  const base = existing ? safeCalendar(existing) : { name: 'Appointment', description: '', calendar_type: 'personal', timezone: 'America/New_York', availability: DEFAULT_WEEK, duration_minutes: 30, buffer_minutes: 0, lead_minutes: 60, slot_interval_minutes: 15, max_per_day: 0, max_advance_days: 0, range_start: null, range_end: null, capacity: 1, rr_mode: 'least_recent', recurrence_max: 0, questions: [], active: true, max_guests: 0, meeting_provider: 'none', meeting_url: '' };
  const has = (k) => input[k] !== undefined && input[k] !== '';
  const c = {
    name: has('name') ? str(input.name, { max: 160, min: 1, label: 'Calendar name' }) : base.name,
    description: input.description !== undefined ? str(input.description, { max: 1000, label: 'Description' }) : base.description,
    calendar_type: has('calendar_type') ? (TYPES.includes(input.calendar_type) ? input.calendar_type : fail(400, 'Unknown calendar type')) : base.calendar_type,
    timezone: has('timezone') ? String(input.timezone).trim() : base.timezone,
    duration_minutes: has('duration_minutes') ? intIn(input.duration_minutes, 5, 480, 'Duration') : base.duration_minutes,
    buffer_minutes: has('buffer_minutes') ? intIn(input.buffer_minutes, 0, 240, 'Buffer') : base.buffer_minutes,
    lead_minutes: has('lead_minutes') ? intIn(input.lead_minutes, 0, 43200, 'Minimum notice') : base.lead_minutes,
    slot_interval_minutes: has('slot_interval_minutes') ? intIn(input.slot_interval_minutes, 5, 240, 'Slot interval') : base.slot_interval_minutes,
    max_per_day: has('max_per_day') ? intIn(input.max_per_day, 0, 200, 'Daily limit') : base.max_per_day,
    max_advance_days: has('max_advance_days') ? intIn(input.max_advance_days, 0, 730, 'Booking window') : (base.max_advance_days || 0),
    range_start: input.range_start !== undefined ? (input.range_start === '' || input.range_start === null ? null : validDate(String(input.range_start))) : (base.range_start || null),
    range_end: input.range_end !== undefined ? (input.range_end === '' || input.range_end === null ? null : validDate(String(input.range_end))) : (base.range_end || null),
    capacity: has('capacity') ? intIn(input.capacity, 1, 500, 'Seats') : (base.capacity || 1),
    rr_mode: has('rr_mode') ? (RR_MODES.includes(input.rr_mode) ? input.rr_mode : fail(400, 'Choose least recent or equal distribution')) : (base.rr_mode || 'least_recent'),
    recurrence_max: has('recurrence_max') ? intIn(input.recurrence_max, 0, MAX_OCCURRENCES, 'Repeat limit') : (base.recurrence_max || 0),
    questions: input.questions !== undefined ? questionsFrom(input.questions) : (base.questions || []),
    active: input.active === undefined ? base.active : ['1', 'true', 'on', true, 1].includes(input.active),
    availability: input.availability !== undefined || Object.keys(input).some((k) => /^day_\d_start$/.test(k)) ? weekFrom(input) : base.availability,
    max_guests: maxGuestsIn(input, base.max_guests), // wave 2 lane 18: guests a booker may add
    ...normalizeMeeting(input, base, { extraProviders: config.crm?.meetProviders ? ['google_meet', 'teams'] : [] }), // wave 2 lane 18: video link (none, your own, Zoom); Batch R2 S-347 adds Google Meet + Teams behind CRM_MEET_PROVIDERS
    w31: w31Input(input, existing ? base : {}),
  };
  if (!validTimezone(c.timezone)) fail(400, 'Use a valid time zone, such as America/New_York');
  if (c.range_start && c.range_end && c.range_end < c.range_start) fail(400, 'The last bookable date must not be before the first');
  if (c.duration_minutes % 5 || c.buffer_minutes % 5 || c.slot_interval_minutes % 5) fail(400, 'Duration, buffer and slot interval use five-minute steps');
  return c;
}

// ---------- time helpers ----------
const dateParts = zonedParts;
export function validDate(v) {
  const t = Date.parse(`${v}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '') || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== v) fail(400, 'Choose a valid date');
  return v;
}
export function parseInstant(v) {
  // An explicit offset is required: the server's own time zone must never move an appointment.
  if (typeof v !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(v)) fail(400, 'Choose a time with an explicit time zone offset');
  validDate(v.slice(0, 10));
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) fail(400, 'Choose a valid time');
  return ms;
}
// BUG-059: 'no-show', 'no_show', 'No Show' and 'noshow' all mean the stored 'noshow'.
export function normStatus(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return s.replace(/[\s_-]+/g, '') === 'noshow' ? 'noshow' : s;
}
const noticeText = (m) => (m % 1440 === 0 ? `${m / 1440} day${m === 1440 ? '' : 's'}` : m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);
// BUG-059: why a start time cannot be booked, in the words that fit (null = bookable by the schedule).
export function scheduleProblem(cal, start, now = Date.now()) {
  if (!cal.active) return 'This calendar is not taking bookings right now';
  if (start < now) return 'That time has already passed';
  if (start < now + cal.lead_minutes * 60000) return `That time is inside the calendar's minimum notice (${noticeText(cal.lead_minutes)}). Choose a later time.`;
  if (beyondWindow(cal, start, now)) return cal.max_advance_days > 0 ? `That time is more than ${cal.max_advance_days} ${cal.count_open_days ? 'open ' : ''}day${cal.max_advance_days === 1 ? '' : 's'} ahead` : 'That time is more than a year ahead';
  if (outsideRange(cal, start)) return 'That date is outside the days this calendar is open for booking';
  if (start % 300000) return 'Choose a time on a five-minute mark';
  return bySchedule(cal, start, now) ? null : 'That time is outside the calendar\'s opening hours';
}
// Parity lane 4: how far ahead a visitor may book (max_advance_days; 0 keeps the old one-year limit) and an optional
// first/last bookable date, both read in the calendar's own zone.
const horizon = (cal) => (Number(cal.max_advance_days) > 0 ? Number(cal.max_advance_days) : 366) * 86400000;
// W3.1 D-A2-024: with count_open_days the window is that many days WITH opening hours (days off do not use it up).
const winCache = new WeakMap();
function windowEnd(cal, now) {
  const today = dateParts(now, cal.timezone).date; const hit = winCache.get(cal);
  if (hit && hit.today === today) return hit.limit;
  const limit = W31.lastBookableDate({ availability: parseWeek(cal.availability), tz: cal.timezone, nowMs: now, days: Number(cal.max_advance_days), countOpenDays: true });
  winCache.set(cal, { today, limit }); return limit;
}
const beyondWindow = (cal, start, now) => (Number(cal.max_advance_days) > 0 && Number(cal.count_open_days) ? dateParts(start, cal.timezone).date > windowEnd(cal, now) : start > now + horizon(cal));
function outsideRange(cal, start) {
  if (!cal.range_start && !cal.range_end) return false;
  const day = dateParts(start, cal.timezone).date;
  return (!!cal.range_start && day < cal.range_start) || (!!cal.range_end && day > cal.range_end);
}
function bySchedule(cal, start, now = Date.now()) {
  if (!cal.active || start < now + cal.lead_minutes * 60000 || beyondWindow(cal, start, now) || start % 300000 || outsideRange(cal, start)) return false;
  const first = dateParts(start, cal.timezone);
  const step = cal.slot_interval_minutes || 15;
  const win = W32.windowsForDate(parseWeek(cal.availability), cal._dateHours, first.date).find((w) => first.minute >= w.start && first.minute < w.end && (first.minute - w.start) % step === 0); // W3.2 D-A2-021: date-specific hours
  if (!win) return false;
  for (let off = 0; off < cal.duration_minutes; off += 5) {
    const p = dateParts(start + off * 60000, cal.timezone);
    if (p.date !== first.date || p.minute < win.start || p.minute >= win.end) return false;
  }
  return true;
}
// W3.1 F-219: with "check conflicts across calendars" on, what the calendar's owner already has on any other calendar blocks the time.
export async function calSettingsOf(db, workspaceId, projectId) {
  const r = await db.get('SELECT primary_calendar_id, allow_contact_creation, raise_triggers, check_conflicts FROM crm_calendar_settings WHERE workspace_id=? AND project_id=?', [workspaceId, projectId]);
  return r ? { primary_calendar_id: r.primary_calendar_id != null ? Number(r.primary_calendar_id) : null, allow_contact_creation: Number(r.allow_contact_creation), raise_triggers: Number(r.raise_triggers), check_conflicts: Number(r.check_conflicts) } : { ...W31.DEFAULT_SETTINGS };
}
async function ownerBusy(db, cal, from, to, exceptId = 0) {
  const uid = Number(cal.owner_user_id);
  const a = await db.all("SELECT a.reserved_start_ms AS s, a.reserved_end_ms AS e FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.status<>'cancelled' AND a.id<>? AND a.calendar_id<>? AND (k.owner_user_id=? OR a.assigned_user_id=?) AND a.reserved_start_ms<? AND a.reserved_end_ms>?", [cal.workspace_id, exceptId, cal.id, uid, uid, to, from]);
  const b = await db.all("SELECT p.reserved_start_ms AS s, p.reserved_end_ms AS e FROM crm_appointment_attendees t JOIN crm_appointments p ON p.id=t.appointment_id AND p.workspace_id=t.workspace_id WHERE t.workspace_id=? AND t.user_id=? AND p.status<>'cancelled' AND p.id<>? AND p.calendar_id<>? AND p.reserved_start_ms<? AND p.reserved_end_ms>?", [cal.workspace_id, uid, exceptId, cal.id, to, from]);
  return [...a, ...b].map((r) => ({ s: Number(r.s), e: Number(r.e) }));
}
// W3.2 D-A2-021: the date-specific hours of a calendar, loaded once so the schedule check stays synchronous.
export async function withDateHours(db, cal) {
  if (!cal?.id || cal._dateHours) return cal;
  const rows = await db.all('SELECT id, start_date, end_date, mode, windows FROM crm_calendar_date_hours WHERE workspace_id=? AND calendar_id=? AND end_date>=? ORDER BY id', [cal.workspace_id, cal.id, new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10)]);
  return { ...cal, _dateHours: rows.map((r) => ({ id: Number(r.id), start_date: r.start_date, end_date: r.end_date, mode: r.mode, windows: parseJson(r.windows, []) })) };
}
async function withXcheck(db, cal0, win = null) {
  const cal = await withDateHours(db, cal0);
  if (!cal?.owner_user_id) return cal;
  if (!(await calSettingsOf(db, cal.workspace_id, cal.project_id)).check_conflicts) return cal;
  const out = { ...cal, xcheck: true };
  if (win) out._xbusy = await ownerBusy(db, out, win.from, win.to, win.exceptId || 0);
  return out;
}
async function blockConflict(db, cal, start) {
  const bb = W32.bufferBefore(cal) * 60000; const ba = W32.bufferAfter(cal) * 60000; const end = start + cal.duration_minutes * 60000;
  if (cal.xcheck && cal.owner_user_id) {
    const list = cal._xbusy || await ownerBusy(db, cal, start - bb, end + ba);
    if (list.some((r) => r.s < end + ba && r.e > start - bb)) return true;
  }
  if (await db.get('SELECT 1 AS x FROM crm_calendar_blocks WHERE workspace_id=? AND calendar_id=? AND start_ms<? AND end_ms>? LIMIT 1', [cal.workspace_id, cal.id, end + ba, start - bb])) return true;
  // Wave 2 lane 18: what the calendar owner's connected Outlook or iCloud calendar says is busy blocks the slot too.
  if (cal.owner_user_id) { const ext = await externalBusy(db, cal, [Number(cal.owner_user_id)], start - bb, end + ba); if ((ext.get(Number(cal.owner_user_id)) || []).length) return true; }
  return false;
}
// Class calendars (parity lane 4): bookings that start at the same minute share a session and hold seats; any other
// booking that overlaps the session (buffer included) blocks it.
async function classTaken(db, cal, start, exceptId = 0) {
  const bb = W32.bufferBefore(cal) * 60000; const ba = W32.bufferAfter(cal) * 60000; const end = start + cal.duration_minutes * 60000; let taken = 0;
  const rows = await db.all("SELECT start_ms, seats FROM crm_appointments WHERE workspace_id=? AND calendar_id=? AND status<>'cancelled' AND id<>? AND reserved_start_ms<? AND reserved_end_ms>?", [cal.workspace_id, cal.id, exceptId, end + ba, start - bb]);
  for (const r of rows) { if (Number(r.start_ms) !== start) return { blocked: true, taken }; taken += Number(r.seats) || 1; }
  return { blocked: false, taken };
}
async function conflict(db, cal, start, exceptId = 0, seats = 1) {
  if (isClass(cal)) {
    const s = await classTaken(db, cal, start, exceptId);
    if (s.blocked || s.taken + seats > Number(cal.capacity)) return true;
    return blockConflict(db, cal, start);
  }
  const bb = W32.bufferBefore(cal) * 60000; const ba = W32.bufferAfter(cal) * 60000; const end = start + cal.duration_minutes * 60000;
  if (await db.get("SELECT 1 AS x FROM crm_appointments WHERE workspace_id=? AND calendar_id=? AND status<>'cancelled' AND id<>? AND reserved_start_ms<? AND reserved_end_ms>? LIMIT 1", [cal.workspace_id, cal.id, exceptId, end + ba, start - bb])) return true;
  return blockConflict(db, cal, start);
}
async function dayFull(db, cal, start, exceptId = 0) {
  if (!cal.max_per_day) return false;
  const day = dateParts(start, cal.timezone).date;
  const rows = await db.all("SELECT start_ms FROM crm_appointments WHERE workspace_id=? AND calendar_id=? AND status<>'cancelled' AND id<>? AND start_ms BETWEEN ? AND ?", [cal.workspace_id, cal.id, exceptId, start - 86400000 * 2, start + 86400000 * 2]);
  const today = rows.map((r) => Number(r.start_ms)).filter((ms) => dateParts(ms, cal.timezone).date === day);
  // A class day is full by sessions, not by people: joining a session already on the day adds none.
  if (isClass(cal)) { const sessions = new Set(today); return !sessions.has(start) && sessions.size >= cal.max_per_day; }
  return today.length >= cal.max_per_day;
}

// ---------- teams (round robin and collective) ----------
// A team calendar with no members behaves like a personal one, so calendars labelled before this existed keep booking.
async function teamOf(db, cal) {
  if (!TEAM_TYPES.includes(cal.calendar_type)) return [];
  const rows = await db.all('SELECT m.user_id, m.availability FROM crm_calendar_members m JOIN users u ON u.id=m.user_id AND u.workspace_id=m.workspace_id AND u.deactivated_at IS NULL WHERE m.workspace_id=? AND m.calendar_id=? ORDER BY m.user_id', [cal.workspace_id, cal.id]);
  return rows.map((r) => {
    const own = r.availability ? parseWeek(r.availability) : null;
    return { user_id: Number(r.user_id), open: own ? (ms) => bySchedule({ ...cal, availability: own }, ms) : null };
  });
}
// Busy ranges (buffer included) per member in [from, to): appointments assigned to them on any calendar of the
// workspace, and appointments that list them as an attendee.
async function memberBusy(db, cal, userIds, from, to, exceptId = 0) {
  const busy = new Map(userIds.map((id) => [id, []]));
  if (!userIds.length) return busy;
  const ph = userIds.map(() => '?').join(',');
  const a = await db.all(`SELECT assigned_user_id AS uid, reserved_start_ms AS s, reserved_end_ms AS e FROM crm_appointments WHERE workspace_id=? AND status<>'cancelled' AND id<>? AND assigned_user_id IN (${ph}) AND reserved_start_ms<? AND reserved_end_ms>?`, [cal.workspace_id, exceptId, ...userIds, to, from]);
  const b = await db.all(`SELECT t.user_id AS uid, p.reserved_start_ms AS s, p.reserved_end_ms AS e FROM crm_appointment_attendees t JOIN crm_appointments p ON p.id=t.appointment_id AND p.workspace_id=t.workspace_id WHERE t.workspace_id=? AND p.status<>'cancelled' AND p.id<>? AND t.user_id IN (${ph}) AND p.reserved_start_ms<? AND p.reserved_end_ms>?`, [cal.workspace_id, exceptId, ...userIds, to, from]);
  for (const r of [...a, ...b]) busy.get(Number(r.uid))?.push({ s: Number(r.s), e: Number(r.e) });
  for (const [uid, list] of await externalBusy(db, cal, userIds, from, to)) busy.get(uid)?.push(...list); // connected Outlook / iCloud calendars (wave 2 lane 18)
  return busy;
}
const teamFree = (cal, team, busy, start) => {
  const bb = W32.bufferBefore(cal) * 60000; const ba = W32.bufferAfter(cal) * 60000; const end = start + cal.duration_minutes * 60000;
  return freeMembers(team, busy, start - bb, end + ba, start);
};
// Who takes the booking at `start`: round robin picks one free member, collective needs every member free.
// pinned: a member the booking should stay with (a staff choice, or a reschedule); pinFallback lets another member
// take it when the pinned one is busy.
async function placeTeam(db, cal, team, start, { exceptId = 0, pinned = null, pinFallback = false } = {}) {
  const bb = W32.bufferBefore(cal) * 60000; const ba = W32.bufferAfter(cal) * 60000; const end = start + cal.duration_minutes * 60000;
  const ids = team.map((m) => m.user_id);
  const busy = await memberBusy(db, cal, ids, start - bb, end + ba, exceptId);
  const free = teamFree(cal, team, busy, start).map((m) => m.user_id);
  if (cal.calendar_type === 'collective') {
    if (free.length !== ids.length) fail(409, 'That time is no longer available');
    return { assigned_user_id: null, attendees: ids };
  }
  let cands = free;
  if (pinned) { const only = free.filter((id) => id === Number(pinned)); if (only.length || !pinFallback) cands = only; }
  if (!cands.length) fail(409, 'That time is no longer available');
  const rows = await db.all("SELECT assigned_user_id AS uid, COUNT(*) AS n, MAX(id) AS last FROM crm_appointments WHERE workspace_id=? AND calendar_id=? AND status<>'cancelled' AND assigned_user_id IS NOT NULL GROUP BY assigned_user_id", [cal.workspace_id, cal.id]);
  const stats = new Map(rows.map((r) => [Number(r.uid), { n: Number(r.n), last: Number(r.last) }]));
  const pick = chooseMember(cands, stats, cal.rr_mode);
  return { assigned_user_id: pick, attendees: [pick] };
}
async function writeAttendees(db, workspaceId, apptId, userIds) {
  await db.run('DELETE FROM crm_appointment_attendees WHERE appointment_id=? AND workspace_id=?', [apptId, workspaceId]);
  for (const uid of userIds) await db.run('INSERT INTO crm_appointment_attendees (appointment_id, user_id, workspace_id) VALUES (?,?,?)', [apptId, uid, workspaceId]);
}
// Returns the team placement ({ assigned_user_id, attendees }) for a team calendar, else null.
async function assertSlot(db, cal, start, exceptId = 0, { seats = 1, pinned = null, pinFallback = false } = {}) {
  const problem = scheduleProblem(cal, start); // BUG-059: minimum notice no longer reads as 'opening hours'
  if (problem) fail(409, problem);
  const team = await teamOf(db, cal);
  let placement = null;
  if (team.length) {
    if (await blockConflict(db, cal, start)) fail(409, 'That time is no longer available');
    placement = await placeTeam(db, cal, team, start, { exceptId, pinned, pinFallback });
  } else if (isClass(cal)) {
    const s = await classTaken(db, cal, start, exceptId);
    if (s.blocked || await blockConflict(db, cal, start)) fail(409, 'That time is no longer available');
    const left = Number(cal.capacity) - s.taken;
    if (seats > left) fail(409, left <= 0 ? 'This class is full' : `Only ${left} seat${left === 1 ? '' : 's'} left`);
  } else if (await conflict(db, cal, start, exceptId)) fail(409, 'That time is no longer available');
  if (await dayFull(db, cal, start, exceptId)) fail(409, 'That day is fully booked');
  return placement;
}

// ---------- services and events (wave 2 lane 18) ----------
function eventProblem(cal, start, now = Date.now()) {
  if (!cal.active) return 'This calendar is not taking bookings right now';
  if (start < now) return 'That time has already passed';
  if (start < now + cal.lead_minutes * 60000) return `That time is inside the calendar's minimum notice (${noticeText(cal.lead_minutes)}). Choose a later time.`;
  if (beyondWindow(cal, start, now)) return cal.max_advance_days > 0 ? `That time is more than ${cal.max_advance_days} ${cal.count_open_days ? 'open ' : ''}day${cal.max_advance_days === 1 ? '' : 's'} ahead` : 'That time is more than a year ahead';
  return null;
}
// Checks a slot for a service or event booking (slotCal carries the plan's length and buffer) and returns the staff placement.
// skipSchedule is for putting back a booking that was cancelled: the people, rooms and seats must still be free.
async function assertPlanSlot(db, slotCal, plan, start, { exceptId = 0, seats = 1, pinned = null, pinFallback = false, skipSchedule = false } = {}) {
  if (plan.event) {
    if (!skipSchedule) { const p = eventProblem(slotCal, start); if (p) fail(409, p); }
    if (Number(plan.event.start_ms) !== start) fail(409, 'Choose the time of the event');
    const taken = await db.get("SELECT COALESCE(SUM(seats),0) AS n FROM crm_appointments WHERE workspace_id=? AND event_id=? AND status<>'cancelled' AND id<>?", [slotCal.workspace_id, plan.event.id, exceptId]);
    const left = Number(plan.capacity) - Number(taken.n);
    if (seats > left) fail(409, left <= 0 ? 'This event is full' : `Only ${left} seat${left === 1 ? '' : 's'} left`);
    return null;
  }
  if (!skipSchedule) { const p = scheduleProblem(slotCal, start); if (p) fail(409, p); }
  let placement = null;
  if (plan.staffIds.length) {
    if (await blockConflict(db, slotCal, start)) fail(409, 'That time is no longer available');
    placement = await placeTeam(db, { ...slotCal, calendar_type: 'round_robin' }, plan.staffIds.map((id) => ({ user_id: id, open: null })), start, { exceptId, pinned, pinFallback });
  } else if (await conflict(db, slotCal, start, exceptId)) fail(409, 'That time is no longer available');
  if (plan.resources.length && !await resourcesFree(db, slotCal, plan, start, exceptId)) fail(409, 'A room or equipment for this service is not free at that time');
  if (await dayFull(db, slotCal, start, exceptId)) fail(409, 'That day is fully booked');
  return placement;
}
// The plan of a booking that already exists (a service switched off since still moves and re-opens).
const planOf = (db, cal, a) => loadPlan(db, cal, { service_id: a.service_id != null ? Number(a.service_id) : undefined, addon_ids: addonIdsOf(a.addon_ids), event_id: a.event_id != null ? Number(a.event_id) : undefined, start_ms: Number(a.start_ms), lenient: true });
// W3.2 D-A2-088: a service with its own buffer holds that on both sides; otherwise the calendar's before and after apply.
const planBuf = (cal, plan) => ({ buffer_minutes: plan.buffer, buffer_before_minutes: plan.service && Number(plan.service.buffer_minutes) ? null : cal.buffer_before_minutes });
const planCal = (cal, plan) => ({ ...cal, duration_minutes: plan.duration, ...planBuf(cal, plan) });
const staffPin = (plan, a) => (a.assigned_user_id != null && plan.staffIds.includes(Number(a.assigned_user_id)) ? Number(a.assigned_user_id) : null);

// What the public page may ask for: a service, its add-ons, a person. Bad ids are a 400, never a crash.
const serviceWant = (want = {}) => ({
  service_id: want.service_id ? idOf(want.service_id, 'Service') : undefined, addon_ids: idList(want.addon_ids, 'Add-on'),
  staff_user_id: want.staff_user_id ? idOf(want.staff_user_id, 'Team member') : undefined, lenient: !!want.lenient,
});
export const wantOf = (a) => ({ service_id: a.service_id != null ? Number(a.service_id) : undefined, addon_ids: addonIdsOf(a.addon_ids), lenient: true, duration_minutes: Math.round((Number(a.end_ms) - Number(a.start_ms)) / 60000) }); // W3.1: a rebooked time keeps the length it was booked with

async function eventAvailability(cal, date) {
  const center = Date.parse(`${date}T00:00:00Z`); const now = Date.now();
  const rows = await q('SELECT * FROM crm_calendar_events WHERE workspace_id=? AND calendar_id=? AND cancelled_at IS NULL AND start_ms>=? AND start_ms<? ORDER BY start_ms, id', [cal.workspace_id, cal.id, center - 14 * 3600000, center + 38 * 3600000]);
  const taken = await eventSeatsTaken(reader, cal.workspace_id, rows.map((r) => Number(r.id)));
  const items = [];
  for (const r of rows) {
    const st = Number(r.start_ms);
    if (dateParts(st, cal.timezone).date !== date || eventProblem(cal, st, now)) continue;
    const left = Number(r.capacity) - (taken.get(Number(r.id)) || 0);
    if (left <= 0) continue;
    items.push({ start_at: new Date(st).toISOString(), end_at: new Date(Number(r.end_ms)).toISOString(), label: new Intl.DateTimeFormat('en-US', { timeZone: cal.timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(st), seats_left: left, event_id: Number(r.id), title: r.title, location: r.location });
  }
  return { date, timezone: cal.timezone, items };
}
async function planAvailability(cal, date, plan, exceptId) {
  const slotCal = planCal(cal, plan);
  const center = Date.parse(`${date}T00:00:00Z`); const now = Date.now(); const items = [];
  const bb = W32.bufferBefore(slotCal) * 60000; const ba = W32.bufferAfter(slotCal) * 60000; const dur = slotCal.duration_minutes * 60000;
  const winFrom = center - 14 * 3600000; const winTo = center + 38 * 3600000;
  const ids = plan.pinned ? [plan.pinned] : plan.staffIds;
  const busy = ids.length ? await memberBusy(reader, slotCal, ids, winFrom - bb, winTo + dur + ba, exceptId) : null;
  const holds = new Map();
  for (const r of plan.resources) holds.set(r.resource_id, await resourceHolds(reader, cal.workspace_id, r.resource_id, winFrom, winTo + dur + ba, exceptId));
  for (let start = winFrom; start < winTo; start += 5 * 60000) {
    if (dateParts(start, cal.timezone).date !== date || !bySchedule(slotCal, start, now)) continue;
    if (await blockConflict(reader, slotCal, start)) continue;
    if (ids.length) { if (!freeMembers(ids.map((id) => ({ user_id: id, open: null })), busy, start - bb, start + dur + ba, start).length) continue; }
    else if (await conflict(reader, slotCal, start, exceptId)) continue;
    if (plan.resources.some((r) => !resourceFits(r.quantity, r.qty, holds.get(r.resource_id), start, start + dur + ba))) continue;
    if (cal.max_per_day && await dayFull(reader, slotCal, start, exceptId)) continue;
    items.push({ start_at: new Date(start).toISOString(), end_at: new Date(start + dur).toISOString(), label: new Intl.DateTimeFormat('en-US', { timeZone: cal.timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(start) });
  }
  return { date, timezone: cal.timezone, items, duration_minutes: plan.duration, price_cents: plan.price_cents };
}

// ---------- calendars ----------
// W3.1: one random public key per workspace makes the readable booking address /book/<key>/<slug>.
export const customPath = (key, slug) => (key && slug ? `/book/${key}/${slug}` : null);
export async function bookingKeyOf(db, workspaceId, { create = false } = {}) {
  let r = await db.get('SELECT public_key FROM crm_booking_keys WHERE workspace_id=?', [workspaceId]);
  if (!r && create) { await db.run('INSERT IGNORE INTO crm_booking_keys (workspace_id, public_key) VALUES (?,?)', [workspaceId, W31.newPublicKey()]); r = await db.get('SELECT public_key FROM crm_booking_keys WHERE workspace_id=?', [workspaceId]); }
  return r?.public_key || null;
}
export async function listCalendars(scope, { deleted = false } = {}) {
  const rows = await q(`SELECT * FROM crm_calendars WHERE workspace_id=? AND project_id=? AND deleted_at ${deleted ? 'IS NOT NULL' : 'IS NULL'} ORDER BY id`, [scope.workspaceId, scope.projectId]);
  const key = rows.length ? await bookingKeyOf(reader, scope.workspaceId) : null;
  return rows.map((r) => ({ ...safeCalendar(r), custom_path: customPath(key, r.slug) }));
}
async function ownedCalendar(db, scope, id, lock = false, { deleted = false } = {}) {
  const row = await db.get(`SELECT * FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?${deleted ? '' : ' AND deleted_at IS NULL'}${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Calendar'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Calendar not found');
  return row;
}
export const ownedCalendarRow = ownedCalendar;
export async function readCalendar(scope, id) { const row = await ownedCalendar(reader, scope, id); return { ...safeCalendar(row), custom_path: customPath(await bookingKeyOf(reader, scope.workspaceId), row.slug) }; }
// W3.1: the page, window and booking choices of a calendar, written after the main row (same transaction).
async function saveW31(db, scope, calId, w) {
  if (w.form_id != null && !await db.get('SELECT id FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [w.form_id, scope.workspaceId, scope.projectId])) fail(400, 'That form is not in this project');
  if (w.slug) {
    if (await db.get('SELECT id FROM crm_calendars WHERE workspace_id=? AND slug=? AND id<>?', [scope.workspaceId, w.slug, calId])) fail(409, 'That booking address is already used by another calendar');
    if (await db.get('SELECT id FROM crm_calendar_groups WHERE workspace_id=? AND slug=?', [scope.workspaceId, w.slug])) fail(409, 'That booking address is already used by a calendar group'); // W3.2 F-057
    await bookingKeyOf(db, scope.workspaceId, { create: true });
  }
  try {
    await db.run('UPDATE crm_calendars SET slug=?, layout=?, widget_color=?, button_text=?, widget_order=?, show_tz_picker=?, look_busy_pct=?, count_open_days=?, show_seats=?, durations=?, meeting_locations=?, consent_text=?, change_cutoff_hours=?, embed_origins=?, form_id=?, buffer_before_minutes=?, page_head_code=?, page_body_code=? WHERE id=? AND workspace_id=?',
      [w.slug, w.layout, w.widget_color, w.button_text, w.widget_order, w.show_tz_picker ? 1 : 0, w.look_busy_pct, w.count_open_days ? 1 : 0, w.show_seats ? 1 : 0, w.durations_list.join(','), JSON.stringify(w.locations), w.consent_text, w.change_cutoff_hours, w.embed_origin_list.join(' '), w.form_id, w.buffer_before_minutes ?? null, w.page_head_code || null, w.page_body_code || null, calId, scope.workspaceId]);
  } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That booking address is already used by another calendar'); throw e; }
}
export async function createCalendar(scope, input) {
  const c = calendarInput(input);
  return tx(async (db) => {
    const token = crypto.randomBytes(16).toString('hex');
    const r = await db.run(`INSERT INTO crm_calendars (workspace_id, project_id, token, name, description, calendar_type, timezone, availability, duration_minutes, buffer_minutes, lead_minutes, slot_interval_minutes, max_per_day, owner_user_id, active, booking_secret, max_advance_days, range_start, range_end, capacity, rr_mode, recurrence_max, questions, max_guests, meeting_provider, meeting_url)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, token, c.name, c.description, c.calendar_type, c.timezone, JSON.stringify(c.availability), c.duration_minutes, c.buffer_minutes, c.lead_minutes, c.slot_interval_minutes, c.max_per_day, scope.userId ?? null, c.active ? 1 : 0, crypto.randomBytes(32).toString('hex'), c.max_advance_days, c.range_start, c.range_end, c.capacity, c.rr_mode, c.recurrence_max, JSON.stringify(c.questions), c.max_guests, c.meeting_provider, c.meeting_url]);
    await saveW31(db, scope, r.insertId, c.w31);
    await activity(db, scope, 'calendar.created', r.insertId, c.name);
    const key = c.w31.slug ? await bookingKeyOf(db, scope.workspaceId) : null;
    return { id: r.insertId, token, path: `/b/${token}`, ...(key ? { custom_path: customPath(key, c.w31.slug) } : {}) };
  });
}
export async function updateCalendar(scope, input) {
  return tx(async (db) => {
    const row = await ownedCalendar(db, scope, input.calendar_id, true);
    const c = calendarInput(input, row);
    await db.run('UPDATE crm_calendars SET name=?, description=?, calendar_type=?, timezone=?, availability=?, duration_minutes=?, buffer_minutes=?, lead_minutes=?, slot_interval_minutes=?, max_per_day=?, active=?, max_advance_days=?, range_start=?, range_end=?, capacity=?, rr_mode=?, recurrence_max=?, questions=?, max_guests=?, meeting_provider=?, meeting_url=? WHERE id=? AND workspace_id=?',
      [c.name, c.description, c.calendar_type, c.timezone, JSON.stringify(c.availability), c.duration_minutes, c.buffer_minutes, c.lead_minutes, c.slot_interval_minutes, c.max_per_day, c.active ? 1 : 0, c.max_advance_days, c.range_start, c.range_end, c.capacity, c.rr_mode, c.recurrence_max, JSON.stringify(c.questions), c.max_guests, c.meeting_provider, c.meeting_url, row.id, scope.workspaceId]);
    await saveW31(db, scope, row.id, c.w31);
    if (input.availability !== undefined || Object.keys(input).some((k) => /^day_\d_start$/.test(k))) await db.run('UPDATE crm_calendars SET schedule_id=NULL WHERE id=? AND workspace_id=?', [row.id, scope.workspaceId]); // W3.2 D-A2-022: hours edited by hand stop following a schedule
    await activity(db, scope, 'calendar.updated', row.id, c.name);
    return { id: row.id };
  });
}

// ---------- team members (round robin and collective calendars) ----------
export async function listMembers(scope, calendarId) {
  const cal = await ownedCalendar(reader, scope, calendarId);
  const rows = await q('SELECT m.user_id, m.availability, u.email FROM crm_calendar_members m JOIN users u ON u.id=m.user_id AND u.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.project_id=? AND m.calendar_id=? ORDER BY m.user_id', [scope.workspaceId, scope.projectId, cal.id]);
  return rows.map((r) => ({ user_id: Number(r.user_id), email: r.email, availability: r.availability ? parseWeek(r.availability) : null }));
}
export async function addMember(scope, input) {
  return tx(async (db) => {
    const cal = await ownedCalendar(db, scope, input.calendar_id, true);
    if (!TEAM_TYPES.includes(cal.calendar_type)) fail(400, 'Team members belong to round robin and collective calendars');
    const userId = idOf(input.user_id, 'Team member');
    const u = await db.get('SELECT id FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [userId, scope.workspaceId]);
    if (!u) fail(400, 'Team member must belong to this workspace');
    const have = await db.get('SELECT 1 AS x FROM crm_calendar_members WHERE calendar_id=? AND user_id=? AND workspace_id=?', [cal.id, userId, scope.workspaceId]);
    if (!have && Number((await db.get('SELECT COUNT(*) AS n FROM crm_calendar_members WHERE calendar_id=? AND workspace_id=?', [cal.id, scope.workspaceId])).n) >= 25) fail(400, 'Use up to 25 team members');
    // Hours of their own use the same fields as a calendar; none means the member follows the calendar's hours.
    const own = input.availability !== undefined || Object.keys(input).some((k) => /^day_\d_start$/.test(k));
    const hours = own ? weekFrom(input) : [];
    await db.run('INSERT INTO crm_calendar_members (workspace_id, project_id, calendar_id, user_id, availability) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE availability=VALUES(availability), schedule_id=NULL', [scope.workspaceId, scope.projectId, cal.id, userId, hours.length ? JSON.stringify(hours) : null]);
    await activity(db, scope, 'calendar.member_added', cal.id, `${cal.name}: user ${userId}`);
    return { calendar_id: cal.id, user_id: userId };
  });
}
export async function removeMember(scope, input) {
  return tx(async (db) => {
    const cal = await ownedCalendar(db, scope, input.calendar_id, true);
    const userId = idOf(input.user_id, 'Team member');
    await db.run('DELETE FROM crm_calendar_members WHERE calendar_id=? AND user_id=? AND workspace_id=?', [cal.id, userId, scope.workspaceId]);
    await activity(db, scope, 'calendar.member_removed', cal.id, `${cal.name}: user ${userId}`);
    return { removed: true };
  });
}
export async function workspaceUsers(scope) {
  return (await q('SELECT id, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY email', [scope.workspaceId])).map((u) => ({ id: Number(u.id), email: u.email }));
}

// ---------- availability ----------
export async function availability(cal, date, exceptId = 0, want = {}) {
  validDate(date);
  cal = await withDateHours(reader, cal); // W3.2 D-A2-021
  if (cal.calendar_type === 'event') return eventAvailability(cal, date); // wave 2 lane 18
  if (await serviceMenuExists(reader, cal)) { // a service calendar with a menu: times depend on the service, add-ons and person chosen
    const w = serviceWant(want);
    if (!w.service_id) return { date, timezone: cal.timezone, items: [], needs_service: true };
    return planAvailability(cal, date, await loadPlan(reader, cal, w), exceptId);
  }
  // W3.1 D-A2-084: a booker's chosen length (one of the offered ones) replaces the calendar's for this list of times.
  const pick = Number(want.duration_minutes);
  if (pick && pick !== Number(cal.duration_minutes) && W31.allowedDurations(cal).includes(pick)) cal = { ...cal, duration_minutes: pick };
  const center = Date.parse(`${date}T00:00:00Z`); const now = Date.now(); const items = [];
  const wide = Math.max(W32.bufferBefore(cal), W32.bufferAfter(cal)) * 60000;
  cal = await withXcheck(reader, cal, { from: center - 14 * 3600000 - wide, to: center + 38 * 3600000 + cal.duration_minutes * 60000 + wide });
  const klass = isClass(cal);
  const team = await teamOf(reader, cal);
  const bb = W32.bufferBefore(cal) * 60000; const ba = W32.bufferAfter(cal) * 60000;
  // -14h..+38h around UTC midnight covers every IANA offset, including half- and quarter-hour zones.
  const busy = team.length ? await memberBusy(reader, cal, team.map((m) => m.user_id), center - 14 * 3600000 - bb, center + 38 * 3600000 + cal.duration_minutes * 60000 + ba, exceptId) : null;
  for (let start = center - 14 * 3600000; start < center + 38 * 3600000; start += 5 * 60000) {
    if (dateParts(start, cal.timezone).date !== date || !bySchedule(cal, start, now)) continue;
    let seatsLeft = null;
    if (team.length) {
      if (await blockConflict(reader, cal, start)) continue;
      const free = teamFree(cal, team, busy, start);
      if (cal.calendar_type === 'collective' ? free.length !== team.length : !free.length) continue;
    } else if (klass) {
      const s = await classTaken(reader, cal, start, exceptId);
      if (s.blocked || s.taken >= Number(cal.capacity) || await blockConflict(reader, cal, start)) continue;
      if (cal.max_per_day && await dayFull(reader, cal, start, exceptId)) continue;
      seatsLeft = Number(cal.capacity) - s.taken;
    } else if (await conflict(reader, cal, start, exceptId)) continue;
    items.push({ start_at: new Date(start).toISOString(), end_at: new Date(start + cal.duration_minutes * 60000).toISOString(), label: new Intl.DateTimeFormat('en-US', { timeZone: cal.timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(start), ...(seatsLeft != null ? { seats_left: seatsLeft } : {}) });
  }
  if (!klass && items.length && await dayFull(reader, cal, Date.parse(items[0].start_at), exceptId)) return { date, timezone: cal.timezone, items: [], full: true };
  return { date, timezone: cal.timezone, items };
}
export async function publicCalendar(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
  return one('SELECT * FROM crm_calendars WHERE token=? AND active=1 AND deleted_at IS NULL', [token]);
}
// W3.1 D-A2-090: /book/<workspace key>/<slug>. The key picks the workspace, so two workspaces can both use "roof-check".
export async function publicCalendarBySlug(key, slug) {
  if (!W31.KEY_RE.test(String(key)) || !W31.SLUG_RE.test(String(slug))) return null;
  return one('SELECT c.* FROM crm_calendars c JOIN crm_booking_keys k ON k.workspace_id=c.workspace_id WHERE k.public_key=? AND c.slug=? AND c.active=1 AND c.deleted_at IS NULL', [key, slug]);
}
export async function publicCalendarsBySlugs(key, slugs) {
  if (!W31.KEY_RE.test(String(key))) return [];
  const list = [...new Set((slugs || []).filter((s) => W31.SLUG_RE.test(String(s))))].slice(0, 10);
  if (!list.length) return [];
  const rows = await q(`SELECT c.* FROM crm_calendars c JOIN crm_booking_keys k ON k.workspace_id=c.workspace_id WHERE k.public_key=? AND c.active=1 AND c.deleted_at IS NULL AND c.slug IN (${list.map(() => '?').join(',')})`, [key, ...list]);
  return list.map((s) => rows.find((r) => r.slug === s)).filter(Boolean);
}

// ---------- appointments ----------
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const capability = (cal, appt) => W31.manageToken(cal.booking_secret, appt.id, appt.request_key);
// W1.5 D-A1-124: the customer's own link to move or cancel a visit, for {{appointment.reschedule_link}}; the same capability the booking receipt carries.
export const manageLinkPath = (cal, a) => `/b/${cal.token}/manage/${a.id}?t=${capability(cal, a)}`;
const receipt = (cal, a, series = null) => ({ id: a.id, start_at: new Date(Number(a.start_ms)).toISOString(), end_at: new Date(Number(a.end_ms)).toISOString(), status: a.status, manage_path: `/b/${cal.token}/manage/${a.id}?t=${capability(cal, a)}`, ...(a.meeting_url ? { meeting_url: a.meeting_url } : {}), ...(a.meeting_status === 'pending' ? { meeting_status: 'pending' } : {}), ...(a.meeting_choice ? { location: parseJson(a.meeting_choice, null) } : {}), ...(series ? { series } : {}) });
export function safeAppointment(a) {
  return { id: a.id, calendar_id: a.calendar_id, contact_id: a.contact_id, title: a.title, notes: a.notes, status: a.status, source: a.source,
    start_at: new Date(Number(a.start_ms)).toISOString(), end_at: new Date(Number(a.end_ms)).toISOString(),
    ...(a.contact_name !== undefined ? { contact_name: a.contact_name, contact_email: a.contact_email } : {}), ...(a.calendar_name !== undefined ? { calendar_name: a.calendar_name } : {}),
    ...(a.job_id != null ? { job_id: Number(a.job_id) } : {}), ...(a.assigned_user_id != null ? { assigned_user_id: Number(a.assigned_user_id) } : {}), // field quick wins (150)
    ...(a.series_id != null ? { series_id: Number(a.series_id), series_index: Number(a.series_index) } : {}), // parity lane 4
    ...(Number(a.seats) > 1 ? { seats: Number(a.seats) } : {}), ...(a.answers ? { answers: parseJson(a.answers, []) } : {}),
    // wave 2 lane 18: service, add-ons, event, guests, video link, price
    ...(a.service_id != null ? { service_id: Number(a.service_id), addon_ids: addonIdsOf(a.addon_ids) } : {}), ...(a.event_id != null ? { event_id: Number(a.event_id) } : {}),
    ...(a.location_id != null ? { location_id: Number(a.location_id) } : {}), ...(a.guests ? { guests: parseJson(a.guests, []) } : {}),
    ...(a.meeting_url ? { meeting_url: a.meeting_url } : {}), ...(a.meeting_status ? { meeting_status: a.meeting_status } : {}), ...(a.price_cents != null ? { price_cents: Number(a.price_cents) } : {}),
    // W3.1: the place the booker picked, when they agreed to the consent line, and the form they filled in
    ...(a.meeting_choice ? { meeting_choice: parseJson(a.meeting_choice, null) } : {}), ...(a.consent_at ? { consent_at: new Date(a.consent_at).toISOString() } : {}), ...(a.form_submission_id != null ? { form_submission_id: Number(a.form_submission_id) } : {}) };
}
// Field quick wins (150): what a staff booking may add. Each key is present only when given, so a booking without
// them hashes (payload_hash) exactly as before.
export function staffExtras(input = {}) {
  const out = {};
  if (input.job_id != null && input.job_id !== '') out.job_id = idOf(input.job_id, 'Job');
  if (input.assigned_user_id != null && input.assigned_user_id !== '') out.assigned_user_id = idOf(input.assigned_user_id, 'Assignee');
  if (input.duration_minutes != null && input.duration_minutes !== '') {
    const m = Number(input.duration_minutes);
    if (!Number.isInteger(m) || m < 15 || m > 720 || m % 5) fail(400, 'Length must be 15 minutes to 12 hours, in 5-minute steps');
    out.duration_minutes = m;
  }
  // W3.2 D-A2-104: a price set by hand for this one booking (replaces the listed price)
  if ((input.price !== undefined && input.price !== '') || (input.price_cents !== undefined && input.price_cents !== '')) out.custom_price_cents = W32.cleanCustomPrice(input).cents;
  return out;
}
// Parity lane 4: what any booking may add, each key present only when given (so older payloads hash as before).
//   seats       class calendars: how many seats this booking holds
//   answers     replies to the calendar's custom questions (a visitor must answer the required ones)
//   recurrence  { freq: daily|weekly|monthly, interval, count }: a series; a visitor may only repeat where the calendar allows it
function bookingExtras(cal, input, isPublic) {
  const out = {};
  if (input.seats != null && input.seats !== '') {
    const n = Number(input.seats);
    if (!Number.isInteger(n) || n < 1 || n > 500) fail(400, 'Seats must be a whole number');
    if (n > 1) {
      const events = cal.calendar_type === 'event'; // an event's own seat count is checked against the event when the slot is
      if (!isClass(cal) && !events) fail(400, 'This calendar books one seat at a time');
      if (!events && n > Number(cal.capacity)) fail(400, `At most ${cal.capacity} seats per booking`);
      if (events && n > 20) fail(400, 'At most 20 seats per booking');
      out.seats = n;
    }
  }
  // Wave 2 lane 18: what the booking is for (a service with add-ons and a chosen person, or an event) and who comes along.
  // Each key is present only when given, so an older payload hashes exactly as before.
  if (input.service_id != null && input.service_id !== '') out.service_id = idOf(input.service_id, 'Service');
  const addonIds = idList(input.addon_ids ?? input.addons, 'Add-on'); if (addonIds.length) out.addon_ids = addonIds;
  if (input.staff_user_id != null && input.staff_user_id !== '') out.staff_user_id = idOf(input.staff_user_id, 'Team member');
  if (input.event_id != null && input.event_id !== '') out.event_id = idOf(input.event_id, 'Event');
  const guests = parseGuests(input.guests, Number(cal.max_guests) || 0); if (guests.length) out.guests = guests;
  // W3.2 D-A2-038: where the service happens, typed by the booker (required for a service that asks for it; checked once the service is known)
  if (input.address != null && input.address !== '') out.address = W32.cleanAddress(input.address, false);
  // W3.1: a chosen length (one of the offered ones), a chosen place to meet, and the consent line. Each key only when given or required.
  if (input.duration != null && input.duration !== '') {
    const n = Number(input.duration);
    if (!Number.isInteger(n) || !W31.allowedDurations(cal).includes(n)) fail(400, 'Choose one of the offered meeting lengths');
    if (n !== Number(cal.duration_minutes)) out.pick_duration = n;
  }
  const places = W31.parseLocationsJson(cal.meeting_locations);
  if (places.length) {
    const chosen = places.find((l) => l.id === String(input.location ?? ''));
    if (input.location != null && input.location !== '' && !chosen) fail(400, 'Choose one of the offered places to meet');
    if (!chosen && isPublic) fail(400, 'Choose where you would like to meet');
    if (chosen) out.location = chosen.id;
  }
  if (isPublic && cal.consent_text) {
    if (!W31.consentGiven(input.consent)) fail(400, 'Please tick the box to agree before booking.');
    out.consent = 1;
  }
  const questions = Array.isArray(cal.questions) ? cal.questions : parseJson(cal.questions, []);
  let answers;
  try { answers = checkAnswers(questions, typeof input.answers === 'string' ? parseJson(input.answers, {}) : input.answers, { enforce: isPublic }); } catch (e) { if (e instanceof RangeError) fail(400, e.message); throw e; }
  if (answers.length) out.answers = answers;
  let rec = typeof input.recurrence === 'string' ? parseJson(input.recurrence, null) : input.recurrence;
  if (!rec && input.repeat_freq) rec = { freq: input.repeat_freq, interval: input.repeat_interval, count: input.repeat_count };
  if (rec && rec.freq && rec.freq !== 'none') {
    const r = { freq: String(rec.freq), interval: rec.interval == null || rec.interval === '' ? 1 : Number(rec.interval), count: Number(rec.count) };
    if (!FREQS.includes(r.freq)) fail(400, 'Repeat daily, weekly or monthly');
    if (isPublic && !(Number(cal.recurrence_max) > 0)) fail(400, 'This calendar does not take repeating bookings');
    if (isPublic && r.count > Number(cal.recurrence_max)) fail(400, `Book at most ${cal.recurrence_max} times in one go`);
    out.recurrence = r;
  }
  return out;
}
function startsOf(cal, start, rec) {
  if (!rec) return [{ ms: start, date: dateParts(start, cal.timezone).date }];
  try { return expandRecurrence({ startMs: start, tz: cal.timezone, ...rec }); } catch (e) { if (e instanceof RangeError) fail(400, e.message); throw e; }
}
async function seriesInfo(db, a) {
  if (a.series_id == null) return null;
  const rows = await db.all('SELECT id, start_ms, status FROM crm_appointments WHERE series_id=? AND workspace_id=? ORDER BY series_index', [a.series_id, a.workspace_id]);
  return { id: Number(a.series_id), count: rows.length, occurrences: rows.map((r) => ({ id: Number(r.id), start_at: new Date(Number(r.start_ms)).toISOString(), status: r.status })) };
}
// Occurrences of the appointment's series that are still active from this one on (0 when it is not in a series).
export async function seriesUpcoming(a) {
  if (a.series_id == null) return 0;
  return Number((await one("SELECT COUNT(*) AS n FROM crm_appointments WHERE series_id=? AND workspace_id=? AND status<>'cancelled' AND start_ms>=?", [a.series_id, a.workspace_id, Number(a.start_ms)])).n);
}
// W3.1 D-A2-086: the consent line the booker ticked, stored with its time. The contact's own consent rows are only written for a contact this booking
// created: someone who types a known email address must never grant consent on that person's behalf.
async function recordConsent(db, cal, appointmentId, contactId, newContact) {
  await db.run('UPDATE crm_appointments SET consent_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [appointmentId, cal.workspace_id]);
  await db.run('INSERT INTO crm_booking_consents (workspace_id, project_id, calendar_id, appointment_id, contact_id, consent_text) VALUES (?,?,?,?,?,?)', [cal.workspace_id, cal.project_id, cal.id, appointmentId, contactId, String(cal.consent_text).slice(0, 500)]);
  const s = { workspaceId: cal.workspace_id, projectId: cal.project_id, userId: null };
  await activity(db, s, 'consent.booking', contactId, `${cal.name}: ${String(cal.consent_text).slice(0, 200)}`);
  if (!newContact) return;
  const c = await db.get('SELECT email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [contactId, cal.workspace_id]);
  const { normalizeAddress } = await import('./messaging.js');
  for (const channel of ['email', 'sms']) {
    const address = normalizeAddress(channel, channel === 'email' ? c?.email : c?.phone);
    if (!address) continue;
    await db.run(`INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source, updated_by) VALUES (?,?,?,?,?,'granted',0,?,NULL)
      ON DUPLICATE KEY UPDATE status=IF(suppressed=1, status, 'granted'), address=IF(suppressed=1, address, VALUES(address)), source=IF(suppressed=1, source, VALUES(source)), updated_at=CURRENT_TIMESTAMP(3)`, [contactId, channel, cal.workspace_id, cal.project_id, address, `Booking page consent: ${cal.name}`.slice(0, 120)]);
  }
}
// W3.1 GHL-066: queue this calendar's own messages for an appointment. Reminders wait until their time; every send goes through the same
// consent, quiet-hours and provider gates as any other message (calendar-notify.js).
const mysqlUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
async function queueNotices(db, cal, a, kinds) {
  const rows = await db.all(`SELECT id, kind, offset_minutes FROM crm_calendar_notifications WHERE workspace_id=? AND calendar_id=? AND enabled=1 AND kind IN (${kinds.map(() => '?').join(',')})`, [cal.workspace_id, cal.id, ...kinds]);
  const start = Number(a.start_ms);
  for (const r of rows) {
    const at = r.kind === 'reminder' ? start - Number(r.offset_minutes) * 60000 : Date.now();
    if (r.kind === 'reminder' && at <= Date.now()) continue;
    const payload = { key: `calnote:${a.id}:${r.id}:${start}`, appointmentId: Number(a.id), notificationId: Number(r.id), startMs: start };
    db.after(() => enqueue(NOTICE_JOB, payload, { workspaceId: cal.workspace_id, dedupe: true, ...(r.kind === 'reminder' ? { runAfter: mysqlUtc(at) } : {}) }));
  }
}
// scope is the tenant (from the session, or from the calendar row for public bookings).
async function bookTx(scope, calendarRow, input, isPublic, outerDb = null, onPublicBooking = null) {
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Missing booking key');
  const run = outerDb ? (fn) => fn(outerDb) : onPublicBooking ? txRetry : tx; // W3.1 D-A2-101: a workflow step books inside its own transaction
  return run(async (db) => {
    const cal = await withXcheck(db, await db.get('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=? FOR UPDATE', [calendarRow.id, scope.workspaceId]));
    if (!cal || cal.deleted_at || (isPublic && !cal.active)) fail(404, 'This booking calendar is unavailable');
    const cs = await calSettingsOf(db, cal.workspace_id, cal.project_id); // W3.1 F-219
    const start = parseInstant(input.start_at);
    const norm = isPublic
      ? { name: str(input.name, { max: 160, min: 1, label: 'Name' }), email: String(input.email || '').trim().toLowerCase(), phone: str(input.phone, { max: 40, label: 'Phone' }), start_at: new Date(start).toISOString() }
      : { contact_id: idOf(input.contact_id, 'Contact'), start_at: new Date(start).toISOString() };
    if (isPublic && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(norm.email)) fail(400, 'Enter a valid email');
    const staff = isPublic ? {} : staffExtras(input); // field quick wins (150)
    Object.assign(norm, staff);
    const extras = bookingExtras(cal, input, isPublic); // parity lane 4
    Object.assign(norm, extras);
    // W3.1 D-A2-029: the form attached to this calendar is answered on the booking page; its answers are checked by the form's own rules.
    let formRow = null;
    if (isPublic && cal.form_id) {
      formRow = await db.get('SELECT * FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [cal.form_id, cal.workspace_id, cal.project_id]);
      if (formRow) norm.form_answers = validateAnswers(formRow, typeof input.form_answers === 'string' ? parseJson(input.form_answers, {}) : (input.form_answers || {}));
    }
    const hash = digest(JSON.stringify(norm));
    const prev = await db.get('SELECT * FROM crm_appointments WHERE calendar_id=? AND request_key=?', [cal.id, input.request_key]);
    if (prev) {
      if (prev.payload_hash !== hash) fail(409, 'This booking key was already used for a different appointment');
      const series = await seriesInfo(db, prev);
      return isPublic ? receipt(cal, prev, series) : { ...safeAppointment(prev), ...(series ? { series } : {}) };
    }
    // Field quick wins (150): the job must be this customer's and one this login may see; the assignee a live user here;
    // a given length replaces the calendar's for the slot check and the end time.
    if (staff.job_id) {
      const j = await db.get('SELECT id, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [staff.job_id, cal.workspace_id, cal.project_id]);
      if (!j) fail(404, 'Job not found');
      await requireJobAccess(scope, j.id);
      if (Number(j.contact_id) !== Number(norm.contact_id)) fail(409, 'That job belongs to another customer');
    }
    if (staff.assigned_user_id && !await db.get('SELECT id FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [staff.assigned_user_id, cal.workspace_id])) fail(400, 'Assignee must belong to this workspace');
    // Wave 2 lane 18: a service booking holds the service plus its add-ons, a chosen person and its rooms; an event booking
    // holds seats on one event. plan is null for every other calendar, which books exactly as before.
    const plan = await loadPlan(db, cal, { service_id: extras.service_id, addon_ids: extras.addon_ids || [], staff_user_id: extras.staff_user_id, event_id: extras.event_id, start_ms: start });
    if (plan?.event && extras.recurrence) fail(400, 'An event booking cannot repeat');
    if (plan?.service && Number(plan.service.ask_location) && !extras.address) fail(400, 'Enter the address where the service happens');
    const slotCal = plan ? planCal(cal, plan) : staff.duration_minutes ? { ...cal, duration_minutes: staff.duration_minutes } : extras.pick_duration ? { ...cal, duration_minutes: extras.pick_duration } : cal;
    const seats = extras.seats || 1;
    const starts = startsOf(cal, start, extras.recurrence);
    const pinned = plan ? (plan.pinned ?? staff.assigned_user_id ?? null) : cal.calendar_type === 'round_robin' ? (staff.assigned_user_id ?? null) : null;
    const checkSlot = (st) => (plan ? assertPlanSlot(db, slotCal, plan, st, { seats, pinned }) : assertSlot(db, slotCal, st, 0, { seats, pinned }));
    const firstPlacement = await checkSlot(start);
    const s = { workspaceId: cal.workspace_id, projectId: cal.project_id, userId: scope.userId ?? null };
    let contactId; let newContact = false;
    if (isPublic) {
      // Exact email match in this project only; an existing contact is never overwritten and consent is never inferred.
      // Placeholder addresses are stored as no email, so they are not used as a match key.
      const classified = classifyEmail(norm.email);
      const storedEmail = isPlaceholderReason(classified.reason) ? null : classified.email;
      const match = storedEmail ? await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND merged_into_id IS NULL', [cal.project_id, storedEmail]) : null;
      if (!match && !cs.allow_contact_creation) fail(403, 'Online booking is open to existing customers only. Please contact the business to book.'); // W3.1 F-219
      contactId = match?.id || (await createContact(db, s, { name: norm.name, email: storedEmail, phone: norm.phone, source: 'booking' })).id;
      newContact = !match;
      if (isPlaceholderReason(classified.reason)) await recordPlaceholderIfNeeded(db, s, contactId, classified, norm.email);
    } else {
      const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [norm.contact_id, cal.workspace_id, cal.project_id]);
      if (!c) fail(404, 'Contact not found');
      contactId = c.id;
    }
    const bb = W32.bufferBefore(slotCal) * 60000; const ba = W32.bufferAfter(slotCal) * 60000;
    const title = str(input.title ?? plan?.service?.name ?? plan?.event?.title ?? cal.name, { max: 160, label: 'Title' }) || cal.name;
    // Video link: your own fixed link is copied onto the booking; Zoom makes one after the booking is saved (needs Zoom keys).
    const choice = extras.location ? W31.parseLocationsJson(cal.meeting_locations).find((l) => l.id === extras.location) : null; // W3.1 D-A2-085
    const meetAsync = (p) => (p === 'zoom' ? (zoomReady() ? 'pending' : 'needs_key') : (config.crm?.meetProviders ? 'pending' : 'needs_key')); // Batch R2 S-347
    const meeting = choice ? (choice.type === 'custom' ? { url: choice.value, status: 'ready' } : choice.type === 'zoom' ? { url: null, status: meetAsync('zoom') } : { url: null, status: '' }) : cal.meeting_provider === 'custom' && cal.meeting_url ? { url: cal.meeting_url, status: 'ready' } : ['zoom', 'google_meet', 'teams'].includes(cal.meeting_provider) ? { url: null, status: meetAsync(cal.meeting_provider) } : { url: null, status: '' };
    let seriesId = null;
    if (extras.recurrence) {
      const sr = await db.run('INSERT INTO crm_appointment_series (workspace_id, project_id, calendar_id, contact_id, freq, interval_n, occurrences) VALUES (?,?,?,?,?,?,?)', [cal.workspace_id, cal.project_id, cal.id, contactId, extras.recurrence.freq, extras.recurrence.interval, starts.length]);
      seriesId = sr.insertId;
    }
    const ids = [];
    for (let i = 0; i < starts.length; i++) {
      const st = starts[i].ms;
      let placement = firstPlacement;
      if (i > 0) {
        try { placement = await checkSlot(st); } catch (e) {
          if (e.crm) fail(e.statusCode, `Occurrence ${i + 1} (${starts[i].date}) is not available: ${e.message}`);
          throw e;
        }
      }
      const end = st + slotCal.duration_minutes * 60000;
      const key = i === 0 ? input.request_key : crypto.randomUUID();
      const assigned = placement?.assigned_user_id ?? staff.assigned_user_id ?? null;
      const r = await db.run(`INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, notes, start_ms, end_ms, reserved_start_ms, reserved_end_ms, status, source, request_key, payload_hash, manage_hash, job_id, assigned_user_id, series_id, series_index, seats, answers, service_id, addon_ids, location_id, event_id, guests, meeting_url, meeting_status, price_cents)
        VALUES (?,?,?,?,?,?,?,?,?,?,'confirmed',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [cal.workspace_id, cal.project_id, cal.id, contactId, title, str(input.notes, { max: 2000, label: 'Notes' }), st, end, st - bb, end + ba, isPublic ? 'booking' : 'manual', key, hash, 'pending', staff.job_id ?? null, assigned, seriesId, seriesId ? i + 1 : null, seats, extras.answers ? JSON.stringify(extras.answers) : null,
        plan?.service ? Number(plan.service.id) : null, plan?.addons?.length ? plan.addons.map((a) => a.id).join(',') : null, plan?.locationId ?? null, plan?.event ? Number(plan.event.id) : null,
        extras.guests ? JSON.stringify(extras.guests) : null, meeting.url, meeting.status, staff.custom_price_cents ?? plan?.price_cents ?? null]);
      if (staff.custom_price_cents != null) await db.run('UPDATE crm_appointments SET price_custom=1, list_price_cents=? WHERE id=? AND workspace_id=?', [plan?.price_cents ?? null, r.insertId, cal.workspace_id]); // W3.2 D-A2-104
      if (extras.address && plan?.service && Number(plan.service.ask_location)) await db.run('UPDATE crm_appointments SET booker_address=? WHERE id=? AND workspace_id=?', [extras.address, r.insertId, cal.workspace_id]); // W3.2 D-A2-038
      await db.run('UPDATE crm_appointments SET manage_hash=? WHERE id=?', [digest(capability(cal, { id: r.insertId, request_key: key })), r.insertId]);
      if (choice) await db.run('UPDATE crm_appointments SET meeting_choice=? WHERE id=? AND workspace_id=?', [JSON.stringify({ id: choice.id, type: choice.type, label: choice.label, value: choice.value }), r.insertId, cal.workspace_id]);
      if (i === 0 && extras.consent) await recordConsent(db, cal, r.insertId, contactId, newContact);
      if (i === 0 && formRow) {
        const sub = await db.run('INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, answers) VALUES (?,?,?,?,?,?,NULL,?)', [formRow.id, cal.workspace_id, cal.project_id, input.request_key, hash, contactId, JSON.stringify(norm.form_answers || {})]);
        await db.run('UPDATE crm_appointments SET form_submission_id=? WHERE id=? AND workspace_id=?', [sub.insertId, r.insertId, cal.workspace_id]);
        await activity(db, s, 'form.submitted', sub.insertId, `${formRow.title} (booking)`);
      }
      await (await import('./records-w16.js')).applyActivityRules(db, { workspaceId: cal.workspace_id, projectId: cal.project_id, userId: null }, 'appointment', r.insertId, contactId); // W1.6 D-A1-019
      if (placement) await writeAttendees(db, cal.workspace_id, r.insertId, placement.attendees);
      if (plan?.resources.length) await reserveResources(db, cal, r.insertId, plan, st);
      if (meeting.status === 'pending') { const apptId = r.insertId; db.after(() => enqueue(MEETING_JOB, { key: `meeting:${apptId}`, appointmentId: apptId }, { workspaceId: cal.workspace_id, dedupe: true })); }
      { const apptId = r.insertId; db.after(() => writeBackJob(cal.workspace_id, apptId, 'create')); } // adds the booking to a connected Outlook / iCloud calendar
      await activity(db, s, 'appointment.booked', r.insertId, `${cal.name}: ${new Date(st).toISOString()}`);
      if (cs.raise_triggers) await emitEvent(db, s, 'appointment_booked', contactId, { appointment_id: r.insertId, calendar_id: cal.id });
      await earn(db, s, contactId, 'booking'); // wave 2 lane 9: engagement points
      // GHL-460 Service Booking: the same booking, raised again when the calendar is a Service type calendar.
      if (cal.calendar_type === 'service' && cs.raise_triggers) await emitEvent(db, s, 'service_booking', contactId, { appointment_id: r.insertId, calendar_id: cal.id, service: cal.name, source: isPublic ? 'booking' : 'manual' });
      if (onPublicBooking) await onPublicBooking(s, { booking_id: r.insertId }, db);
      ids.push(r.insertId);
    }
    // D-A5-079 (Batch P, flag CRM_AFFILIATE_BOOKING_UTM): a public booking that carried the visitor's utm hands it
    // to the affiliate capture, so a referred visitor who books is credited like one who filled in a form.
    // Attribution never breaks a booking.
    if (isPublic && config.crm.affiliateBookingUtm && input.utm) {
      try { const { afterCapture } = await import('./affiliates.js'); await afterCapture(db, s, { id: contactId }, input.utm); } catch { /* attribution only */ }
    }
    const saved = await db.get('SELECT * FROM crm_appointments WHERE id=?', [ids[0]]);
    await queueNotices(db, cal, saved, ['confirmation', 'reminder']); // W3.1 GHL-066
    const series = await seriesInfo(db, saved);
    return isPublic ? receipt(cal, saved, series) : { ...safeAppointment(saved), ...(series ? { series } : {}) };
  });
}
async function bookWithRetry(fn) {
  try { return await fn(); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return fn(); throw e; }
}
export async function bookAppointment(scope, input) {
  const cal = await ownedCalendar(reader, scope, input.calendar_id);
  return bookWithRetry(() => bookTx(scope, cal, input, false));
}
// W3.1 D-A101: a workflow step books inside its own transaction. The calendar must be this project's and not deleted.
export async function bookInTx(db, scope, input) {
  const cal = await ownedCalendar(db, scope, input.calendar_id);
  return bookTx(scope, cal, input, false, db);
}
export async function bookPublic(cal, input, onPublicBooking = null) {
  return bookWithRetry(() => bookTx({ workspaceId: cal.workspace_id, projectId: cal.project_id, userId: null }, cal, input, true, null, onPublicBooking));
}
export async function verifyCapability(cal, apptId, token) {
  const a = await one('SELECT * FROM crm_appointments WHERE id=? AND calendar_id=? AND workspace_id=?', [Number(apptId) || 0, cal.id, cal.workspace_id]);
  if (!a || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || !crypto.timingSafeEqual(Buffer.from(digest(token)), Buffer.from(a.manage_hash))) fail(404, 'This appointment link is unavailable');
  return a;
}
// input.scope = 'series' (with status cancelled) cancels this occurrence and every later one in its series; anything
// else touches this appointment only.
export async function setAppointmentStatus(scope, input) {
  const status = STATUSES.includes(normStatus(input.status)) ? normStatus(input.status) : fail(400, 'Choose confirmed, showed, no-show or cancelled'); // BUG-059
  return tx(async (db) => {
    const a = await db.get('SELECT * FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.appointment_id, 'Appointment'), scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Appointment not found');
    const st = await calSettingsOf(db, a.workspace_id, a.project_id); // W3.1 F-219
    if (input.scope === 'series' && status === 'cancelled' && a.series_id != null) {
      const rows = await db.all("SELECT * FROM crm_appointments WHERE series_id=? AND workspace_id=? AND status<>'cancelled' AND (id=? OR start_ms>=?) ORDER BY start_ms FOR UPDATE", [a.series_id, a.workspace_id, a.id, a.start_ms]);
      for (const o of rows) {
        await db.run("UPDATE crm_appointments SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [o.id]);
        db.after(() => writeBackJob(o.workspace_id, o.id, 'cancel'));
        await activity(db, scope, 'appointment.cancelled', o.id, o.title);
        if (st.raise_triggers) await emitEvent(db, { workspaceId: o.workspace_id, projectId: o.project_id }, 'appointment_status', o.contact_id, { appointment_id: o.id, calendar_id: o.calendar_id, status });
      }
      { const kcal = await db.get('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=?', [a.calendar_id, a.workspace_id]); if (kcal) await queueNotices(db, kcal, a, ['cancel']); }
      return { id: a.id, status, cancelled: rows.length };
    }
    if (a.status === status) return { id: a.id, status };
    if (a.status === 'cancelled' && status !== 'cancelled') {
      // Re-opening a cancelled slot must not double-book it.
      const cal = await withXcheck(db, await db.get('SELECT * FROM crm_calendars WHERE id=? FOR UPDATE', [a.calendar_id]));
      const team = await teamOf(db, cal);
      const taken = (a.service_id != null || a.event_id != null)
        ? await planOf(db, cal, a).then((plan) => assertPlanSlot(db, planCal(cal, plan), plan, Number(a.start_ms), { exceptId: a.id, seats: Number(a.seats) || 1, pinned: staffPin(plan, a), pinFallback: true, skipSchedule: true }).then(() => false)).catch((e) => { if (e.crm) return true; throw e; })
        : team.length
        ? await placeTeam(db, cal, team, Number(a.start_ms), { exceptId: a.id, pinned: a.assigned_user_id }).then(() => false, (e) => { if (e.crm) return true; throw e; })
        : await conflict(db, cal, Number(a.start_ms), a.id, Number(a.seats) || 1);
      if (taken) fail(409, 'That time has been taken since the cancellation');
    }
    await db.run('UPDATE crm_appointments SET status=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [status, a.id, a.workspace_id]);
    db.after(() => writeBackJob(a.workspace_id, a.id, status === 'cancelled' ? 'cancel' : 'update'));
    await activity(db, scope, `appointment.${status}`, a.id, a.title);
    if (st.raise_triggers) await emitEvent(db, { workspaceId: a.workspace_id, projectId: a.project_id }, 'appointment_status', a.contact_id, { appointment_id: a.id, calendar_id: a.calendar_id, status });
    if (status === 'cancelled') { const kcal = await db.get('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=?', [a.calendar_id, a.workspace_id]); if (kcal) await queueNotices(db, kcal, a, ['cancel']); } // W3.1 GHL-066
    return { id: a.id, status };
  });
}
export async function rescheduleAppointment(scope, input) {
  return tx(async (db) => {
    const a = await db.get('SELECT * FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.appointment_id, 'Appointment'), scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Appointment not found');
    const cal = await withXcheck(db, await db.get('SELECT * FROM crm_calendars WHERE id=? FOR UPDATE', [a.calendar_id]));
    const start = parseInstant(input.start_at); const expected = parseInstant(input.expected_start_at);
    if (a.status === 'cancelled') fail(409, 'This appointment was cancelled');
    if (Number(a.start_ms) === start) return safeAppointment(a);
    if (Number(a.start_ms) !== expected) fail(409, 'This appointment changed. Refresh before rescheduling.');
    if (a.event_id != null) fail(409, 'Cancel this booking and book another time of the event instead');
    // Wave 2 lane 18: a service booking keeps its service, add-ons and rooms; the person stays when free, else another does it.
    const plan = a.service_id != null ? await planOf(db, cal, a) : null;
    // Field quick wins (150): a job appointment keeps the length it was booked with.
    const slotCal = plan ? planCal(cal, plan) : (a.job_id != null || W31.allowedDurations(cal).length) ? { ...cal, duration_minutes: Math.round((Number(a.end_ms) - Number(a.start_ms)) / 60000) } : cal;
    // Parity lane 4: a round-robin booking stays with its member when they are free, else another free member takes it.
    const placement = plan
      ? await assertPlanSlot(db, slotCal, plan, start, { exceptId: a.id, seats: Number(a.seats) || 1, pinned: staffPin(plan, a), pinFallback: true })
      : await assertSlot(db, slotCal, start, a.id, { seats: Number(a.seats) || 1, pinned: cal.calendar_type === 'round_robin' ? a.assigned_user_id : null, pinFallback: true });
    const end = start + slotCal.duration_minutes * 60000; const bb = W32.bufferBefore(slotCal) * 60000; const ba = W32.bufferAfter(slotCal) * 60000;
    await db.run('UPDATE crm_appointments SET start_ms=?, end_ms=?, reserved_start_ms=?, reserved_end_ms=?, assigned_user_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [start, end, start - bb, end + ba, placement ? (placement.assigned_user_id ?? a.assigned_user_id ?? null) : (a.assigned_user_id ?? null), a.id, a.workspace_id]);
    if (a.source === 'booking') await (await import('../field/booking-link.js')).rescheduleBookingLink(db, cal, a.id, start, end);
    if (placement) await writeAttendees(db, a.workspace_id, a.id, placement.attendees);
    if (plan?.resources.length) await reserveResources(db, cal, a.id, plan, start);
    db.after(() => writeBackJob(a.workspace_id, a.id, 'update'));
    await activity(db, scope, 'appointment.rescheduled', a.id, `${cal.name}: ${new Date(start).toISOString()}`);
    await queueNotices(db, cal, { ...a, start_ms: start }, ['reschedule', 'reminder']); // W3.1 GHL-066
    if ((await calSettingsOf(db, a.workspace_id, a.project_id)).raise_triggers) await emitEvent(db, { workspaceId: a.workspace_id, projectId: a.project_id }, 'appointment_status', a.contact_id, { appointment_id: a.id, calendar_id: a.calendar_id, status: 'rescheduled' }); // W4.1 D-A3-042
    return safeAppointment(await db.get('SELECT * FROM crm_appointments WHERE id=?', [a.id]));
  });
}
// Public manage link: cancel or reschedule with the capability, scoped to the appointment's own tenant.
export async function publicCancel(cal, apptId, token, { scope = 'one' } = {}) {
  const a = await verifyCapability(cal, apptId, token);
  const late = W31.cutoffProblem(cal.change_cutoff_hours, a.start_ms); // W3.1 GHL-067
  if (late && a.status !== 'cancelled') fail(409, late);
  return setAppointmentStatus({ workspaceId: a.workspace_id, projectId: a.project_id, userId: null }, { appointment_id: a.id, status: 'cancelled', scope });
}
export async function publicReschedule(cal, apptId, token, input) {
  const a = await verifyCapability(cal, apptId, token);
  const late = W31.cutoffProblem(cal.change_cutoff_hours, a.start_ms); // W3.1 GHL-067
  if (late) fail(409, late);
  return rescheduleAppointment({ workspaceId: a.workspace_id, projectId: a.project_id, userId: null }, { appointment_id: a.id, start_at: input.start_at, expected_start_at: input.expected_start_at });
}
export async function listAppointments(scope, { calendar_id, from, to, status } = {}) {
  const args = [scope.workspaceId, scope.projectId];
  let where = 'a.workspace_id=? AND a.project_id=?';
  if (calendar_id) { where += ' AND a.calendar_id=?'; args.push(idOf(calendar_id, 'Calendar')); }
  if (status && STATUSES.includes(normStatus(status))) { where += ' AND a.status=?'; args.push(normStatus(status)); } // BUG-059
  const f = from ? Date.parse(`${validDate(from)}T00:00:00Z`) - 14 * 3600000 : Date.now() - 86400000;
  const t = to ? Date.parse(`${validDate(to)}T00:00:00Z`) + 38 * 3600000 : f + 31 * 86400000;
  if (t <= f || t - f > 731 * 86400000) fail(400, 'Choose a date range of up to two years');
  where += ' AND a.start_ms>=? AND a.start_ms<?'; args.push(f, t);
  const rows = await q(`SELECT a.*, c.name AS contact_name, c.email AS contact_email, k.name AS calendar_name FROM crm_appointments a
    JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id
    WHERE ${where} ORDER BY a.start_ms LIMIT 500`, args);
  // W3.2 GHL-069: the time held before and after each appointment, so a calendar can shade it.
  return rows.map((r) => ({ ...safeAppointment(r), buffer_before_minutes: Math.max(0, Math.round((Number(r.start_ms) - Number(r.reserved_start_ms)) / 60000)), buffer_after_minutes: Math.max(0, Math.round((Number(r.reserved_end_ms) - Number(r.end_ms)) / 60000)), ...(r.booker_address ? { booker_address: r.booker_address } : {}), ...(Number(r.price_custom) ? { price_custom: true } : {}) }));
}
export async function addBlock(scope, input) {
  const reason = str(input.reason, { max: 160, min: 1, label: 'Reason' });
  return tx(async (db) => {
    const cal = await ownedCalendar(db, scope, input.calendar_id, true);
    const start = parseInstant(input.start_at); const end = parseInstant(input.end_at);
    if (end <= start || end - start > 366 * 86400000) fail(400, 'Blocked time must end after it starts, within one year');
    if (await db.get("SELECT 1 AS x FROM crm_appointments WHERE workspace_id=? AND calendar_id=? AND status<>'cancelled' AND reserved_start_ms<? AND reserved_end_ms>?", [scope.workspaceId, cal.id, end, start])) fail(409, 'An appointment overlaps this time. Reschedule or cancel it first.');
    const r = await db.run('INSERT INTO crm_calendar_blocks (workspace_id, project_id, calendar_id, start_ms, end_ms, reason) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, cal.id, start, end, reason]);
    await activity(db, scope, 'calendar.blocked', r.insertId, reason);
    return { id: r.insertId };
  });
}
export async function removeBlock(scope, input) {
  return tx(async (db) => {
    const b = await db.get('SELECT * FROM crm_calendar_blocks WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.block_id, 'Blocked time'), scope.workspaceId, scope.projectId]);
    if (!b) fail(404, 'Blocked time not found');
    await db.run('DELETE FROM crm_calendar_blocks WHERE id=?', [b.id]);
    await activity(db, scope, 'calendar.unblocked', b.id, b.reason);
    return { removed: true };
  });
}
export async function listBlocks(scope, calendarId) {
  const rows = await q('SELECT id, calendar_id, start_ms, end_ms, reason FROM crm_calendar_blocks WHERE workspace_id=? AND project_id=? AND calendar_id=? AND end_ms>? ORDER BY start_ms LIMIT 200', [scope.workspaceId, scope.projectId, idOf(calendarId, 'Calendar'), Date.now() - 86400000]);
  return rows.map((b) => ({ id: b.id, start_at: new Date(Number(b.start_ms)).toISOString(), end_at: new Date(Number(b.end_ms)).toISOString(), reason: b.reason }));
}
// Local wall-clock date + time in the calendar's zone -> ISO instant with offset (for HTML date/time inputs).
export function localToIso(date, time, tz) {
  validDate(date);
  const m = /^(\d{2}):(\d{2})$/.exec(String(time || ''));
  if (!m) fail(400, 'Choose a time');
  const want = Number(m[1]) * 60 + Number(m[2]);
  const guess = Date.parse(`${date}T${m[1]}:${m[2]}:00Z`);
  for (let off = -14 * 60; off <= 14 * 60; off += 15) {
    const ms = guess - off * 60000; const p = dateParts(ms, tz);
    if (p.date === date && p.minute === want) return new Date(ms).toISOString();
  }
  fail(400, 'That local time does not exist on that date (daylight saving change)');
}
export function localLabel(iso, tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));
}
export function localDate(ms, tz) { return dateParts(ms, tz).date; }
