// GHL lane batch B2: calendars, availability (time zones, buffers, notice, daily limit), staff booking, public booking
// with idempotent receipts, capability-protected cancel/reschedule, blocked time, statuses, tenant isolation, and the
// GoHighLevel-style page (Calendar View | Appointment List | Calendar Settings).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const cal = await import('../src/crm/calendar.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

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
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
// A weekday at least 3 days ahead, as YYYY-MM-DD (New York date).
function nextWeekday(minDays = 3) {
  let d = new Date(Date.now() + minDays * 86400000);
  while ([0, 6].includes(d.getUTCDay())) d = new Date(d.getTime() + 86400000);
  return d.toISOString().slice(0, 10);
}
const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map(day => ({ day, start: 540, end: 1020 })));

test('owner creates a calendar; availability honours opening hours, duration, buffers and the slot grid', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  assert.equal((await m.act('calendars', { action: 'create-calendar', name: 'Nope' })).statusCode, 403, 'members cannot create calendars');
  assert.equal((await a.act('calendars', { action: 'create-calendar', name: 'Bad tz', timezone: 'Mars/Base' })).statusCode, 400);
  const c = await a.must('calendars', { action: 'create-calendar', name: 'Roof inspection', timezone: 'America/New_York', duration_minutes: 60 });
  assert.match(c.path, /^\/b\/[a-f0-9]{32}$/);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, availability: everyDay, buffer_minutes: 30, slot_interval_minutes: 30, lead_minutes: 0 });
  const row = await cal.readCalendar(a.scope, c.id);
  assert.equal(row.booking_secret, undefined, 'the booking secret never leaves the server');
  const day = nextWeekday();
  const slots = await cal.availability({ ...(await one('SELECT * FROM crm_calendars WHERE id=?', [c.id])) }, day);
  // 9:00-17:00 in New York, 60-minute appointments on a 30-minute grid: 9:00 ... 16:00 = 15 starts.
  assert.equal(slots.items.length, 15);
  assert.match(slots.items[0].label, /9:00\s?AM/);
  // Overlapping windows on the same day are refused.
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, availability: JSON.stringify([{ day: 1, start: 540, end: 720 }, { day: 1, start: 700, end: 800 }]) })).statusCode, 400);
});

test('staff booking: conflicts and buffers block overlaps, statuses update, reschedule is stale-write safe', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('calendars', { action: 'create-calendar', name: 'Estimate', duration_minutes: 60 });
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, availability: everyDay, buffer_minutes: 30, lead_minutes: 0 });
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' });
  const day = nextWeekday();
  const at = (hhmm) => cal.localToIso(day, hhmm, 'America/New_York');
  const appt = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at('10:00'), request_key: randomUUID() });
  assert.equal(appt.status, 'confirmed');
  // 11:00 sits inside the 30-minute buffer after 10:00-11:00.
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at('11:00'), request_key: randomUUID() })).statusCode, 409);
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at('08:00'), request_key: randomUUID() })).statusCode, 409, 'before opening');
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: `${day}T15:00:00`, request_key: randomUUID() })).statusCode, 400, 'a time without an offset is refused');
  const ok2 = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, date: day, time: '12:00', request_key: randomUUID() });
  assert.ok(ok2.id);
  // Reschedule with a stale expected time is refused; with the right one it moves.
  assert.equal((await a.act('calendars', { action: 'reschedule', appointment_id: appt.id, calendar_id: c.id, start_at: at('14:00'), expected_start_at: at('09:00') })).statusCode, 409);
  const moved = await a.must('calendars', { action: 'reschedule', appointment_id: appt.id, calendar_id: c.id, start_at: at('14:00'), expected_start_at: appt.start_at });
  assert.equal(moved.start_at, at('14:00'));
  await a.must('calendars', { action: 'set-status', appointment_id: appt.id, status: 'showed' });
  await a.must('calendars', { action: 'set-status', appointment_id: ok2.id, status: 'cancelled' });
  // The cancelled 12:00 slot is free again.
  assert.ok((await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: at('12:00'), request_key: randomUUID() })).id);
  assert.equal((await a.act('calendars', { action: 'set-status', appointment_id: ok2.id, status: 'confirmed' })).statusCode, 409, 're-opening a cancelled slot that was re-booked is refused');
  const list = await a.read('calendars', `&tab=list&from=${day}`);
  assert.deepEqual(list.extra.appointments.map(x => x.status).sort(), ['cancelled', 'confirmed', 'showed']);
  const acts = (await q("SELECT action FROM crm_activity WHERE action LIKE 'appointment.%'")).map(r => r.action);
  assert.ok(acts.includes('appointment.booked') && acts.includes('appointment.rescheduled') && acts.includes('appointment.showed'));
});

test('public booking page: real slots, contact match by email, idempotent receipt, honeypot, manage link cancels and reschedules', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('calendars', { action: 'create-calendar', name: 'Free inspection', duration_minutes: 30 });
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, availability: everyDay, lead_minutes: 0, slot_interval_minutes: 30 });
  await a.must('contacts', { action: 'create', name: 'Existing Name', email: 'visitor@rankhub-fixtures.com' });
  const day = nextWeekday();
  const visitor = createBrowser(app);
  const page = await visitor.get(`${c.path}?date=${day}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Free inspection/); assert.match(page.body, /name="start_at"/);
  const json = (await visitor.get(`${c.path}?date=${day}`, { accept: 'application/json' })).json();
  assert.equal(json.slots.items.length, 16);
  const start = json.slots.items[2].start_at;
  const payload = { name: 'Changed Name', email: 'VISITOR@rankhub-fixtures.com', phone: '555-0100', start_at: start, request_key: randomUUID() };
  const r1 = await visitor.post(c.path, payload, { accept: 'application/json' });
  assert.equal(r1.statusCode, 200, r1.body);
  const receipt = r1.json();
  const r2 = await visitor.post(c.path, payload, { accept: 'application/json' });
  assert.deepEqual(r2.json(), receipt, 'replay returns the same receipt');
  assert.equal((await visitor.post(c.path, { ...payload, name: 'Other' }, { accept: 'application/json' })).statusCode, 409);
  assert.equal((await visitor.post(c.path, { ...payload, request_key: randomUUID() }, { accept: 'application/json' })).statusCode, 409, 'slot taken');
  const contacts = (await a.read('contacts')).extra;
  assert.equal(contacts.total, 1); assert.equal(contacts.contacts[0].name, 'Existing Name', 'existing contact not overwritten');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointments')).n), 1);
  // Honeypot: accepted, nothing stored.
  await visitor.post(c.path, { ...payload, website: 'spam', request_key: randomUUID() }, { accept: 'application/json' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointments')).n), 1);
  // Manage link: a wrong token is refused; the right one reschedules then cancels.
  const [, id] = /\/manage\/(\d+)/.exec(receipt.manage_path);
  const t = new URL(receipt.manage_path, 'http://x').searchParams.get('t');
  assert.equal((await visitor.get(`${c.path}/manage/${id}?t=${'0'.repeat(64)}`)).statusCode, 404);
  assert.equal((await visitor.get(`${c.path}/manage/${id}?t=${t}`)).statusCode, 200);
  const newStart = json.slots.items[5].start_at;
  const rs = await visitor.post(`${c.path}/manage/${id}`, { t, action: 'reschedule', start_at: newStart, expected_start_at: start }, { accept: 'application/json' });
  assert.equal(rs.statusCode, 200, rs.body); assert.equal(rs.json().start_at, newStart);
  const cx = await visitor.post(`${c.path}/manage/${id}`, { t, action: 'cancel' }, { accept: 'application/json' });
  assert.equal(cx.json().status, 'cancelled');
  // A paused calendar takes no bookings.
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, active: '0' });
  assert.equal((await visitor.get(c.path)).statusCode, 404);
});

test('blocked time and daily limits hide slots; tenants cannot see or book each other', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const c = await a.must('calendars', { action: 'create-calendar', name: 'Consult', duration_minutes: 60 });
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, availability: everyDay, lead_minutes: 0, max_per_day: 1, slot_interval_minutes: 60 });
  const day = nextWeekday();
  await a.must('calendars', { action: 'add-block', calendar_id: c.id, start_date: day, start_time: '09:00', end_date: day, end_time: '12:00', reason: 'Crew training' });
  const row = await one('SELECT * FROM crm_calendars WHERE id=?', [c.id]);
  const s1 = await cal.availability(row, day);
  assert.equal(s1.items.length, 5, '12:00..16:00 remain after the morning block');
  const contact = await a.must('contacts', { action: 'create', name: 'One' });
  await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: s1.items[0].start_at, request_key: randomUUID() });
  const s2 = await cal.availability(row, day);
  assert.equal(s2.items.length, 0); assert.equal(s2.full, true, 'daily limit reached');
  assert.equal((await a.act('calendars', { action: 'add-block', calendar_id: c.id, start_at: s1.items[0].start_at, end_at: s1.items[1].end_at, reason: 'x' })).statusCode, 409, 'cannot block over an appointment');
  // Tenant isolation.
  assert.equal((await b.read('calendars')).extra.calendars.length, 0);
  const bc = await b.must('contacts', { action: 'create', name: 'B contact' });
  assert.equal((await b.act('calendars', { action: 'book', calendar_id: c.id, contact_id: bc.id, start_at: s1.items[1].start_at, request_key: randomUUID() })).statusCode, 404);
  const appt = await one('SELECT id FROM crm_appointments');
  assert.equal((await b.act('calendars', { action: 'set-status', appointment_id: appt.id, status: 'cancelled' })).statusCode, 404);
  const bCal = await b.must('calendars', { action: 'create-calendar', name: 'B cal' });
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: bCal.id, contact_id: contact.id, start_at: s1.items[1].start_at, request_key: randomUUID() })).statusCode, 404);
});

test('GHL-style Calendars page: sub-tabs, actions, empty state, week view and settings render', async () => {
  const a = await tenant('owner-a@example.com');
  const empty = await a.b.get(`/crm/calendars?project=${a.projectId}`);
  assert.equal(empty.statusCode, 200);
  for (const l of ['Calendar View', 'Appointment List', 'Calendar Settings', 'No calendars yet', '\\+ New calendar']) assert.match(empty.body, new RegExp(l));
  const c = await a.must('calendars', { action: 'create-calendar', name: 'Showing' });
  for (const path of [`/crm/calendars?project=${a.projectId}`, `/crm/calendars?project=${a.projectId}&tab=list`, `/crm/calendars?project=${a.projectId}&tab=settings&calendar=${c.id}`, `/crm/calendars?project=${a.projectId}&book=1&calendar=${c.id}`]) {
    const r = await a.b.get(path);
    assert.equal(r.statusCode, 200, `${path}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /class="crm-head"/);
  }
  const v = await addUser(a, 'viewer', 'viewer@example.com');
  assert.equal((await v.b.get(`/crm/calendars?format=json&project=${a.projectId}`)).statusCode, 200);
  assert.equal((await v.act('calendars', { action: 'set-status', appointment_id: 1, status: 'showed' })).statusCode, 403);
});

test('local time conversion handles DST and refuses non-existent wall-clock times', () => {
  assert.equal(cal.localToIso('2026-07-01', '09:00', 'America/New_York'), '2026-07-01T13:00:00.000Z');
  assert.equal(cal.localToIso('2026-12-01', '09:00', 'America/New_York'), '2026-12-01T14:00:00.000Z');
  assert.throws(() => cal.localToIso('2026-03-08', '02:30', 'America/New_York'), /does not exist/);
});
