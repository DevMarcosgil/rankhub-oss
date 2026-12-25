// test/field.calendar-events.pure.test.js - Roofr walk lane L4 (RC-G, RX-w1-47, 48, 49), no database: the 13 event types in 6
// groups, the event form's validation (Eastern wall time to instants), repeats, the visibility filter and the click-to-create
// draft link. Fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ce from '../src/field/calendar-events.js';

test('13 event types in 6 groups, each type in exactly one group', () => {
  assert.equal(ce.EVENT_GROUPS.length, 6);
  const keys = ce.EVENT_GROUPS.flatMap(g => g.types.map(t => t.key));
  assert.equal(keys.length, 13);
  assert.equal(new Set(keys).size, 13);
  assert.deepEqual(Object.keys(ce.EVENT_TYPES).sort(), [...keys].sort());
  assert.equal(ce.EVENT_TYPES.unavailable.group, 'Unavailable');
  assert.equal(ce.typeOf('nope'), null);
  assert.equal(ce.typeOf('install'), 'install');
});

test('form: type and title are required, times are Eastern wall time', () => {
  assert.throws(() => ce.parseEventInput({ title: 'x', start_date: '2026-11-02', start_time: '09:00' }), /type/i);
  assert.throws(() => ce.parseEventInput({ type: 'install', title: '  ', start_date: '2026-11-02', start_time: '09:00' }), /title/i);
  const e = ce.parseEventInput({ type: 'install', title: 'Roof install', start_date: '2026-11-02', start_time: '09:00', end_date: '2026-11-02', end_time: '11:30', description: 'Bring ladders' });
  assert.equal(e.start_at, '2026-11-02T14:00:00.000Z', 'November is EST, 9:00 is 14:00Z');
  assert.equal(e.end_at, '2026-11-02T16:30:00.000Z');
  assert.equal(e.all_day, false);
  const s = ce.parseEventInput({ type: 'install', title: 'Summer', start_date: '2026-07-01', start_time: '09:00' });
  assert.equal(s.start_at, '2026-07-01T13:00:00.000Z', 'July is EDT');
  assert.equal(s.end_at, '2026-07-01T14:00:00.000Z', 'no end time = one hour');
});

test('form: the end cannot come before the start; all-day keeps dates only', () => {
  assert.throws(() => ce.parseEventInput({ type: 'meeting', title: 'x', start_date: '2026-11-02', start_time: '10:00', end_date: '2026-11-02', end_time: '09:00' }), /after|before/i);
  const a = ce.parseEventInput({ type: 'unavailable', title: 'Out', all_day: '1', start_date: '2026-11-02', end_date: '2026-11-04' });
  assert.equal(a.all_day, true); assert.equal(a.start_at, '2026-11-02'); assert.equal(a.end_at, '2026-11-04');
  assert.throws(() => ce.parseEventInput({ type: 'meeting', title: 'x', all_day: '1', start_date: '2026-11-05', end_date: '2026-11-04' }), /after|before/i);
  assert.throws(() => ce.parseEventInput({ type: 'meeting', title: 'x', start_date: 'soon', start_time: '09:00' }), /date/i);
});

test('form: invitees are team user ids and emails, bad ones dropped, capped', () => {
  const e = ce.parseEventInput({ type: 'meeting', title: 'x', start_date: '2026-11-02', start_time: '09:00', invitees: 'a@example.com, bad, 7 ,a@example.com,B@Example.com' });
  assert.deepEqual(e.invitee_emails, ['a@example.com', 'b@example.com']);
  assert.deepEqual(ce.inviteeUsers(['3', '3', 'x', ' 5 ']), [3, 5]);
  assert.equal(ce.parseEventInput({ type: 'meeting', title: 'x', start_date: '2026-11-02', start_time: '09:00', invitees: Array.from({ length: 80 }, (_, i) => `p${i}@example.com`).join(',') }).invitee_emails.length, 50);
});

test('repeat: none, daily, weekdays, weekly, monthly, yearly; needs an until date; capped', () => {
  assert.equal(ce.repeatOf('weekly'), 'weekly'); assert.equal(ce.repeatOf('bogus'), 'none');
  assert.throws(() => ce.parseEventInput({ type: 'meeting', title: 'x', start_date: '2026-11-02', start_time: '09:00', repeat: 'weekly' }), /until/i);
  const base = { type: 'meeting', title: 'x', start_date: '2026-11-02', start_time: '09:00' };
  const ev = r => ce.parseEventInput({ ...base, repeat: r, repeat_until: '2026-11-30' });
  const dates = (r) => ce.occurrenceDates(ev(r), '2026-11-01', '2026-12-31');
  assert.deepEqual(dates('weekly'), ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30']);
  assert.deepEqual(dates('weekdays').slice(0, 6), ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09']);
  assert.equal(dates('daily').length, 29);
  assert.deepEqual(ce.occurrenceDates(ce.parseEventInput({ ...base, start_date: '2026-01-31', repeat: 'monthly', repeat_until: '2026-05-31' }), '2026-01-01', '2026-06-01'), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31'], 'a 31st lands on the last day of a short month');
  assert.deepEqual(ce.occurrenceDates(ce.parseEventInput({ ...base, start_date: '2024-02-29', repeat: 'yearly', repeat_until: '2028-12-31' }), '2024-01-01', '2029-01-01'), ['2024-02-29', '2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
  assert.deepEqual(ce.occurrenceDates(ce.parseEventInput(base), '2026-11-03', '2026-11-30'), [], 'a single event outside the window');
  assert.deepEqual(ce.occurrenceDates(ce.parseEventInput(base), '2026-11-02', '2026-11-03'), ['2026-11-02']);
});

test('merge into calendar events: one chip per occurrence, type label as the sub line', () => {
  const row = { id: 9, type: 'install', title: 'Roof install', all_day: 0, start_at: new Date('2026-11-02T14:00:00Z'), end_at: new Date('2026-11-02T16:00:00Z'), repeat_rule: 'weekly', repeat_until: '2026-11-16', created_by: 4, job_id: 12, job_code: 'J-12', location: '', description: '' };
  const evs = ce.eventsFromRows([row], { from: '2026-11-01', to: '2026-12-01', projectId: 6 });
  assert.equal(evs.length, 3);
  assert.deepEqual(evs.map(e => e.date), ['2026-11-02', '2026-11-09', '2026-11-16']);
  assert.equal(evs[0].kind, 'event'); assert.equal(evs[0].time, '09:00'); assert.equal(evs[0].event_type, 'install');
  assert.equal(evs[1].start, '2026-11-09T14:00:00.000Z');
  assert.equal(evs[1].id, '9:2026-11-09'); assert.equal(evs[0].id, '9:2026-11-02');
  assert.match(evs[0].href, /view=day/); assert.match(evs[0].href, /edit=9/);
  const allDay = ce.eventsFromRows([{ ...row, id: 3, all_day: 1, start_at: '2026-11-04', end_at: '2026-11-05', repeat_rule: 'none', repeat_until: null }], { from: '2026-11-01', to: '2026-12-01', projectId: 6 });
  assert.equal(allDay.length, 1); assert.equal(allDay[0].all_day, true); assert.equal(allDay[0].time, '');
});

test('visibility: hide whole event types; other kinds are never hidden', () => {
  const evs = [{ kind: 'event', event_type: 'install' }, { kind: 'event', event_type: 'meeting' }, { kind: 'task' }];
  assert.equal(ce.filterByEventType(evs, []).length, 3);
  assert.deepEqual(ce.filterByEventType(evs, ['install']).map(e => e.kind + (e.event_type || '')), ['eventmeeting', 'task']);
  assert.deepEqual(ce.hiddenTypesOf(['install', 'zzz', 'meeting', 'install']), ['install', 'meeting']);
});

test('click to create: a slot link carries the day and hour, and the draft reads back', () => {
  assert.equal(ce.slotLink(6, '2026-11-02', 9), '/field/calendar?project=6&view=day&date=2026-11-02&new=09%3A00#event-form');
  assert.equal(ce.slotLink(6, '2026-11-02'), '/field/calendar?project=6&view=day&date=2026-11-02&new=1#event-form');
  assert.deepEqual(ce.draftOf({ date: '2026-11-02', new: '09:00' }), { start_date: '2026-11-02', start_time: '09:00', end_date: '2026-11-02', end_time: '10:00' });
  assert.deepEqual(ce.draftOf({ date: '2026-11-02', new: '23:00' }), { start_date: '2026-11-02', start_time: '23:00', end_date: '2026-11-03', end_time: '00:00' });
  assert.deepEqual(ce.draftOf({ date: '2026-11-02', new: '1' }), { start_date: '2026-11-02', start_time: '09:00', end_date: '2026-11-02', end_time: '10:00' });
  assert.equal(ce.draftOf({ date: '2026-11-02' }), null);
  assert.equal(ce.draftOf({ date: 'bad', new: '09:00' }), null);
});

test('a biweekly weekday selection keeps its interval and a later window has its own bounded result count', async () => {
  const { expandRecurringEvent, MAX_EXPAND_OCCURRENCES } = await import('../src/field/roofr-recurring-events.js');
  const base = { start_at: '2026-10-26T13:00:00Z', end_at: '2026-10-26T14:00:00Z', tz: 'America/New_York' };
  const rule = { freq: 'biweekly', interval_n: 2, weekdays: [1, 3] };
  const events = expandRecurringEvent(base, rule, { windowStart: '2026-11-01', windowEnd: '2026-12-31' });
  assert.deepEqual(events.map(e => e.occurrence_date), ['2026-11-23', '2026-11-25', '2026-12-21', '2026-12-23']);
  assert.equal(events[0].starts_at, '2026-11-23T14:00:00.000Z');
  const later = expandRecurringEvent({ ...base, tz: 'UTC' }, { freq: 'daily' }, { windowStart: '2029-01-01', limit: 500 });
  assert.equal(later.length, MAX_EXPAND_OCCURRENCES);
  assert.equal(later[0].occurrence_date, '2029-01-01');
});
