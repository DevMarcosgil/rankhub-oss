// GHL parity wave 2, lane 18 (database): the service menu with staff, add-ons and rooms, event calendars, guests, video
// links, rentals and connected Outlook / iCloud calendars, on top of the lane 4 calendars. Includes workspace isolation,
// roles and the double-booking races. Adapters are fakes: nothing here touches the network. Needs the test database (CI).
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const cal = await import('../src/crm/calendar.js');
const { addDays } = await import('../src/crm/calendar-rules.js');
const meetings = await import('../src/crm/calendar-meetings.js');
const conns = await import('../src/crm/calendar-connections.js');
const rentals = await import('../src/crm/rentals.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);
afterEach(() => conns.setAdapterFactory(null));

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
const mkCal = (t, extra) => t.must('calendars', { action: 'create-calendar', name: 'Calendar', ...base, ...extra });
const visitor = () => createBrowser(app);
const J = { accept: 'application/json' };
const page = async (v, c, query = '') => (await v.get(`${c.path}?${query}`, J)).json();
const bookAs = (v, c, n, start, extra = {}) => v.post(c.path, { name: `Visitor ${n}`, email: `visitor${n}@example.com`, phone: '555-0100', start_at: start, request_key: randomUUID(), ...extra }, J);
const rowOf = (id) => one('SELECT * FROM crm_appointments WHERE id=?', [id]);

async function serviceSetup(a, { staff = [], resource = null } = {}) {
  const c = await mkCal(a, { calendar_type: 'service', name: 'Service calendar' });
  const inspect = await a.must('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Roof inspection', duration_minutes: '60', price: '125' });
  const addon = await a.must('calendar-setup', { action: 'save-addon', calendar_id: c.id, name: 'Gutter check', minutes: '30', price: '20' });
  if (staff.length) await a.must('calendar-setup', { action: 'set-service-staff', service_id: inspect.id, user_ids: staff });
  let res = null;
  if (resource) {
    res = await a.must('calendar-setup', { action: 'save-resource', kind: 'room', name: 'Bay 1', quantity: String(resource) });
    await a.must('calendar-setup', { action: 'set-service-resources', service_id: inspect.id, resource_ids: [res.id], [`qty_${res.id}`]: '1' });
  }
  return { c, inspect, addon, res };
}

test('a service calendar with no services books the old way; once it has a menu, a service is required', async () => {
  const a = await tenant('svc@example.com'); const v = visitor();
  const c = await mkCal(a, { calendar_type: 'service', name: 'Menu' });
  const day = dayAhead(3);
  assert.equal((await page(v, c, `date=${day}`)).slots.items.length, 8, 'no menu yet: the calendar books by its own length');
  assert.equal((await bookAs(v, c, 0, at(day, '09:00'))).statusCode, 200);
  const sv = await a.must('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Roof inspection', duration_minutes: '60', price: '125' });
  const j = await page(v, c, `date=${dayAhead(4)}`);
  assert.equal(j.slots.needs_service, true); assert.deepEqual(j.slots.items, []);
  assert.deepEqual(j.menu.services.map((s) => [s.name, s.duration_minutes, s.price_cents]), [['Roof inspection', 60, 12500]]);
  assert.equal((await bookAs(v, c, 1, at(dayAhead(4), '09:00'))).statusCode, 400, 'no service chosen');
  assert.equal((await bookAs(v, c, 2, at(dayAhead(4), '09:00'), { service_id: sv.id })).statusCode, 200);
});

test('services: add-ons lengthen the booking, the price is the owner\'s own numbers, choices from another calendar or workspace are refused', async () => {
  const a = await tenant('svc@example.com'); const b = await tenant('other@example.com'); const v = visitor();
  const { c, inspect, addon } = await serviceSetup(a);
  const other = await serviceSetup(b);
  const day = dayAhead(3);
  const plain = await page(v, c, `date=${day}&service=${inspect.id}`);
  assert.equal(plain.slots.items.length, 8); assert.equal(plain.slots.price_cents, 12500); assert.equal(plain.slots.duration_minutes, 60);
  const withAddon = await page(v, c, `date=${day}&service=${inspect.id}&addons=${addon.id}`);
  assert.equal(withAddon.slots.items.length, 7, 'a 90 minute booking cannot start at 16:00 when the day ends at 17:00');
  assert.equal(withAddon.slots.price_cents, 14500); assert.equal(withAddon.slots.duration_minutes, 90);
  const r = await bookAs(v, c, 1, at(day, '09:00'), { service_id: inspect.id, addon_ids: String(addon.id) });
  assert.equal(r.statusCode, 200, r.body);
  const row = await rowOf(r.json().id);
  assert.equal(Number(row.end_ms) - Number(row.start_ms), 90 * 60000); assert.equal(Number(row.service_id), inspect.id); assert.equal(row.addon_ids, String(addon.id)); assert.equal(Number(row.price_cents), 14500); assert.equal(row.title, 'Roof inspection');
  // The same key replays; a different request under the same key is refused.
  const key = randomUUID();
  const first = await bookAs(v, c, 2, at(day, '11:00'), { service_id: inspect.id, request_key: key });
  assert.equal((await bookAs(v, c, 2, at(day, '11:00'), { service_id: inspect.id, request_key: key })).json().id, first.json().id);
  assert.equal((await bookAs(v, c, 2, at(day, '11:00'), { service_id: inspect.id, addon_ids: String(addon.id), request_key: key })).statusCode, 409);
  // The booked 09:00-10:30 blocks 10:00; a 60 minute service starting at 10:00 collides.
  assert.equal((await bookAs(v, c, 3, at(day, '10:00'), { service_id: inspect.id })).statusCode, 409);
  // Foreign and bad choices.
  assert.equal((await bookAs(v, c, 4, at(day, '13:00'), { service_id: other.inspect.id })).statusCode, 400, 'a service of another workspace');
  assert.equal((await bookAs(v, c, 4, at(day, '13:00'), { service_id: inspect.id, addon_ids: String(other.addon.id) })).statusCode, 400, 'an add-on of another workspace');
  assert.equal((await bookAs(v, c, 4, at(day, '13:00'), { service_id: 'x' })).statusCode, 400);
  assert.equal((await v.get(`${c.path}?date=${day}&service=${other.inspect.id}`, J)).json().slots.error, 'That service is not offered');
  await a.must('calendar-setup', { action: 'save-service', service_id: inspect.id, name: 'Roof inspection', active: '0' });
  assert.equal((await bookAs(v, c, 5, at(day, '13:00'), { service_id: inspect.id })).statusCode, 400, 'a service that was switched off');
  // Roles and isolation of the setup page itself.
  const m = await addUser(a, 'member@example.com');
  assert.equal((await m.act('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Sneaky' })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Foreign' })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'save-service', service_id: inspect.id, name: 'Foreign edit' })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'save-addon', calendar_id: c.id, name: 'Foreign' })).statusCode, 404);
  assert.equal((await a.act('calendar-setup', { action: 'save-service', calendar_id: (await mkCal(a, { name: 'Personal' })).id, name: 'On a personal calendar' })).statusCode, 400);
  assert.equal((await a.act('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Odd length', duration_minutes: '33' })).statusCode, 400);
  assert.equal((await a.act('calendar-setup', { action: 'save-service', calendar_id: c.id, name: 'Bad price', price: 'free' })).statusCode, 400);
});

test('staff: bookings go to free people, a chosen person is kept or refused, someone outside the service is refused', async () => {
  const a = await tenant('svc@example.com'); const u2 = await addUser(a, 'two@example.com'); const u3 = await addUser(a, 'three@example.com');
  const { c, inspect } = await serviceSetup(a, { staff: [a.userId, u2.userId] });
  const v = visitor(); const day = dayAhead(3);
  const r1 = await bookAs(v, c, 1, at(day, '10:00'), { service_id: inspect.id });
  const r2 = await bookAs(v, c, 2, at(day, '10:00'), { service_id: inspect.id });
  assert.equal(r1.statusCode, 200); assert.equal(r2.statusCode, 200);
  const who = [Number((await rowOf(r1.json().id)).assigned_user_id), Number((await rowOf(r2.json().id)).assigned_user_id)];
  assert.deepEqual(who.sort(), [a.userId, u2.userId].sort(), 'two people, two bookings at once');
  assert.equal((await bookAs(v, c, 3, at(day, '10:00'), { service_id: inspect.id })).statusCode, 409, 'everyone is busy');
  assert.ok(!(await page(v, c, `date=${day}&service=${inspect.id}`)).slots.items.some((s) => s.start_at === at(day, '10:00')));
  // A chosen person.
  const r4 = await bookAs(v, c, 4, at(day, '13:00'), { service_id: inspect.id, staff_user_id: u2.userId });
  assert.equal(Number((await rowOf(r4.json().id)).assigned_user_id), u2.userId);
  assert.equal((await bookAs(v, c, 5, at(day, '13:00'), { service_id: inspect.id, staff_user_id: u2.userId })).statusCode, 409, 'that person is busy, even though someone else is free');
  assert.equal((await bookAs(v, c, 5, at(day, '13:00'), { service_id: inspect.id })).statusCode, 200, 'anyone: the other person takes it');
  assert.equal((await bookAs(v, c, 6, at(day, '15:00'), { service_id: inspect.id, staff_user_id: u3.userId })).statusCode, 400, 'not on this service');
  const onlyU2 = await page(v, c, `date=${day}&service=${inspect.id}&staff=${u2.userId}`);
  assert.ok(!onlyU2.slots.items.some((s) => s.start_at === at(day, '13:00')), 'the chosen person is busy at 13:00');
  assert.deepEqual((await page(v, c, `date=${day}&service=${inspect.id}`)).menu.services[0].staff.map((s) => s.id).sort(), [a.userId, u2.userId].sort());
  // Staff set must belong to the workspace.
  const b = await tenant('other@example.com');
  assert.equal((await a.act('calendar-setup', { action: 'set-service-staff', service_id: inspect.id, user_ids: [b.userId] })).statusCode, 400);
});

test('rooms and equipment: a room is held for the whole booking, so a second booking at once is refused even with staff free', async () => {
  const a = await tenant('svc@example.com'); const u2 = await addUser(a, 'two@example.com');
  const { c, inspect, res } = await serviceSetup(a, { staff: [a.userId, u2.userId], resource: 1 });
  const v = visitor(); const day = dayAhead(3);
  const r1 = await bookAs(v, c, 1, at(day, '10:00'), { service_id: inspect.id }); assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointment_resources WHERE appointment_id=?', [r1.json().id])).n), 1);
  const r2 = await bookAs(v, c, 2, at(day, '10:00'), { service_id: inspect.id });
  assert.equal(r2.statusCode, 409); assert.match(r2.json().error, /room or equipment/);
  assert.ok(!(await page(v, c, `date=${day}&service=${inspect.id}`)).slots.items.some((s) => s.start_at === at(day, '10:00')));
  assert.equal((await bookAs(v, c, 3, at(day, '11:00'), { service_id: inspect.id })).statusCode, 200, 'the next hour is free');
  // Cancelling frees the room.
  const t = new URL(r1.json().manage_path, 'http://x').searchParams.get('t');
  await v.post(`${c.path}/manage/${r1.json().id}`, { t, action: 'cancel' }, J);
  assert.equal((await bookAs(v, c, 4, at(day, '10:00'), { service_id: inspect.id })).statusCode, 200);
  // Rescheduling moves the hold, and cannot move into a held time.
  const r5 = await bookAs(v, c, 5, at(day, '14:00'), { service_id: inspect.id });
  const t5 = new URL(r5.json().manage_path, 'http://x').searchParams.get('t');
  const into = await v.post(`${c.path}/manage/${r5.json().id}`, { t: t5, action: 'reschedule', start_at: at(day, '10:00'), expected_start_at: at(day, '14:00') }, J);
  assert.equal(into.statusCode, 409, 'the room is held at 10:00');
  const move = await v.post(`${c.path}/manage/${r5.json().id}`, { t: t5, action: 'reschedule', start_at: at(day, '16:00'), expected_start_at: at(day, '14:00') }, J);
  assert.equal(move.statusCode, 200, move.body);
  assert.equal(Number((await one('SELECT start_ms FROM crm_appointment_resources WHERE appointment_id=?', [r5.json().id])).start_ms), Date.parse(at(day, '16:00')));
  // Reopening a cancelled booking whose room was taken since is refused.
  assert.equal((await a.act('calendars', { action: 'set-status', appointment_id: r1.json().id, status: 'confirmed' })).statusCode, 409, 'someone else holds the room at 10:00 now');
  // Switching the room off blocks the service; two of a thing allow two at once.
  await a.must('calendar-setup', { action: 'save-resource', resource_id: res.id, kind: 'room', name: 'Bay 1', quantity: '2' });
  assert.equal((await bookAs(v, c, 6, at(day, '12:00'), { service_id: inspect.id })).statusCode, 200);
  assert.equal((await bookAs(v, c, 7, at(day, '12:00'), { service_id: inspect.id })).statusCode, 200, 'two bays');
  assert.equal((await bookAs(v, c, 8, at(day, '12:00'), { service_id: inspect.id })).statusCode, 409);
  await a.must('calendar-setup', { action: 'save-resource', resource_id: res.id, active: '0' });
  const off = await bookAs(v, c, 9, at(day, '09:00'), { service_id: inspect.id });
  assert.equal(off.statusCode, 409); assert.match(off.json().error, /switched off/);
  // Holding more than exists is refused; another workspace's resource is invisible.
  assert.equal((await a.act('calendar-setup', { action: 'set-service-resources', service_id: inspect.id, resource_ids: [res.id], [`qty_${res.id}`]: '9' })).statusCode, 400);
  const b = await tenant('other@example.com');
  assert.equal((await b.act('calendar-setup', { action: 'set-service-resources', service_id: inspect.id, resource_ids: [res.id] })).statusCode, 404);
  assert.equal((await b.read('calendar-setup', '&tab=resources')).extra.resources.length, 0);
});

test('events: seats are counted per event, the last seats are protected, cancelling an event cancels its bookings', async () => {
  const a = await tenant('ev@example.com'); const b = await tenant('other@example.com'); const v = visitor();
  const c = await mkCal(a, { calendar_type: 'event', name: 'Classes' });
  const day = dayAhead(5);
  const e1 = await a.must('calendar-setup', { action: 'save-event', calendar_id: c.id, title: 'Roof care class', start_date: day, start_time: '10:00', end_date: day, end_time: '11:30', capacity: '3', location: 'Richmond shop' });
  const e2 = await a.must('calendar-setup', { action: 'save-event', calendar_id: c.id, title: 'Second class', start_date: day, start_time: '10:00', end_date: day, end_time: '11:00', capacity: '5' });
  const j = await page(v, c, `date=${day}`);
  assert.deepEqual(j.slots.items.map((s) => [s.title, s.seats_left]), [['Roof care class', 3], ['Second class', 5]]);
  assert.deepEqual(j.menu.events.map((e) => e.title), ['Roof care class', 'Second class']);
  const book = (n, event, extra = {}) => bookAs(v, c, n, undefined, { event_id: event.id, ...extra });
  const r1 = await book(1, e1, { seats: 2 }); assert.equal(r1.statusCode, 200, r1.body);
  const row = await rowOf(r1.json().id); assert.equal(Number(row.event_id), e1.id); assert.equal(Number(row.seats), 2); assert.equal(Number(row.end_ms) - Number(row.start_ms), 90 * 60000); assert.equal(row.title, 'Roof care class');
  const full = await book(2, e1, { seats: 2 }); assert.equal(full.statusCode, 409); assert.match(full.json().error, /Only 1 seat left/);
  assert.equal((await book(3, e1)).statusCode, 200);
  assert.equal((await book(4, e1)).statusCode, 409); assert.match((await book(4, e1)).json().error, /full/);
  assert.deepEqual((await page(v, c, `date=${day}`)).slots.items.map((s) => s.title), ['Second class'], 'a full event leaves the page');
  assert.equal((await book(5, e2, { seats: 21 })).statusCode, 400, 'at most 20 seats in one booking');
  // Both events start at 10:00: the booking is for the event picked, not just the time.
  assert.equal(Number((await rowOf((await book(6, e2)).json().id)).event_id), e2.id);
  // A cancelled booking returns its seats; the event can be reopened for them.
  const t = new URL(r1.json().manage_path, 'http://x').searchParams.get('t');
  await v.post(`${c.path}/manage/${r1.json().id}`, { t, action: 'cancel' }, J);
  assert.equal((await page(v, c, `date=${day}`)).slots.items.find((s) => s.title === 'Roof care class').seats_left, 2);
  // Events cannot be moved by the visitor; the manage page says so.
  const manage = await v.get(`${c.path}/manage/${(await book(7, e1)).json().id}?t=x`, J);
  assert.equal(manage.statusCode, 404);
  const latest = await one('SELECT id FROM crm_appointments WHERE event_id=? AND status<>? ORDER BY id DESC', [e1.id, 'cancelled']);
  assert.equal((await a.act('calendars', { action: 'reschedule', appointment_id: latest.id, calendar_id: c.id, start_at: at(day, '14:00'), expected_start_at: at(day, '10:00') })).statusCode, 409);
  // Events: owner-only, scoped to the workspace, never past, never a foreign event id.
  const m = await addUser(a, 'member@example.com');
  assert.equal((await m.act('calendar-setup', { action: 'save-event', calendar_id: c.id, title: 'x', start_date: day, start_time: '10:00', end_date: day, end_time: '11:00' })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'cancel-event', event_id: e1.id })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'save-event', calendar_id: c.id, title: 'x', start_date: day, start_time: '10:00', end_date: day, end_time: '11:00' })).statusCode, 404);
  assert.equal((await a.act('calendar-setup', { action: 'save-event', calendar_id: c.id, title: 'Backwards', start_date: day, start_time: '12:00', end_date: day, end_time: '11:00' })).statusCode, 400);
  assert.equal((await a.act('calendar-setup', { action: 'save-event', calendar_id: (await mkCal(a, { name: 'Plain' })).id, title: 'Wrong calendar', start_date: day, start_time: '10:00', end_date: day, end_time: '11:00' })).statusCode, 400);
  const past = await a.must('calendar-setup', { action: 'save-event', calendar_id: c.id, title: 'Yesterday', start_date: dayAhead(-1), start_time: '10:00', end_date: dayAhead(-1), end_time: '11:00' });
  assert.equal((await book(8, past)).statusCode, 409);
  const cancelled = await a.must('calendar-setup', { action: 'cancel-event', event_id: e1.id });
  assert.equal(cancelled.cancelled, 2, 'the two bookings that were still on it');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointments WHERE event_id=? AND status<>?', [e1.id, 'cancelled'])).n), 0);
  assert.equal((await book(9, e1)).statusCode, 409, 'a cancelled event takes no bookings');
});

test('guests and video links: guests are stored and capped, your own link is copied, Zoom waits for keys and then makes one link', async () => {
  const a = await tenant('g@example.com'); const v = visitor(); const day = dayAhead(3);
  const c = await mkCal(a, { max_guests: '2', meeting_provider: 'custom', meeting_url: 'https://meet.example.com/room-1' });
  const r = await bookAs(v, c, 1, at(day, '09:00'), { guests: 'Ann Lee <ann@example.com>\nbob@example.com' });
  assert.equal(r.statusCode, 200, r.body);
  const row = await rowOf(r.json().id);
  assert.deepEqual(JSON.parse(row.guests), [{ name: 'Ann Lee', email: 'ann@example.com' }, { name: '', email: 'bob@example.com' }]);
  assert.equal(row.meeting_url, 'https://meet.example.com/room-1'); assert.equal(row.meeting_status, 'ready'); assert.equal(r.json().meeting_url, 'https://meet.example.com/room-1');
  assert.equal((await bookAs(v, c, 2, at(day, '10:00'), { guests: 'a@example.com\nb@example.com\nc@example.com' })).statusCode, 400, 'three guests on a limit of two');
  assert.equal((await bookAs(v, c, 3, at(day, '10:00'), { guests: 'not an email' })).statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointments WHERE workspace_id=?', [a.workspaceId])).n), 1);
  const none = await mkCal(a, { name: 'No guests' });
  assert.equal((await bookAs(v, none, 4, at(day, '09:00'), { guests: 'a@example.com' })).statusCode, 400);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, meeting_provider: 'custom', meeting_url: 'http://insecure.example' })).statusCode, 400);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, max_guests: '99' })).statusCode, 400);
  assert.equal((await a.read('calendars', '&tab=list')).extra.appointments[0].guests.length, 2);
  // Zoom, no keys: the booking is saved without a link and says why.
  const z = await mkCal(a, { name: 'Zoom calendar', meeting_provider: 'zoom' });
  const rz = await bookAs(v, z, 5, at(day, '11:00'));
  assert.equal(rz.statusCode, 200); const zrow = await rowOf(rz.json().id);
  assert.equal(zrow.meeting_status, 'needs_key'); assert.equal(zrow.meeting_url, null);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM jobs WHERE type='crm_meeting_link'")).n), 0, 'no job while there are no keys');
  // With a working Zoom the link is made once, a second run changes nothing, a cancelled booking gets none.
  const calls = [];
  const zoom = { createMeeting: async (x) => { calls.push(x); return { id: '1', join_url: `https://zoom.us/j/${calls.length}` }; } };
  await q("UPDATE crm_appointments SET meeting_status='pending' WHERE id=?", [zrow.id]);
  assert.deepEqual(await meetings.makeMeetingLink(zrow.id, a.workspaceId, { zoom }), { status: 'ready', provider: 'zoom' });
  assert.equal((await rowOf(zrow.id)).meeting_url, 'https://zoom.us/j/1');
  assert.deepEqual(await meetings.makeMeetingLink(zrow.id, a.workspaceId, { zoom }), { skipped: 'nothing to do' }); assert.equal(calls.length, 1);
  assert.equal(calls[0].timezone, TZ); assert.equal(calls[0].minutes, 60);
  assert.deepEqual(await meetings.makeMeetingLink(zrow.id, 999999, { zoom }), { skipped: 'gone' }, 'a booking of another workspace is not found');
  const rz2 = await bookAs(v, z, 6, at(day, '13:00'));
  await q("UPDATE crm_appointments SET status='cancelled' WHERE id=?", [rz2.json().id]);
  assert.deepEqual(await meetings.makeMeetingLink(rz2.json().id, a.workspaceId, { zoom }), { skipped: 'nothing to do' });
  // A Zoom refusal is recorded, not thrown; trying again queues a job for a booking of this project only.
  const rz3 = await bookAs(v, z, 7, at(day, '15:00'));
  const { ZoomError } = await import('../src/integrations/zoom.js');
  const res = await meetings.makeMeetingLink(rz3.json().id, a.workspaceId, { zoom: { createMeeting: async () => { throw new ZoomError('Zoom 429: slow', { kind: 'rate' }); } } });
  assert.equal(res.status, 'failed'); assert.equal((await rowOf(rz3.json().id)).meeting_status, 'failed');
  const b = await tenant('other@example.com');
  assert.equal(await meetings.retryMeetingLink(b.scope, rz3.json().id), null, 'another workspace cannot retry it');
  assert.deepEqual(await meetings.retryMeetingLink(a.scope, rz3.json().id), { status: 'pending' });
  assert.equal(Number((await one("SELECT COUNT(*) n FROM jobs WHERE type='crm_meeting_link' AND workspace_id=?", [a.workspaceId])).n), 1);
});

test('rentals: priced from the owner\'s own numbers, nights never overlap, the same key replays, the public page is scoped to its token', async () => {
  const a = await tenant('rent@example.com'); const b = await tenant('other@example.com'); const v = visitor();
  const l = await a.must('calendar-setup', { action: 'save-listing', name: 'Cabin', nightly: '150', min_nights: '2', max_nights: '7', max_guests: '4', fees: 'Cleaning | 60 | stay\nResort | 5 | night', addons: 'Firewood | 15' });
  const listing = (await rentals.listListings(a.scope))[0];
  assert.match(listing.token, /^[a-f0-9]{32}$/);
  const d = (n) => dayAhead(30 + n);
  const info = (await v.get(`/r/${listing.token}?start=${d(0)}&end=${d(3)}&guests=2&addons=1`, J)).json();
  assert.equal(info.quote.total_cents, 3 * 15000 + 6000 + 3 * 500 + 1500, '3 nights, a stay fee, a nightly fee and the add-on');
  assert.equal((await v.get(`/r/${listing.token}?start=${d(0)}&end=${d(1)}`, J)).json().error, 'This listing needs at least 2 nights');
  const c = await a.must('contacts', { action: 'create', name: 'Gil Guest', email: 'gil@example.com' });
  const key = randomUUID();
  const stay = await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: d(0), end: d(3), guests: '2', addon_ids: '1', request_key: key });
  assert.equal(stay.total_cents, info.quote.total_cents); assert.equal(stay.status, 'confirmed');
  assert.equal((await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: d(0), end: d(3), guests: '2', addon_ids: '1', request_key: key })).id, stay.id, 'same key, same stay');
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: d(0), end: d(4), guests: '2', request_key: key })).statusCode, 409, 'same key, a different stay');
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: d(2), end: d(5), request_key: randomUUID() })).statusCode, 409, 'overlaps the first stay');
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: d(-1), end: d(1), request_key: randomUUID() })).statusCode, 409);
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: d(3), end: d(5), request_key: randomUUID() })).statusCode, 200, 'checking in the day the last guest leaves is fine');
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: d(10), end: d(11), request_key: randomUUID() })).statusCode, 409, 'one night is under the minimum');
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: d(10), end: d(12), guests: '9', request_key: randomUUID() })).statusCode, 409, 'too many guests');
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: dayAhead(-10), end: dayAhead(-7), request_key: randomUUID() })).statusCode, 409, 'in the past');
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start: '2026-02-30', end: '2026-03-02', request_key: randomUUID() })).statusCode, 400);
  // Isolation: another workspace cannot book, list or cancel; its contacts cannot be used.
  const bc = await b.must('contacts', { action: 'create', name: 'Foreign', email: 'f@example.com' });
  assert.equal((await b.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: bc.id, start: d(20), end: d(22), request_key: randomUUID() })).statusCode, 404);
  assert.equal((await a.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: bc.id, start: d(20), end: d(22), request_key: randomUUID() })).statusCode, 404, 'a contact of another workspace');
  assert.equal((await b.act('calendar-setup', { action: 'cancel-stay', booking_id: stay.id })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Hijack', nightly: '1' })).statusCode, 404);
  const m = await addUser(a, 'member@example.com');
  assert.equal((await m.act('calendar-setup', { action: 'save-listing', name: 'Member listing', nightly: '1' })).statusCode, 403);
  // The public page books by token, honeypot stores nothing, an inactive listing disappears.
  const pub = await v.post(`/r/${listing.token}`, { name: 'Pat Public', email: 'pat@example.com', phone: '555', start: d(10), end: d(13), guests: '2', request_key: randomUUID() }, J);
  assert.equal(pub.statusCode, 200, pub.body); assert.equal(pub.json().total_cents, 3 * 15000 + 6000 + 3 * 500);
  assert.equal((await one("SELECT source FROM crm_contacts WHERE email='pat@example.com'")).source, 'rental');
  assert.equal((await v.post(`/r/${listing.token}`, { name: 'Bot', email: 'bot@example.com', start: d(14), end: d(16), request_key: randomUUID(), website: 'spam' }, J)).json().received, true);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_rental_bookings WHERE workspace_id=?", [a.workspaceId])).n), 3);
  assert.equal((await v.post(`/r/${listing.token}`, { name: 'X', email: 'bad', start: d(14), end: d(16), request_key: randomUUID() }, J)).statusCode, 400);
  assert.equal((await v.post(`/r/${listing.token}`, { name: 'Over', email: 'o@example.com', start: d(11), end: d(14), request_key: randomUUID() }, J)).statusCode, 409);
  assert.equal((await v.get(`/r/${'0'.repeat(32)}`, J)).statusCode, 404);
  const html = await v.get(`/r/${listing.token}?start=${d(0)}&end=${d(3)}`);
  assert.equal(html.statusCode, 200); assert.ok(html.body.includes('Cabin') && html.body.includes('Total: $'));
  // Cancel frees the nights; the public page then takes them.
  await a.must('calendar-setup', { action: 'cancel-stay', booking_id: stay.id });
  assert.equal((await v.post(`/r/${listing.token}`, { name: 'Late', email: 'late@example.com', start: d(0), end: d(3), request_key: randomUUID() }, J)).statusCode, 200);
  await a.must('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Cabin', nightly: '150', active: '0' });
  assert.equal((await v.get(`/r/${listing.token}`, J)).statusCode, 404);
});

const fakeClient = (state) => ({
  provider: state.provider, tokens: () => ({ refresh_token: 'RT' }), whoami: async () => 'me@outlook.example',
  discover: async () => ({ calendar_url: 'https://cal.example/home/', name: 'Home' }),
  busy: async () => { if (state.fail) throw state.fail; return state.busy; },
  createEvent: async (e) => { state.log.push(['create', e.title]); return `ext-${state.log.length}`; },
  updateEvent: async (id, e) => { state.log.push(['update', id, e.startMs]); },
  deleteEvent: async (id) => { state.log.push(['delete', id]); },
});

test('connected calendars: credentials are sealed, busy time blocks bookings, our own events do not, bookings are written back, a dead sign-in clears the block', async () => {
  const { OutlookError } = await import('../src/integrations/outlook-calendar.js');
  const a = await tenant('conn@example.com'); const b = await tenant('other@example.com'); const m = await addUser(a, 'member@example.com');
  const state = { provider: 'icloud', busy: [], log: [], fail: null };
  conns.setAdapterFactory(async () => fakeClient(state));
  const day = dayAhead(3); const v = visitor();
  // Connecting: an ordinary Apple password is refused before anything is stored.
  assert.equal((await a.act('calendar-setup', { action: 'connect-icloud', apple_id: 'me@icloud.com', app_password: 'my real password' })).statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_calendar_connections')).n), 0);
  assert.equal((await a.act('calendar-setup', { action: 'connect-icloud', apple_id: 'not-an-email', app_password: 'abcd-efgh-ijkl-mnop' })).statusCode, 400);
  const made = await a.must('calendar-setup', { action: 'connect-icloud', apple_id: 'me@icloud.com', app_password: 'abcd-efgh-ijkl-mnop' });
  const row = await one('SELECT * FROM crm_calendar_connections WHERE id=?', [made.id]);
  assert.ok(!row.secret.includes('abcd-efgh') && !row.secret.includes('me@icloud.com'), 'sealed');
  assert.equal(row.provider, 'icloud'); assert.equal(row.calendar_ref, 'Home');
  const view = JSON.stringify(await a.read('calendar-setup', '&tab=connections'));
  assert.ok(!view.includes('abcd-efgh') && !view.includes('"secret"'), 'the page never returns the secret');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM jobs WHERE type='crm_calendar_sync'")).n), 1, 'a first sync is queued');
  // Busy time from their calendar blocks the owner's calendar; a stranger's does not.
  const personal = await mkCal(a, { name: 'Owner calendar' });
  await q('UPDATE crm_calendars SET owner_user_id=? WHERE id=?', [a.userId, personal.id]);
  state.busy = [{ uid: 'e1', start_ms: Date.parse(at(day, '10:00')), end_ms: Date.parse(at(day, '11:00')) }, { uid: 'ours', start_ms: Date.parse(at(day, '14:00')), end_ms: Date.parse(at(day, '15:00')) }];
  await q("INSERT INTO crm_external_events (workspace_id, project_id, connection_id, appointment_id, external_id) VALUES (?,?,?,?,'ours')", [a.workspaceId, a.projectId, made.id, 1]);
  assert.deepEqual(await conns.syncConnection(made.id, a.workspaceId), { ok: true, busy: 1 }, 'the event we wrote ourselves is left out');
  const times = (await page(v, personal, `date=${day}`)).slots.items.map((s) => s.start_at);
  assert.ok(!times.includes(at(day, '10:00')) && times.includes(at(day, '14:00')) && times.includes(at(day, '09:00')));
  assert.equal((await bookAs(v, personal, 1, at(day, '10:00'))).statusCode, 409);
  assert.equal((await bookAs(v, personal, 2, at(day, '14:00'))).statusCode, 200);
  // The same busy time blocks a team member's slot on a round robin calendar.
  const rr = await mkCal(a, { name: 'Team', calendar_type: 'round_robin' });
  await a.must('calendars', { action: 'add-member', calendar_id: rr.id, user_id: a.userId });
  assert.ok(!(await page(v, rr, `date=${day}`)).slots.items.some((s) => s.start_at === at(day, '10:00')));
  // Write-back: a booking is added to their calendar, moved, and removed.
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' });
  const jobsBefore = Number((await one("SELECT COUNT(*) n FROM jobs WHERE type='crm_calendar_writeback' AND workspace_id=?", [a.workspaceId])).n);
  const appt = await a.must('calendars', { action: 'book', calendar_id: personal.id, contact_id: contact.id, start_at: at(day, '16:00'), request_key: randomUUID() });
  assert.equal(Number((await one("SELECT COUNT(*) n FROM jobs WHERE type='crm_calendar_writeback' AND workspace_id=?", [a.workspaceId])).n), jobsBefore + 1, 'a booking queues one write-back');
  assert.deepEqual((await conns.runWriteBack(appt.id, a.workspaceId, 'create')).done, ['created']);
  assert.deepEqual(state.log[0], ['create', 'Owner calendar - Pat Homeowner']);
  const link = await one('SELECT external_id FROM crm_external_events WHERE appointment_id=?', [appt.id]);
  assert.equal(link.external_id, 'ext-1');
  assert.deepEqual((await conns.runWriteBack(appt.id, a.workspaceId, 'update')).done, ['updated']);
  await a.must('calendars', { action: 'set-status', appointment_id: appt.id, status: 'cancelled' });
  assert.deepEqual((await conns.runWriteBack(appt.id, a.workspaceId, 'cancel')).done, ['deleted']);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_external_events WHERE appointment_id=?', [appt.id])).n), 0);
  assert.deepEqual(state.log.at(-1), ['delete', 'ext-1']);
  // Turning write-back off stops it; another workspace has no connection and queues nothing.
  await a.must('calendar-setup', { action: 'write-back', connection_id: made.id, write_back: '0' });
  assert.equal((await conns.runWriteBack(appt.id, a.workspaceId, 'create')).done.length, 0);
  assert.equal(await conns.writeBackJob(b.workspaceId, 1, 'create'), null);
  // A dead sign-in marks the connection and removes the busy time instead of blocking bookings forever.
  state.fail = new OutlookError('Outlook access was removed.', { kind: 'revoked' });
  const dead = await conns.syncConnection(made.id, a.workspaceId);
  assert.equal(dead.ok, false); assert.equal(dead.kind, 'revoked');
  assert.equal((await one('SELECT status FROM crm_calendar_connections WHERE id=?', [made.id])).status, 'revoked');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_external_busy WHERE workspace_id=?', [a.workspaceId])).n), 0);
  assert.ok((await page(v, personal, `date=${day}`)).slots.items.some((s) => s.start_at === at(day, '10:00')));
  assert.equal((await conns.syncConnection(made.id, a.workspaceId)).skipped, 'not active', 'a revoked connection is not synced again');
  assert.equal((await a.act('calendar-setup', { action: 'sync-now', connection_id: made.id })).statusCode, 409);
  // Only the person who connected it (or an admin) disconnects it; another workspace sees nothing.
  assert.equal((await m.act('calendar-setup', { action: 'disconnect', connection_id: made.id })).statusCode, 403);
  assert.equal((await b.act('calendar-setup', { action: 'disconnect', connection_id: made.id })).statusCode, 404);
  assert.equal((await m.read('calendar-setup', '&tab=connections')).extra.connections.length, 0, 'a member sees only their own connections');
  await a.must('calendar-setup', { action: 'disconnect', connection_id: made.id });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_calendar_connections')).n), 0);
});

test('outlook sign-in: needs the Microsoft keys, the state is signed and expires, the token is stored sealed', async () => {
  const a = await tenant('ms@example.com');
  const noKeys = await a.b.get(`/connect/microsoft?project=${a.projectId}`);
  assert.equal(noKeys.statusCode, 302); assert.match(decodeURIComponent(noKeys.headers.location), /Microsoft app keys are not set/);
  const st = conns.outlookState(a.scope);
  assert.deepEqual(conns.readOutlookState(st), { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId });
  const [p, mac] = st.split('.');
  assert.throws(() => conns.readOutlookState(`${p}.${mac.slice(0, -2)}xx`), (e) => e.statusCode === 400);
  assert.throws(() => conns.readOutlookState(`${Buffer.from(JSON.stringify({ w: 999, p: 1, u: 1, exp: Date.now() + 99999 })).toString('base64url')}.${mac}`), (e) => e.statusCode === 400, 'a forged state fails');
  assert.throws(() => conns.readOutlookState(conns.outlookState(a.scope, Date.now() - 11 * 60000)), (e) => /expired/.test(e.message));
  assert.throws(() => conns.readOutlookState(''), (e) => e.statusCode === 400);
  conns.setAdapterFactory(async () => ({ provider: 'outlook', whoami: async () => 'pat@outlook.example', tokens: () => ({ refresh_token: 'REFRESH-SECRET', access_token: 'A', expires_at: Date.now() + 1000000 }), busy: async () => [] }));
  const done = await conns.connectOutlook(a.scope, { code: 'abc', redirectUri: 'https://x/cb' });
  const row = await one('SELECT * FROM crm_calendar_connections WHERE id=?', [done.id]);
  assert.equal(row.account_label, 'pat@outlook.example'); assert.ok(!row.secret.includes('REFRESH-SECRET'));
  const back = await a.b.get(`/connect/microsoft/callback?state=${encodeURIComponent(st)}&error=access_denied`);
  assert.equal(back.statusCode, 302); assert.match(decodeURIComponent(back.headers.location), /cancelled/);
  const b = await tenant('other@example.com');
  const wrong = await b.b.get(`/connect/microsoft/callback?state=${encodeURIComponent(st)}&code=x`);
  assert.equal(wrong.statusCode, 400, 'the state belongs to another login');
});

test('pages render: setup tabs, the public booking menu, and escaping', async () => {
  const a = await tenant('pages@example.com'); const v = visitor();
  const { c, inspect } = await serviceSetup(a, { resource: 1 });
  await a.must('calendar-setup', { action: 'save-service', service_id: inspect.id, name: '<b>Roof</b> inspection' });
  for (const [tab, text] of [['services', 'Add a service'], ['resources', 'Add a room or equipment'], ['events', 'No event calendar yet'], ['rentals', 'Add a listing'], ['connections', 'Connect iCloud']]) {
    const r = await a.b.get(`/crm/calendar-setup?project=${a.projectId}&tab=${tab}`);
    assert.equal(r.statusCode, 200, tab); assert.ok(r.body.includes(text), `${tab} shows "${text}"`);
  }
  assert.ok((await a.b.get(`/crm/calendar-setup?project=${a.projectId}&tab=connections`)).body.includes('no Microsoft app keys'), 'says Outlook is built but off');
  const html = await v.get(`${c.path}?service=${inspect.id}&date=${dayAhead(3)}`);
  assert.equal(html.statusCode, 200); assert.ok(html.body.includes('&lt;b&gt;Roof&lt;/b&gt; inspection') && !html.body.includes('<b>Roof</b>'));
  assert.ok(html.body.includes('$125.00'));
  assert.ok((await a.b.get(`/crm/calendars?project=${a.projectId}&tab=settings&calendar=${c.id}`)).body.includes('Video meeting'));
});
