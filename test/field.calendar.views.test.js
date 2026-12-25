// Pure tests for src/field/calendar-views.js (lane E, RX-w1-46, 50, 51). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../src/field/calendar-views.js';

const ev = (o) => ({ kind: 'appointment', title: 'Estimate', date: '2026-10-30', time: '09:30', ...o });

test('day grid: hour slots, all-day strip, nothing outside the visible hours is lost', () => {
  const g = c.dayGrid([ev({}), ev({ time: '09:00', title: 'Early' }), ev({ time: '', all_day: true, title: 'Permit due', kind: 'milestone' }), ev({ time: '05:15', title: 'Dawn' }), ev({ date: '2026-10-31' })], '2026-10-30', { start: 7, end: 12 });
  assert.equal(g.slots.length, 5); assert.deepEqual(g.slots.map(s => s.label), ['7 AM', '8 AM', '9 AM', '10 AM', '11 AM']);
  assert.deepEqual(g.slots[2].events.map(e => e.title), ['Early', 'Estimate'], 'sorted inside the hour');
  assert.deepEqual(g.all_day.map(e => e.title), ['Permit due']); assert.deepEqual(g.outside.map(e => e.title), ['Dawn']);
  assert.equal(c.dayGrid([], '2026-10-30', { start: 11, end: 14 }).slots[1].label, '12 PM');
  assert.equal(c.nextDay('2026-10-31'), '2026-11-01'); assert.equal(c.prevDay('2026-03-01'), '2026-02-28');
});

test('mini month: Sunday-first weeks, flags for today, busy days and the selected day', () => {
  const m = c.miniMonth('2026-10', { today: '2026-10-30', selected: '2026-10-12', busyDays: ['2026-10-05'] });
  assert.equal(m.weeks[0][0].date, '2026-09-27'); assert.equal(m.weeks.at(-1).at(-1).date, '2026-10-31');
  const flat = m.weeks.flat();
  assert.equal(flat.filter(d => d.in_month).length, 31);
  assert.equal(flat.find(d => d.today).date, '2026-10-30'); assert.equal(flat.find(d => d.selected).date, '2026-10-12'); assert.equal(flat.find(d => d.busy).date, '2026-10-05');
  assert.equal(c.miniMonth('2026-02').weeks.length, 4);
});

test('team picker: several people at once, none picked = everyone, bad ids dropped', () => {
  assert.deepEqual(c.peopleOf(['3', '3,4', 'x', ' 5 ']), ['3', '4', '5']);
  const evs = [ev({ user_id: 3 }), ev({ user_id: 4 }), ev({ user_id: null }), ev({ user_id: 9 })];
  assert.equal(c.filterByPeople(evs, []).length, 4);
  assert.deepEqual(c.filterByPeople(evs, '3,4').map(e => e.user_id), [3, 4]);
  assert.equal(c.filterByPeople(evs, 'zzz').length, 4);
});

test('colour mode: people uses the person colour, kinds uses one colour per kind', () => {
  assert.equal(c.colorKeyFor(ev({ color_key: 'c3' }), 'people'), 'c3');
  assert.equal(c.colorKeyFor(ev({ color_key: 'c3' }), 'types'), 'c1');
  assert.equal(c.colorKeyFor(ev({ kind: 'task' }), 'types'), 'c2');
  assert.equal(c.colorKeyFor(ev({}), 'bogus'), null);
});

test('title format: address or customer in the title, falls back to the event title', () => {
  const e = ev({ job_id: 4, address: '12 Elm St', customer: 'Pat Doe', title: 'Estimate' });
  assert.equal(c.eventTitle(e, 'default'), 'Estimate');
  assert.equal(c.eventTitle(e, 'address'), '12 Elm St · Estimate');
  assert.equal(c.eventTitle(e, 'customer'), 'Pat Doe · Estimate');
  assert.equal(c.eventTitle(ev({ job_id: 4, title: 'Estimate' }), 'address'), 'Estimate', 'no address on the job: unchanged');
  assert.equal(c.eventTitle(ev({ kind: 'task', address: 'x', title: 'Call' }), 'address'), 'Call', 'only job events change');
  assert.equal(c.eventTitle(e, 'nonsense'), 'Estimate');
});

test('saved calendar choices round-trip and survive garbage', () => {
  const t = c.serializeCalendarState({ title: 'address', color: 'types', people: ['3', 'x', '4'] });
  assert.deepEqual(c.deserializeCalendarState(t), { title: 'address', color: 'types', people: ['3', '4'] });
  assert.deepEqual(c.deserializeCalendarState('{{'), { title: 'default', color: 'people', people: [] });
  assert.deepEqual(c.deserializeCalendarState(null), { title: 'default', color: 'people', people: [] });
});
