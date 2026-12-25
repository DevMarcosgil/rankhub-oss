// Wait modes for workflow Wait steps (migration 247). Pure: no database, no clock of its own, so the scheduling math
// (time zones, DST) is tested directly. src/crm/workflows.js reads the dates and calls these.
//
//   duration      wait N minutes/hours/days (the original Wait step; the default when `mode` is absent)
//   until_date    wait until a date the CRM already holds (appointment start, invoice due date, a date custom field),
//                 shifted by an offset (before/after) and, for whole-day offsets, set to a local time of day
//   until_reply   wait until the contact replies (event customer_replied), up to a timeout
//   until_event   wait until one of the events the system records (WAIT_EVENTS), up to a timeout
//   recurring     W4.3 D-A3-034: wait for the next weekday, month day or yearly date at a time (gated CRM_WORKFLOW_RECURRING_WAIT)
//   until_team_reply  lane F D-A3-036: wait until a signed-in user's reply goes out (signal team_replied, raised only for a person's send), up to a timeout (gated CRM_WORKFLOW_TEAM_REPLY_WAIT)
//   until_condition  W4.3 D-A3-035: re-check an if-else condition until it holds, up to a timeout (gated CRM_WORKFLOW_CONDITION_WAIT)
//
// Calendar arithmetic (days, local time of day) happens in the WORKSPACE time zone (workspaces.timezone), so "1 day
// before at 9:00" stays 9:00 on the wall clock across a daylight-saving change. Minutes and hours are exact elapsed time.

export const WAIT_MODES = ['duration', 'until_date', 'until_reply', 'until_event', 'recurring', 'until_condition', 'until_team_reply'];
export const WAIT_MODE_LABELS = { duration: 'A set amount of time', until_date: 'Until a date', until_reply: 'Until the contact replies', until_event: 'Until something happens', recurring: 'On a schedule (weekday, month day or yearly)', until_condition: 'Until a condition is met', until_team_reply: 'Until a team member replies' };
// W4.3 D-A3-035: how often a waiting run re-checks its condition (assumed; see the W4.3 PR "Guesses").
export const CONDITION_POLL_MINUTES = 15;
export const CONDITION_EVENT = 'condition'; // the wait_event value a condition wait stores; no system event has this name
export const CONDITION_OPS = ['has', 'not_has', 'eq', 'neq', 'contains', 'empty', 'not_empty', 'gt', 'lt'];
export const RECUR = ['weekly', 'monthly', 'yearly'];
export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
// Events a waiting run can resume on. Each is raised where the system really records it:
//   email_opened / email_clicked   the open pixel (/o/<token>.gif) and the click redirect (/k/<token>/<n>)
//   trigger_link_clicked           src/crm/sites.js
//   proposal.viewed / .signed      src/field/proposals.js
//   payment_received               src/crm/payments.js
// customer_replied (replies by SMS/email) is the until_reply mode.
export const WAIT_EVENTS = {
  email_opened: 'The contact opens an email',
  email_clicked: 'The contact clicks a link in an email',
  trigger_link_clicked: 'The contact clicks a trigger link',
  'proposal.viewed': 'The customer views a proposal',
  'proposal.signed': 'The customer signs a proposal',
  payment_received: 'A payment is received',
};
export const REPLY_EVENT = 'customer_replied';
export const SOCIAL_POSTBACK_EVENT = 'social_postback'; // Batch R1 GHL-543/544: a button or quick reply tapped on a Messenger / Instagram message (the tap re-enters as a customer_replied event carrying button_id; workflow-resume.js routes it to runs waiting on this event)
export const WA_BUTTON_EVENT = 'whatsapp_button'; // Batch R2 D-A2-124: a reply button tapped on a WhatsApp message (the tap re-enters as a customer_replied event with channel 'whatsapp' carrying button_id; workflow-resume.js routes it to runs waiting on this event)
export const DATE_SOURCES = {
  'appointment.start': 'Appointment start (the triggering one, else the next upcoming)',
  'document.due_date': 'Invoice due date (the triggering one, else the newest unpaid)',
  'var.event_start': 'Event start (set by a Set Event Start step earlier in this workflow)', // W4.3 D-A3-054
};
export const CUSTOM_DATE_RE = /^custom\.[a-z0-9_]{1,40}$/;
const UNIT_MS = { minutes: 60000, hours: 3600000, days: 86400000 };
export const WAIT_UNITS = ['minutes', 'hours', 'days'];
const SCHEDULE_UNITS = [...WAIT_UNITS, 'weeks', 'months'];
const calendarUnit = unit => ['days', 'weeks', 'months'].includes(unit);
export const MAX_WAIT_MINUTES = 525600; // one year, the same ceiling the plain wait always had
export const MAX_OFFSET_DAYS = 1095;
export const DEFAULT_TIME_OF_DAY = '09:00'; // a date with no clock time (a due date) resumes at 9:00 local

export const waitMode = (cfg) => (cfg && WAIT_MODES.includes(cfg.mode) ? cfg.mode : 'duration');
export const isDateField = (v) => Object.hasOwn(DATE_SOURCES, v) || CUSTOM_DATE_RE.test(String(v || ''));
const whole = (v) => /^\d+$/.test(String(v ?? '').trim());
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// ---------- time zones ----------
const fmts = new Map();
function parts(ms, tz) {
  let f = fmts.get(tz);
  if (!f) {
    if (fmts.size >= 64) fmts.delete(fmts.keys().next().value);
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    fmts.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), s: Number(p.second) };
}
// The wall clock a zone shows at an instant.
export const wallOf = (ms, tz) => parts(ms, tz);
const offsetAt = (ms, tz) => { const p = parts(ms, tz); return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000; };
// The instant a zone's wall clock reads y-mo-d h:mi. A time that happens twice (clocks go back) takes the first;
// a time that never happens (clocks go forward) takes the instant after the gap, the way calendars do.
export function zonedWallToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  const offs = [...new Set([offsetAt(guess - 86400000, tz), offsetAt(guess + 86400000, tz)])];
  const hits = offs.map((o) => guess - o).filter((c) => { const p = parts(c, tz); return p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi; }).sort((a, b) => a - b);
  return hits.length ? hits[0] : guess - offs[0];
}
// A calendar date moved by whole days (no time zone involved).
export function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Whole-day and week shifts keep the wall clock (daylight saving); minutes and hours are elapsed time. months/years by calendar.
export function shiftDate(ms, amount, unit, tz = 'America/New_York') {
  const n = Number(amount);
  if (!Number.isFinite(n) || Math.abs(n) > 100000) return null;
  if (unit === 'minutes' || unit === 'hours') return ms + n * UNIT_MS[unit];
  return shiftWallDate(wallOf(ms, tz), n, unit, tz);
}
function shiftWallDate(w, n, unit, tz) {
  if (unit === 'days' || unit === 'weeks') {
    const date = addDays(`${String(w.y).padStart(4, '0')}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`, Math.trunc(n) * (unit === 'weeks' ? 7 : 1));
    const [y, mo, d] = date.split('-').map(Number);
    return zonedWallToUtc(y, mo, d, w.h, w.mi, tz);
  }
  if (unit === 'months' || unit === 'years') {
    const months = Math.trunc(n) * (unit === 'years' ? 12 : 1);
    const total = w.y * 12 + (w.mo - 1) + months;
    const y = Math.floor(total / 12); const mo = (total % 12 + 12) % 12 + 1;
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    return zonedWallToUtc(y, mo, Math.min(w.d, last), w.h, w.mi, tz);
  }
  return null;
}

// ---------- scheduling ----------
// cfg: the wait step's config. base: { ms } an instant, or { date: 'YYYY-MM-DD' } a calendar date in the workspace zone.
// Returns the instant (ms) the run resumes. The caller decides what "already passed" means.
export function untilDateTarget(cfg, base, tz) {
  const amount = whole(cfg.offset_amount) ? Number(cfg.offset_amount) : 0;
  const unit = SCHEDULE_UNITS.includes(cfg.offset_unit) ? cfg.offset_unit : 'days';
  const sign = cfg.offset_dir === 'before' ? -1 : 1;
  const atTime = TIME_RE.exec(String(cfg.at_time || ''));
  const wholeDays = calendarUnit(unit) || amount === 0;
  if (base.ms != null && !atTime && amount === 0) return base.ms;
  // Start from a wall-clock reading in the zone.
  let wall;
  if (base.date) {
    const [y, mo, d] = base.date.split('-').map(Number);
    const t = atTime || TIME_RE.exec(DEFAULT_TIME_OF_DAY);
    wall = { y, mo, d, h: Number(t[1]), mi: Number(t[2]) };
  } else {
    const p = parts(base.ms, tz);
    wall = { y: p.y, mo: p.mo, d: p.d, h: atTime ? Number(atTime[1]) : p.h, mi: atTime ? Number(atTime[2]) : p.mi };
  }
  if (wholeDays) {
    return shiftWallDate(wall, sign * amount, amount ? unit : 'days', tz);
  }
  // Hours and minutes before/after: exact elapsed time from the base instant (a bare date starts at its time of day).
  const start = base.ms ?? zonedWallToUtc(wall.y, wall.mo, wall.d, wall.h, wall.mi, tz);
  return start + sign * amount * UNIT_MS[unit];
}
export function timeoutMs(cfg) {
  const n = Number(cfg.timeout_amount);
  return n * UNIT_MS[WAIT_UNITS.includes(cfg.timeout_unit) ? cfg.timeout_unit : 'hours'];
}
export function durationMs(cfg, startMs, tz) {
  if (cfg.unit === 'weeks' || cfg.unit === 'months') return shiftDate(startMs, cfg.amount, cfg.unit, tz) - startMs;
  return Number(cfg.amount) * UNIT_MS[WAIT_UNITS.includes(cfg.unit) ? cfg.unit : 'minutes'];
}

// ---------- W4.3 D-A3-034: a schedule ----------
// The weekdays a weekly schedule uses: "mon|wed, fri" -> ['mon', 'wed', 'fri'] (junk and repeats dropped).
export const recurWeekdays = (v) => [...new Set(String(v ?? '').toLowerCase().split(/[|,\s]+/).filter(Boolean))].filter((d) => WEEKDAYS.includes(d));
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const small = (v, lo, hi) => /^\d{1,2}$/.test(String(v ?? '').trim()) && Number(v) >= lo && Number(v) <= hi;
// Shape errors for a recurring wait; null when it is fine. Weekly needs weekdays; monthly and yearly need a day of the month (1-31;
// a month that has no such day is skipped, so 31 means the 31st months only); yearly needs the month (1-12); every mode needs HH:MM.
export function recurShapeError(cfg = {}) {
  if (!RECUR.includes(cfg.recur)) return 'Recurring wait: choose weekly, monthly or yearly';
  if (cfg.recur === 'weekly' && !recurWeekdays(cfg.weekdays).length) return 'Recurring wait: choose at least one weekday (for example mon|wed|fri)';
  if (cfg.recur !== 'weekly' && !small(cfg.month_day, 1, 31)) return 'Recurring wait: the day of the month is 1 to 31';
  if (cfg.recur === 'yearly' && !small(cfg.month, 1, 12)) return 'Recurring wait: the month is 1 to 12';
  if (!HHMM.test(String(cfg.at_time || ''))) return 'Recurring wait: the time of day is HH:MM (24 hour)';
  return null;
}
// The next instant (ms) a recurring wait resumes, strictly after nowMs, in the workspace zone. null if none within two years.
export function nextRecurringAt(cfg, nowMs, tz) {
  if (recurShapeError(cfg)) return null;
  const days = recurWeekdays(cfg.weekdays).map((d) => WEEKDAYS.indexOf(d));
  const md = Number(cfg.month_day); const mo = Number(cfg.month);
  const [, hh, mm] = HHMM.exec(cfg.at_time);
  const now = parts(nowMs, tz);
  const start = `${String(now.y).padStart(4, '0')}-${String(now.mo).padStart(2, '0')}-${String(now.d).padStart(2, '0')}`;
  for (let k = 0; k <= 800; k++) {
    const [y, m, d] = addDays(start, k).split('-').map(Number);
    const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const hit = cfg.recur === 'weekly' ? days.includes(wd) : cfg.recur === 'monthly' ? d === md : m === mo && d === md;
    if (!hit) continue;
    const at = zonedWallToUtc(y, m, d, Number(hh), Number(mm), tz);
    if (at > nowMs) return at;
  }
  return null;
}

// ---------- W4.3 D-A3-035: until a condition is met ----------
// The condition is an if-else check (field, op, value) that the engine evaluates; the wait re-checks it every CONDITION_POLL_MINUTES
// and gives up at the timeout. A condition wait always has an end.
export function conditionShapeError(cfg = {}) {
  if (!cfg.field || !String(cfg.field).trim()) return 'Wait until a condition: the check is empty';
  if (!CONDITION_OPS.includes(cfg.op)) return 'Wait until a condition: the "is" choice is not one the engine knows';
  if (['eq', 'neq', 'contains', 'gt', 'lt'].includes(cfg.op) && (cfg.value == null || String(cfg.value) === '')) return 'Wait until a condition: the value is empty';
  return null;
}

// ---------- validation ----------
// Shape errors: refused when a draft is SAVED (a mistyped mode or a negative number is never stored).
export function waitShapeError(cfg = {}) {
  const mode = cfg.mode == null || cfg.mode === '' ? 'duration' : cfg.mode;
  if (!WAIT_MODES.includes(mode)) return `Wait mode is ${WAIT_MODES.join(', ').replace(/, ([^,]*)$/, ' or $1')}`;
  if (mode === 'recurring') return recurShapeError(cfg);
  if (mode === 'until_condition') {
    const bad2 = conditionShapeError(cfg);
    if (bad2) return bad2;
    if (!(cfg.timeout_amount && whole(cfg.timeout_amount) && Number(cfg.timeout_amount) >= 1)) return 'Wait until a condition: the timeout must be a whole number of at least 1';
    if (cfg.timeout_unit && !WAIT_UNITS.includes(cfg.timeout_unit)) return 'Wait until a condition: the timeout unit is minutes, hours or days';
    if (timeoutMs(cfg) > MAX_WAIT_MINUTES * 60000) return 'Wait until a condition: the timeout is at most one year';
    return null;
  }
  const bad = (k, max) => cfg[k] != null && cfg[k] !== '' && !(whole(cfg[k]) && Number(cfg[k]) <= max);
  if (mode === 'duration') {
    const n = Number(cfg.amount);
    if (!Number.isInteger(n) || n < 1 || n > MAX_WAIT_MINUTES) return 'Wait needs a whole number';
    if (!SCHEDULE_UNITS.includes(cfg.unit || 'minutes')) return 'Wait unit must be minutes, hours, days, weeks or months';
    if ((cfg.unit === 'months' && n > 12) || (cfg.unit === 'weeks' && n > 52)) return 'Wait duration is at most one year';
    return null;
  }
  if (mode === 'until_date') {
    if (cfg.date_field && !isDateField(cfg.date_field)) return 'Wait until: choose a date the CRM holds (appointment.start, document.due_date or custom.<date field>)';
    if (bad('offset_amount', MAX_OFFSET_DAYS * 1440)) return 'Wait until: the offset must be a whole number';
    if (cfg.offset_unit && !SCHEDULE_UNITS.includes(cfg.offset_unit)) return 'Wait until: the offset unit must be minutes, hours, days, weeks or months';
    if (cfg.offset_dir && !['before', 'after'].includes(cfg.offset_dir)) return 'Wait until: the offset is before or after';
    if (cfg.at_time && !TIME_RE.test(cfg.at_time)) return 'Wait until: the time of day is HH:MM (24 hour)';
    if (cfg.if_past && !['continue', 'end'].includes(cfg.if_past)) return 'Wait until: if the date has passed, continue or end';
    const unit = cfg.offset_unit || 'days';
    if ((unit === 'months' && bad('offset_amount', 36)) || (unit === 'weeks' && bad('offset_amount', 156))) return 'Wait until: the offset is at most three years';
    if (unit === 'days' && bad('offset_amount', MAX_OFFSET_DAYS)) return `Wait until: the offset is at most ${MAX_OFFSET_DAYS} days`;
    if (cfg.at_time && !calendarUnit(unit) && Number(cfg.offset_amount || 0) > 0) return 'Wait until: a time of day goes with an offset in days, weeks or months';
    return null;
  }
  // until_reply / until_event
  if (mode === 'until_event' && cfg.event && !Object.hasOwn(WAIT_EVENTS, cfg.event)) return 'Wait until: that event is not one the system records';
  if (bad('timeout_amount', MAX_WAIT_MINUTES) || (cfg.timeout_amount != null && cfg.timeout_amount !== '' && Number(cfg.timeout_amount) < 1)) return 'Wait until: the timeout must be a whole number';
  if (cfg.timeout_unit && !WAIT_UNITS.includes(cfg.timeout_unit)) return 'Wait until: the timeout unit is minutes, hours or days';
  if (cfg.timeout_amount && timeoutMs({ timeout_amount: cfg.timeout_amount, timeout_unit: cfg.timeout_unit }) > MAX_WAIT_MINUTES * 60000) return 'Wait until: the timeout is at most one year';
  return null;
}
// Completeness errors: only publishing refuses them (a draft may stay incomplete). Returns message tails.
export function waitIncomplete(cfg = {}) {
  const mode = waitMode(cfg);
  const out = [];
  if (mode === 'until_date' && !cfg.date_field) out.push('Date is empty');
  if (mode === 'until_event' && !cfg.event) out.push('Event is empty');
  if (mode === 'recurring') { const e = recurShapeError(cfg); if (e) out.push(e.replace(/^Recurring wait: /, '')); }
  if (mode === 'until_condition') { const e = conditionShapeError(cfg); if (e) out.push(e.replace(/^Wait until a condition: /, '')); }
  if ((mode === 'until_reply' || mode === 'until_event' || mode === 'until_condition' || mode === 'until_team_reply') && !(cfg.timeout_amount && whole(cfg.timeout_amount) && Number(cfg.timeout_amount) >= 1)) out.push('Timeout is empty (a wait for a reply or event always has an end)');
  return out;
}
export function describeWait(cfg = {}) {
  const mode = waitMode(cfg);
  if (mode === 'duration') return `Wait ${cfg.amount} ${cfg.unit || 'minutes'}`;
  if (mode === 'recurring') {
    const when = cfg.recur === 'weekly' ? `every ${recurWeekdays(cfg.weekdays).join(', ')}` : cfg.recur === 'monthly' ? `on day ${cfg.month_day} of each month` : `every year on ${cfg.month}/${cfg.month_day}`;
    return `Wait ${when} at ${cfg.at_time || '09:00'}`;
  }
  if (mode === 'until_condition') return `Wait until ${cfg.field || 'a condition'} ${cfg.op || ''} ${cfg.value ?? ''}`.replace(/\s+$/, '') + `, up to ${cfg.timeout_amount} ${cfg.timeout_unit || 'hours'}`;
  if (mode === 'until_date') {
    const off = Number(cfg.offset_amount || 0);
    const src = DATE_SOURCES[cfg.date_field] ? String(DATE_SOURCES[cfg.date_field]).split(' (')[0].toLowerCase() : cfg.date_field || 'date';
    return `Wait until ${off ? `${off} ${cfg.offset_unit || 'days'} ${cfg.offset_dir === 'before' ? 'before' : 'after'} ` : ''}${src}${cfg.at_time ? ` at ${cfg.at_time}` : ''}`;
  }
  const what = mode === 'until_team_reply' ? 'a team reply' : mode === 'until_reply' ? 'a reply' : (WAIT_EVENTS[cfg.event] || 'an event').replace(/^The /, '').toLowerCase();
  return `Wait for ${what}, up to ${cfg.timeout_amount} ${cfg.timeout_unit || 'hours'}`;
}
