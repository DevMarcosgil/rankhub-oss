// The booking window that counts only open days (GHL-066/067), pinned to many weekdays and times, including the evenings when the
// calendar's date is one day behind UTC (Saturday 20:00 in New York is already Sunday in UTC). Pure: no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lastBookableDate } from '../src/crm/calendar-w31-rules.js';
import { zonedParts } from '../src/crm/calendar-rules.js';
import { scheduleProblem } from '../src/crm/calendar.js';

const week = [1, 2, 3, 4, 5].map((day) => ({ day, start: 540, end: 1020 }));
const TZ = 'America/New_York';
const row = { active: 1, lead_minutes: 0, timezone: TZ, availability: JSON.stringify(week), max_advance_days: 5, count_open_days: 1, slot_interval_minutes: 15, duration_minutes: 30 };
const dow = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
const plus = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

test('last bookable date: right for every weekday and hour, read in the calendar zone, never earlier than today plus the days', () => {
  const start = Date.parse('2026-11-01T00:00:00Z'); // a Sunday in UTC
  for (let h = 0; h < 24 * 14; h += 5) {
    const now = start + h * 3600000;
    const today = zonedParts(now, TZ).date;
    const last = lastBookableDate({ availability: week, tz: TZ, nowMs: now, days: 5, countOpenDays: true });
    assert.ok([1, 2, 3, 4, 5].includes(dow(last)), `${new Date(now).toISOString()}: ${last} is an open day`);
    let open = 0; for (let d = plus(today, 1); d <= last; d = plus(d, 1)) if (dow(d) >= 1 && dow(d) <= 5) open += 1;
    assert.equal(open, 5, `${new Date(now).toISOString()}: exactly 5 open days after ${today}, up to ${last}`);
    assert.ok(last >= plus(today, 5), 'never before today plus 5 calendar days (in the calendar zone)');
    assert.equal(scheduleProblem({ ...row }, Date.parse(`${last}T15:00:00Z`), now), null, `${last} is bookable at ${new Date(now).toISOString()}`);
    let next = plus(last, 1); while (dow(next) === 0 || dow(next) === 6) next = plus(next, 1);
    assert.match(scheduleProblem({ ...row }, Date.parse(`${next}T15:00:00Z`), now) || '', /5 open days ahead/, `${next} is beyond the window`);
  }
});

test('Saturday 20:00 in New York is Sunday in UTC: the window counts from the calendar\'s Saturday', () => {
  const now = Date.parse('2026-11-08T01:00:00Z'); // Saturday 2026-11-07 20:00 EST
  assert.equal(zonedParts(now, TZ).date, '2026-11-07');
  assert.equal(lastBookableDate({ availability: week, tz: TZ, nowMs: now, days: 5, countOpenDays: true }), '2026-11-13', 'Mon to Fri: five open days');
  assert.equal(lastBookableDate({ availability: week, tz: TZ, nowMs: now, days: 1, countOpenDays: true }), '2026-11-09', 'a Friday-to-Monday stretch uses one day');
  assert.equal(lastBookableDate({ availability: week, tz: TZ, nowMs: now, days: 5, countOpenDays: false }), '2026-11-12');
});
