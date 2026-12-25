// test/crm.calendar-w32.pure.test.js: W3.2 (GHL parity: calendar views, availability, services, rentals). No database, no network, no server: plain functions only.
// All names, addresses and sites are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/crm/calendar-w32-rules.js';
import * as P from '../src/crm/rental-pricing.js';
import { rentalQuote, normalizeService, normalizeListing } from '../src/crm/service-rules.js';

const throwsMsg = (fn, re) => assert.throws(fn, (e) => e.crm === true && e.statusCode === 400 && re.test(e.message));
const week = [1, 2, 3, 4, 5].map((day) => ({ day, start: 540, end: 1020 }));

// ---------------- GHL-069, F-055: day, week and month, previous / next / today, the label ----------------
test('range: a day is one date, a week starts on the date given and runs seven days, a month is the whole calendar month', () => {
  assert.deepEqual(R.rangeFor('day', '2026-11-09'), { mode: 'day', from: '2026-11-09', to: '2026-11-09', days: 1 });
  assert.deepEqual(R.rangeFor('week', '2026-11-09'), { mode: 'week', from: '2026-11-09', to: '2026-11-15', days: 7 });
  assert.deepEqual(R.rangeFor('month', '2026-11-19'), { mode: 'month', from: '2026-11-01', to: '2026-11-30', days: 30 });
  assert.deepEqual(R.rangeFor('month', '2028-02-10'), { mode: 'month', from: '2028-02-01', to: '2028-02-29', days: 29 }, 'a leap year');
  assert.equal(R.rangeFor('nonsense', '2026-11-09').mode, 'week', 'an unknown view falls back to week');
  throwsMsg(() => R.rangeFor('week', '2026-02-30'), /valid date/);
});
test('previous and next step by the view: a day, seven days, a month; December rolls into January', () => {
  assert.equal(R.stepAnchor('day', '2026-11-09', 1), '2026-11-10');
  assert.equal(R.stepAnchor('day', '2026-03-01', -1), '2026-02-28');
  assert.equal(R.stepAnchor('week', '2026-11-09', 1), '2026-11-16');
  assert.equal(R.stepAnchor('week', '2026-11-09', -1), '2026-11-02');
  assert.equal(R.stepAnchor('month', '2026-12-15', 1), '2027-01-01');
  assert.equal(R.stepAnchor('month', '2027-01-31', -1), '2026-12-01');
  assert.equal(R.stepAnchor('month', '2026-03-31', -1), '2026-02-01', 'a short month never overflows');
});
test('range label: a visible range for each view, with the year when a week crosses one', () => {
  assert.equal(R.rangeLabel('day', '2026-11-09', '2026-11-09'), 'Monday, November 9, 2026');
  assert.equal(R.rangeLabel('week', '2026-11-09', '2026-11-15'), 'Nov 9 - Nov 15, 2026');
  assert.equal(R.rangeLabel('week', '2026-12-28', '2027-01-03'), 'Dec 28, 2026 - Jan 3, 2027');
  assert.equal(R.rangeLabel('month', '2026-11-01', '2026-11-30'), 'November 2026');
});
test('month grid: Sunday-first weeks that cover the month, neighbouring days marked', () => {
  const g = R.monthGrid('2026-11-19');
  assert.equal(g.first, '2026-11-01'); assert.equal(g.last, '2026-11-30');
  assert.ok(g.weeks.every((w) => w.length === 7));
  assert.equal(g.weeks[0][0].date, '2026-11-01', 'November 2026 starts on a Sunday');
  assert.equal(g.weeks[0][0].inMonth, true);
  const feb = R.monthGrid('2026-02-10');
  assert.equal(feb.weeks[0][0].date, '2026-02-01'); assert.equal(feb.weeks.length, 4);
  const jan = R.monthGrid('2027-01-10');
  assert.equal(jan.weeks[0][0].date, '2026-12-27'); assert.equal(jan.weeks[0][0].inMonth, false);
  assert.equal(jan.weeks[jan.weeks.length - 1][6].date, '2027-02-06');
});

// ---------------- F-056: manage view ----------------
test('view options: types, people, calendars and buffer shading are checked; none means everything; bad ones are refused', () => {
  assert.deepEqual(R.cleanViewPrefs({}), { mode: 'week', types: [], user_ids: [], calendar_ids: [], show_buffers: true });
  const v = R.cleanViewPrefs({ mode: 'month', types: ['service', 'class', 'service'], user_ids: '3,4', calendar_ids: ['7'], show_buffers: ['0', '1'] });
  assert.deepEqual(v, { mode: 'month', types: ['service', 'class'], user_ids: [3, 4], calendar_ids: [7], show_buffers: true });
  assert.equal(R.cleanViewPrefs({ show_buffers: ['1', '0'] }).show_buffers, false, 'the last value of a ticked box wins');
  throwsMsg(() => R.cleanViewPrefs({ mode: 'year' }), /day, week or month/);
  throwsMsg(() => R.cleanViewPrefs({ types: ['rocket'] }), /known scheduling type/);
  throwsMsg(() => R.cleanViewPrefs({ user_ids: ['abc'] }), /invalid/);
  assert.deepEqual(R.cleanViewPrefs({ types: [] }, { ...R.DEFAULT_VIEW, types: ['class'] }).types, [], 'an empty list clears the filter');
  assert.deepEqual(R.cleanViewPrefs({ mode: 'day' }, { ...R.DEFAULT_VIEW, types: ['class'] }).types, ['class'], 'a key left out keeps what was saved');
});
test('view filters: an appointment shows only when its calendar, type and person pass', () => {
  const cals = new Map([[1, { calendar_type: 'service' }], [2, { calendar_type: 'class' }]]);
  const rows = [{ id: 1, calendar_id: 1, assigned_user_id: 5 }, { id: 2, calendar_id: 2, assigned_user_id: 6 }, { id: 3, calendar_id: 1, assigned_user_id: null }];
  const ids = (p) => R.filterByView(rows, { ...R.DEFAULT_VIEW, ...p }, cals).map((r) => r.id);
  assert.deepEqual(ids({}), [1, 2, 3]);
  assert.deepEqual(ids({ types: ['class'] }), [2]);
  assert.deepEqual(ids({ user_ids: [5] }), [1]);
  assert.deepEqual(ids({ calendar_ids: [1] }), [1, 3]);
  assert.deepEqual(ids({ types: ['service'], user_ids: [6] }), []);
});

// ---------------- D-A2-088: separate pre and post buffer ----------------
test('buffers: blank before = the same as after; a value of its own is held on that side only', () => {
  assert.equal(R.cleanBuffer(''), null); assert.equal(R.cleanBuffer(undefined), null); assert.equal(R.cleanBuffer('15'), 15); assert.equal(R.cleanBuffer(0), 0);
  throwsMsg(() => R.cleanBuffer('7'), /five-minute/); throwsMsg(() => R.cleanBuffer('500'), /0 to 240/); throwsMsg(() => R.cleanBuffer('-5'), /0 to 240/);
  assert.equal(R.bufferBefore({ buffer_minutes: 15, buffer_before_minutes: null }), 15, 'an older calendar keeps one buffer on both sides');
  assert.equal(R.bufferBefore({ buffer_minutes: 15, buffer_before_minutes: 0 }), 0);
  assert.equal(R.bufferBefore({ buffer_minutes: 15, buffer_before_minutes: 30 }), 30);
  assert.equal(R.bufferAfter({ buffer_minutes: 15, buffer_before_minutes: 30 }), 15);
  const start = Date.parse('2026-11-09T14:00:00Z'); const end = start + 30 * 60000;
  const r = R.reservedRange({ buffer_minutes: 10, buffer_before_minutes: 30 }, start, end);
  assert.equal(start - r.start, 30 * 60000); assert.equal(r.end - end, 10 * 60000);
});

// ---------------- D-A2-021: date-specific hours ----------------
test('date hours: one date or a range, replace or add, or closed; every mistake is a plain message', () => {
  assert.deepEqual(R.cleanDateHours({ start_date: '2026-12-24', start_time: '09:00', end_time: '12:00' }), { start_date: '2026-12-24', end_date: '2026-12-24', mode: 'replace', windows: [{ start: 540, end: 720 }], note: '' });
  const closed = R.cleanDateHours({ start_date: '2026-12-25', end_date: '2026-12-26', closed: '1', note: 'Christmas' });
  assert.deepEqual([closed.windows, closed.mode, closed.note], [[], 'replace', 'Christmas']);
  assert.deepEqual(R.cleanDateHours({ start_date: '2026-11-14', windows: '09:00-12:00, 13:00-17:30', mode: 'extra' }).windows, [{ start: 540, end: 720 }, { start: 780, end: 1050 }]);
  throwsMsg(() => R.cleanDateHours({ start_date: '2026-12-24' }), /Enter the hours/);
  throwsMsg(() => R.cleanDateHours({ start_date: '2026-12-24', end_date: '2026-12-20', closed: '1' }), /not be before/);
  throwsMsg(() => R.cleanDateHours({ start_date: '2026-12-24', end_date: '2028-01-01', closed: '1' }), /up to one year/);
  throwsMsg(() => R.cleanDateHours({ start_date: '2026-13-01', closed: '1' }), /valid date/);
  throwsMsg(() => R.cleanDateHours({ start_date: '2026-12-24', start_time: '12:00', end_time: '09:00' }), /end after it starts/);
  throwsMsg(() => R.cleanDateHours({ start_date: '2026-12-24', start_time: '09:03', end_time: '12:00' }), /five-minute/);
  throwsMsg(() => R.cleanDateHours({ start_date: '2026-12-24', windows: '09:00-12:00, 11:00-13:00' }), /cannot overlap/);
  assert.equal(R.cleanDateHours({ start_date: '2026-12-24', closed: '1', mode: 'bogus' }).mode, 'replace', 'a closed day ignores the mode');
  throwsMsg(() => R.cleanDateHours({ start_date: '2026-12-24', windows: '09:00-12:00', mode: 'bogus' }), /replace the weekly hours or add to them/);
});
test('hours of one date: the weekly hours unless a row covers it; the newest replace row wins; extra rows add on top; closed leaves nothing', () => {
  const rows = [
    { id: 1, start_date: '2026-12-24', end_date: '2026-12-24', mode: 'replace', windows: [{ start: 540, end: 720 }] },
    { id: 2, start_date: '2026-12-24', end_date: '2026-12-24', mode: 'replace', windows: [{ start: 600, end: 660 }] },
    { id: 3, start_date: '2026-12-25', end_date: '2026-12-26', mode: 'replace', windows: [] },
    { id: 4, start_date: '2026-11-14', end_date: '2026-11-14', mode: 'extra', windows: [{ start: 600, end: 840 }] },
  ];
  const d = (date) => R.windowsForDate(week, rows, date);
  assert.deepEqual(d('2026-11-09'), [{ start: 540, end: 1020 }], 'Monday with no row: the weekly hours');
  assert.deepEqual(d('2026-12-24'), [{ start: 600, end: 660 }], 'the newest replace row');
  assert.deepEqual(d('2026-12-25'), [], 'closed');
  assert.deepEqual(d('2026-12-26'), [], 'closed, a Saturday that was already closed');
  assert.deepEqual(d('2026-11-14'), [{ start: 600, end: 840 }], 'a Saturday opened for a few hours');
  assert.deepEqual(R.windowsForDate(week, [{ id: 5, start_date: '2026-11-09', end_date: '2026-11-09', mode: 'extra', windows: [{ start: 1080, end: 1200 }] }], '2026-11-09'), [{ start: 540, end: 1020 }, { start: 1080, end: 1200 }]);
  assert.deepEqual(R.windowsForDate(week, [], '2026-11-09'), [{ start: 540, end: 1020 }]);
  assert.deepEqual(R.windowsForDate(week, undefined, '2026-11-09'), [{ start: 540, end: 1020 }]);
  assert.deepEqual(R.mergeWindows([{ start: 600, end: 700 }, { start: 540, end: 620 }, { start: 900, end: 960 }]), [{ start: 540, end: 700 }, { start: 900, end: 960 }]);
});

// ---------------- D-A2-022: schedules, bulk edit ----------------
test('bulk edit of a weekly list: the chosen days take the new hours or close, the rest stay', () => {
  const w = R.bulkEditWeek(week, { days: [1, 2], start: '10:00', end: '14:00' });
  assert.deepEqual(w.filter((x) => x.day <= 2), [{ day: 1, start: 600, end: 840 }, { day: 2, start: 600, end: 840 }]);
  assert.deepEqual(w.find((x) => x.day === 3), { day: 3, start: 540, end: 1020 });
  assert.deepEqual(R.bulkEditWeek(week, { days: '5', closed: '1' }).map((x) => x.day), [1, 2, 3, 4]);
  assert.deepEqual(R.bulkEditWeek([], { days: [6], start: 480, end: 720 }), [{ day: 6, start: 480, end: 720 }], 'a day with no hours can be opened');
  throwsMsg(() => R.bulkEditWeek(week, { days: [], start: '10:00', end: '14:00' }), /at least one day/);
  throwsMsg(() => R.bulkEditWeek(week, { days: [9], start: '10:00', end: '14:00' }), /0 to 6/);
  throwsMsg(() => R.bulkEditWeek(week, { days: [1], start: '14:00', end: '10:00' }), /end after it starts/);
  throwsMsg(() => R.bulkEditWeek(week, { days: [1], start: 'x', end: '10:00' }), /HH:MM/);
  assert.equal(R.cleanScheduleName('  Weekday mornings '), 'Weekday mornings');
  throwsMsg(() => R.cleanScheduleName('  '), /required/);
});

// ---------------- F-057: groups ----------------
test('group: a name, a readable address and the calendars; a bad address, a reserved word or no address is refused', () => {
  const g = R.cleanGroup({ name: ' Book a roof inspection ', slug: 'Inspections', calendar_ids: '4,5,4' });
  assert.deepEqual([g.name, g.slug, g.active, g.calendar_ids], ['Book a roof inspection', 'inspections', true, [4, 5]]);
  assert.equal(R.cleanGroup({ name: 'x', slug: 'abc', active: '0' }).active, false);
  assert.equal(R.cleanGroup({ name: 'x', slug: 'abc' }).calendar_ids, null, 'calendars left out are left alone');
  throwsMsg(() => R.cleanGroup({ name: 'x' }), /booking address/);
  throwsMsg(() => R.cleanGroup({ name: 'x', slug: 'embed' }), /reserved|booking address/);
  throwsMsg(() => R.cleanGroup({ name: 'x', slug: 'a b' }), /booking address|letters/);
  throwsMsg(() => R.cleanGroup({ slug: 'abc' }), /required/);
  const kept = R.cleanGroup({ description: 'new' }, { name: 'Old', slug: 'old-one', description: '', active: 1 });
  assert.deepEqual([kept.name, kept.slug, kept.description, kept.active], ['Old', 'old-one', 'new', true]);
});

// ---------------- D-A2-032: granular permissions ----------------
test('access: owners and admins always have it all; with no rows everyone sees and nobody but them manages; with rows only the listed see', () => {
  assert.deepEqual(R.accessLevel([{ user_id: 9, can_view: 1, can_manage: 0, assigned_only: 0 }], 1, true), { view: true, manage: true, assignedOnly: false });
  assert.deepEqual(R.accessLevel([], 7, false), { view: true, manage: false, assignedOnly: false });
  assert.deepEqual(R.accessLevel(undefined, 7, false), { view: true, manage: false, assignedOnly: false });
  const rows = [{ user_id: 7, can_view: 1, can_manage: 0, assigned_only: 1 }, { user_id: 8, can_view: 1, can_manage: 1, assigned_only: 0 }];
  assert.deepEqual(R.accessLevel(rows, 7, false), { view: true, manage: false, assignedOnly: true });
  assert.deepEqual(R.accessLevel(rows, 8, false), { view: true, manage: true, assignedOnly: false });
  assert.deepEqual(R.accessLevel(rows, 9, false), { view: false, manage: false, assignedOnly: false }, 'not listed: it does not exist for them');
  assert.deepEqual(R.accessLevel([{ user_id: 7, can_view: 0, can_manage: 0, assigned_only: 0 }], 7, false).view, false);
});
test('access rows: manage implies view, own-appointments-only needs view and no manage, a level word works too', () => {
  assert.deepEqual(R.cleanAccess({ can_manage: '1' }), { can_view: 1, can_manage: 1, assigned_only: 0 });
  assert.deepEqual(R.cleanAccess({ can_view: '1', assigned_only: '1' }), { can_view: 1, can_manage: 0, assigned_only: 1 });
  assert.deepEqual(R.cleanAccess({ can_manage: '1', assigned_only: '1' }), { can_view: 1, can_manage: 1, assigned_only: 0 });
  assert.deepEqual(R.cleanAccess({ assigned_only: '1' }), { can_view: 0, can_manage: 0, assigned_only: 0 }, 'no view, no row');
  assert.deepEqual(R.cleanAccess({ level: 'own' }), { can_view: 1, can_manage: 0, assigned_only: 1 });
  assert.deepEqual(R.cleanAccess({ level: 'manage' }), { can_view: 1, can_manage: 1, assigned_only: 0 });
  assert.deepEqual(R.cleanAccess({ level: 'view' }), { can_view: 1, can_manage: 0, assigned_only: 0 });
  assert.deepEqual(R.cleanAccess({}), { can_view: 0, can_manage: 0, assigned_only: 0 });
  throwsMsg(() => R.cleanAccess({ level: 'god' }), /view, own appointments only or manage/);
});
test('assigned-only: an appointment is readable when it is assigned to the person or lists them; anyone else is a miss', () => {
  const own = { view: true, manage: false, assignedOnly: true };
  assert.equal(R.mayReadAppointment(own, 7, { assigned_user_id: 7 }), true);
  assert.equal(R.mayReadAppointment(own, 7, { assigned_user_id: 8 }), false);
  assert.equal(R.mayReadAppointment(own, 7, { assigned_user_id: null }), false);
  assert.equal(R.mayReadAppointment(own, 7, { assigned_user_id: null, attendee_ids: [7] }), true);
  assert.equal(R.mayReadAppointment({ view: true, manage: false, assignedOnly: false }, 7, { assigned_user_id: 8 }), true);
  assert.equal(R.mayReadAppointment({ view: false, manage: false, assignedOnly: false }, 7, { assigned_user_id: 7 }), false);
});

// ---------------- D-A2-103: appointment lists ----------------
test('columns: known ones only, in the order chosen, never none', () => {
  assert.deepEqual(R.cleanColumns(undefined), R.DEFAULT_COLUMNS);
  assert.deepEqual(R.cleanColumns(['price', 'when', 'price']), ['price', 'when']);
  assert.deepEqual(R.cleanColumns('when,contact,address'), ['when', 'contact', 'address']);
  throwsMsg(() => R.cleanColumns(['when', 'secret_notes']), /Choose columns/);
  assert.deepEqual(R.cleanSort('price', 'desc'), { sort_key: 'price', sort_dir: 'desc' });
  assert.deepEqual(R.cleanSort('weird', 'sideways'), { sort_key: 'when', sort_dir: 'asc' });
});
test('list filters: every key is checked and the empty ones are dropped', () => {
  assert.deepEqual(R.cleanListFilters({}), {});
  const f = R.cleanListFilters({ calendar_id: '3', status: 'No-Show', from: '2026-11-01', to: '2026-11-30', assigned_user_id: '5', q: ' roof ', price_min: '100', price_max: '$250.50', source: 'booking' });
  assert.deepEqual(f, { calendar_id: 3, status: 'noshow', from: '2026-11-01', to: '2026-11-30', assigned_user_id: 5, q: 'roof', price_min: 10000, price_max: 25050, source: 'booking' });
  throwsMsg(() => R.cleanListFilters({ status: 'maybe' }), /Choose confirmed/);
  throwsMsg(() => R.cleanListFilters({ from: '2026-11-30', to: '2026-11-01' }), /not be before/);
  throwsMsg(() => R.cleanListFilters({ price_min: '300', price_max: '100' }), /highest price/);
  throwsMsg(() => R.cleanListFilters({ price_min: 'abc' }), /dollar amount/);
  throwsMsg(() => R.cleanListFilters({ source: 'carrier pigeon' }), /manual or booking/);
  throwsMsg(() => R.cleanListFilters({ calendar_id: 'x' }), /whole number/);
});
test('list rows: person, text, price and source narrow the rows; sort by any column either way', () => {
  const rows = [
    { id: 1, start_at: '2026-11-10T14:00:00.000Z', calendar_name: 'Zeta', contact_name: 'Dana', title: 'Roof check', status: 'confirmed', price_cents: 12500, assigned_user_id: 5, source: 'booking', booker_address: '12 Oak St' },
    { id: 2, start_at: '2026-11-09T14:00:00.000Z', calendar_name: 'Alpha', contact_name: 'Lee', title: 'Gutter quote', status: 'showed', price_cents: null, assigned_user_id: null, source: 'manual' },
    { id: 3, start_at: '2026-11-11T14:00:00.000Z', calendar_name: 'Mid', contact_name: 'Sam', title: 'Leak repair', status: 'confirmed', price_cents: 30000, assigned_user_id: 5, source: 'manual' },
  ];
  const ids = (f) => R.applyListFilters(rows, f).map((r) => r.id);
  assert.deepEqual(ids({}), [1, 2, 3]);
  assert.deepEqual(ids({ assigned_user_id: 5 }), [1, 3]);
  assert.deepEqual(ids({ q: 'oak' }), [1], 'searches the address too');
  assert.deepEqual(ids({ q: 'LEE' }), [2]);
  assert.deepEqual(ids({ price_min: 20000 }), [3]);
  assert.deepEqual(ids({ price_max: 20000 }), [1], 'an appointment with no price is in neither bound');
  assert.deepEqual(ids({ source: 'manual' }), [2, 3]);
  assert.deepEqual(R.sortAppointments(rows, 'when', 'asc').map((r) => r.id), [2, 1, 3]);
  assert.deepEqual(R.sortAppointments(rows, 'when', 'desc').map((r) => r.id), [3, 1, 2]);
  assert.deepEqual(R.sortAppointments(rows, 'calendar', 'asc').map((r) => r.id), [2, 3, 1]);
  assert.deepEqual(R.sortAppointments(rows, 'price', 'desc').map((r) => r.id), [3, 1, 2]);
  assert.deepEqual(R.sortAppointments(rows, 'contact', 'asc').map((r) => r.id), [1, 2, 3]);
  assert.deepEqual(R.sortAppointments(rows, 'bogus', 'asc').map((r) => r.id), [2, 1, 3], 'an unknown column sorts by time');
  assert.equal(R.cleanListName(' This week '), 'This week'); throwsMsg(() => R.cleanListName(''), /required/);
});

// ---------------- D-A2-091: my own time zone ----------------
test('my time zone: empty means the calendar\'s own; a real zone is kept; a made-up one is refused; the label and the day follow it', () => {
  assert.equal(R.cleanDisplayTz(''), ''); assert.equal(R.cleanDisplayTz(undefined), '');
  assert.equal(R.cleanDisplayTz('America/Chicago'), 'America/Chicago');
  throwsMsg(() => R.cleanDisplayTz('Mars/Olympus'), /valid time zone/);
  throwsMsg(() => R.cleanDisplayTz('x'.repeat(80)), /valid time zone/);
  const iso = '2026-11-10T03:30:00.000Z';
  assert.match(R.labelInZone(iso, 'America/New_York'), /Mon, Nov 9, 10:30 PM EST/);
  assert.match(R.labelInZone(iso, 'America/Los_Angeles'), /Mon, Nov 9, 7:30 PM PST/);
  assert.equal(R.dayInZone(iso, 'America/New_York'), '2026-11-09');
  assert.equal(R.dayInZone(iso, 'Asia/Tokyo'), '2026-11-10');
});

// ---------------- D-A2-104, D-A2-039, D-A2-038 ----------------
test('price by hand: dollars or cents, reset, and nothing else; a person\'s own price replaces the service price', () => {
  assert.deepEqual(R.cleanCustomPrice({ price: '$1,250.50' }), { reset: false, cents: 125050 });
  assert.deepEqual(R.cleanCustomPrice({ price_cents: '9900' }), { reset: false, cents: 9900 });
  assert.deepEqual(R.cleanCustomPrice({ price: '0' }), { reset: false, cents: 0 }, 'free is a price');
  assert.deepEqual(R.cleanCustomPrice({ reset: '1' }), { reset: true });
  throwsMsg(() => R.cleanCustomPrice({}), /Enter the price/);
  throwsMsg(() => R.cleanCustomPrice({ price: 'cheap' }), /dollar amount/);
  throwsMsg(() => R.cleanCustomPrice({ price: '-5' }), /dollar amount/);
  assert.equal(R.priceWithStaff(10000, null), 10000); assert.equal(R.priceWithStaff(10000, 15000), 15000); assert.equal(R.priceWithStaff(null, 15000), 15000); assert.equal(R.priceWithStaff(10000, 0), 0);
  assert.equal(R.cleanRoleLabel('  Lead   inspector '), 'Lead inspector'); assert.equal(R.cleanRoleLabel(''), ''); throwsMsg(() => R.cleanRoleLabel('x'.repeat(41)), /too long/);
  assert.equal(R.cleanAddress(' 12 Oak St ', true), '12 Oak St'); throwsMsg(() => R.cleanAddress('', true), /required/); assert.equal(R.cleanAddress('', false), '');
  throwsMsg(() => R.cleanAddress('x'.repeat(301), false), /too long/);
  assert.equal(normalizeService({ name: 'Inspection', ask_location: '1' }).ask_location, true);
  assert.equal(normalizeService({ name: 'Inspection' }).ask_location, false);
  assert.equal(normalizeService({ ask_location: ['0', '1'] }, { name: 'a', duration_minutes: 30, buffer_minutes: 0, price_cents: null, active: 1 }).ask_location, true, 'the last value of a ticked box wins');
  assert.equal(normalizeService({ name: 'x' }, { name: 'a', description: '', category: '', duration_minutes: 30, buffer_minutes: 0, price_cents: null, active: 1, ask_location: 1 }).ask_location, true, 'a key left out keeps what the service has');
});

// ---------------- S-355 rental categories ----------------
test('category name: text, never empty', () => {
  assert.equal(P.cleanCategoryName('  Cabins  '), 'Cabins'); throwsMsg(() => P.cleanCategoryName(' '), /required/); throwsMsg(() => P.cleanCategoryName('x'.repeat(81)), /too long/);
});

// ---------------- D-A2-093, D-A2-095 rental price rules, tax and deposit ----------------
const listing = (extra = {}) => ({ nightly_cents: 10000, min_nights: 1, max_nights: 0, max_guests: 6, fees: '[]', addons: '[]', price_rules: '[]', tax_bps: 0, deposit_cents: 0, ...extra });
test('price rules parse from lines or JSON and print back; every kind of mistake is a plain message', () => {
  const text = 'season | Summer | 06-01 | 08-31 | percent | 20\nweekday | Weekend | 5,6 | percent | 15\nduration | Weekly | 7 | -10\nquantity | Large party | 6 | fixed | 25.00';
  const rules = P.cleanPriceRules(text);
  assert.deepEqual(rules, [
    { type: 'season', mode: 'percent', name: 'Summer', value_bps: 2000, from: '06-01', to: '08-31' },
    { type: 'weekday', mode: 'percent', name: 'Weekend', value_bps: 1500, days: [5, 6] },
    { type: 'duration', mode: 'percent', name: 'Weekly', value_bps: -1000, min_nights: 7 },
    { type: 'quantity', mode: 'fixed', name: 'Large party', value_cents: 2500, min_guests: 6 },
  ]);
  assert.deepEqual(P.cleanPriceRules(P.rulesText(rules)), rules, 'what is printed reads back the same');
  assert.deepEqual(P.cleanPriceRules(JSON.stringify(rules)), rules);
  assert.deepEqual(P.cleanPriceRules(''), []);
  throwsMsg(() => P.cleanPriceRules('holiday | x'), /season, weekday/);
  throwsMsg(() => P.cleanPriceRules('season | S | 13-01 | 08-31 | percent | 5'), /real date/);
  throwsMsg(() => P.cleanPriceRules('season | S | 06-01 | 2026-08-31 | percent | 5'), /both ends/);
  throwsMsg(() => P.cleanPriceRules('season | S | 2026-09-01 | 2026-08-31 | percent | 5'), /on or after/);
  throwsMsg(() => P.cleanPriceRules('weekday | W | 9 | percent | 5'), /0 to 6/);
  throwsMsg(() => P.cleanPriceRules('weekday | W | | percent | 5'), /days of the week/);
  throwsMsg(() => P.cleanPriceRules('duration | D | 1 | -5'), /2 to 365/);
  throwsMsg(() => P.cleanPriceRules('quantity | Q | 1 | percent | 5'), /2 to 100/);
  throwsMsg(() => P.cleanPriceRules('weekday | W | 5 | percent | lots'), /percent like/);
  throwsMsg(() => P.cleanPriceRules('weekday | W | 5 | fixed | cheap'), /dollar amount/);
  throwsMsg(() => P.cleanPriceRules('weekday | W | 5 | percent'), /Enter the percent/);
  throwsMsg(() => P.cleanPriceRules('weekday | W | 5 | percent | -99'), /between -95 and 1000/);
  throwsMsg(() => P.cleanPriceRules('[{'), /not valid/);
  throwsMsg(() => P.cleanPriceRules(Array.from({ length: 21 }, () => 'weekday | W | 5 | percent | 5').join('\n')), /up to 20/);
});
test('with no rule, tax or deposit a stay prices exactly as before', () => {
  const l = listing({ fees: JSON.stringify([{ name: 'Cleaning', cents: 6000, per: 'stay' }]) });
  const a = rentalQuote(l, { start: '2026-12-01', end: '2026-12-04', guests: 2 }); const b = P.priceStay(l, { start: '2026-12-01', end: '2026-12-04', guests: 2 });
  assert.deepEqual([b.lines, b.total_cents, b.nights, b.tax_cents, b.deposit_cents, b.subtotal_cents], [a.lines, a.total_cents, a.nights, 0, 0, a.total_cents]);
  assert.equal(b.total_cents, 36000);
});
test('nightly rules stack in the order listed; a fixed rule sets the night, a percent rule scales it; season wraps the new year', () => {
  const rules = P.cleanPriceRules('season | Summer | 06-01 | 08-31 | percent | 20\nweekday | Weekend | 5,6 | percent | 10');
  // 2026-06-05 is a Friday in summer: 100.00 -> 120.00 -> 132.00; 2026-06-08 is a Monday in summer: 120.00; 2026-09-04 is a Friday out of season: 110.00
  assert.equal(P.nightRate(listing(), rules, '2026-06-05'), 13200);
  assert.equal(P.nightRate(listing(), rules, '2026-06-08'), 12000);
  assert.equal(P.nightRate(listing(), rules, '2026-09-04'), 11000);
  assert.equal(P.nightRate(listing(), rules, '2026-09-07'), 10000);
  const fixed = P.cleanPriceRules('weekday | Sunday special | 0 | fixed | 80.00');
  assert.equal(P.nightRate(listing(), fixed, '2026-11-08'), 8000, 'a Sunday');
  assert.equal(P.nightRate(listing(), fixed, '2026-11-09'), 10000);
  const wrap = P.cleanPriceRules('season | Holidays | 12-20 | 01-05 | percent | 50');
  for (const [d, c] of [['2026-12-24', 15000], ['2027-01-03', 15000], ['2026-12-19', 10000], ['2027-01-06', 10000]]) assert.equal(P.nightRate(listing(), wrap, d), c, d);
  const exact = P.cleanPriceRules('season | Fair week | 2026-08-10 | 2026-08-16 | fixed | 250.00');
  assert.equal(P.nightRate(listing(), exact, '2026-08-12'), 25000); assert.equal(P.nightRate(listing(), exact, '2027-08-12'), 10000, 'exact dates apply once');
  throwsMsg(() => P.cleanPriceRules('weekday | Free | 1 | percent | -100'), /between -95 and 1000/);
  assert.equal(P.nightRate(listing(), P.cleanPriceRules('weekday | Deep discount | 1 | percent | -95'), '2026-11-09'), 500);
});
test('a stay: nights priced one by one, then length of stay and party size, fees and add-ons; each part is its own line', () => {
  const l = listing({ price_rules: JSON.stringify(P.cleanPriceRules('weekday | Weekend | 5,6 | percent | 10\nduration | Weekly | 7 | -10\nquantity | Large party | 5 | fixed | 20.00')), fees: JSON.stringify([{ name: 'Cleaning', cents: 6000, per: 'stay' }]) });
  // Mon 2026-11-09 .. Mon 2026-11-16: 7 nights, Fri 13 and Sat 14 at 110.00 -> 5 x 100 + 2 x 110 = 720.00
  const q7 = P.priceStay(l, { start: '2026-11-09', end: '2026-11-16', guests: 5 });
  assert.deepEqual(q7.lines.map((x) => [x.kind, x.label, x.cents]), [['nights', '7 nights', 72000], ['adjust', 'Weekly', -7200], ['adjust', 'Large party', 14000], ['fee', 'Cleaning', 6000]]);
  assert.equal(q7.total_cents, 72000 - 7200 + 14000 + 6000); assert.equal(q7.nightly.length, 7); assert.equal(q7.nightly[4].cents, 11000);
  const q2 = P.priceStay(l, { start: '2026-11-09', end: '2026-11-11', guests: 2 });
  assert.deepEqual(q2.lines.map((x) => x.kind), ['nights', 'fee'], 'two nights and two guests trigger neither rule');
  assert.equal(q2.total_cents, 26000);
  // the longest matching length of stay wins; the others do not stack
  const tiers = listing({ price_rules: JSON.stringify(P.cleanPriceRules('duration | Weekly | 7 | -10\nduration | Monthly | 28 | -25')) });
  assert.equal(P.priceStay(tiers, { start: '2026-11-01', end: '2026-12-01', guests: 1 }).lines[1].cents, -75000, '30 nights at 100.00, 25 percent off');
  assert.equal(P.priceStay(tiers, { start: '2026-11-01', end: '2026-11-09', guests: 1 }).lines[1].cents, -8000, '8 nights: the weekly rate');
  // the minimum and maximum nights, guest limit and add-on checks still apply
  assert.throws(() => P.priceStay(listing({ min_nights: 3 }), { start: '2026-11-09', end: '2026-11-10', guests: 1 }), /at least 3 nights/);
  assert.throws(() => P.priceStay(l, { start: '2026-11-09', end: '2026-11-10', guests: 9 }), /sleeps up to 6/);
  assert.throws(() => P.priceStay(l, { start: '2026-11-09', end: '2026-11-10', guests: 1, addonIds: [4] }), /not offered/);
});
test('tax is the owner\'s own rate on nights, adjustments and taxable fees; the refundable deposit is never taxed and is its own line', () => {
  const l = listing({ tax_bps: 600, deposit_cents: 20000, fees: JSON.stringify([{ name: 'Cleaning', cents: 6000, per: 'stay' }, { name: 'Pet fee', cents: 3000, per: 'stay', taxable: false }]), addons: JSON.stringify([{ id: 1, name: 'Firewood', cents: 1500 }, { id: 2, name: 'Early check-in', cents: 2500, taxable: false }]) });
  const r = P.priceStay(l, { start: '2026-12-01', end: '2026-12-03', guests: 2, addonIds: [1, 2] });
  assert.deepEqual(r.lines.map((x) => [x.kind, x.label, x.cents]), [['nights', '2 nights', 20000], ['fee', 'Cleaning', 6000], ['fee', 'Pet fee', 3000], ['addon', 'Firewood', 1500], ['addon', 'Early check-in', 2500], ['tax', 'Tax (6%)', 1650], ['deposit', 'Refundable security deposit', 20000]]);
  assert.equal(r.subtotal_cents, 33000); assert.equal(r.tax_cents, 1650, '6 percent of 27,500 (nights, cleaning, firewood)'); assert.equal(r.deposit_cents, 20000); assert.equal(r.total_cents, 33000 + 1650 + 20000);
  assert.equal(r.lines.find((x) => x.kind === 'deposit').refundable, true);
  assert.equal(r.lines.some((x) => 'taxable' in x), false, 'internal flags never leave');
  const noTax = P.priceStay(listing({ deposit_cents: 5000 }), { start: '2026-12-01', end: '2026-12-02', guests: 1 });
  assert.deepEqual(noTax.lines.map((x) => x.kind), ['nights', 'deposit']); assert.equal(noTax.total_cents, 15000);
  assert.equal(P.cleanTax('7.25'), 725); assert.equal(P.cleanTax('6%'), 600); assert.equal(P.cleanTax(''), 0); assert.equal(P.bpsText(725), '7.25%'); assert.equal(P.bpsText(600), '6%');
  throwsMsg(() => P.cleanTax('31'), /0% to 30%/); throwsMsg(() => P.cleanTax('-1'), /0% to 30%/); throwsMsg(() => P.cleanTax('six'), /percent like/);
  assert.equal(P.cleanDeposit({ deposit: '200' }), 20000); assert.equal(P.cleanDeposit({ deposit: '' }), 0); assert.equal(P.cleanDeposit({}), undefined); assert.equal(P.cleanDeposit({ deposit_cents: '1500' }), 1500);
  throwsMsg(() => P.cleanDeposit({ deposit: 'lots' }), /dollar amount/);
  // fees and add-ons keep the untaxed flag through the listing form
  const n = normalizeListing({ name: 'Cabin', nightly: '100', fees: 'Cleaning | 60.00 | stay\nPet fee | 30.00 | stay | untaxed', addons: 'Firewood | 15.00\nEarly check-in | 25.00 | untaxed' });
  assert.deepEqual(n.fees.map((f) => f.taxable), [undefined, false]); assert.deepEqual(n.addons.map((a) => a.taxable), [undefined, false]);
});

// ---------------- D-A2-096 blocked dates ----------------
test('blocked dates: both end days are blocked; a stay holds the nights from check-in up to the night before check-out', () => {
  assert.deepEqual(P.cleanBlock({ start_date: '2026-12-24', end_date: '2026-12-26', reason: ' Roof repair ' }), { start_date: '2026-12-24', end_date: '2026-12-26', reason: 'Roof repair' });
  assert.equal(P.cleanBlock({ start_date: '2026-12-24' }).end_date, '2026-12-24', 'one day');
  throwsMsg(() => P.cleanBlock({ start_date: '2026-12-26', end_date: '2026-12-24' }), /not be before/);
  throwsMsg(() => P.cleanBlock({ start_date: '2026-12-24', end_date: '2029-01-01' }), /two years/);
  throwsMsg(() => P.cleanBlock({ end_date: '2026-12-24' }), /valid date/);
  const b = { start_date: '2026-12-24', end_date: '2026-12-26' };
  assert.equal(P.blockHits(b, '2026-12-20', '2026-12-24'), false, 'checking out on the first blocked day is fine');
  assert.equal(P.blockHits(b, '2026-12-20', '2026-12-25'), true, 'the night of the 24th is taken');
  assert.equal(P.blockHits(b, '2026-12-26', '2026-12-28'), true, 'the 26th is blocked');
  assert.equal(P.blockHits(b, '2026-12-27', '2026-12-29'), false);
  assert.equal(P.blockHits(b, '2026-12-25', '2026-12-26'), true);
});

// ---------------- D-A2-040 guest self-cancel ----------------
test('cancellation window: 0 means only the host cancels; otherwise the guest may cancel until that many days before check-in', () => {
  assert.match(P.cancelProblem(0, '2026-12-10', '2026-11-01'), /only be cancelled by the host/);
  assert.equal(P.cancelProblem(7, '2026-12-10', '2026-11-01'), null);
  assert.equal(P.cancelProblem(7, '2026-12-10', '2026-12-03'), null, 'exactly seven days before is still allowed');
  assert.match(P.cancelProblem(7, '2026-12-10', '2026-12-04'), /up to 7 days before check-in/);
  assert.match(P.cancelProblem(1, '2026-12-10', '2026-12-10'), /up to 1 day before check-in/);
});
test('stay link: a keyed HMAC of the booking; a wrong, short, other-booking or upper-case token is refused; the path carries it', () => {
  const secret = P.newStaySecret(); assert.match(secret, /^[a-f0-9]{32}$/); assert.notEqual(secret, P.newStaySecret());
  const t = P.stayToken(secret, 41);
  assert.match(t, /^[a-f0-9]{64}$/);
  assert.equal(P.stayTokenOk(secret, 41, t), true);
  assert.equal(P.stayTokenOk(secret, 42, t), false, 'another booking');
  assert.equal(P.stayTokenOk(P.newStaySecret(), 41, t), false, 'another secret');
  for (const bad of ['', 'abc', t.slice(1), t + 'a', t.toUpperCase(), undefined, null, 12, `${t.slice(0, 63)}g`]) assert.equal(P.stayTokenOk(secret, 41, bad), false, String(bad));
  assert.equal(P.stayTokenOk(null, 41, t), false);
  assert.equal(P.stayPath('f'.repeat(32), 41, secret), `/r/${'f'.repeat(32)}/stay/41?t=${t}`);
});

// ---------------- D-A2-100 rental messages ----------------
test('rental messages: the guest gets email or text, the team an alert; defaults fill the starting set; templates only print their own fields', () => {
  assert.deepEqual(P.defaultNotice('booked', 'guest', 'email').subject, 'Your stay is booked: {{listing}}');
  assert.equal(P.defaultNotice('cancelled', 'guest', 'sms').subject, '');
  assert.match(P.defaultNotice('changed', 'staff', 'inapp').subject, /Stay changed/);
  throwsMsg(() => P.defaultNotice('booked', 'staff', 'email'), /guest gets an email or a text/);
  throwsMsg(() => P.defaultNotice('booked', 'guest', 'inapp'), /guest gets an email or a text/);
  throwsMsg(() => P.defaultNotice('moved', 'guest', 'email'), /Unknown message/);
  const n = P.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'email', subject: ' Hello ', body: 'Hi {{first_name}}', enabled: '1' });
  // Batch R2 D-A2-041: cleanNotice always returns wa_template. Email and SMS keep it blank; only WhatsApp stores a name.
  assert.deepEqual(n, { kind: 'booked', audience: 'guest', channel: 'email', enabled: 1, subject: 'Hello', body: 'Hi {{first_name}}', wa_template: '' });
  assert.equal(P.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'sms', subject: 'ignored', body: 'x' }).subject, '');
  assert.equal(P.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'sms', body: 'x' }).enabled, 0, 'new messages start off');
  assert.equal(P.cleanNotice({ body: 'new' }, { kind: 'booked', audience: 'guest', channel: 'email', subject: 's', enabled: 1 }).enabled, 1, 'a key left out keeps its status');
  throwsMsg(() => P.cleanNotice({ kind: 'nope', audience: 'guest', channel: 'email', body: 'x' }), /booked, changed or cancelled/);
  throwsMsg(() => P.cleanNotice({ kind: 'booked', audience: 'everyone', channel: 'email', body: 'x' }), /guest or your team/);
  throwsMsg(() => P.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'pigeon', body: 'x' }), /email, text message or an alert/);
  throwsMsg(() => P.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'email', subject: '', body: 'x' }), /subject/);
  throwsMsg(() => P.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'email', subject: 's', body: '' }), /Write the message/);
  throwsMsg(() => P.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'email', subject: 's', body: 'x'.repeat(1501) }), /1500/);
  const vars = { name: 'Dana Fixture', first_name: 'Dana', listing: 'Cabin', total: '$450.00', secret: 'never' };
  assert.equal(P.renderNotice('Hi {{first_name}}, {{ listing }} costs {{total}} {{secret}} {{nope}}', vars), 'Hi Dana, Cabin costs $450.00  ');
  assert.equal(P.renderNotice('{{constructor}} {{__proto__}} ${process.env.X}', vars), '  ${process.env.X}', 'only the listed fields print, nothing is evaluated');
  assert.equal(P.NOTICE_JOB, 'crm_rental_notice');
});

// ---------------- the booking engine reads date-specific hours and the separate buffers ----------------
test('engine: a date-specific row opens a Saturday, closes a holiday and shortens a day; with none the weekly hours rule', async () => {
  const { scheduleProblem, localToIso, safeCalendar } = await import('../src/crm/calendar.js');
  const base = { active: 1, availability: JSON.stringify(week), timezone: 'America/New_York', lead_minutes: 0, slot_interval_minutes: 30, duration_minutes: 30, buffer_minutes: 0, max_advance_days: 0, count_open_days: 0, range_start: null, range_end: null };
  const now = Date.parse('2026-11-01T12:00:00Z');
  const at = (d, t) => Date.parse(localToIso(d, t, 'America/New_York'));
  const problem = (cal, d, t) => scheduleProblem(cal, at(d, t), now);
  assert.equal(problem(base, '2026-11-10', '09:00'), null, 'Tuesday, weekly hours');
  assert.match(problem(base, '2026-11-14', '10:00'), /opening hours/, 'Saturday is closed');
  const rows = [
    { id: 1, start_date: '2026-11-14', end_date: '2026-11-14', mode: 'extra', windows: [{ start: 600, end: 840 }] },
    { id: 2, start_date: '2026-11-26', end_date: '2026-11-27', mode: 'replace', windows: [] },
    { id: 3, start_date: '2026-11-24', end_date: '2026-11-24', mode: 'replace', windows: [{ start: 540, end: 720 }] },
  ];
  const cal = { ...base, _dateHours: rows };
  assert.equal(problem(cal, '2026-11-14', '10:00'), null, 'the Saturday opened for a few hours');
  assert.match(problem(cal, '2026-11-14', '14:00'), /opening hours/, 'and closes again at 14:00');
  assert.match(problem(cal, '2026-11-26', '10:00'), /opening hours/, 'Thanksgiving is closed');
  assert.match(problem(cal, '2026-11-27', '10:00'), /opening hours/, 'and the day after');
  assert.equal(problem(cal, '2026-11-24', '11:30'), null, 'a short day still opens');
  assert.match(problem(cal, '2026-11-24', '13:00'), /opening hours/, 'and closes at noon');
  assert.equal(problem(cal, '2026-11-25', '13:00'), null, 'the next day is untouched');
  assert.equal(problem({ ...base, _dateHours: [] }, '2026-11-10', '09:00'), null);
  const sc = safeCalendar({ id: 1, token: 'a'.repeat(32), booking_secret: 'x', name: 'n', description: '', availability: week, questions: '[]', active: 1, buffer_minutes: 15, buffer_before_minutes: 30 });
  assert.deepEqual([sc.buffer_minutes, sc.buffer_before_minutes], [15, 30]);
  assert.equal(safeCalendar({ id: 2, token: 'b'.repeat(32), booking_secret: 'x', name: 'n', description: '', availability: week, questions: '[]', active: 1, buffer_minutes: 15 }).buffer_before_minutes, undefined, 'an older row has no separate buffer');
});
test('public paths: the guest\'s own stay link opens logged out with the right shape only', async () => {
  const { isPublicPath } = await import('../src/security.js');
  const tok = 'a'.repeat(32);
  for (const p of [`/r/${tok}/stay/12`, `/r/${tok}/stay/1`]) assert.equal(isPublicPath(p), true, p);
  for (const p of [`/r/${tok}/stay/`, `/r/${tok}/stay/abc`, `/r/${tok}/stay/1/x`, `/r/${tok}/stay/${'9'.repeat(16)}`, `/r/short/stay/12`, `/r/${tok}x/stay/12`, `/r/${tok}/stays/12`, `/r/${tok}/stay`, `/crm/calendar-setup`]) assert.equal(isPublicPath(p), false, p);
});
