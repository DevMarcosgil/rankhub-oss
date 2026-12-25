// W3.2 (GHL parity: calendar views, availability, services, appointment lists). Pure rules: no database, no clock unless a caller passes one.
// Used by src/crm/calendar.js (hours, buffers), src/crm/calendar-w32.js (the store) and src/tools/crm-calendars*.js (the pages).
//   views        day, week and month ranges, previous / next / today, range label, month grid, saved view options (GHL-069, F-055, F-056)
//   buffers      separate time before and after an appointment (D-A2-088)
//   hours        date-specific hours, schedules and bulk edit (D-A2-021, D-A2-022)
//   groups       calendar groups (F-057)
//   access       who sees or manages one calendar (D-A2-032)
//   lists        appointment list columns, filters, sort, saved lists (D-A2-103)
//   zones        a person's own display time zone (D-A2-091)
//   money        a price set by hand on one appointment, a role badge, an address (D-A2-104, D-A2-039, D-A2-038)
import { RuleError, centsFrom, validDay } from './service-rules.js';
import { cleanSlug, validZone, flag } from './calendar-w31-rules.js';

const bad = (message, status = 400) => { throw new RuleError(status, message); };
const D = (s) => Date.parse(`${s}T12:00:00Z`);
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
export const addDay = (s, n) => isoDay(D(s) + n * 86400000);
const whole = (v, lo, hi, label) => { const n = Number(v); if (v === '' || v == null || !Number.isInteger(n) || n < lo || n > hi) bad(`${label} must be a whole number from ${lo} to ${hi}`); return n; };
const text = (v, max, label, min = 0) => {
  if (v != null && typeof v !== 'string' && typeof v !== 'number') bad(`${label} must be text`);
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (s.length < min) bad(`${label} is required`);
  if (s.length > max) bad(`${label} is too long`);
  return s;
};
const listOf = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
export const idsOf = (v, label, max = 50) => {
  const ids = [...new Set(listOf(v).map((x) => String(x).trim()).filter(Boolean).map((x) => { const n = Number(x); if (!Number.isSafeInteger(n) || n <= 0) bad(`${label} is invalid`); return n; }))];
  if (ids.length > max) bad(`Choose up to ${max} ${label.toLowerCase()}s`);
  return ids;
};

// ---------- views (GHL-069, F-055) ----------
export const VIEW_MODES = ['day', 'week', 'month'];
export const CALENDAR_TYPES = ['personal', 'event', 'round_robin', 'class', 'collective', 'service'];
export function viewMode(v, fallback = 'week') { return VIEW_MODES.includes(v) ? v : fallback; }
const monthFirst = (s) => `${s.slice(0, 7)}-01`;
const monthLast = (s) => isoDay(Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)), 0, 12));
// The days a view shows. A week starts on the day given (the page keeps the date the person picked); a month is the whole calendar month.
export function rangeFor(mode, anchor) {
  validDay(anchor, 'Date');
  const m = viewMode(mode);
  if (m === 'day') return { mode: m, from: anchor, to: anchor, days: 1 };
  if (m === 'week') return { mode: m, from: anchor, to: addDay(anchor, 6), days: 7 };
  const from = monthFirst(anchor); const to = monthLast(anchor);
  return { mode: m, from, to, days: Math.round((D(to) - D(from)) / 86400000) + 1 };
}
// Previous (-1) / next (+1) range start. Today is just the current date.
export function stepAnchor(mode, anchor, dir) {
  validDay(anchor, 'Date');
  const d = dir < 0 ? -1 : 1; const m = viewMode(mode);
  if (m === 'day') return addDay(anchor, d);
  if (m === 'week') return addDay(anchor, 7 * d);
  const y = Number(anchor.slice(0, 4)); const mo = Number(anchor.slice(5, 7)) - 1 + d;
  return isoDay(Date.UTC(y, mo, 1, 12));
}
const fmt = (opts) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...opts });
export function rangeLabel(mode, from, to) {
  const f = D(from); const t = D(to);
  if (viewMode(mode) === 'day') return fmt({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(f);
  if (viewMode(mode) === 'month') return fmt({ month: 'long', year: 'numeric' }).format(f);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `${fmt(sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' }).format(f)} - ${fmt({ month: 'short', day: 'numeric', year: 'numeric' }).format(t)}`;
}
// Weeks (Sunday first) that cover the month of `anchor`; inMonth is false for the days of the neighbouring months that fill the grid.
export function monthGrid(anchor) {
  validDay(anchor, 'Date');
  const first = monthFirst(anchor); const last = monthLast(anchor);
  let cur = addDay(first, -new Date(D(first)).getUTCDay());
  const weeks = [];
  while (cur <= last) {
    const week = [];
    for (let i = 0; i < 7; i++) { week.push({ date: cur, inMonth: cur.slice(0, 7) === first.slice(0, 7) }); cur = addDay(cur, 1); }
    weeks.push(week);
  }
  return { first, last, weeks };
}
// F-056 Manage view: which scheduling types, people and calendars show, and whether buffer time is shaded. An empty list means everything.
export const DEFAULT_VIEW = { mode: 'week', types: [], user_ids: [], calendar_ids: [], show_buffers: true };
export function cleanViewPrefs(input = {}, base = DEFAULT_VIEW) {
  const has = (k) => input[k] !== undefined;
  const types = has('types') ? listOf(input.types).map((x) => String(x).trim()).filter(Boolean) : base.types;
  for (const t of types) if (!CALENDAR_TYPES.includes(t)) bad('Choose a known scheduling type');
  return {
    mode: has('mode') && input.mode !== '' ? (VIEW_MODES.includes(input.mode) ? input.mode : bad('Choose day, week or month')) : (base.mode || 'week'),
    types: [...new Set(types)],
    user_ids: has('user_ids') ? idsOf(input.user_ids, 'Team member') : base.user_ids,
    calendar_ids: has('calendar_ids') ? idsOf(input.calendar_ids, 'Calendar') : base.calendar_ids,
    show_buffers: has('show_buffers') && input.show_buffers !== '' ? flag(Array.isArray(input.show_buffers) ? input.show_buffers[input.show_buffers.length - 1] : input.show_buffers) === 1 : base.show_buffers !== false,
  };
}
export function parseStoredJson(v, fallback) { try { const x = typeof v === 'string' ? JSON.parse(v || 'null') : v; return x && typeof x === 'object' ? x : fallback; } catch { return fallback; } }
// calendars: id -> { calendar_type }. An appointment shows when its calendar, type and person all pass the chosen filters.
export function filterByView(appointments, prefs, calendarsById) {
  return appointments.filter((a) => {
    if (prefs.calendar_ids.length && !prefs.calendar_ids.includes(Number(a.calendar_id))) return false;
    if (prefs.types.length && !prefs.types.includes(calendarsById.get(Number(a.calendar_id))?.calendar_type)) return false;
    if (prefs.user_ids.length && !prefs.user_ids.includes(Number(a.assigned_user_id))) return false;
    return true;
  });
}

// ---------- buffers (D-A2-088) ----------
// null / '' = the same as the buffer after (an older calendar keeps its single buffer on both sides).
export function cleanBuffer(v, label = 'Buffer before') {
  if (v === undefined || v === null || v === '') return null;
  const n = whole(v, 0, 240, label);
  if (n % 5) bad(`${label} uses five-minute steps`);
  return n;
}
export const bufferBefore = (cal) => (cal.buffer_before_minutes == null || cal.buffer_before_minutes === '' ? Number(cal.buffer_minutes || 0) : Number(cal.buffer_before_minutes));
export const bufferAfter = (cal) => Number(cal.buffer_minutes || 0);
// What an appointment holds: its own time plus the time before and after it.
export const reservedRange = (cal, startMs, endMs) => ({ start: startMs - bufferBefore(cal) * 60000, end: endMs + bufferAfter(cal) * 60000 });

// ---------- hours (D-A2-021) ----------
export const HOURS_MODES = ['replace', 'extra'];
const MINUTES = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? '').trim()); if (!m || Number(m[1]) > 24 || Number(m[2]) > 59) return null; return Number(m[1]) * 60 + Number(m[2]); };
export const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export function mergeWindows(list) {
  const sorted = [...list].map((w) => ({ start: Number(w.start), end: Number(w.end) })).sort((a, b) => a.start - b.start || a.end - b.end);
  const out = [];
  for (const w of sorted) { const last = out[out.length - 1]; if (last && w.start <= last.end) last.end = Math.max(last.end, w.end); else out.push({ ...w }); }
  return out;
}
// "09:00-12:00, 13:00-17:00", [{start,end}] or a JSON string -> [{start,end}] in minutes, five-minute steps, none overlapping.
export function cleanWindows(v, label = 'Hours') {
  let list = v;
  if (typeof list === 'string') {
    const t = list.trim();
    if (!t) list = [];
    else if (t.startsWith('[')) { try { list = JSON.parse(t); } catch { bad(`${label} are not valid`); } } else {
      list = t.split(/[,\n]+/).map((p) => p.trim()).filter(Boolean).map((p) => { const [a, b] = p.split(/\s*-\s*/); return { start: MINUTES(a), end: MINUTES(b) }; });
    }
  }
  if (!Array.isArray(list)) bad(`${label} are not valid`);
  if (list.length > 8) bad('Use up to 8 opening windows for one day');
  const out = list.map((w) => ({ start: Number(w?.start), end: Number(w?.end) })).sort((a, b) => a.start - b.start);
  out.forEach((w, i) => {
    if (!Number.isInteger(w.start) || !Number.isInteger(w.end) || w.start < 0 || w.end > 1440 || w.start >= w.end) bad('Each opening window must end after it starts, between 00:00 and 24:00');
    if (w.start % 5 || w.end % 5) bad('Opening hours use five-minute steps');
    if (i && out[i - 1].end > w.start) bad('Opening windows on one day cannot overlap');
  });
  return out;
}
export function cleanDateHours(input = {}) {
  const start_date = validDay(input.start_date, 'First date');
  const end_date = input.end_date === undefined || input.end_date === '' ? start_date : validDay(input.end_date, 'Last date');
  if (end_date < start_date) bad('The last date must not be before the first');
  if ((D(end_date) - D(start_date)) / 86400000 > 365) bad('A date range can cover up to one year');
  const closed = flag(Array.isArray(input.closed) ? input.closed[input.closed.length - 1] : input.closed) === 1;
  let windows = [];
  if (!closed) {
    if (input.windows !== undefined && input.windows !== '') windows = cleanWindows(input.windows);
    else if (input.start_time || input.end_time) { const s = MINUTES(input.start_time); const e = MINUTES(input.end_time); if (s == null || e == null) bad('Enter the opening and closing time as HH:MM'); windows = cleanWindows([{ start: s, end: e }]); }
    if (!windows.length) bad('Enter the hours, or mark the day closed');
  }
  const mode = closed ? 'replace' : (input.mode === undefined || input.mode === '' ? 'replace' : HOURS_MODES.includes(input.mode) ? input.mode : bad('Choose replace the weekly hours or add to them'));
  return { start_date, end_date, mode, windows, note: text(input.note, 160, 'Note') };
}
// The opening windows of one date: the weekly windows, replaced by the newest "replace" row covering the date, plus every "extra" row covering it.
// rows: [{ id, start_date, end_date, mode, windows }]. With no row the weekly windows come back untouched.
export function windowsForDate(week, rows, date) {
  const weekday = new Date(D(date)).getUTCDay();
  const weekly = (week || []).filter((w) => w.day === weekday).map((w) => ({ start: w.start, end: w.end }));
  const hit = (rows || []).filter((r) => r.start_date <= date && r.end_date >= date);
  if (!hit.length) return weekly;
  const replace = hit.filter((r) => r.mode !== 'extra').sort((a, b) => Number(b.id) - Number(a.id))[0];
  const extra = hit.filter((r) => r.mode === 'extra').flatMap((r) => r.windows);
  return mergeWindows([...(replace ? replace.windows : weekly), ...extra]);
}

// ---------- schedules (D-A2-022) ----------
export function cleanScheduleName(v) { return text(v, 80, 'Schedule name', 1); }
// Bulk edit: set (or clear) the hours of the chosen weekdays on a weekly list [{day,start,end}], leaving the other days as they are.
export function bulkEditWeek(week, { days, start, end, closed }) {
  const picked = [...new Set(listOf(days).map((d) => whole(d, 0, 6, 'Day')))];
  if (!picked.length) bad('Choose at least one day');
  const keep = (week || []).filter((w) => !picked.includes(w.day));
  if (flag(Array.isArray(closed) ? closed[closed.length - 1] : closed) === 1) return keep.sort((a, b) => a.day - b.day || a.start - b.start);
  const s = typeof start === 'number' ? start : MINUTES(start); const e = typeof end === 'number' ? end : MINUTES(end);
  if (s == null || e == null) bad('Enter the opening and closing time as HH:MM');
  cleanWindows([{ start: s, end: e }]);
  return [...keep, ...picked.map((day) => ({ day, start: s, end: e }))].sort((a, b) => a.day - b.day || a.start - b.start);
}

// ---------- groups (F-057) ----------
export function cleanGroup(input = {}, existing = null) {
  const has = (k) => input[k] !== undefined;
  const slug = has('slug') ? cleanSlug(input.slug) : (existing?.slug ?? null);
  if (!slug) bad('Give the group a booking address (letters, numbers and dashes)');
  return {
    name: has('name') || !existing ? text(input.name, 120, 'Group name', 1) : existing.name,
    slug,
    description: has('description') ? text(input.description, 500, 'Description') : (existing?.description ?? ''),
    active: has('active') && input.active !== '' ? flag(Array.isArray(input.active) ? input.active[input.active.length - 1] : input.active) === 1 : (existing ? !!Number(existing.active) : true),
    calendar_ids: has('calendar_ids') ? idsOf(input.calendar_ids, 'Calendar', 25) : null,
  };
}

// ---------- access (D-A2-032) ----------
// View is implied by manage; "only their own appointments" needs view.
export function cleanAccess(input = {}) {
  const f = (v) => flag(Array.isArray(v) ? v[v.length - 1] : v) === 1;
  const lvl = Array.isArray(input.level) ? input.level[input.level.length - 1] : input.level;
  if (lvl !== undefined && lvl !== '' && !['view', 'own', 'manage', 'none'].includes(lvl)) bad('Choose view, own appointments only or manage');
  const manage = lvl === 'manage' || f(input.can_manage);
  const view = manage || lvl === 'view' || lvl === 'own' || f(input.can_view);
  const assignedOnly = view && !manage && (lvl === 'own' || f(input.assigned_only));
  return { can_view: view ? 1 : 0, can_manage: manage ? 1 : 0, assigned_only: assignedOnly ? 1 : 0 };
}
// rows: the access rows of ONE calendar. No row at all = everyone sees it, and only an owner or admin manages it (how every calendar behaved before).
export function accessLevel(rows, userId, isAdmin) {
  if (isAdmin) return { view: true, manage: true, assignedOnly: false };
  if (!rows || !rows.length) return { view: true, manage: false, assignedOnly: false };
  const r = rows.find((x) => Number(x.user_id) === Number(userId));
  if (!r || !Number(r.can_view)) return { view: false, manage: false, assignedOnly: false };
  return { view: true, manage: !!Number(r.can_manage), assignedOnly: !!Number(r.assigned_only) };
}
// An assigned-only person sees an appointment they are assigned to or placed on, never another person's.
export const mayReadAppointment = (level, userId, a) => level.view && (!level.assignedOnly || Number(a.assigned_user_id) === Number(userId) || (a.attendee_ids || []).includes(Number(userId)));

// ---------- appointment lists (D-A2-103) ----------
export const LIST_COLUMNS = { when: 'When', calendar: 'Calendar', contact: 'Contact', title: 'Title', status: 'Status', assignee: 'Assigned to', price: 'Price', address: 'Address', place: 'Place', source: 'Booked from' };
export const DEFAULT_COLUMNS = ['when', 'calendar', 'contact', 'title', 'status'];
export function cleanColumns(v, base = DEFAULT_COLUMNS) {
  if (v === undefined || v === null || v === '') return base;
  const cols = [...new Set(listOf(v).map((x) => String(x).trim()).filter(Boolean))];
  for (const c of cols) if (!(c in LIST_COLUMNS)) bad('Choose columns from the list');
  if (!cols.length) bad('Show at least one column');
  return cols;
}
export const SORT_KEYS = ['when', 'calendar', 'contact', 'title', 'status', 'price'];
export function cleanSort(key, dir) {
  return { sort_key: SORT_KEYS.includes(key) ? key : 'when', sort_dir: dir === 'desc' ? 'desc' : 'asc' };
}
// Filters the page and a saved list share. Every key is optional; empty ones are dropped.
export function cleanListFilters(input = {}) {
  const out = {};
  if (input.calendar_id !== undefined && input.calendar_id !== '') out.calendar_id = whole(input.calendar_id, 1, 9007199254740991, 'Calendar');
  if (input.status) { const s = String(input.status).toLowerCase().replace(/[\s_-]+/g, ''); out.status = s === 'noshow' ? 'noshow' : s; if (!['confirmed', 'showed', 'noshow', 'cancelled'].includes(out.status)) bad('Choose confirmed, showed, no-show or cancelled'); }
  if (input.from) out.from = validDay(input.from, 'From');
  if (input.to) out.to = validDay(input.to, 'To');
  if (out.from && out.to && out.to < out.from) bad('The last date must not be before the first');
  if (input.assigned_user_id !== undefined && input.assigned_user_id !== '') out.assigned_user_id = whole(input.assigned_user_id, 1, 9007199254740991, 'Team member');
  if (input.q) out.q = text(input.q, 80, 'Search');
  if (input.price_min !== undefined && input.price_min !== '') out.price_min = centsFrom(input.price_min, 'Lowest price');
  if (input.price_max !== undefined && input.price_max !== '') out.price_max = centsFrom(input.price_max, 'Highest price');
  if (out.price_min != null && out.price_max != null && out.price_max < out.price_min) bad('The highest price must not be below the lowest');
  if (input.source) { if (!['manual', 'booking'].includes(String(input.source))) bad('Choose manual or booking page'); out.source = String(input.source); }
  return out;
}
export function applyListFilters(rows, f) {
  const needle = f.q ? f.q.toLowerCase() : '';
  return rows.filter((a) => {
    if (f.assigned_user_id && Number(a.assigned_user_id) !== f.assigned_user_id) return false;
    if (needle && !`${a.title || ''} ${a.contact_name || ''} ${a.contact_email || ''} ${a.booker_address || ''}`.toLowerCase().includes(needle)) return false;
    if (f.price_min != null && !(a.price_cents != null && Number(a.price_cents) >= f.price_min)) return false;
    if (f.price_max != null && !(a.price_cents != null && Number(a.price_cents) <= f.price_max)) return false;
    if (f.source && a.source !== f.source) return false;
    return true;
  });
}
export function sortAppointments(rows, key = 'when', dir = 'asc') {
  const pick = { when: (a) => a.start_at, calendar: (a) => (a.calendar_name || '').toLowerCase(), contact: (a) => (a.contact_name || '').toLowerCase(), title: (a) => (a.title || '').toLowerCase(), status: (a) => a.status, price: (a) => (a.price_cents == null ? -1 : Number(a.price_cents)) }[SORT_KEYS.includes(key) ? key : 'when'];
  const sign = dir === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => { const x = pick(a); const y = pick(b); return (x < y ? -1 : x > y ? 1 : 0) * sign || String(a.start_at).localeCompare(String(b.start_at)) * sign; });
}
export function cleanListName(v) { return text(v, 80, 'List name', 1); }

// ---------- display time zone (D-A2-091) ----------
export function cleanDisplayTz(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (!validZone(s)) bad('Use a valid time zone, such as America/Chicago');
  return s;
}
export const labelInZone = (iso, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));
export const dayInZone = (iso, tz) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}`; };

// ---------- price by hand, role badge, address ----------
export function cleanCustomPrice(input = {}) {
  if (input.reset === '1' || input.reset === true) return { reset: true };
  const cents = input.price !== undefined && input.price !== '' ? centsFrom(input.price, 'Price') : input.price_cents !== undefined && input.price_cents !== '' ? whole(input.price_cents, 0, 1000000000, 'Price') : null;
  if (cents == null) bad('Enter the price for this appointment');
  return { reset: false, cents };
}
export const cleanRoleLabel = (v) => text(v, 40, 'Role');
export const cleanAddress = (v, required) => text(v, 300, 'Address', required ? 1 : 0);
// A person's own price for a service replaces the service's price; add-ons still add.
export function priceWithStaff(servicePriceCents, staffPriceCents) { return staffPriceCents == null ? servicePriceCents : Number(staffPriceCents); }
