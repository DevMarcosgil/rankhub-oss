// Field event series use local dates for weekdays, exceptions and their inclusive end.
import rrulePkg from 'rrule';
import { fail, idOf, txRetry } from '../crm/store.js';
import { addDays, wallToInstant, zonedParts } from '../crm/calendar-rules.js';
import { filterByJob } from './job-access.js';

const { RRule } = rrulePkg;
export const FREQUENCIES = Object.freeze(['daily', 'weekly', 'biweekly', 'monthly']);
export const RECURRENCE_FREQS = FREQUENCIES;
export const MAX_EXPAND_OCCURRENCES = 104;
const MAX_RULE_COUNT = 200;
const days = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const dayKey = d => new Date(d).toISOString().slice(0, 10);

function dateKey(v) {
  const s = v instanceof Date ? dayKey(v) : String(v).trim();
  const ms = Date.parse(s + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(ms) || dayKey(ms) !== s) fail(400, 'Use a valid date in YYYY-MM-DD format');
  return s;
}
function list(v) {
  if (Array.isArray(v)) return v;
  const s = String(v ?? '').trim();
  if (s.startsWith('[')) {
    try { return JSON.parse(s); } catch { fail(400, 'Use a list of dates or weekdays'); }
  }
  return s ? s.split(/[,\s]+/) : [];
}
function bounded(v, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) fail(400, `Use a whole number from 1 to ${max}`);
  return Math.min(max, Math.max(1, Math.floor(n)));
}
export function normalizeRecurrenceRule(input = {}) {
  const frequency = String(input.frequency ?? input.freq ?? 'weekly').trim().toLowerCase();
  if (!FREQUENCIES.includes(frequency)) fail(400, 'Choose daily, weekly, biweekly, or monthly');
  const interval = bounded(input.interval_count || input.interval_n || input.intervalCount || input.intervalN || 1, 12);
  const n = input.max_occurrences ?? input.maxOccurrences;
  const until = input.until_date || input.untilDate;
  const weekdays = [...new Set(list(input.by_weekday ?? input.weekdays).map(v => {
    const key = String(v).trim().toUpperCase();
    const day = /^[0-6]$/.test(key) ? Number(key) : days.indexOf(key);
    if (day < 0) fail(400, 'Choose a valid weekday');
    return day;
  }))].sort((a, b) => a - b);
  const excluded = [...new Set(list(input.excluded_dates ?? input.excluded_dates_json).map(dateKey))].sort();
  if (excluded.length > MAX_RULE_COUNT) fail(400, 'Use at most 200 excluded dates');
  return { frequency, freq: frequency, interval_count: interval, interval_n: interval, weekdays, by_weekday: weekdays.join(','),
    max_occurrences: n == null || n === '' ? null : bounded(n, MAX_RULE_COUNT), until_date: until ? dateKey(until) : null, excluded_dates: excluded };
}

// RRule advances civil dates. Convert just the returned occurrences to instants in the source's zone.
function expand(base, input, { windowStart, windowEnd, limit }) {
  const rule = normalizeRecurrenceRule(input);
  const start = new Date(base.starts_at ?? base.start_at).getTime();
  if (!Number.isFinite(start)) fail(400, 'Valid event start is required');
  const end = base.ends_at ?? base.end_at;
  const duration = end == null ? null : Math.max(0, new Date(end).getTime() - start);
  const zone = Number(base.all_day) ? 'UTC' : (base.tz || 'UTC');
  const anchor = zonedParts(start, zone);
  const from = windowStart == null ? start : new Date(windowStart).getTime();
  const to = windowEnd == null ? Infinity : new Date(windowEnd).getTime();
  if (!Number.isFinite(from) || Number.isNaN(to) || to < from) return [];
  const firstDate = zonedParts(from, zone).date;
  const lastDate = Number.isFinite(to) ? zonedParts(to, zone).date : null;
  const dtstart = new Date(anchor.date + 'T00:00:00Z');
  const options = {
    dtstart, freq: { daily: RRule.DAILY, weekly: RRule.WEEKLY, biweekly: RRule.WEEKLY, monthly: RRule.MONTHLY }[rule.frequency],
    interval: rule.interval_count * (rule.frequency === 'biweekly' ? 2 : 1), wkst: RRule.SU,
  };
  if (rule.max_occurrences) options.count = rule.max_occurrences;
  // Bound even a filter that can never match (for example, every seventh day on a different weekday).
  const unitDays = { daily: 1, weekly: 7, biweekly: 14, monthly: 31 }[rule.frequency];
  const horizon = () => addDays(firstDate, (limit + rule.excluded_dates.length + 1) * rule.interval_count * unitDays * 7);
  const last = [rule.until_date, lastDate].filter(Boolean).sort()[0] || horizon();
  options.until = new Date(last + 'T00:00:00Z');
  if (rule.weekdays.length) options.byweekday = rule.weekdays.map(i => RRule[days[i]]);
  if (rule.frequency === 'monthly') {
    options.bymonthday = [dtstart.getUTCDate(), -1];
    options.bysetpos = 1; // Jan 31 -> Feb 28 -> Mar 31, rather than drifting or skipping.
  }
  const excluded = new Set(rule.excluded_dates);
  const out = [];
  let count = 0;
  new RRule(options, true).all(d => {
    count++;
    const date = dayKey(d);
    if (date < firstDate || excluded.has(date)) return true;
    const instant = date === anchor.date ? start : zone === 'UTC'
      ? d.getTime() + (start % 86400000)
      : wallToInstant(date, anchor.minute, zone).ms + (start % 60000);
    if (instant >= from && instant <= to) out.push({ ...base, occurrence_index: count, occurrence_date: date,
      starts_at: new Date(instant).toISOString(), ends_at: duration == null ? null : new Date(instant + duration).toISOString(),
      is_recurring_instance: count > 1 });
    return out.length < limit;
  });
  return out;
}

export function expandRecurringEvent(base, input, { windowStart, windowEnd, limit = 52 } = {}) {
  return expand(base, input, { windowStart, windowEnd, limit: bounded(limit, MAX_EXPAND_OCCURRENCES) });
}
export function recurrenceLastDate(base, rule) {
  if (!rule.max_occurrences) return rule.until_date || null;
  // Canonical rules may count up to 200 dates, independently of the 104 results per display window.
  const series = expand(base, rule, { limit: rule.max_occurrences });
  return series.at(-1)?.occurrence_date || null;
}

export function expandRecurrence(base, input, { rangeStart, rangeEnd } = {}) {
  if (!Number.isFinite(new Date(base.starts_at ?? base.start_at).getTime())) return [];
  const start = new Date(base.starts_at ?? base.start_at);
  const until = new Date(start);
  until.setUTCMonth(until.getUTCMonth() + 3);
  return expand(base, input, { windowStart: rangeStart, windowEnd: rangeEnd ?? until, limit: MAX_RULE_COUNT })
    .map(r => ({ ...r, occurrence_index: r.occurrence_index - 1, ends_at: r.ends_at ?? new Date(Date.parse(r.starts_at) + 3600000).toISOString() }));
}

export async function writeEventRecurrenceIn(db, scope, eventId, input) {
  const ids = [scope.workspaceId, scope.projectId, eventId];
  if (!input) {
    await db.run('UPDATE field_calendar_recurrences SET active=0 WHERE workspace_id=? AND project_id=? AND source_event_id=?', ids);
    return;
  }
  const r = normalizeRecurrenceRule(input);
  await db.run(`INSERT INTO field_calendar_recurrences
    (workspace_id, project_id, source_event_id, frequency, interval_count, by_weekday, until_date, max_occurrences, excluded_dates_json, active)
    VALUES (?,?,?,?,?,?,?,?,?,1) ON DUPLICATE KEY UPDATE frequency=VALUES(frequency), interval_count=VALUES(interval_count),
    by_weekday=VALUES(by_weekday), until_date=VALUES(until_date), max_occurrences=VALUES(max_occurrences), excluded_dates_json=VALUES(excluded_dates_json), active=1`,
    [...ids, r.frequency, r.interval_count, r.by_weekday, r.until_date, r.max_occurrences, JSON.stringify(r.excluded_dates)]);
}
export async function saveRecurrenceRule(scope, eventId, input) {
  const id = idOf(eventId, 'Event');
  return txRetry(async db => {
    const row = await db.get('SELECT id, job_id FROM field_calendar_events WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!row || !(await filterByJob(scope, [row], 'job_id', { keepNull: true })).length) fail(404, 'Calendar event not found');
    await writeEventRecurrenceIn(db, scope, id, input);
    const stored = await db.get('SELECT * FROM field_calendar_recurrences WHERE workspace_id=? AND project_id=? AND source_event_id=?', [scope.workspaceId, scope.projectId, id]);
    return stored ? { ...stored, ...normalizeRecurrenceRule(stored) } : null;
  });
}
export const saveEventRecurrence = saveRecurrenceRule;

export async function shiftEventRecurrenceIn(db, scope, eventId, days) {
  const r = await db.get('SELECT * FROM field_calendar_recurrences WHERE workspace_id=? AND project_id=? AND source_event_id=? AND active=1 FOR UPDATE', [scope.workspaceId, scope.projectId, eventId]);
  if (!r) return;
  const rule = normalizeRecurrenceRule(r);
  await writeEventRecurrenceIn(db, scope, eventId, { ...rule,
    by_weekday: rule.weekdays.map(d => ((d + days) % 7 + 7) % 7),
    until_date: rule.until_date && addDays(rule.until_date, days), excluded_dates: rule.excluded_dates.map(d => addDays(d, days)) });
}
