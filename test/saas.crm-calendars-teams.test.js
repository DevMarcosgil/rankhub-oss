// GHL parity lane 4 (REA evidence ev_d9c518af..., ev_90943c7d..., ev_b0473bd0..., ev_989b3c4c...; inner calendar behavior from the
// help inventory GHL-051..058): round-robin and collective teams, recurring appointments, class seats, custom booking
// questions and booking-window rules, on top of the B2 calendars. Includes workspace isolation and daylight-saving edges.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const cal = await import('../src/crm/calendar.js');
const { addDays, addMonths } = await import('../src/crm/calendar-rules.js');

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
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, act, must };
}
async function addUser(t, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member']);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map(day => ({ day, start: 540, end: 1020 })));
const dayAhead = (n) => addDays(cal.localDate(Date.now(), TZ), n); // calendar-date arithmetic: never moves with daylight saving
const at = (day, hhmm) => cal.localToIso(day, hhmm, TZ);
const base = { timezone: TZ, duration_minutes: 60, availability: everyDay, lead_minutes: 0, slot_interval_minutes: 60, buffer_minutes: 0 };
const mkCal = (t, extra) => t.must('calendars', { action: 'create-calendar', name: 'Calendar', ...base, ...extra });
const visitor = () => createBrowser(app);
const bookAs = (v, c, n, start, extra = {}) => v.post(c.path, { name: `Visitor ${n}`, email: `visitor${n}@example.com`, phone: '555-0100', start_at: start, request_key: randomUUID(), ...extra }, { accept: 'application/json' });
const slotsOn = async (v, c, day) => (await v.get(`${c.path}?date=${day}`, { accept: 'application/json' })).json().slots.items;
const assignedOf = async (id) => { const r = await one('SELECT assigned_user_id AS u FROM crm_appointments WHERE id=?', [id]); return r.u == null ? null : Number(r.u); };

test('round robin: bookings spread across free members, a busy member is skipped, a full time is refused', async () => {
  const a = await tenant('rr@example.com'); const u2 = await addUser(a, 'rr2@example.com');
  const c = await mkCal(a, { calendar_type: 'round_robin' });
  const day = dayAhead(3); const v = visitor();
  // With no members the calendar books like a personal one (so calendars labelled before this keep working).
  assert.equal((await slotsOn(v, c, day)).length, 8);
  await a.must('calendars', { action: 'add-member', calendar_id: c.id, user_id: a.userId });
  await a.must('calendars', { action: 'add-member', calendar_id: c.id, user_id: u2.userId });
  const r1 = await bookAs(v, c, 1, at(day, '10:00')); assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(await assignedOf(r1.json().id), a.userId, 'nobody booked yet: the first member');
  assert.ok((await slotsOn(v, c, day)).some(s => s.start_at === at(day, '10:00')), 'one member is still free at 10:00');
  const r2 = await bookAs(v, c, 2, at(day, '10:00')); assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(await assignedOf(r2.json().id), u2.userId, 'the first member is busy, so the second takes it');
  assert.ok(!(await slotsOn(v, c, day)).some(s => s.start_at === at(day, '10:00')), 'both members busy: the time disappears');
  assert.equal((await bookAs(v, c, 3, at(day, '10:00'))).statusCode, 409);
  // 11:00: the member who went longest without a booking (the first) takes it, then the other.
  const r4 = await bookAs(v, c, 4, at(day, '11:00')); assert.equal(await assignedOf(r4.json().id), a.userId);
  const r5 = await bookAs(v, c, 5, at(day, '11:00')); assert.equal(await assignedOf(r5.json().id), u2.userId);
  const attendees = await q('SELECT user_id FROM crm_appointment_attendees WHERE appointment_id=?', [r1.json().id]);
  assert.deepEqual(attendees.map(x => Number(x.user_id)), [a.userId]);
  // A cancelled booking frees the member.
  await v.post(`${c.path}/manage/${r1.json().id}`, { t: new URL(r1.json().manage_path, 'http://x').searchParams.get('t'), action: 'cancel' }, { accept: 'application/json' });
  assert.equal((await bookAs(v, c, 6, at(day, '10:00'))).statusCode, 200);
});

test('round robin: equal distribution vs longest-since-last, member hours, and busy time on other calendars', async () => {
  const a = await tenant('rr@example.com'); const u2 = await addUser(a, 'rr2@example.com');
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' });
  const day = dayAhead(3);
  const lr = await mkCal(a, { calendar_type: 'round_robin', name: 'Least recent' });
  const eq = await mkCal(a, { calendar_type: 'round_robin', rr_mode: 'equal', name: 'Equal' });
  for (const c of [lr, eq]) for (const u of [a, u2]) await a.must('calendars', { action: 'add-member', calendar_id: c.id, user_id: u.userId });
  const dayOf = new Map([[lr.id, day], [eq.id, dayAhead(4)]]); // member busy time is workspace-wide, so the two calendars use different days
  const staffBook = (c, hhmm, extra = {}) => a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(dayOf.get(c.id), hhmm), request_key: randomUUID(), ...extra });
  for (const c of [lr, eq]) {
    // Staff can pin a member: first, second, then the other member.
    await staffBook(c, '09:00', { assigned_user_id: a.userId });
    await staffBook(c, '10:00', { assigned_user_id: a.userId });
    await staffBook(c, '11:00', { assigned_user_id: u2.userId });
  }
  const next = async (c) => assignedOf((await staffBook(c, '13:00')).id);
  assert.equal(await next(lr), a.userId, 'least recent: the first member last booked before the second');
  assert.equal(await next(eq), u2.userId, 'equal: the second member has fewer bookings (1 against 2)');
  // Pinning a member who is busy is refused.
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: lr.id, contact_id: contact.id, start_at: at(day, '09:00'), assigned_user_id: a.userId, request_key: randomUUID() })).statusCode, 409);

  // A member's own hours: the second member only works afternoons.
  const hours = await mkCal(a, { calendar_type: 'round_robin', name: 'Hours' });
  await a.must('calendars', { action: 'add-member', calendar_id: hours.id, user_id: u2.userId, availability: JSON.stringify([0, 1, 2, 3, 4, 5, 6].map(d => ({ day: d, start: 780, end: 1020 }))) });
  const v = visitor();
  const morning = (await slotsOn(v, hours, day)).map(s => s.start_at);
  assert.ok(!morning.includes(at(day, '10:00')) && morning.includes(at(day, '13:00')) && morning.includes(at(day, '16:00')));
  assert.equal((await bookAs(v, hours, 1, at(day, '10:00'))).statusCode, 409);

  // Busy time on any calendar of the workspace counts: member A has a personal-calendar job at 14:00.
  const personal = await mkCal(a, { name: 'Personal' });
  await a.must('calendars', { action: 'book', calendar_id: personal.id, contact_id: contact.id, start_at: at(day, '14:00'), assigned_user_id: a.userId, request_key: randomUUID() });
  const rr = await mkCal(a, { calendar_type: 'round_robin', name: 'RR 2' });
  for (const u of [a, u2]) await a.must('calendars', { action: 'add-member', calendar_id: rr.id, user_id: u.userId });
  const x = await bookAs(v, rr, 2, at(day, '14:00')); assert.equal(await assignedOf(x.json().id), u2.userId, 'member A is busy elsewhere');
  assert.equal((await bookAs(v, rr, 3, at(day, '14:00'))).statusCode, 409);
  // Rescheduling keeps the member when they are free, else another free member takes it.
  const moved = await v.post(`${rr.path}/manage/${x.json().id}`, { t: new URL(x.json().manage_path, 'http://x').searchParams.get('t'), action: 'reschedule', start_at: at(day, '15:00'), expected_start_at: at(day, '14:00') }, { accept: 'application/json' });
  assert.equal(moved.statusCode, 200, moved.body); assert.equal(await assignedOf(x.json().id), u2.userId);
});

test('collective: a time is offered only when every member is free; the booking uses all of them', async () => {
  const a = await tenant('col@example.com'); const u2 = await addUser(a, 'col2@example.com');
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' });
  const day = dayAhead(3); const v = visitor();
  const col = await mkCal(a, { calendar_type: 'collective', name: 'Walkthrough' });
  for (const u of [a, u2]) await a.must('calendars', { action: 'add-member', calendar_id: col.id, user_id: u.userId });
  const personal = await mkCal(a, { name: 'Personal' });
  await a.must('calendars', { action: 'book', calendar_id: personal.id, contact_id: contact.id, start_at: at(day, '10:00'), assigned_user_id: u2.userId, request_key: randomUUID() });
  const starts = (await slotsOn(v, col, day)).map(s => s.start_at);
  assert.ok(starts.includes(at(day, '09:00')) && starts.includes(at(day, '11:00')));
  assert.ok(!starts.includes(at(day, '10:00')), 'the second member is busy at 10:00');
  assert.equal((await bookAs(v, col, 1, at(day, '10:00'))).statusCode, 409);
  const r = await bookAs(v, col, 2, at(day, '11:00')); assert.equal(r.statusCode, 200, r.body);
  const id = r.json().id;
  assert.deepEqual((await q('SELECT user_id FROM crm_appointment_attendees WHERE appointment_id=? ORDER BY user_id', [id])).map(x => Number(x.user_id)), [a.userId, u2.userId].sort((x, y) => x - y));
  assert.equal(await assignedOf(id), null);
  assert.equal((await bookAs(v, col, 3, at(day, '11:00'))).statusCode, 409, 'both members are now busy');
  // Moving it onto a time one member cannot make is refused; a free time works and keeps both attendees.
  const t = new URL(r.json().manage_path, 'http://x').searchParams.get('t');
  const bad = await v.post(`${col.path}/manage/${id}`, { t, action: 'reschedule', start_at: at(day, '10:00'), expected_start_at: at(day, '11:00') }, { accept: 'application/json' });
  assert.equal(bad.statusCode, 409);
  const good = await v.post(`${col.path}/manage/${id}`, { t, action: 'reschedule', start_at: at(day, '12:00'), expected_start_at: at(day, '11:00') }, { accept: 'application/json' });
  assert.equal(good.statusCode, 200, good.body);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointment_attendees WHERE appointment_id=?', [id])).n), 2);
  // Re-opening a cancelled collective booking is refused when a member has been booked meanwhile.
  await a.must('calendars', { action: 'set-status', appointment_id: id, status: 'cancelled' });
  await a.must('calendars', { action: 'book', calendar_id: personal.id, contact_id: contact.id, start_at: at(day, '12:00'), assigned_user_id: a.userId, request_key: randomUUID() });
  assert.equal((await a.act('calendars', { action: 'set-status', appointment_id: id, status: 'confirmed' })).statusCode, 409);
});

test('team members: only workspace users, only team calendars, owner or admin only, other workspaces cannot touch them', async () => {
  const a = await tenant('iso-a@example.com'); const b = await tenant('iso-b@example.com'); const m = await addUser(a, 'plain@example.com');
  const rr = await mkCal(a, { calendar_type: 'round_robin' }); const personal = await mkCal(a, { name: 'Personal' });
  assert.equal((await a.act('calendars', { action: 'add-member', calendar_id: rr.id, user_id: b.userId })).statusCode, 400, 'a user of another workspace');
  assert.equal((await a.act('calendars', { action: 'add-member', calendar_id: personal.id, user_id: a.userId })).statusCode, 400, 'a personal calendar has no team');
  assert.equal((await m.act('calendars', { action: 'add-member', calendar_id: rr.id, user_id: m.userId })).statusCode, 403, 'members cannot edit teams');
  assert.equal((await b.act('calendars', { action: 'add-member', calendar_id: rr.id, user_id: b.userId })).statusCode, 404, 'another workspace cannot reach the calendar');
  await a.must('calendars', { action: 'add-member', calendar_id: rr.id, user_id: a.userId });
  assert.equal((await b.act('calendars', { action: 'remove-member', calendar_id: rr.id, user_id: a.userId })).statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_calendar_members')).n), 1);
  // A deactivated member stops receiving bookings.
  await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [a.userId]);
  assert.equal((await slotsOn(visitor(), rr, dayAhead(3))).length, 8, 'with no active member the calendar books like a personal one');
});

test('recurring: a weekly series keeps its local time across daylight saving, books all-or-nothing, replays safely', async () => {
  const a = await tenant('rec@example.com');
  const c = await mkCal(a, { duration_minutes: 30, slot_interval_minutes: 30 });
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' });
  const day = dayAhead(3); const key = randomUUID();
  const payload = { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(day, '09:00'), repeat_freq: 'weekly', repeat_count: '52', request_key: key };
  const first = await a.must('calendars', payload);
  assert.equal(first.series.count, 52);
  const rows = await q('SELECT id, start_ms, series_index FROM crm_appointments ORDER BY series_index');
  assert.equal(rows.length, 52); assert.deepEqual(rows.map(r => Number(r.series_index)), Array.from({ length: 52 }, (_, i) => i + 1));
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  for (const r of rows) assert.equal(local.format(new Date(Number(r.start_ms))), '09:00');
  const utcHours = new Set(rows.map(r => new Date(Number(r.start_ms)).getUTCHours()));
  assert.deepEqual([...utcHours].sort((x, y) => x - y), [13, 14], 'a year of weekly 9:00s crosses a daylight saving change');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointment_series')).n), 1);
  // The same request again returns the same series and creates nothing.
  const again = await a.must('calendars', payload);
  assert.equal(again.id, first.id); assert.equal(again.series.count, 52);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointments')).n), 52);
  assert.equal((await a.act('calendars', { ...payload, repeat_count: '10' })).statusCode, 409, 'the key was used for a different series');
  const events = await q("SELECT action FROM crm_activity WHERE action='appointment.booked'");
  assert.equal(events.length, 52);
});

test('recurring: one blocked or taken occurrence refuses the whole series; bad repeat input is refused', async () => {
  const a = await tenant('rec@example.com');
  const c = await mkCal(a);
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' });
  const day = dayAhead(3); const third = addDays(day, 14);
  await a.must('calendars', { action: 'add-block', calendar_id: c.id, start_date: third, start_time: '09:30', end_date: third, end_time: '10:30', reason: 'Crew training' });
  const r = await a.act('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(day, '10:00'), repeat_freq: 'weekly', repeat_count: '4', request_key: randomUUID() });
  assert.equal(r.statusCode, 409); assert.match(r.json().error, /Occurrence 3/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointments')).n), 0, 'nothing was saved');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointment_series')).n), 0);
  for (const bad of [{ repeat_freq: 'yearly', repeat_count: '3' }, { repeat_freq: 'weekly', repeat_count: '1' }, { repeat_freq: 'weekly', repeat_count: '99' }, { repeat_freq: 'weekly', repeat_count: '3', repeat_interval: '0' }]) {
    assert.equal((await a.act('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(day, '10:00'), request_key: randomUUID(), ...bad })).statusCode, 400, JSON.stringify(bad));
  }
  // Monthly keeps the day of month.
  const m = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(day, '15:00'), repeat_freq: 'monthly', repeat_count: '3', request_key: randomUUID() });
  const dates = (await q('SELECT start_ms FROM crm_appointments WHERE series_id=? ORDER BY start_ms', [m.series.id])).map(x => cal.localDate(Number(x.start_ms), TZ));
  assert.deepEqual(dates, [day, addMonths(day, 1), addMonths(day, 2, Number(day.slice(8)))]);
});

test('recurring: cancel one occurrence, or this and every later one; public manage link does the same', async () => {
  const a = await tenant('rec@example.com');
  const c = await mkCal(a, { recurrence_max: 3 });
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' });
  const day = dayAhead(3);
  const s = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(day, '09:00'), repeat_freq: 'daily', repeat_count: '5', request_key: randomUUID() });
  const ids = s.series.occurrences.map(o => o.id);
  const statuses = async () => (await q('SELECT status FROM crm_appointments ORDER BY series_index')).map(r => r.status);
  await a.must('calendars', { action: 'set-status', appointment_id: ids[1], status: 'cancelled' });
  assert.deepEqual(await statuses(), ['confirmed', 'cancelled', 'confirmed', 'confirmed', 'confirmed'], 'one occurrence only');
  const res = await a.must('calendars', { action: 'set-status', appointment_id: ids[2], status: 'cancelled', scope: 'series' });
  assert.equal(res.cancelled, 3, 'this and the two after it; the earlier ones stay');
  assert.deepEqual(await statuses(), ['confirmed', 'cancelled', 'cancelled', 'cancelled', 'cancelled']);
  assert.equal((await q("SELECT 1 FROM crm_activity WHERE action='appointment.cancelled'")).length, 4);

  // Public: a visitor may repeat only where the calendar allows it, up to its limit.
  const off = await mkCal(a, { name: 'No repeats' });
  const v = visitor(); const d2 = dayAhead(5);
  assert.equal((await bookAs(v, off, 1, at(d2, '09:00'), { repeat_freq: 'weekly', repeat_count: 2 })).statusCode, 400, 'repeats are off by default');
  assert.equal((await bookAs(v, c, 2, at(d2, '09:00'), { repeat_freq: 'weekly', repeat_count: 4 })).statusCode, 400, 'over the calendar limit');
  const r = await bookAs(v, c, 3, at(d2, '09:00'), { repeat_freq: 'weekly', repeat_count: 3 }); assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().series.count, 3);
  const [, id] = /\/manage\/(\d+)/.exec(r.json().manage_path); const t = new URL(r.json().manage_path, 'http://x').searchParams.get('t');
  const page = (await v.get(`${c.path}/manage/${id}?t=${t}`, { accept: 'application/json' })).json();
  assert.equal(page.series_upcoming, 3);
  const html = await v.get(`${c.path}/manage/${id}?t=${t}`); assert.match(html.body, /Cancel this and the 2 later repeats/);
  const cx = await v.post(`${c.path}/manage/${id}`, { t, action: 'cancel', scope: 'series' }, { accept: 'application/json' });
  assert.equal(cx.json().cancelled, 3);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_appointments WHERE series_id=? AND status<>'cancelled'", [r.json().series.id])).n), 0);
});

test('recurring: another workspace cannot cancel or read a series', async () => {
  const a = await tenant('rec-a@example.com'); const b = await tenant('rec-b@example.com');
  const c = await mkCal(a); const contact = await a.must('contacts', { action: 'create', name: 'Pat' });
  const s = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(dayAhead(3), '09:00'), repeat_freq: 'daily', repeat_count: '3', request_key: randomUUID() });
  assert.equal((await b.act('calendars', { action: 'set-status', appointment_id: s.series.occurrences[0].id, status: 'cancelled', scope: 'series' })).statusCode, 404);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_appointments WHERE status='cancelled'")).n), 0);
});

test('class: seats are counted per session, a full or overlapping session is closed, cancelling gives seats back', async () => {
  const a = await tenant('class@example.com');
  const c = await mkCal(a, { calendar_type: 'class', capacity: 3, slot_interval_minutes: 30 });
  const day = dayAhead(3); const v = visitor();
  const item = async (hhmm) => (await slotsOn(v, c, day)).find(s => s.start_at === at(day, hhmm));
  assert.equal((await item('10:00')).seats_left, 3);
  const r1 = await bookAs(v, c, 1, at(day, '10:00'), { seats: 2 }); assert.equal(r1.statusCode, 200, r1.body);
  assert.equal((await item('10:00')).seats_left, 1);
  assert.equal(await item('10:30'), undefined, 'a different start inside the session is closed');
  const over = await bookAs(v, c, 2, at(day, '10:00'), { seats: 2 }); assert.equal(over.statusCode, 409); assert.match(over.json().error, /Only 1 seat left/);
  assert.equal((await bookAs(v, c, 2, at(day, '10:00'), { seats: 4 })).statusCode, 400, 'more than the class holds');
  assert.equal((await bookAs(v, c, 2, at(day, '10:30'))).statusCode, 409, 'overlapping a running session');
  const r2 = await bookAs(v, c, 3, at(day, '10:00')); assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(await item('10:00'), undefined, 'full');
  const full = await bookAs(v, c, 4, at(day, '10:00')); assert.equal(full.statusCode, 409); assert.match(full.json().error, /class is full/);
  assert.equal(Number((await one('SELECT SUM(seats) n FROM crm_appointments')).n), 3);
  // Cancel the two-seat booking: its seats come back.
  await v.post(`${c.path}/manage/${r1.json().id}`, { t: new URL(r1.json().manage_path, 'http://x').searchParams.get('t'), action: 'cancel' }, { accept: 'application/json' });
  assert.equal((await item('10:00')).seats_left, 2);
  // A calendar that is not a class takes one seat at a time.
  const single = await mkCal(a, { name: 'Single' });
  assert.equal((await bookAs(v, single, 5, at(day, '10:00'), { seats: 2 })).statusCode, 400);
});

test('class: the daily limit counts sessions, so joining a session already on the day is always allowed', async () => {
  const a = await tenant('class@example.com');
  const c = await mkCal(a, { calendar_type: 'class', capacity: 5, max_per_day: 1 });
  const day = dayAhead(3); const v = visitor();
  assert.equal((await bookAs(v, c, 1, at(day, '10:00'))).statusCode, 200);
  assert.equal((await bookAs(v, c, 2, at(day, '10:00'))).statusCode, 200, 'same session');
  const second = await bookAs(v, c, 3, at(day, '13:00')); assert.equal(second.statusCode, 409); assert.match(second.json().error, /fully booked/);
  const starts = (await slotsOn(v, c, day)).map(s => s.start_at);
  assert.deepEqual(starts, [at(day, '10:00')], 'only the running session is offered');
});

test('class seats are workspace-scoped: another workspace calendar with the same time is unaffected', async () => {
  const a = await tenant('class-a@example.com'); const b = await tenant('class-b@example.com');
  const ca = await mkCal(a, { calendar_type: 'class', capacity: 2 }); const cb = await mkCal(b, { calendar_type: 'class', capacity: 2 });
  const day = dayAhead(3); const v = visitor();
  await bookAs(v, ca, 1, at(day, '10:00'), { seats: 2 });
  assert.equal((await slotsOn(v, cb, day)).find(s => s.start_at === at(day, '10:00')).seats_left, 2);
});

test('booking questions: required and choice answers are enforced for visitors and stored with the appointment', async () => {
  const a = await tenant('q@example.com');
  const c = await mkCal(a);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, questions: 'Same\nsame' })).statusCode, 400);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, questions: 'Roof age*: Under 10 years, 10 to 20 years, Over 20 years\nGate code' });
  const v = visitor(); const day = dayAhead(3);
  const page = (await v.get(`${c.path}?date=${day}`, { accept: 'application/json' })).json();
  assert.deepEqual(page.questions.map(x => [x.id, x.label, x.required, x.options.length]), [['q1', 'Roof age', true, 3], ['q2', 'Gate code', false, 0]]);
  assert.match((await v.get(`${c.path}?date=${day}`)).body, /name="q1"/);
  const miss = await bookAs(v, c, 1, at(day, '10:00')); assert.equal(miss.statusCode, 400); assert.match(miss.json().error, /Please answer: Roof age/);
  assert.equal((await bookAs(v, c, 1, at(day, '10:00'), { q1: 'Never' })).statusCode, 400);
  const good = await bookAs(v, c, 1, at(day, '10:00'), { q1: 'Over 20 years', q2: '4455' }); assert.equal(good.statusCode, 200, good.body);
  const list = await a.b.get(`/crm/calendars?format=json&project=${a.projectId}&tab=list&from=${day}`);
  const appt = list.json().extra.appointments.find(x => x.id === good.json().id);
  assert.deepEqual(appt.answers, [{ id: 'q1', label: 'Roof age', value: 'Over 20 years' }, { id: 'q2', label: 'Gate code', value: '4455' }]);
  // Staff can book without answering; clearing the questions removes them from the page.
  const contact = await a.must('contacts', { action: 'create', name: 'Pat' });
  await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(day, '12:00'), request_key: randomUUID() });
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, questions: '' });
  assert.equal((await bookAs(v, c, 9, at(day, '14:00'))).statusCode, 200);
});

test('booking window: minimum notice, how far ahead, and first/last bookable date', async () => {
  const a = await tenant('win@example.com');
  const c = await mkCal(a);
  const contact = await a.must('contacts', { action: 'create', name: 'Pat' });
  const book = (day, hhmm) => a.act('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at(day, hhmm), request_key: randomUUID() });
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, lead_minutes: 2 * 1440, max_advance_days: 6 });
  let r = await book(dayAhead(1), '10:00'); assert.equal(r.statusCode, 409); assert.match(r.json().error, /minimum notice/);
  r = await book(dayAhead(10), '10:00'); assert.equal(r.statusCode, 409); assert.match(r.json().error, /more than 6 days ahead/);
  assert.equal((await book(dayAhead(4), '10:00')).statusCode, 200);
  assert.equal((await slotsOn(visitor(), c, dayAhead(10))).length, 0, 'days past the window show no times');
  // 0 puts back the one-year limit.
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, max_advance_days: 0, lead_minutes: 0 });
  assert.equal((await book(dayAhead(10), '10:00')).statusCode, 200);
  // A fixed date range.
  const from = dayAhead(20); const to = dayAhead(22);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, range_start: to, range_end: from })).statusCode, 400, 'last date before the first');
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, range_start: 'soon' })).statusCode, 400);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, range_start: from, range_end: to });
  r = await book(dayAhead(19), '10:00'); assert.equal(r.statusCode, 409); assert.match(r.json().error, /outside the days/);
  assert.equal((await book(from, '10:00')).statusCode, 200);
  assert.equal((await book(to, '10:00')).statusCode, 200);
  assert.equal((await book(dayAhead(23), '10:00')).statusCode, 409);
  assert.equal((await slotsOn(visitor(), c, dayAhead(19))).length, 0);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, range_start: '', range_end: '' });
  assert.equal((await book(dayAhead(23), '10:00')).statusCode, 200, 'the range can be cleared');
});

test('the calendars page renders the new settings, team and repeat controls', async () => {
  const a = await tenant('ui@example.com');
  await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' });
  const rr = await mkCal(a, { calendar_type: 'round_robin', name: 'Estimates' });
  await a.must('calendars', { action: 'add-member', calendar_id: rr.id, user_id: a.userId });
  const settings = await a.b.get(`/crm/calendars?project=${a.projectId}&tab=settings&calendar=${rr.id}`);
  assert.equal(settings.statusCode, 200);
  for (const t of ['Team', 'name="questions"', 'name="max_advance_days"', 'name="capacity"', 'name="rr_mode"', 'name="recurrence_max"', 'ui@example.com']) assert.ok(settings.body.includes(t), t);
  const view = await a.b.get(`/crm/calendars?project=${a.projectId}&book=1&calendar=${rr.id}&date=${dayAhead(3)}`);
  assert.equal(view.statusCode, 200); assert.match(view.body, /name="repeat_freq"/);
  const row = await cal.readCalendar({ workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId }, rr.id);
  assert.equal(row.booking_secret, undefined);
  assert.equal(row.rr_mode, 'least_recent'); assert.deepEqual(row.questions, []);
});
