// test/field.jn105.pure.test.js — no database. JobNimbus batch 2 (migration 105) pure helpers: address and Canadian
// postal validation, display-name formats, recurrence rules, upcoming grouping, calendar merge and the ICS writer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const cx = await import('../src/crm/contacts-extra.js');
const tk = await import('../src/crm/tasks-extra.js');
const cal = await import('../src/field/calendar.js');

const throws400 = (fn, re) => assert.throws(fn, e => e.statusCode === 400 && (!re || re.test(e.message)));

test('Canadian postal codes: the A1A 1A1 shape, normalised; letters Canada Post never uses are refused', () => {
  assert.equal(cx.postalOf('CA', 'k1a0b1'), 'K1A 0B1');
  assert.equal(cx.postalOf('CA', 'M5V 3L9'), 'M5V 3L9');
  assert.equal(cx.postalOf('CA', 'h2x-1y4'), 'H2X 1Y4');
  assert.equal(cx.postalOf('CA', ''), '');
  throws400(() => cx.postalOf('CA', 'D1A 1A1'), /K1A 0B1/); // D never used
  throws400(() => cx.postalOf('CA', 'W1A 1A1')); // W never first
  throws400(() => cx.postalOf('CA', 'K1A 1O1')); // O never used
  throws400(() => cx.postalOf('CA', '40475'));
  assert.equal(cx.postalOf('US', '40475'), '40475');
  assert.equal(cx.postalOf('US', '40475-1234'), '40475-1234');
  throws400(() => cx.postalOf('US', 'K1A 0B1'), /ZIP/);
});

test('country, state and province codes', () => {
  assert.equal(cx.countryOf(''), 'US');
  assert.equal(cx.countryOf('ca'), 'CA');
  throws400(() => cx.countryOf('MX'));
  assert.equal(cx.regionOf('US', 'ky'), 'KY');
  assert.equal(cx.regionOf('CA', 'on'), 'ON');
  throws400(() => cx.regionOf('CA', 'KY'), /Province/);
  throws400(() => cx.regionOf('US', 'ON'), /State/);
  const e = cx.contactExtras({ country: 'CA', address_line1: '1 Test Ave', city: 'Ottawa', state: 'ON', postal: 'k1a0b1', lat: '45.4', lng: '-75.7' });
  assert.equal(e.postal, 'K1A 0B1');
  assert.equal(cx.addressLine(e), '1 Test Ave, Ottawa ON K1A 0B1, CA');
  throws400(() => cx.contactExtras({ lat: '45.4' }), /together/);
  throws400(() => cx.contactExtras({ lat: '95', lng: '0' }), /coordinate/);
  assert.equal(cx.addressLine({ address_line1: '9 Oak Ln', city: 'Richmond', state: 'KY', postal: '40475', country: 'US' }), '9 Oak Ln, Richmond KY 40475');
});

test('display-name formats', () => {
  const c = { name: 'Dana Q Example', company: 'Example Roofing' };
  assert.equal(cx.displayName(c, 'first_last'), 'Dana Q Example');
  assert.equal(cx.displayName(c, 'last_first'), 'Example, Dana Q');
  assert.equal(cx.displayName(c, 'company_first'), 'Example Roofing – Dana Q Example');
  assert.equal(cx.displayName({ name: 'Cher' }, 'last_first'), 'Cher');
  assert.equal(cx.displayName({ name: 'Ann Lee', company: '' }, 'company_first'), 'Ann Lee');
  assert.deepEqual(cx.splitName('  Ann   Lee '), { first: 'Ann', last: 'Lee' });
});

test('recurrence rules parse from JSON or form fields and refuse nonsense', () => {
  assert.deepEqual(tk.recurrenceOf({ recurrence: '{"freq":"weekly","interval":2}' }), { freq: 'weekly', interval: 2, until: null });
  assert.deepEqual(tk.recurrenceOf({ recur_freq: 'monthly', recur_interval: '', recur_until: '2027-01-31' }), { freq: 'monthly', interval: 1, until: '2027-01-31' });
  assert.equal(tk.recurrenceOf({ recur_freq: '' }), null);
  assert.equal(tk.recurrenceOf({}), null);
  throws400(() => tk.recurrenceOf({ recurrence: { freq: 'hourly' } }), /daily, weekly or monthly/);
  throws400(() => tk.recurrenceOf({ recurrence: { freq: 'daily', interval: 0 } }));
  throws400(() => tk.recurrenceOf({ recurrence: { freq: 'daily', until: '2026-02-30' } }));
});

test('next occurrence: daily, weekly, month-end clamp and until', () => {
  const d = new Date('2026-01-31T09:00:00Z');
  assert.equal(tk.nextOccurrence({ freq: 'daily', interval: 3 }, d).toISOString(), '2026-02-03T09:00:00.000Z');
  assert.equal(tk.nextOccurrence({ freq: 'weekly', interval: 1 }, d).toISOString(), '2026-02-07T09:00:00.000Z');
  assert.equal(tk.nextOccurrence({ freq: 'monthly', interval: 1 }, d).toISOString(), '2026-02-28T09:00:00.000Z');
  assert.equal(tk.nextOccurrence({ freq: 'monthly', interval: 1 }, new Date('2028-01-31T09:00:00Z')).toISOString(), '2028-02-29T09:00:00.000Z');
  assert.equal(tk.nextOccurrence({ freq: 'monthly', interval: 12 }, new Date('2026-03-15T09:00:00Z')).toISOString(), '2027-03-15T09:00:00.000Z');
  assert.equal(tk.nextOccurrence({ freq: 'daily', interval: 1, until: '2026-01-31' }, d), null, 'past until ends the series');
  assert.equal(tk.nextOccurrence(null, d), null);
});

test('subtasks nest one level and Upcoming groups by Eastern day', () => {
  const nested = tk.nestTasks([{ id: 1, parent_task_id: null }, { id: 2, parent_task_id: 1 }, { id: 3, parent_task_id: null }]);
  assert.deepEqual(nested.map(t => [t.id, t.subtasks.map(s => s.id)]), [[1, [2]], [3, []]]);
  const now = new Date('2026-10-07T15:00:00Z'); // Wednesday 11:00 ET
  const g = tk.upcomingGroups([
    { id: 1, due_at: '2026-10-06T09:00:00Z' }, { id: 2, due_at: '2026-10-07T23:30:00Z' }, { id: 3, due_at: '2026-10-08T03:30:00Z' }, // 3 = Oct 7 23:30 ET -> today
    { id: 4, due_at: '2026-10-10T09:00:00Z' }, { id: 5, due_at: '2026-10-12T09:00:00Z' }, { id: 6, due_at: null }, { id: 7, due_at: '2026-10-01T09:00:00Z', completed_at: '2026-10-01' },
  ], now);
  assert.equal(g.today, '2026-10-07'); assert.equal(g.week_end, '2026-10-11');
  assert.deepEqual(Object.fromEntries(Object.entries(g.groups).map(([k, v]) => [k, v.map(t => t.id)])), { overdue: [1], today: [2, 3], this_week: [4], later: [5], no_date: [6] });
});

test('month grid covers whole Sunday-first weeks', () => {
  const g = cal.monthGrid('2026-10');
  assert.equal(g.from, '2026-09-27'); assert.equal(g.to, '2026-11-01');
  assert.equal(g.weeks.length, 5);
  assert.ok(g.weeks.every(w => w.length === 7 && w[0].dow === 0));
  assert.equal(cal.monthGrid('2026-02').weeks.length, 4); // Feb 2026 starts on Sunday, 28 days
  assert.deepEqual(cal.weekStrip('2026-10-07'), ['2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09', '2026-10-10']);
  assert.equal(cal.prevMonth('2026-01'), '2025-12'); assert.equal(cal.nextMonth('2026-12'), '2027-01');
  throws400(() => cal.monthOf('2026-13'));
});

const ROWS = {
  appointments: [{ id: 1, title: 'Inspection', start_ms: Date.parse('2026-10-05T14:00:00Z'), end_ms: Date.parse('2026-10-05T15:00:00Z'), status: 'confirmed', owner_user_id: 7, contact_name: 'Test Person' }],
  tasks: [{ id: 2, title: 'Call back', due_at: new Date('2026-10-06T09:00:00Z'), assignee_id: 7, completed_at: null }, { id: 3, title: 'Done one', due_at: new Date('2026-10-06T18:00:00Z'), assignee_id: 8, completed_at: new Date() }],
  jobs: [{ id: 4, job_code: '26-01-Test', crew: 'Crew A', date_build_start: new Date('2026-10-08T00:00:00Z'), date_material_del: '2026-10-07', date_received: '2026-09-01' }],
};
test('calendar merge without field_dispatch: appointments, tasks and job dates in Eastern days', () => {
  const ev = cal.mergeEvents({ ...ROWS, dispatch: [] }, { from: '2026-10-01', to: '2026-11-01', projectId: 9 });
  assert.deepEqual(ev.map(e => [e.kind, e.date, e.time]), [
    ['appointment', '2026-10-05', '10:00'], ['task', '2026-10-06', ''], ['task', '2026-10-06', '14:00'],
    ['milestone', '2026-10-07', ''], ['milestone', '2026-10-08', ''],
  ]);
  assert.match(ev[3].title, /Material Del Date/);
  assert.ok(ev[3].all_day && ev[3].color_key === ev[4].color_key, 'one crew, one colour');
  assert.equal(cal.mergeEvents({ ...ROWS }, { from: '2026-10-01', to: '2026-11-01', showCompleted: false }).filter(e => e.kind === 'task').length, 1);
  const colors = new Map([['user:7', 'c4']]);
  assert.equal(cal.mergeEvents(ROWS, { from: '2026-10-01', to: '2026-11-01', colors })[0].color_key, 'c4');
  assert.deepEqual(cal.filterEvents(ev, { user_id: 7 }).map(e => e.id), [1, 2]);
  assert.deepEqual(cal.filterEvents(ev, { crew: 'Crew A', kinds: ['milestone'] }).length, 2);
});
test('calendar merge with field_dispatch rows (timed and all-day)', () => {
  const ev = cal.mergeEvents({ ...ROWS, dispatch: [{ id: 10, job_id: 4, job_code: '26-01-Test', crew: 'Crew B', start: '2026-10-09T12:00:00.000Z', end: '2026-10-09T20:00:00.000Z' }, { id: 11, job_code: '26-01-Test', start: '2026-10-10' }] }, { from: '2026-10-01', to: '2026-11-01' });
  const d = ev.filter(e => e.kind === 'dispatch');
  assert.deepEqual(d.map(e => [e.date, e.time, e.all_day]), [['2026-10-09', '08:00', false], ['2026-10-10', '', true]]);
  assert.match(d[0].title, /Crew B/);
});

test('ICS output: CRLF, escaped text, all-day dates, folded long lines', () => {
  const ev = cal.mergeEvents({ ...ROWS, appointments: [{ ...ROWS.appointments[0], title: 'Roof, gutters; and a very long description that goes on and on past the seventy-five octet limit for sure' }] }, { from: '2026-10-01', to: '2026-11-01' });
  const ics = cal.buildIcs(ev, { name: 'Test, Jobs', now: new Date('2026-10-04T12:00:00Z') });
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'));
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  assert.ok(!/[^\r]\n/.test(ics), 'every line ends in CRLF');
  assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, ev.length);
  assert.equal((ics.match(/END:VEVENT/g) || []).length, ev.length);
  assert.ok(ics.includes('X-WR-CALNAME:Test\\, Jobs'));
  assert.ok(ics.includes('DTSTART:20261005T140000Z') && ics.includes('DTEND:20261005T150000Z'));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20261008') && ics.includes('DTEND;VALUE=DATE:20261009'));
  assert.ok(ics.includes('DTSTAMP:20261004T120000Z'));
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
  const unfolded = ics.replace(/\r\n /g, '');
  assert.ok(unfolded.includes('SUMMARY:Roof\\, gutters\\; and a very long description'));
  assert.equal(cal.icsEscape('a\\b\nc'), 'a\\\\b\\nc');
  assert.equal(new Set(ics.match(/^UID:.*$/gm)).size, ev.length, 'UIDs are unique');
});

test('map: city from the address tail', () => {
  assert.equal(cal.cityOf('112 Main St, Richmond, KY 40475'), 'Richmond');
  assert.equal(cal.cityOf('112 Main St, Richmond KY'), 'Richmond');
  assert.equal(cal.cityOf('112 Main St'), '');
});
