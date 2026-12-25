// test/crm.calendar-w32.test.js: W3.2 (GHL parity: calendar views, availability, services, rentals; migration 360). Needs MariaDB (CI). Fixture data only; no message leaves
// the server (the sending gates are closed, and a test only reads what the gate recorded). Every row has a test here; workspace isolation and roles are tested where a row
// reads or writes.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const cal = await import('../src/crm/calendar.js');
const { addDays } = await import('../src/crm/calendar-rules.js');
const rentals = await import('../src/crm/rentals.js');
const rnotify = await import('../src/crm/rental-notify.js');
const w32 = await import('../src/crm/calendar-w32.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const TZ = 'America/New_York';
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, email, role = 'member') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 })));
const dayAhead = (n) => addDays(cal.localDate(Date.now(), TZ), n);
const at = (day, hhmm) => cal.localToIso(day, hhmm, TZ);
const base = { timezone: TZ, duration_minutes: 60, availability: everyDay, lead_minutes: 0, slot_interval_minutes: 60, buffer_minutes: 0 };
const mkCal = (t, extra = {}) => t.must('calendars', { action: 'create-calendar', name: 'Calendar', ...base, ...extra }).then(async (c) => { await t.must('calendars', { action: 'update-calendar', calendar_id: c.id, ...base, ...extra }); return { ...c, ...(await cal.readCalendar(t.scope, c.id)) }; });
const visitor = () => createBrowser(app);
const J = { accept: 'application/json' };
const hoursOf = (items) => items.map((s) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date(s.start_at))));
const slotsOn = async (c, day) => hoursOf((await cal.availability(await one('SELECT * FROM crm_calendars WHERE id=?', [c.id]), day)).items);
const contactOf = (t, name = 'Dana Fixture') => t.must('contacts', { action: 'create', name, email: `${name.split(' ')[0].toLowerCase()}${Math.random().toString(36).slice(2, 6)}@example.com` });

// ---------------- GHL-069, F-055, F-056, D-A2-091 views, my view, my time zone ----------------
test('calendar view: day, week and month with previous, next and today and a range label; buffers shown; my filters and my time zone are mine alone', async () => {
  const a = await tenant('w32-v@example.com'); const m = await addUser(a, 'w32-v-m@example.com'); const b = await tenant('w32-v-b@example.com');
  const c = await mkCal(a, { buffer_minutes: '15', buffer_before_minutes: '30' });
  const dana = await contactOf(a);
  const day = dayAhead(5);
  const appt = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: dana.id, start_at: at(day, '10:00'), title: 'Roof check' });
  const d = (await a.read('calendars', `&calendar=${c.id}&view=day&from=${day}`)).extra;
  assert.deepEqual([d.mode, d.days, d.from, d.to], ['day', 1, day, day]);
  assert.equal(d.appointments.length, 1);
  assert.deepEqual([d.appointments[0].buffer_before_minutes, d.appointments[0].buffer_after_minutes], [30, 15], 'the time held around the appointment, for shading');
  assert.deepEqual([d.nav.prev, d.nav.next, d.nav.today], [addDays(day, -1), addDays(day, 1), cal.localDate(Date.now(), TZ)]);
  assert.match(d.rangeLabel, /\d{4}$/);
  const w = (await a.read('calendars', `&calendar=${c.id}&view=week&from=${day}`)).extra;
  assert.deepEqual([w.mode, w.days, w.to], ['week', 7, addDays(day, 6)]); assert.equal(w.nav.next, addDays(day, 7)); assert.equal(w.appointments.length, 1);
  const mo = (await a.read('calendars', `&calendar=${c.id}&view=month&from=${day}`)).extra;
  assert.equal(mo.mode, 'month'); assert.equal(mo.from, `${day.slice(0, 7)}-01`); assert.ok(mo.grid.weeks.length >= 4 && mo.grid.weeks.every((x) => x.length === 7)); assert.equal(mo.appointments.length, 1);
  assert.equal((await a.read('calendars', `&calendar=${c.id}&view=week&from=${addDays(day, 30)}`)).extra.appointments.length, 0, 'a week with nothing in it');
  assert.equal((await a.read('calendars', `&calendar=${c.id}&view=nonsense&from=${day}`)).extra.mode, 'week', 'an unknown view falls back');
  // all calendars at once
  const c2 = await mkCal(a, { name: 'Second', calendar_type: 'class', capacity: '4' });
  await a.must('calendars', { action: 'book', calendar_id: c2.id, contact_id: dana.id, start_at: at(day, '14:00') });
  assert.equal((await a.read('calendars', `&calendar=all&view=day&from=${day}`)).extra.appointments.length, 2);
  // manage view: types, people, calendars; saved for me only
  await a.must('calendars', { action: 'save-prefs', mode: 'day', types: ['class'], show_buffers: ['0', '0'] });
  const mine = (await a.read('calendars', `&calendar=all&from=${day}`)).extra;
  assert.deepEqual([mine.mode, mine.view.types, mine.view.show_buffers], ['day', ['class'], false]);
  assert.deepEqual(mine.appointments.map((x) => x.calendar_id), [c2.id], 'only the scheduling type I chose');
  assert.equal((await m.read('calendars', `&calendar=all&from=${day}`)).extra.mode, 'week', 'another person keeps their own view');
  assert.equal((await a.read('calendars', `&calendar=all&from=${day}&view=week&apply=1&types=personal`)).extra.appointments.length, 1, 'a filter in the address applies without saving');
  assert.deepEqual((await a.read('calendars', `&calendar=all&from=${day}`)).extra.view.types, ['class'], 'and does not change what I saved');
  await a.must('calendars', { action: 'save-prefs', types: [], user_ids: [m.userId] });
  assert.equal((await a.read('calendars', `&calendar=all&view=day&from=${day}`)).extra.appointments.length, 0, 'only appointments of the person I chose');
  await a.must('calendars', { action: 'save-prefs', user_ids: [] });
  assert.equal((await a.act('calendars', { action: 'save-prefs', mode: 'year' })).statusCode, 400);
  assert.equal((await a.act('calendars', { action: 'save-prefs', types: ['rocket'] })).statusCode, 400);
  assert.equal((await b.act('calendars', { action: 'save-prefs', calendar_ids: [c.id] })).statusCode, 404, 'another workspace\'s calendar');
  // my time zone: the time and the day follow it
  const tokyo = await a.must('calendars', { action: 'save-prefs', display_tz: 'Asia/Tokyo', types: [] });
  assert.equal(tokyo.display_tz, 'Asia/Tokyo');
  const t = (await a.read('calendars', `&calendar=${c.id}&view=week&from=${day}`)).extra;
  assert.equal(t.displayTz, 'Asia/Tokyo'); assert.match(t.appointments[0].time, /GMT\+9/); assert.equal(t.appointments[0].day, new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date(at(day, '10:00'))));
  assert.equal((await m.read('calendars', `&calendar=${c.id}&view=week&from=${day}`)).extra.displayTz, TZ, 'the calendar\'s own zone for everyone else');
  assert.equal((await a.act('calendars', { action: 'save-prefs', display_tz: 'Mars/Olympus' })).statusCode, 400);
  await a.must('calendars', { action: 'save-prefs', display_tz: '' });
  assert.equal((await a.read('calendars', `&calendar=${c.id}&view=week&from=${day}`)).extra.displayTz, TZ);
  assert.ok(appt.id);
});

// ---------------- D-A2-088 separate buffers ----------------
test('buffers: a time before and a time after an appointment are held separately; a blank before follows the buffer after', async () => {
  const a = await tenant('w32-buf@example.com'); const dana = await contactOf(a); const day = dayAhead(4);
  const none = await mkCal(a, { name: 'No buffer' });
  const pre = await mkCal(a, { name: 'Pre only', buffer_minutes: '0', buffer_before_minutes: '60' });
  const same = await mkCal(a, { name: 'Same', buffer_minutes: '30' });
  assert.equal(pre.buffer_before_minutes, 60); assert.equal(same.buffer_before_minutes, null);
  for (const c of [none, pre, same]) await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: dana.id, start_at: at(day, '10:00') });
  assert.deepEqual(await slotsOn(none, day), [9, 11, 12, 13, 14, 15, 16]);
  assert.deepEqual(await slotsOn(pre, day), [12, 13, 14, 15, 16], 'an hour held before 10:00 (9:00, 10:00 and 11:00 are out)');
  assert.deepEqual(await slotsOn(same, day), [12, 13, 14, 15, 16], 'half an hour each side: the same list');
  const rp = await one('SELECT start_ms, end_ms, reserved_start_ms, reserved_end_ms FROM crm_appointments WHERE calendar_id=?', [pre.id]);
  assert.equal(Number(rp.start_ms) - Number(rp.reserved_start_ms), 3600000, 'the pre-buffer is held before'); assert.equal(Number(rp.reserved_end_ms) - Number(rp.end_ms), 0, 'and nothing after');
  const rs = await one('SELECT start_ms, end_ms, reserved_start_ms, reserved_end_ms FROM crm_appointments WHERE calendar_id=?', [same.id]);
  assert.equal(Number(rs.start_ms) - Number(rs.reserved_start_ms), 1800000); assert.equal(Number(rs.reserved_end_ms) - Number(rs.end_ms), 1800000);
  // the booking itself refuses the held time
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: pre.id, contact_id: dana.id, start_at: at(day, '11:00') })).statusCode, 409);
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: pre.id, contact_id: dana.id, start_at: at(day, '12:00') })).statusCode, 200);
  // a cleared "before" goes back to following the "after"
  await a.must('calendars', { action: 'update-calendar', calendar_id: pre.id, buffer_before_minutes: '' });
  assert.equal((await cal.readCalendar(a.scope, pre.id)).buffer_before_minutes, null);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: pre.id, buffer_before_minutes: '7' })).statusCode, 400);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: pre.id, buffer_before_minutes: '999' })).statusCode, 400);
  const copy = await a.must('calendars', { action: 'duplicate-calendar', calendar_id: same.id });
  assert.equal((await cal.readCalendar(a.scope, copy.id)).buffer_minutes, 30);
});

// ---------------- D-A2-021 date-specific hours ----------------
test('date-specific hours: a closed day, extra hours on a Saturday, a short day; seen on the booking page; owners and delegated managers only; never another workspace', async () => {
  const a = await tenant('w32-dh@example.com'); const m = await addUser(a, 'w32-dh-m@example.com'); const b = await tenant('w32-dh-b@example.com');
  const c = await mkCal(a, { name: 'Hours' }); const other = await mkCal(a, { name: 'Other' });
  const d1 = dayAhead(8); const d2 = dayAhead(9); const d3 = dayAhead(10);
  assert.deepEqual(await slotsOn(c, d1), [9, 10, 11, 12, 13, 14, 15, 16]);
  const dana = await contactOf(a);
  await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: dana.id, start_at: at(d1, '10:00') });
  const closed = await a.must('calendar-tools', { action: 'save-date-hours', calendar_id: c.id, start_date: d1, closed: '1', note: 'Holiday' });
  assert.equal(closed.booked_in_range, 1, 'the appointment already booked that day stays, and the owner is told');
  assert.deepEqual(await slotsOn(c, d1), [], 'closed');
  const v = visitor();
  assert.equal((await v.get(`${c.path}?date=${d1}`, J)).json().slots.items.length, 0, 'closed on the public page too');
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: c.id, contact_id: dana.id, start_at: at(d1, '13:00') })).statusCode, 409, 'and booking is refused');
  assert.deepEqual(await slotsOn(other, d1), [9, 10, 11, 12, 13, 14, 15, 16], 'another calendar is untouched');
  const extra = await a.must('calendar-tools', { action: 'save-date-hours', calendar_id: c.id, start_date: d2, windows: '18:00-20:00', mode: 'extra' });
  assert.deepEqual(await slotsOn(c, d2), [9, 10, 11, 12, 13, 14, 15, 16, 18, 19], 'added on top of the weekly hours');
  const shortDay = await a.must('calendar-tools', { action: 'save-date-hours', calendar_id: c.id, start_date: d3, end_date: addDays(d3, 1), start_time: '10:00', end_time: '12:00' });
  assert.deepEqual(await slotsOn(c, d3), [10, 11]); assert.deepEqual(await slotsOn(c, addDays(d3, 1)), [10, 11], 'a range of two days');
  const list = (await a.read('calendar-tools', `&tab=hours&calendar=${c.id}`)).extra;
  assert.equal(list.dateHours.length, 3); assert.equal(list.dateHours.find((h) => h.id === closed.id).closed, true);
  await a.must('calendar-tools', { action: 'save-date-hours', date_hours_id: shortDay.id, start_date: d3, start_time: '13:00', end_time: '15:00' });
  assert.deepEqual(await slotsOn(c, d3), [13, 14], 'edited in place');
  assert.deepEqual(await slotsOn(c, addDays(d3, 1)), [9, 10, 11, 12, 13, 14, 15, 16], 'the second day of the old range went back to the weekly hours');
  await a.must('calendar-tools', { action: 'delete-date-hours', date_hours_id: closed.id });
  assert.deepEqual(await slotsOn(c, d1), [9, 11, 12, 13, 14, 15, 16], 'removed: the weekly hours again (10:00 is taken)');
  // mistakes
  for (const bad of [{ start_date: d1 }, { start_date: 'nope', closed: '1' }, { start_date: d1, end_date: addDays(d1, -2), closed: '1' }, { start_date: d1, start_time: '12:00', end_time: '09:00' }, { start_date: d1, windows: '09:00-12:00, 11:00-13:00' }, { start_date: d1, windows: '09:00-12:00', mode: 'bogus' }]) {
    assert.equal((await a.act('calendar-tools', { action: 'save-date-hours', calendar_id: c.id, ...bad })).statusCode, 400, JSON.stringify(bad));
  }
  // roles and isolation
  assert.equal((await m.act('calendar-tools', { action: 'save-date-hours', calendar_id: c.id, start_date: d1, closed: '1' })).statusCode, 403, 'a member without manage rights');
  assert.equal((await b.act('calendar-tools', { action: 'save-date-hours', calendar_id: c.id, start_date: d1, closed: '1' })).statusCode, 404, 'another workspace');
  assert.equal((await b.act('calendar-tools', { action: 'delete-date-hours', date_hours_id: extra.id })).statusCode, 404);
  assert.equal((await b.read('calendar-tools', `&tab=hours&calendar=${c.id}`)).extra.dateHours.length, 0);
  await a.must('calendars', { action: 'set-access', calendar_id: c.id, user_id: m.userId, level: 'manage' });
  assert.equal((await m.act('calendar-tools', { action: 'save-date-hours', calendar_id: c.id, start_date: d2, end_date: d2, closed: '1' })).statusCode, 200, 'given manage rights on this calendar');
  assert.equal((await m.act('calendar-tools', { action: 'save-date-hours', calendar_id: other.id, start_date: d2, closed: '1' })).statusCode, 403, 'but not on the other calendar');
  const pageM = (await m.read('calendar-tools', '&tab=hours')).extra;
  assert.deepEqual(pageM.hoursCalendars.map((x) => x.id), [c.id], 'only the calendar they manage');
});

// ---------------- D-A2-022 availability schedules and bulk edit ----------------
test('schedules: one set of weekly hours attached to many calendars and team members; one edit changes them all; bulk edit across schedules; a hand edit detaches', async () => {
  const a = await tenant('w32-sch@example.com'); const m = await addUser(a, 'w32-sch-m@example.com'); const b = await tenant('w32-sch-b@example.com');
  const c1 = await mkCal(a, { name: 'One' }); const c2 = await mkCal(a, { name: 'Two' });
  const team = await mkCal(a, { name: 'Team', calendar_type: 'round_robin' });
  await a.must('calendars', { action: 'add-member', calendar_id: team.id, user_id: m.userId });
  const mornings = JSON.stringify([1, 2, 3, 4, 5].map((day) => ({ day, start: 540, end: 720 })));
  const s = await a.must('calendar-tools', { action: 'save-schedule', name: 'Mornings', availability: mornings, user_id: m.userId });
  assert.equal(s.calendars, 0);
  assert.equal((await a.act('calendar-tools', { action: 'save-schedule', name: 'Mornings', availability: mornings })).statusCode, 409, 'names are unique');
  assert.equal((await a.act('calendar-tools', { action: 'save-schedule', name: 'No hours' })).statusCode, 400, 'a new schedule needs hours');
  assert.equal((await a.act('calendar-tools', { action: 'save-schedule', name: 'Bad', availability: JSON.stringify([{ day: 1, start: 600, end: 540 }]) })).statusCode, 400);
  assert.deepEqual((await a.must('calendar-tools', { action: 'attach-schedule', schedule_id: s.id, calendar_ids: [c1.id, c2.id] })).calendars, 2);
  for (const c of [c1, c2]) assert.deepEqual((await cal.readCalendar(a.scope, c.id)).availability, JSON.parse(mornings));
  assert.equal((await a.must('calendar-tools', { action: 'attach-schedule', schedule_id: s.id, calendar_id: team.id, member_user_ids: [m.userId] })).members, 1);
  assert.deepEqual((await cal.listMembers(a.scope, team.id))[0].availability, JSON.parse(mornings), 'a team member follows it too');
  // change it once: everything attached follows
  const edited = await a.must('calendar-tools', { action: 'save-schedule', schedule_id: s.id, day_1_start: '08:00', day_1_end: '12:00', day_2_start: '08:00', day_2_end: '12:00' });
  assert.deepEqual([edited.calendars, edited.members], [2, 1]);
  assert.deepEqual((await cal.readCalendar(a.scope, c1.id)).availability, [{ day: 1, start: 480, end: 720 }, { day: 2, start: 480, end: 720 }]);
  assert.deepEqual((await cal.listMembers(a.scope, team.id))[0].availability, [{ day: 1, start: 480, end: 720 }, { day: 2, start: 480, end: 720 }]);
  assert.deepEqual(await slotsOn(c1, (() => { let d = dayAhead(3); while (new Date(`${d}T12:00:00Z`).getUTCDay() !== 1) d = addDays(d, 1); return d; })()), [8, 9, 10, 11], 'the booking page uses the new hours');
  // bulk edit: the same days and hours on several schedules at once
  const s2 = await a.must('calendar-tools', { action: 'save-schedule', name: 'Afternoons', availability: JSON.stringify([{ day: 1, start: 780, end: 1020 }, { day: 3, start: 780, end: 1020 }]) });
  await a.must('calendar-tools', { action: 'attach-schedule', schedule_id: s2.id, calendar_ids: [team.id] });
  const bulk = await a.must('calendar-tools', { action: 'bulk-edit-schedules', schedule_ids: [s.id, s2.id], days: [1, 3], start: '10:00', end: '11:00' });
  assert.deepEqual([bulk.schedules, bulk.calendars], [2, 3]);
  const schedules = (await a.read('calendar-tools', '&tab=schedules')).extra.schedules;
  assert.deepEqual(schedules.find((x) => x.id === s.id).availability.filter((w) => w.day === 1 || w.day === 3), [{ day: 1, start: 600, end: 660 }, { day: 3, start: 600, end: 660 }]);
  assert.deepEqual(schedules.find((x) => x.id === s.id).availability.find((w) => w.day === 2), { day: 2, start: 480, end: 720 }, 'other days stay');
  const closedDay = await a.must('calendar-tools', { action: 'bulk-edit-schedules', user_ids: [m.userId], days: [2], closed: '1' });
  assert.equal(closedDay.schedules, 1, 'found through the person it belongs to');
  assert.equal((await a.act('calendar-tools', { action: 'bulk-edit-schedules', schedule_ids: [s.id], days: [], start: '10:00', end: '11:00' })).statusCode, 400);
  assert.equal((await a.act('calendar-tools', { action: 'bulk-edit-schedules', schedule_ids: [s.id], days: [1], start: '12:00', end: '11:00' })).statusCode, 400);
  assert.equal((await a.act('calendar-tools', { action: 'bulk-edit-schedules', schedule_ids: [987654], days: [1], start: '10:00', end: '11:00' })).statusCode, 404);
  // a hand edit detaches the calendar; a later schedule change leaves it alone
  await a.must('calendars', { action: 'update-calendar', calendar_id: c2.id, availability: everyDay });
  assert.equal((await one('SELECT schedule_id FROM crm_calendars WHERE id=?', [c2.id])).schedule_id, null);
  await a.must('calendar-tools', { action: 'save-schedule', schedule_id: s.id, day_5_start: '09:00', day_5_end: '10:00' });
  assert.equal((await cal.readCalendar(a.scope, c2.id)).availability.length, 7);
  // detach keeps the hours; delete keeps the hours
  await a.must('calendar-tools', { action: 'detach-schedule', calendar_id: c1.id });
  assert.equal((await one('SELECT schedule_id FROM crm_calendars WHERE id=?', [c1.id])).schedule_id, null);
  const keep = JSON.stringify((await cal.readCalendar(a.scope, team.id)).availability);
  await a.must('calendar-tools', { action: 'delete-schedule', schedule_id: s2.id });
  assert.equal(JSON.stringify((await cal.readCalendar(a.scope, team.id)).availability), keep);
  // roles and isolation
  assert.equal((await m.act('calendar-tools', { action: 'save-schedule', name: 'Sneaky', availability: mornings })).statusCode, 403);
  assert.equal((await m.act('calendar-tools', { action: 'bulk-edit-schedules', schedule_ids: [s.id], days: [1], closed: '1' })).statusCode, 403);
  assert.equal((await b.act('calendar-tools', { action: 'attach-schedule', schedule_id: s.id, calendar_ids: [c1.id] })).statusCode, 404, 'another workspace cannot use my schedule');
  const bs = await b.must('calendar-tools', { action: 'save-schedule', name: 'Theirs', availability: mornings });
  assert.equal((await b.act('calendar-tools', { action: 'attach-schedule', schedule_id: bs.id, calendar_ids: [c1.id] })).statusCode, 404, 'nor attach to my calendar');
  assert.equal((await b.act('calendar-tools', { action: 'save-schedule', schedule_id: s.id, name: 'Hijack' })).statusCode, 404);
  assert.equal((await b.read('calendar-tools', '&tab=schedules')).extra.schedules.length, 1);
  assert.equal((await a.act('calendar-tools', { action: 'save-schedule', name: 'Foreign person', availability: mornings, user_id: b.userId })).statusCode, 400);
});

// ---------------- F-057 calendar groups ----------------
test('groups: several calendars on one booking page with the person shown; activate or deactivate them all; addresses never collide; never another workspace', async () => {
  const a = await tenant('w32-grp@example.com'); const m = await addUser(a, 'w32-grp-m@example.com'); const b = await tenant('w32-grp-b@example.com');
  const c1 = await mkCal(a, { name: 'Dana inspections', slug: 'dana-inspections' }); const c2 = await mkCal(a, { name: 'Lee inspections' });
  await q('UPDATE crm_calendars SET owner_user_id=? WHERE id=?', [m.userId, c2.id]);
  const key = (await one('SELECT public_key FROM crm_booking_keys WHERE workspace_id=?', [a.workspaceId])).public_key;
  const g = await a.must('calendar-tools', { action: 'save-group', name: 'Book a roof inspection', slug: 'inspections', description: '**Free** visits.', calendar_ids: [c1.id, c2.id] });
  const v = visitor();
  const page = await v.get(`/book/${key}/inspections`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Book a roof inspection/); assert.match(page.body, /Dana inspections/); assert.match(page.body, /Lee inspections/); assert.match(page.body, /<strong>Free<\/strong>/);
  assert.match(page.body, /href="\/book\/[a-f0-9]{16}\/dana-inspections"/); assert.match(page.body, new RegExp(`href="/b/${c2.token}"`), 'a calendar with no readable address links to its token page');
  assert.match(page.body, /w32-grp-m/, 'the person is named');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'self'/);
  const json = (await v.get(`/book/${key}/inspections`, J)).json();
  assert.deepEqual(json.calendars.map((x) => x.name), ['Dana inspections', 'Lee inspections']);
  const tools = (await a.read('calendar-tools', '&tab=groups')).extra.groups;
  assert.deepEqual([tools[0].name, tools[0].calendars.length, tools[0].path], ['Book a roof inspection', 2, `/book/${key}/inspections`]);
  // deactivate all: the page goes and the calendars pause; activate all: they come back
  const off = await a.must('calendar-tools', { action: 'set-group-active', group_id: g.id, active: '0' });
  assert.deepEqual([off.active, off.calendars], [false, 2]);
  assert.equal((await v.get(`/book/${key}/inspections`)).statusCode, 404);
  assert.equal((await cal.readCalendar(a.scope, c1.id)).active, false);
  assert.equal((await visitor().get(c1.path)).statusCode, 404, 'the calendar itself is paused too');
  await a.must('calendar-tools', { action: 'set-group-active', group_id: g.id, active: '1' });
  assert.equal((await v.get(`/book/${key}/inspections`)).statusCode, 200); assert.equal((await cal.readCalendar(a.scope, c2.id)).active, true);
  // addresses: a calendar's own address wins and a group cannot take it; a calendar cannot take a group's
  assert.equal((await a.act('calendar-tools', { action: 'save-group', name: 'Clash', slug: 'dana-inspections' })).statusCode, 409);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c2.id, slug: 'inspections' })).statusCode, 409);
  assert.equal((await a.act('calendar-tools', { action: 'save-group', name: 'Twice', slug: 'inspections' })).statusCode, 409);
  for (const bad of [{ name: 'x' }, { name: 'x', slug: 'embed' }, { name: 'x', slug: 'a b' }, { slug: 'okay-slug' }]) assert.equal((await a.act('calendar-tools', { action: 'save-group', ...bad })).statusCode, 400, JSON.stringify(bad));
  // roles and isolation
  assert.equal((await m.act('calendar-tools', { action: 'save-group', name: 'Sneaky', slug: 'sneaky' })).statusCode, 403);
  assert.equal((await m.act('calendar-tools', { action: 'set-group-active', group_id: g.id, active: '0' })).statusCode, 403);
  assert.equal((await b.act('calendar-tools', { action: 'save-group', name: 'Mine', slug: 'mine-too', calendar_ids: [c1.id] })).statusCode, 404, 'another workspace\'s calendar cannot be listed');
  assert.equal((await b.act('calendar-tools', { action: 'set-group-active', group_id: g.id, active: '0' })).statusCode, 404);
  assert.equal((await b.act('calendar-tools', { action: 'delete-group', group_id: g.id })).statusCode, 404);
  assert.equal((await b.act('calendar-tools', { action: 'save-group', group_id: g.id, name: 'Hijack', slug: 'hijack' })).statusCode, 404);
  assert.equal((await v.get(`/book/${'f'.repeat(16)}/inspections`)).statusCode, 404, 'another key does not find it');
  const bg = await b.must('calendar-tools', { action: 'save-group', name: 'Same word', slug: 'inspections' });
  assert.ok(bg.id, 'two workspaces can use the same word');
  assert.equal((await a.read('calendar-tools', '&tab=groups')).extra.groups.length, 1);
  await a.must('calendar-tools', { action: 'delete-group', group_id: g.id });
  assert.equal((await v.get(`/book/${key}/inspections`)).statusCode, 404);
  assert.equal((await cal.readCalendar(a.scope, c1.id)).active, true, 'the calendars stay');
});

// ---------------- D-A2-032 granular calendar permissions ----------------
test('access: with people listed only they see the calendar; view, own appointments only, or manage; owners and admins always; everyone again when cleared; never another workspace', async () => {
  const a = await tenant('w32-acc@example.com'); const m1 = await addUser(a, 'w32-acc-1@example.com'); const m2 = await addUser(a, 'w32-acc-2@example.com'); const b = await tenant('w32-acc-b@example.com');
  const c1 = await mkCal(a, { name: 'Restricted' }); const c2 = await mkCal(a, { name: 'Open' });
  const day = dayAhead(6); const dana = await contactOf(a);
  const own = await a.must('calendars', { action: 'book', calendar_id: c1.id, contact_id: dana.id, start_at: at(day, '10:00'), assigned_user_id: m1.userId });
  const theirs = await a.must('calendars', { action: 'book', calendar_id: c1.id, contact_id: dana.id, start_at: at(day, '11:00'), assigned_user_id: a.userId });
  const names = async (t) => (await t.read('calendars')).extra.calendars.map((c) => c.name);
  assert.deepEqual((await names(m1)).sort(), ['Open', 'Restricted'], 'no one listed: everyone sees it');
  await a.must('calendars', { action: 'set-access', calendar_id: c1.id, user_id: m1.userId, level: 'view' });
  assert.deepEqual((await names(m1)).sort(), ['Open', 'Restricted']); assert.deepEqual(await names(m2), ['Open'], 'someone not listed no longer sees it');
  assert.deepEqual((await names(a)).sort(), ['Open', 'Restricted'], 'the owner always does');
  const ids = async (t, extra = '') => (await t.read('calendars', `&tab=list&from=${day}&to=${day}${extra}`)).extra.appointments.map((x) => x.id).sort();
  assert.deepEqual(await ids(m1), [own.id, theirs.id].sort(), 'view: every appointment');
  assert.deepEqual(await ids(m2), [], 'not listed: none');
  assert.equal((await m1.act('calendars', { action: 'set-price', appointment_id: theirs.id, price: '5' })).statusCode, 403, 'view-only on a listed calendar: not on another person appointment');
  assert.equal((await m1.act('calendars', { action: 'set-price', appointment_id: own.id, price: '5' })).statusCode, 200, 'view-only: their own appointment is fine');
  assert.equal((await m2.act('calendars', { action: 'set-price', appointment_id: own.id, price: '5' })).statusCode, 404, 'not listed: the appointment does not exist for them');
  assert.equal((await m2.act('calendars', { action: 'set-status', appointment_id: own.id, status: 'showed' })).statusCode, 404, 'the appointment does not exist for them');
  assert.equal((await m2.act('calendars', { action: 'book', calendar_id: c1.id, contact_id: dana.id, start_at: at(day, '13:00') })).statusCode, 404);
  assert.equal((await m2.act('calendars', { action: 'add-note', appointment_id: own.id, body: 'x' })).statusCode, 404);
  // own appointments only
  await a.must('calendars', { action: 'set-access', calendar_id: c1.id, user_id: m1.userId, level: 'own' });
  assert.deepEqual(await ids(m1), [own.id], 'only the one assigned to them');
  assert.equal((await m1.act('calendars', { action: 'set-status', appointment_id: theirs.id, status: 'showed' })).statusCode, 404);
  assert.equal((await m1.act('calendars', { action: 'set-status', appointment_id: own.id, status: 'showed' })).statusCode, 200);
  assert.equal((await m1.act('calendars', { action: 'set-price', appointment_id: theirs.id, price: '5' })).statusCode, 404);
  assert.equal((await m1.read('calendars', `&calendar=${c1.id}&view=week&from=${day}`)).extra.appointments.length, 1, 'the calendar view too');
  // manage
  assert.equal((await m1.act('calendars', { action: 'update-calendar', calendar_id: c1.id, name: 'Renamed' })).statusCode, 403, 'view and own-only rights do not change a calendar');
  await a.must('calendars', { action: 'set-access', calendar_id: c1.id, user_id: m1.userId, level: 'manage' });
  assert.equal((await m1.act('calendars', { action: 'update-calendar', calendar_id: c1.id, name: 'Renamed' })).statusCode, 200);
  assert.equal((await m1.act('calendars', { action: 'add-block', calendar_id: c1.id, start_at: at(dayAhead(20), '09:00'), end_at: at(dayAhead(20), '10:00'), reason: 'Training' })).statusCode, 200);
  assert.equal((await m1.act('calendars', { action: 'update-calendar', calendar_id: c2.id, name: 'Not mine' })).statusCode, 403, 'only the calendar they manage');
  for (const forbidden of [{ action: 'duplicate-calendar', calendar_id: c1.id }, { action: 'delete-calendar', calendar_id: c1.id, confirm: '1' }, { action: 'set-access', calendar_id: c1.id, user_id: m2.userId, level: 'view' }, { action: 'create-calendar', name: 'New' }]) {
    assert.equal((await m1.act('calendars', forbidden)).statusCode, 403, forbidden.action);
  }
  assert.deepEqual(await ids(m1), [own.id, theirs.id].sort(), 'manage sees every appointment');
  const page = (await a.read('calendars', `&tab=settings&calendar=${c1.id}`)).extra;
  assert.deepEqual(page.access.map((x) => [x.email, x.can_manage]), [['w32-acc-1@example.com', true]]);
  // a person can be removed by setting no rights; clearing puts the calendar back to everyone
  assert.equal((await a.act('calendars', { action: 'set-access', calendar_id: c1.id, user_id: m1.userId })).statusCode, 200);
  assert.deepEqual((await names(m1)).sort(), ['Open', 'Renamed'].sort(), 'no row left for them, and others remain: with no rows at all the calendar is open again');
  await a.must('calendars', { action: 'set-access', calendar_id: c1.id, user_id: m1.userId, level: 'own' });
  await a.must('calendars', { action: 'clear-access', calendar_id: c1.id });
  assert.deepEqual((await names(m2)).sort(), ['Open', 'Renamed'].sort());
  // isolation and roles
  assert.equal((await b.act('calendars', { action: 'set-access', calendar_id: c1.id, user_id: b.userId, level: 'view' })).statusCode, 404);
  assert.equal((await a.act('calendars', { action: 'set-access', calendar_id: c1.id, user_id: b.userId, level: 'view' })).statusCode, 400, 'a person of another workspace');
  assert.equal((await a.act('calendars', { action: 'set-access', calendar_id: c1.id, user_id: m1.userId, level: 'god' })).statusCode, 400);
  assert.equal((await m1.act('calendars', { action: 'set-access', calendar_id: c1.id, user_id: m1.userId, level: 'manage' })).statusCode, 403, 'nobody can give themselves rights');
  assert.equal((await m1.act('calendars', { action: 'clear-access', calendar_id: c1.id })).statusCode, 403);
  assert.equal((await b.act('calendars', { action: 'clear-access', calendar_id: c1.id })).statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_calendar_access WHERE workspace_id=?', [b.workspaceId])).n), 0);
});

// ---------------- D-A2-104 price on one appointment, D-A2-103 appointment lists ----------------
test('price of one appointment: set by hand, back to the listed price; on booking; never another workspace', async () => {
  const a = await tenant('w32-price@example.com'); const m = await addUser(a, 'w32-price-m@example.com'); const b = await tenant('w32-price-b@example.com');
  const c = await mkCal(a, { calendar_type: 'service', name: 'Services' });
  const sv = await a.must('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Roof inspection', duration_minutes: '60', price: '125' });
  const v = visitor(); const day = dayAhead(3);
  const r = await v.post(c.path, { name: 'Pat Fixture', email: 'pat-price@rankhub-fixtures.com', start_at: at(day, '10:00'), request_key: randomUUID(), service_id: sv.id }, J);
  assert.equal(r.statusCode, 200, r.body);
  const id = r.json().id;
  assert.equal((await one('SELECT price_cents FROM crm_appointments WHERE id=?', [id])).price_cents, 12500);
  const set = await a.must('calendars', { action: 'set-price', appointment_id: id, price: '99.50' });
  assert.deepEqual([set.price_cents, set.price_custom, set.list_price_cents], [9950, true, 12500]);
  const again = await a.must('calendars', { action: 'set-price', appointment_id: id, price: '80' });
  assert.deepEqual([again.price_cents, again.list_price_cents], [8000, 12500], 'the listed price is remembered once');
  const row = (await a.read('calendars', `&tab=list&from=${day}&to=${day}`)).extra.appointments.find((x) => x.id === id);
  assert.deepEqual([row.price_cents, row.price_custom], [8000, true]);
  const back = await a.must('calendars', { action: 'set-price', appointment_id: id, reset: '1' });
  assert.deepEqual([back.price_cents, back.price_custom, back.list_price_cents], [12500, false, null]);
  assert.equal((await a.must('calendars', { action: 'set-price', appointment_id: id, reset: '1' })).price_cents, 12500, 'resetting twice is harmless');
  assert.equal((await a.act('calendars', { action: 'set-price', appointment_id: id, price: 'cheap' })).statusCode, 400);
  assert.equal((await a.act('calendars', { action: 'set-price', appointment_id: id })).statusCode, 400);
  assert.equal((await a.act('calendars', { action: 'set-price', appointment_id: id, price: '-4' })).statusCode, 400);
  assert.equal((await m.act('calendars', { action: 'set-price', appointment_id: id, price: '70' })).statusCode, 200, 'anyone who may update an appointment');
  assert.equal((await b.act('calendars', { action: 'set-price', appointment_id: id, price: '1' })).statusCode, 404);
  assert.equal((await one('SELECT price_cents FROM crm_appointments WHERE id=?', [id])).price_cents, 7000);
  // a price on a booking made by staff, and on a calendar with no listed price
  const p = await mkCal(a, { name: 'Plain' }); const dana = await contactOf(a);
  const withPrice = await a.must('calendars', { action: 'book', calendar_id: p.id, contact_id: dana.id, start_at: at(day, '11:00'), price: '60' });
  assert.deepEqual([withPrice.price_cents], [6000]);
  assert.deepEqual([(await one('SELECT price_custom, list_price_cents FROM crm_appointments WHERE id=?', [withPrice.id])).price_custom, (await one('SELECT list_price_cents FROM crm_appointments WHERE id=?', [withPrice.id])).list_price_cents], [1, null]);
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: p.id, contact_id: dana.id, start_at: at(day, '12:00'), price: 'x' })).statusCode, 400);
});
test('appointment list: choose columns, filter on person, text, price and source, sort, save lists; my columns are mine; shared lists are shared; never another workspace', async () => {
  const a = await tenant('w32-list@example.com'); const m = await addUser(a, 'w32-list-m@example.com'); const b = await tenant('w32-list-b@example.com');
  const c = await mkCal(a, { name: 'Visits' }); const day = dayAhead(4);
  const dana = await contactOf(a, 'Dana Fixture'); const lee = await contactOf(a, 'Lee Fixture');
  const x1 = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: dana.id, start_at: at(day, '10:00'), title: 'Roof check', price: '125', assigned_user_id: m.userId });
  const x2 = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: lee.id, start_at: at(day, '11:00'), title: 'Gutter quote', price: '300' });
  const x3 = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: lee.id, start_at: at(day, '12:00'), title: 'Leak repair' });
  const list = async (t, extra = '') => (await t.read('calendars', `&tab=list&from=${day}&to=${day}${extra}`)).extra;
  assert.deepEqual((await list(a)).appointments.map((x) => x.id), [x1.id, x2.id, x3.id]);
  assert.deepEqual((await list(a)).columns, ['when', 'calendar', 'contact', 'title', 'status'], 'the default columns');
  assert.deepEqual((await list(a, '&columns=when&columns=price&columns=assignee')).columns, ['when', 'price', 'assignee']);
  assert.deepEqual((await list(a, `&assigned_user_id=${m.userId}`)).appointments.map((x) => x.id), [x1.id]);
  assert.deepEqual((await list(a, '&q=gutter')).appointments.map((x) => x.id), [x2.id]);
  assert.deepEqual((await list(a, '&q=lee')).appointments.map((x) => x.id), [x2.id, x3.id], 'the contact name is searched');
  assert.deepEqual((await list(a, '&price_min=200')).appointments.map((x) => x.id), [x2.id]);
  assert.deepEqual((await list(a, '&price_max=200')).appointments.map((x) => x.id), [x1.id]);
  assert.deepEqual((await list(a, '&sort=price&dir=desc')).appointments.map((x) => x.id), [x2.id, x1.id, x3.id]);
  assert.deepEqual((await list(a, '&sort=when&dir=desc')).appointments.map((x) => x.id), [x3.id, x2.id, x1.id]);
  assert.deepEqual((await list(a, '&source=booking')).appointments, [], 'all three were entered by the team');
  assert.ok((await a.b.get(`/crm/calendars?format=json&project=${a.projectId}&tab=list&price_min=abc`)).statusCode < 500, 'a bad filter is a message, never a crash');
  await a.must('calendars', { action: 'set-status', appointment_id: x2.id, status: 'showed' });
  assert.deepEqual((await list(a, '&status=showed')).appointments.map((x) => x.id), [x2.id]);
  // my default columns
  await a.must('calendars', { action: 'save-prefs', list_columns: ['when', 'address'] });
  assert.deepEqual((await list(a)).columns, ['when', 'address']); assert.deepEqual((await list(m)).columns, ['when', 'calendar', 'contact', 'title', 'status'], 'another person is unaffected');
  assert.equal((await a.act('calendars', { action: 'save-prefs', list_columns: ['when', 'secret'] })).statusCode, 400);
  // saved lists
  const mine = await a.must('calendars', { action: 'save-list', name: 'Big jobs', price_min: '200', columns: ['when', 'contact', 'price'], sort_key: 'price', sort_dir: 'desc' });
  const shared = await a.must('calendars', { action: 'save-list', name: 'Shared roofs', q: 'roof', shared: '1', calendar_id: c.id });
  const opened = (await a.read('calendars', `&tab=list&list=${mine.id}&from=${day}&to=${day}`)).extra;
  assert.deepEqual(opened.appointments.map((x) => x.id), [x2.id]); assert.deepEqual(opened.columns, ['when', 'contact', 'price']); assert.equal(opened.activeList.name, 'Big jobs');
  assert.deepEqual((await m.read('calendars', '&tab=list')).extra.savedLists.map((l) => l.name), ['Shared roofs'], 'only the shared list reaches another person');
  assert.equal((await m.act('calendars', { action: 'delete-list', list_id: mine.id })).statusCode, 404, 'a private list does not exist for others');
  assert.equal((await m.act('calendars', { action: 'delete-list', list_id: shared.id })).statusCode, 403, 'a shared list is only changed by its maker or an admin');
  assert.equal((await m.act('calendars', { action: 'save-list', list_id: shared.id, name: 'Hijack' })).statusCode, 403);
  assert.equal((await m.act('calendars', { action: 'save-list', name: 'Own list', status: 'confirmed' })).statusCode, 200);
  assert.equal((await b.act('calendars', { action: 'delete-list', list_id: shared.id })).statusCode, 404);
  assert.equal((await b.act('calendars', { action: 'save-list', name: 'Foreign calendar', calendar_id: c.id })).statusCode, 404);
  assert.deepEqual((await b.read('calendars', '&tab=list')).extra.savedLists, []);
  for (const bad of [{ name: '' }, { name: 'x', status: 'maybe' }, { name: 'x', price_min: 'abc' }, { name: 'x', columns: ['nope'] }, { name: 'x', from: '2026-12-01', to: '2026-11-01' }]) assert.equal((await a.act('calendars', { action: 'save-list', ...bad })).statusCode, 400, JSON.stringify(bad));
  await a.must('calendars', { action: 'delete-list', list_id: mine.id });
  assert.equal((await a.read('calendars', '&tab=list')).extra.savedLists.length, 1);
  assert.equal((await w32.listSavedLists(m.scope)).length, 2, 'the member sees the shared list and their own');
});

// ---------------- D-A2-038 ask the booker for an address, D-A2-039 role badge and a price per person ----------------
test('services: the booker gives an address when the service asks for it; a role badge and a price per person show at booking', async () => {
  const a = await tenant('w32-svc@example.com'); const m = await addUser(a, 'w32-svc-m@example.com'); const b = await tenant('w32-svc-b@example.com');
  const c = await mkCal(a, { calendar_type: 'service', name: 'Services' });
  const sv = await a.must('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Roof inspection', duration_minutes: '60', price: '125', ask_location: '1' });
  const plain = await a.must('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Phone consult', duration_minutes: '60', price: '40' });
  const day = dayAhead(3); const v = visitor();
  const menu = (await v.get(`${c.path}?date=${day}`, J)).json().menu;
  assert.deepEqual(menu.services.map((s) => [s.name, s.ask_location]), [['Roof inspection', true], ['Phone consult', false]]);
  const book = (extra) => v.post(c.path, { name: 'Pat Fixture', email: `pat${Math.random().toString(36).slice(2, 6)}@example.com`, request_key: randomUUID(), ...extra }, J);
  const noAddr = await book({ start_at: at(day, '09:00'), service_id: sv.id });
  assert.equal(noAddr.statusCode, 400); assert.match(noAddr.json().error, /address/i);
  const html = (await v.get(`${c.path}?date=${day}&service=${sv.id}`)).body;
  assert.match(html, /name="address"/, 'the public form asks for it'); assert.doesNotMatch((await v.get(`${c.path}?date=${day}&service=${plain.id}`)).body, /name="address"/);
  const ok1 = await book({ start_at: at(day, '09:00'), service_id: sv.id, address: '12 Oak Street, Richmond KY' });
  assert.equal(ok1.statusCode, 200, ok1.body);
  assert.equal((await one('SELECT booker_address FROM crm_appointments WHERE id=?', [ok1.json().id])).booker_address, '12 Oak Street, Richmond KY');
  assert.equal((await book({ start_at: at(day, '10:00'), service_id: plain.id })).statusCode, 200, 'a service that does not ask never needs it');
  assert.equal((await one('SELECT booker_address FROM crm_appointments ORDER BY id DESC LIMIT 1')).booker_address, null);
  assert.equal((await book({ start_at: at(day, '11:00'), service_id: sv.id, address: 'x'.repeat(301) })).statusCode, 400);
  const listed = (await a.read('calendars', `&tab=list&from=${day}&to=${day}&columns=when&columns=address`)).extra.appointments.find((x) => x.id === ok1.json().id);
  assert.equal(listed.booker_address, '12 Oak Street, Richmond KY', 'shown in the appointment list');
  // role badge and own price
  await a.must('calendar-setup', { action: 'set-service-staff', service_id: sv.id, user_ids: [m.userId, a.userId], [`role_${m.userId}`]: 'Lead inspector', [`price_${m.userId}`]: '150' });
  const menu2 = (await v.get(`${c.path}?date=${day}`, J)).json().menu.services[0];
  assert.deepEqual(menu2.staff.map((s) => [s.id, s.role_label, s.price_cents]).sort((x, y) => x[0] - y[0]), [[a.userId, '', null], [m.userId, 'Lead inspector', 15000]].sort((x, y) => x[0] - y[0]));
  assert.match((await v.get(`${c.path}?date=${day}&service=${sv.id}`)).body, /Lead inspector/, 'the badge is on the public page');
  const anyone = (await v.get(`${c.path}?date=${day}&service=${sv.id}`, J)).json().slots; assert.equal(anyone.price_cents, 12500, 'anyone available: the service price');
  const chosen = (await v.get(`${c.path}?date=${day}&service=${sv.id}&staff=${m.userId}`, J)).json().slots; assert.equal(chosen.price_cents, 15000, 'that person\'s own price');
  const priced = await book({ start_at: at(day, '13:00'), service_id: sv.id, staff_user_id: m.userId, address: '1 Elm St' });
  assert.equal(priced.statusCode, 200, priced.body);
  assert.equal((await one('SELECT price_cents FROM crm_appointments WHERE id=?', [priced.json().id])).price_cents, 15000);
  // a request that only lists people keeps their role and price
  await a.must('calendar-setup', { action: 'set-service-staff', service_id: sv.id, user_ids: [m.userId] });
  const kept = (await v.get(`${c.path}?date=${day}`, J)).json().menu.services[0].staff[0];
  assert.deepEqual([kept.role_label, kept.price_cents], ['Lead inspector', 15000]);
  await a.must('calendar-setup', { action: 'set-service-staff', service_id: sv.id, user_ids: [m.userId], [`price_${m.userId}`]: '' });
  assert.equal((await v.get(`${c.path}?date=${day}`, J)).json().menu.services[0].staff[0].price_cents, null, 'an empty price clears it');
  for (const bad of [{ [`price_${m.userId}`]: 'cheap' }, { [`role_${m.userId}`]: 'x'.repeat(41) }]) assert.equal((await a.act('calendar-setup', { action: 'set-service-staff', service_id: sv.id, user_ids: [m.userId], ...bad })).statusCode, 400);
  // roles and isolation
  assert.equal((await m.act('calendar-setup', { action: 'set-service-staff', service_id: sv.id, user_ids: [m.userId], [`role_${m.userId}`]: 'Boss' })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'set-service-staff', service_id: sv.id, user_ids: [b.userId], [`role_${b.userId}`]: 'Boss' })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'save-service', service_id: sv.id, name: 'Hijack', ask_location: '0' })).statusCode, 404);
  await a.must('calendar-setup', { action: 'save-service', service_id: sv.id, name: 'Roof inspection', ask_location: '0' });
  assert.equal((await book({ start_at: at(day, '14:00'), service_id: sv.id })).statusCode, 200, 'no longer asks');
});

// ---------------- S-355, D-A2-093, D-A2-095, D-A2-096 rentals ----------------
async function rentalSetup(a, extra = {}) {
  const l = await a.must('calendar-setup', { action: 'save-listing', name: 'Cabin', nightly: '100', min_nights: '1', max_guests: '6', fees: 'Cleaning | 60 | stay\nPet fee | 30 | stay | untaxed', addons: 'Firewood | 15', ...extra });
  const listing = (await rentals.listListings(a.scope)).find((x) => x.id === l.id);
  return { l, listing };
}
test('rental categories: made, renamed, removed; listings keep working; never another workspace', async () => {
  const a = await tenant('w32-cat@example.com'); const m = await addUser(a, 'w32-cat-m@example.com'); const b = await tenant('w32-cat-b@example.com');
  const cat = await a.must('calendar-setup', { action: 'save-category', name: 'Cabins' });
  assert.equal((await a.act('calendar-setup', { action: 'save-category', name: 'Cabins' })).statusCode, 409);
  assert.equal((await a.act('calendar-setup', { action: 'save-category', name: ' ' })).statusCode, 400);
  const { l } = await rentalSetup(a, { category_id: String(cat.id) });
  assert.equal((await rentals.listListings(a.scope)).find((x) => x.id === l.id).category_name, 'Cabins');
  assert.deepEqual((await a.read('calendar-setup', '&tab=rentals')).extra.categories, [{ id: cat.id, name: 'Cabins', position: 0, listings: 1 }]);
  await a.must('calendar-setup', { action: 'save-category', category_id: cat.id, name: 'Cabins and cottages' });
  assert.equal((await rentals.listListings(a.scope))[0].category_name, 'Cabins and cottages');
  assert.equal((await a.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Cabin', nightly: '100', category_id: '99999' })).statusCode, 404);
  assert.equal((await m.act('calendar-setup', { action: 'save-category', name: 'Sneaky' })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'save-category', category_id: cat.id, name: 'Hijack' })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'delete-category', category_id: cat.id })).statusCode, 404);
  const bl = await b.must('calendar-setup', { action: 'save-listing', name: 'Theirs', nightly: '50' });
  assert.equal((await b.act('calendar-setup', { action: 'save-listing', listing_id: bl.id, name: 'Theirs', nightly: '50', category_id: String(cat.id) })).statusCode, 404, 'another workspace\'s category cannot be used');
  await a.must('calendar-setup', { action: 'delete-category', category_id: cat.id });
  assert.equal((await rentals.listListings(a.scope))[0].category_id, null, 'the listing is kept, with no category');
});
test('rental pricing: season, weekday, length and party rules, tax on the taxable lines, a refundable deposit; the same number on the public page, the quote and the booking', async () => {
  const a = await tenant('w32-rent@example.com'); const m = await addUser(a, 'w32-rent-m@example.com'); const b = await tenant('w32-rent-b@example.com'); const v = visitor();
  const { l, listing } = await rentalSetup(a, { price_rules: 'weekday | Weekend | 5,6 | percent | 10\nduration | Weekly | 7 | -10\nquantity | Large party | 5 | fixed | 20.00', deposit: '200', tax: '6' });
  assert.equal(listing.deposit_cents, 20000); assert.equal(listing.tax_bps, 600); assert.equal(listing.price_rules.length, 3);
  // find a Monday at least 30 days out: seven nights Monday to Monday hold one Friday and one Saturday
  let mon = dayAhead(30); while (new Date(`${mon}T12:00:00Z`).getUTCDay() !== 1) mon = addDays(mon, 1);
  const info = (await v.get(`/r/${listing.token}?start=${mon}&end=${addDays(mon, 7)}&guests=5&addons=1`, J)).json();
  const kinds = info.quote.lines.map((x) => [x.kind, x.label, x.cents]);
  assert.deepEqual(kinds, [['nights', '7 nights', 72000], ['adjust', 'Weekly', -7200], ['adjust', 'Large party', 14000], ['fee', 'Cleaning', 6000], ['fee', 'Pet fee', 3000], ['addon', 'Firewood', 1500], ['tax', 'Tax (6%)', 5178], ['deposit', 'Refundable security deposit', 20000]]);
  assert.equal(info.quote.total_cents, 72000 - 7200 + 14000 + 6000 + 3000 + 1500 + 5178 + 20000);
  assert.equal(info.quote.deposit_cents, 20000);
  const contact = await contactOf(a, 'Gil Guest');
  const stay = await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: contact.id, start: mon, end: addDays(mon, 7), guests: '5', addon_ids: '1', request_key: randomUUID() });
  assert.equal(stay.total_cents, info.quote.total_cents); assert.equal(stay.deposit_cents, 20000); assert.equal(stay.tax_cents, 5178);
  const row = await one('SELECT total_cents, tax_cents, deposit_cents FROM crm_rental_bookings WHERE id=?', [stay.id]);
  assert.deepEqual([Number(row.total_cents), Number(row.tax_cents), Number(row.deposit_cents)], [info.quote.total_cents, 5178, 20000]);
  // the public page and booking
  const html = (await v.get(`/r/${listing.token}`)).body;
  assert.match(html, /Refundable security deposit: \$200\.00/); assert.match(html, /Tax 6%/); assert.match(html, /changes on some dates/);
  const pub = await v.post(`/r/${listing.token}`, { name: 'Pat Fixture', email: 'pat-rent@example.com', start: addDays(mon, 14), end: addDays(mon, 16), guests: '2', request_key: randomUUID() }, J);
  assert.equal(pub.statusCode, 200, pub.body);
  assert.equal(pub.json().lines.at(-1).kind, 'deposit'); assert.equal(pub.json().total_cents, 20000 + 6000 + 3000 + 1560 + 20000, 'two weekday nights, tax on the nights and the cleaning fee only, the pet fee untaxed, the deposit untaxed');
  // rules and money are checked
  for (const bad of [{ price_rules: 'holiday | x' }, { price_rules: 'weekday | W | 9 | percent | 5' }, { deposit: 'lots' }, { tax: '55' }, { tax: 'six' }, { cancel_days: '400' }, { fees: 'Cleaning | 60 | stay | untaxed | extra', price_rules: 'duration | D | 1 | -5' }]) {
    assert.equal((await a.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Cabin', nightly: '100', ...bad })).statusCode, 400, JSON.stringify(bad));
  }
  // a key left out keeps what the listing has
  await a.must('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Cabin renamed', nightly: '100' });
  const kept = (await rentals.listListings(a.scope))[0]; assert.deepEqual([kept.deposit_cents, kept.tax_bps, kept.price_rules.length], [20000, 600, 3]);
  await a.must('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Cabin renamed', nightly: '100', price_rules: '', deposit: '', tax: '' });
  const cleared = (await rentals.listListings(a.scope))[0]; assert.deepEqual([cleared.deposit_cents, cleared.tax_bps, cleared.price_rules.length], [0, 0, 0]);
  assert.equal((await v.get(`/r/${listing.token}?start=${mon}&end=${addDays(mon, 2)}&guests=1`, J)).json().quote.total_cents, 2 * 10000 + 6000 + 3000, 'back to a plain price');
  assert.equal((await m.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Sneaky', nightly: '1' })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Hijack', nightly: '1', deposit: '1' })).statusCode, 404);
});
test('rental blocked dates: nobody can book them, the public page shows them as not available, stays that overlap must move first; never another workspace', async () => {
  const a = await tenant('w32-blk@example.com'); const m = await addUser(a, 'w32-blk-m@example.com'); const b = await tenant('w32-blk-b@example.com'); const v = visitor();
  const { l, listing } = await rentalSetup(a);
  const d = (n) => dayAhead(40 + n); const contact = await contactOf(a, 'Gil Guest');
  const stay = await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: contact.id, start: d(0), end: d(2), request_key: randomUUID() });
  assert.equal((await a.act('calendar-setup', { action: 'add-rental-block', listing_id: l.id, start_date: d(1), end_date: d(3), reason: 'Repair' })).statusCode, 409, 'a booked stay overlaps');
  const blk = await a.must('calendar-setup', { action: 'add-rental-block', listing_id: l.id, start_date: d(5), end_date: d(7), reason: 'Roof repair' });
  const book = (start, end) => a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: contact.id, start, end, request_key: randomUUID() });
  assert.equal((await book(d(4), d(6))).statusCode, 409, 'a night inside the block');
  assert.equal((await book(d(7), d(9))).statusCode, 409, 'the last blocked day is blocked too');
  assert.equal((await book(d(3), d(5))).statusCode, 200, 'checking out on the first blocked day is fine');
  assert.equal((await book(d(8), d(10))).statusCode, 200, 'the day after the block is open');
  const pub = await v.post(`/r/${listing.token}`, { name: 'Pat Fixture', email: 'pat-blk@example.com', start: d(6), end: d(7), request_key: randomUUID() }, J);
  assert.equal(pub.statusCode, 409); assert.match(pub.json().error, /no longer available/);
  const info = (await v.get(`/r/${listing.token}`, J)).json();
  assert.ok(info.booked.some((x) => x.start === d(5) && x.end === addDays(d(7), 1) && x.blocked === true), 'shown as not available, with the reason kept private');
  assert.doesNotMatch(JSON.stringify(info), /Roof repair/);
  assert.equal((await a.read('calendar-setup', '&tab=rentals')).extra.blocks.length, 1);
  for (const bad of [{ start_date: d(9), end_date: d(8) }, { start_date: 'nope' }, { start_date: d(20), end_date: '2040-01-01' }]) assert.equal((await a.act('calendar-setup', { action: 'add-rental-block', listing_id: l.id, reason: 'x', ...bad })).statusCode, 400, JSON.stringify(bad));
  assert.equal((await m.act('calendar-setup', { action: 'add-rental-block', listing_id: l.id, start_date: d(30), reason: 'Sneaky' })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'add-rental-block', listing_id: l.id, start_date: d(30), reason: 'Foreign' })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'remove-rental-block', block_id: blk.id })).statusCode, 404);
  await a.must('calendar-setup', { action: 'remove-rental-block', block_id: blk.id });
  assert.equal((await book(d(5), d(6))).statusCode, 200, 'open again');
  assert.ok(stay.id);
});
test('guest self-cancel: a link on the confirmation, only inside the window the owner sets, only with its own key; the host can change and cancel too', async () => {
  const a = await tenant('w32-can@example.com'); const b = await tenant('w32-can-b@example.com'); const v = visitor();
  const { l, listing } = await rentalSetup(a, { cancel_days: '7' });
  const other = await rentalSetup(a, { name: 'Other cabin', cancel_days: '0' });
  const d = (n) => dayAhead(40 + n);
  const pub = await v.post(`/r/${listing.token}`, { name: 'Pat Fixture', email: 'pat-can@example.com', start: d(0), end: d(2), guests: '2', request_key: randomUUID() }, J);
  assert.equal(pub.statusCode, 200, pub.body);
  const path = pub.json().cancel_path; assert.match(path, new RegExp(`^/r/${listing.token}/stay/\\d+\\?t=[a-f0-9]{64}$`));
  assert.match((await v.post(`/r/${listing.token}`, { name: 'Pat Fixture', email: 'pat-can@example.com', start: d(0), end: d(2), guests: '2', request_key: randomUUID() }, J)).body, /no longer available/);
  const page = await v.get(path);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Your stay/); assert.match(page.body, /Cancel this stay/);
  assert.match(page.headers['cache-control'], /no-store/); assert.match(page.headers['referrer-policy'], /no-referrer/); assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal((await v.get(path, J)).json().cancel_problem, null);
  const id = pub.json().id; const t = path.split('t=')[1];
  // the wrong key, another listing, a shortened key, a non-number: all the same 404
  for (const p of [`/r/${listing.token}/stay/${id}?t=${'0'.repeat(64)}`, `/r/${listing.token}/stay/${id}?t=${t.slice(1)}`, `/r/${listing.token}/stay/${id}`, `/r/${other.listing.token}/stay/${id}?t=${t}`, `/r/${listing.token}/stay/99999?t=${t}`, `/r/${'0'.repeat(32)}/stay/${id}?t=${t}`]) assert.equal((await v.get(p)).statusCode, 404, p);
  assert.equal((await v.get(`/r/${listing.token}/stay/abc?t=${t}`)).statusCode, 302, 'a malformed id is not a public path at all: the login wall');
  assert.equal((await v.post(`/r/${listing.token}/stay/${id}`, { t: '0'.repeat(64) }, J)).statusCode, 404);
  assert.equal((await visitor().get(`/r/${listing.token}/stay/${id}?t=${t}`)).statusCode, 200, 'no sign-in needed');
  assert.equal((await b.b.get(`/r/${listing.token}/stay/${id}?t=${'0'.repeat(64)}`)).statusCode, 404, 'another workspace\'s login gets nothing either');
  // cancel
  const done = await v.post(`/r/${listing.token}/stay/${id}`, { t }, J);
  assert.equal(done.statusCode, 200, done.body); assert.equal(done.json().status, 'cancelled');
  const row = await one('SELECT status, cancelled_by, cancelled_at FROM crm_rental_bookings WHERE id=?', [id]);
  assert.deepEqual([row.status, row.cancelled_by], ['cancelled', 'guest']); assert.ok(row.cancelled_at);
  assert.equal((await v.post(`/r/${listing.token}/stay/${id}`, { t }, J)).json().status, 'cancelled', 'twice is harmless');
  assert.match((await v.get(path)).body, /This stay is cancelled/);
  const again = await v.post(`/r/${listing.token}`, { name: 'Pat Fixture', email: 'pat-can@example.com', start: d(0), end: d(2), guests: '2', request_key: randomUUID() }, J);
  assert.equal(again.statusCode, 200, 'the nights are free again');
  // inside the window: refused with the reason
  const near = await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: (await contactOf(a, 'Near Guest')).id, start: dayAhead(3), end: dayAhead(5), request_key: randomUUID() });
  const nearPath = near.cancel_path; assert.ok(nearPath, 'staff see the guest link too');
  const refused = await v.post(`/r/${listing.token}/stay/${near.id}`, { t: nearPath.split('t=')[1] }, J);
  assert.equal(refused.statusCode, 409); assert.match(refused.json().error, /up to 7 days before check-in/);
  assert.match((await v.get(nearPath)).body, /up to 7 days before check-in/);
  assert.equal((await one('SELECT status FROM crm_rental_bookings WHERE id=?', [near.id])).status, 'confirmed');
  // a listing with no window never offers the link
  const zero = await a.must('calendar-setup', { action: 'book-stay', listing_id: other.l.id, contact_id: (await contactOf(a, 'Zero Guest')).id, start: d(10), end: d(12), request_key: randomUUID() });
  assert.equal(zero.cancel_path, undefined); assert.doesNotMatch((await v.get(`/r/${other.listing.token}`)).body, /cancel on your own/);
  // host: change and cancel
  const changed = await a.must('calendar-setup', { action: 'change-stay', booking_id: zero.id, start: d(10), end: d(13), guests: '3' });
  assert.deepEqual([changed.end, changed.guests, changed.total_cents], [d(13), 3, 3 * 10000 + 6000 + 3000]);
  assert.equal((await a.act('calendar-setup', { action: 'change-stay', booking_id: zero.id, start: d(11), end: d(10) })).statusCode, 400);
  const second = await a.must('calendar-setup', { action: 'book-stay', listing_id: other.l.id, contact_id: (await contactOf(a, 'Second Guest')).id, start: d(13), end: d(14), request_key: randomUUID() });
  assert.equal((await a.act('calendar-setup', { action: 'change-stay', booking_id: second.id, start: d(12) })).statusCode, 409, 'moving onto another stay');
  assert.equal((await a.act('calendar-setup', { action: 'change-stay', booking_id: zero.id, guests: '99' })).statusCode, 409);
  assert.equal((await b.act('calendar-setup', { action: 'change-stay', booking_id: zero.id, end: d(20) })).statusCode, 404);
  await a.must('calendar-setup', { action: 'cancel-stay', booking_id: zero.id });
  assert.equal((await one('SELECT cancelled_by FROM crm_rental_bookings WHERE id=?', [zero.id])).cancelled_by, 'staff');
  assert.equal((await a.act('calendar-setup', { action: 'change-stay', booking_id: zero.id, end: d(20) })).statusCode, 409, 'a cancelled stay cannot be changed');
  assert.equal((await b.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'x', nightly: '1', cancel_days: '1' })).statusCode, 404);
});
test('rental messages: off until switched on, queued on booking, change and cancel; the guest by email or text and the team by alert through the usual gates; a test only reaches me', async () => {
  const a = await tenant('w32-msg@example.com'); const m = await addUser(a, 'w32-msg-m@example.com'); const b = await tenant('w32-msg-b@example.com'); const v = visitor();
  const { l, listing } = await rentalSetup(a, { cancel_days: '3' });
  assert.equal((await m.act('calendar-setup', { action: 'seed-rental-notices' })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'save-rental-notice', kind: 'booked', audience: 'guest', channel: 'email', subject: 'x', body: 'y' })).statusCode, 200, 'a message of their own, in their own workspace');
  assert.equal((await a.read('calendar-setup', '&tab=rentals')).extra.notices.length, 0, 'and it is not mine');
  await a.must('calendar-setup', { action: 'seed-rental-notices' });
  const seeded = (await a.read('calendar-setup', '&tab=rentals')).extra.notices;
  assert.equal(seeded.length, 6); assert.ok(seeded.every((n) => !n.enabled), 'the starting set is all off');
  const byKey = (kind, audience) => seeded.find((n) => n.kind === kind && n.audience === audience);
  const contact = await a.must('contacts', { action: 'create', name: 'Gil Guest', email: 'gil-msg@rankhub-fixtures.com', phone: '+15555550111' });
  const d = (n) => dayAhead(50 + n);
  await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: contact.id, start: d(0), end: d(2), request_key: randomUUID() });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_rental_notice'")).n), 0, 'everything off: nothing queued');
  for (const [kind, audience] of [['booked', 'guest'], ['booked', 'staff'], ['changed', 'guest'], ['cancelled', 'staff']]) await a.must('calendar-setup', { action: 'save-rental-notice', notice_id: byKey(kind, audience).id, enabled: '1' });
  assert.equal((await a.act('calendar-setup', { action: 'save-rental-notice', notice_id: byKey('booked', 'staff').id, channel: 'email', subject: 's', body: 'b' })).statusCode, 400, 'the team gets alerts, not email');
  assert.equal((await a.act('calendar-setup', { action: 'save-rental-notice', notice_id: byKey('booked', 'guest').id, body: '' })).statusCode, 400);
  const stay = await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: contact.id, start: d(5), end: d(7), request_key: randomUUID() });
  const jobs = async () => (await q("SELECT payload FROM jobs WHERE type='crm_rental_notice' ORDER BY id")).map((j) => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload));
  assert.equal((await jobs()).length, 2, 'the guest email and the team alert for the booking');
  const job = (p) => ({ workspace_id: a.workspaceId, payload: p });
  const guestJob = (await jobs()).find((p) => p.noticeId === byKey('booked', 'guest').id); const staffJob = (await jobs()).find((p) => p.noticeId === byKey('booked', 'staff').id);
  const out = await rnotify.sendRentalNotice(job(guestJob));
  assert.match(out, /^not sent: /, 'the email gate is closed in the test box: recorded with the reason, never sent');
  const msg = await one("SELECT subject, body, source_type FROM crm_messages WHERE workspace_id=? AND channel='email' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  assert.equal(msg.source_type, 'rental'); assert.match(msg.subject, /Your stay is booked: Cabin/); assert.match(msg.body, /Hi Gil/); assert.match(msg.body, new RegExp(`/r/${listing.token}/stay/${stay.id}\\?t=[a-f0-9]{64}`), 'the guest\'s own cancel link');
  assert.equal(await rnotify.sendRentalNotice(job(guestJob)), 'already sent for this booking and change');
  assert.match(await rnotify.sendRentalNotice(job(staffJob)), /^alert to 1 person/);
  // change and cancel queue their own
  await a.must('calendar-setup', { action: 'change-stay', booking_id: stay.id, end: d(8) });
  assert.equal((await jobs()).filter((p) => p.noticeId === byKey('changed', 'guest').id).length, 1);
  await a.must('calendar-setup', { action: 'cancel-stay', booking_id: stay.id });
  const cancelJob = (await jobs()).find((p) => p.noticeId === byKey('cancelled', 'staff').id); assert.ok(cancelJob);
  assert.match(await rnotify.sendRentalNotice(job(cancelJob)), /^alert to /);
  assert.match(await rnotify.sendRentalNotice(job(guestJob)), /already sent|booking cancelled/);
  assert.equal((await jobs()).filter((p) => p.noticeId === byKey('booked', 'guest').id).length, 1, 'the cancel did not queue a booking message');
  // a message switched off since it was queued is skipped
  await a.must('calendar-setup', { action: 'save-rental-notice', notice_id: byKey('cancelled', 'staff').id, enabled: '0' });
  assert.equal(await rnotify.sendRentalNotice(job(cancelJob)), 'message off or removed');
  // the test send reaches only the person who pressed it, as an alert; no message goes to the guest
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [a.workspaceId])).n);
  const test = await a.must('calendar-setup', { action: 'test-rental-notice', notice_id: byKey('booked', 'guest').id });
  assert.equal(test.sent_to_you, 1); assert.match(test.body, /Sample Guest|Hi Sample/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [a.workspaceId])).n), before, 'nothing was drafted or sent to a guest');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND user_id=? AND title LIKE 'Test:%'", [a.workspaceId, a.userId])).n), 1);
  assert.equal((await m.act('calendar-setup', { action: 'test-rental-notice', notice_id: byKey('booked', 'guest').id })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'test-rental-notice', notice_id: byKey('booked', 'guest').id })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'delete-rental-notice', notice_id: byKey('booked', 'guest').id })).statusCode, 404);
  assert.equal((await a.act('calendar-setup', { action: 'delete-rental-notice', notice_id: byKey('changed', 'staff').id })).statusCode, 200);
});
