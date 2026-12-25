// test/crm.calendar-laneb.test.js: lane B for CRM calendars, flags read on each request. Needs MariaDB (fixture data only, example.com).
//   GHL-072  CRM_CALENDAR_SCHEDULE_API  REST /api/v1/calendars: calendars you may see, schedules, open times; schedule writes owner/admin session only
//   D-A2-032 CRM_CALENDAR_ACCESS_ALL    per-calendar view and own-only rights on the contact record, the side card, the appointment report
//                                       and publishing a workflow that books on a calendar
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const calendar = await import('../src/crm/calendar.js');
const w32 = await import('../src/crm/calendar-w32.js');
const cx = await import('../src/crm/contacts-extra.js');
const { threadCards } = await import('../src/crm/thread-cards.js');
const { extraPublishProblems } = await import('../src/crm/workflow-steps.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');
const { CALENDAR_MCP_TOOLS, calendarRestCall } = await import('../src/api/calendar-spec.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.calendarScheduleApi = false; config.crm.calendarAccessAll = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.calendarScheduleApi = false; config.crm.calendarAccessAll = false; await resetTables(); });

const session = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId, role: 'owner' }, b: session(userId, workspaceId) };
}
async function member(t, email) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  return { id: u.insertId, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId, role: 'member' }, b: session(u.insertId, t.workspaceId) };
}
async function openCalendar(t, name) {
  const week = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 720 })));
  return (await q('INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, lead_minutes, duration_minutes, owner_user_id, booking_secret) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, crypto.randomBytes(16).toString('hex'), name, 'America/New_York', week, 0, 60, t.userId, crypto.randomBytes(32).toString('hex')])).insertId;
}
const dayAhead = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const key = async (t, userId, scopes = ['read']) => ({ authorization: `Bearer ${(await createKey({ workspaceId: t.workspaceId, userId, name: 'k', scopes, expiresDays: 30 })).raw}` });
const api = (method, url, headers, payload) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

test('MCP: the calendar tools are read only and are not listed while the flag is off', () => {
  assert.deepEqual(CALENDAR_MCP_TOOLS.map((t) => t.name), ['calendar_list', 'calendar_open_times']);
  assert.ok(CALENDAR_MCP_TOOLS.every((t) => t.annotations.readOnlyHint === true));
  assert.equal(MCP_TOOLS.some((t) => t.name.startsWith('calendar_')), false);
  assert.deepEqual(calendarRestCall('calendar_open_times', { project: 3, calendar_id: 9, date: '2026-12-01', days: 3 }), { method: 'GET', path: '/api/v1/calendars/9/slots?project=3&date=2026-12-01&days=3' });
  assert.equal(calendarRestCall('calendar_schedule_save', {}), null, 'writes are not MCP tools');
  assert.equal(calendarRestCall('calendar_schedules', { project: 3 }), null, 'the schedules list is admin only, so not an MCP tool');
});

test('schedule API off: every route answers 404 and nothing changes', async () => {
  const t = await tenant('lb-cal-off@example.com');
  const H = await key(t, t.userId);
  assert.equal((await api('GET', `/api/v1/calendars?project=${t.projectId}`, H)).statusCode, 404);
  const s = await t.b.post('/api/v1/calendars/schedules', { project: t.projectId, name: 'Crew hours', availability: [{ day: 1, start: 480, end: 960 }] });
  assert.equal(s.statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_availability_schedules')).n), 0);
});

test('schedule API on: a key lists the calendars its user may see and their open times; writes need an owner or admin session', async () => {
  const t = await tenant('lb-cal@example.com'); const other = await tenant('lb-cal-b@example.com');
  const m = await member(t, 'lb-cal-crew@example.com');
  config.crm.calendarScheduleApi = true;
  const open = await openCalendar(t, 'Inspections'); const hidden = await openCalendar(t, 'Owner only');
  await w32.setAccess(t.scope, { calendar_id: hidden, user_id: t.userId, level: 'manage' }); // only the owner is listed: the member does not see it
  const HO = await key(t, t.userId); const HM = await key(t, m.id);
  const mine = (await api('GET', `/api/v1/calendars?project=${t.projectId}`, HM)).json();
  assert.deepEqual(mine.calendars.map((c) => c.name), ['Inspections']);
  assert.deepEqual(mine.calendars[0].access, { view: true, manage: false, assignedOnly: false });
  assert.equal((await api('GET', `/api/v1/calendars?project=${t.projectId}`, HO)).json().calendars.length, 2);
  assert.equal((await api('GET', `/api/v1/calendars/${hidden}/slots?project=${t.projectId}`, HM)).statusCode, 404, 'a calendar hidden from the person does not exist for them');
  assert.equal((await api('GET', `/api/v1/calendars?project=${t.projectId}`, await key(other, other.userId))).statusCode, 404, 'another workspace\'s project is unknown');

  const day = dayAhead(3);
  const slots = (await api('GET', `/api/v1/calendars/${open}/slots?project=${t.projectId}&date=${day}&days=2`, HM)).json();
  assert.equal(slots.days.length, 2);
  assert.equal(slots.days[0].date, day);
  assert.equal(slots.days[0].times[0].label.startsWith('9:00'), true, 'opens at 9:00 in the calendar time zone');
  assert.equal(slots.days[0].times.at(-1).label.startsWith('11:00'), true, 'the last one-hour appointment starts at 11:00 and ends at noon');
  assert.equal(slots.days[0].times.every((x) => Date.parse(x.end_at) - Date.parse(x.start_at) === 3600000), true);
  assert.equal((await api('GET', `/api/v1/calendars/${open}/slots?project=${t.projectId}&date=2026-13-40`, HM)).statusCode, 400);

  const week = [1, 2, 3, 4, 5].map((d) => ({ day: d, start: 480, end: 960 }));
  assert.equal((await api('POST', '/api/v1/calendars/schedules', { ...await key(t, t.userId, ['read', 'write']), 'content-type': 'application/json' }, { project: t.projectId, name: 'Crew hours', availability: week })).statusCode, 403, 'an API key is never admin');
  const made = await t.b.post('/api/v1/calendars/schedules', { project: t.projectId, name: 'Crew hours', availability: week });
  assert.equal(made.statusCode, 200, made.body);
  const scheduleId = made.json().id;
  assert.equal((await m.b.post(`/api/v1/calendars/${open}/schedule`, { project: t.projectId, schedule_id: scheduleId })).statusCode, 403, 'a member session cannot attach');
  const att = await t.b.post(`/api/v1/calendars/${open}/schedule`, { project: t.projectId, schedule_id: scheduleId });
  assert.equal(att.statusCode, 200, att.body);
  const row = await one('SELECT schedule_id, availability FROM crm_calendars WHERE id=?', [open]);
  assert.equal(Number(row.schedule_id), scheduleId);
  assert.deepEqual(JSON.parse(row.availability), week);
  const listUrl = `/api/v1/calendars/schedules?project=${t.projectId}`;
  assert.equal((await api('GET', listUrl, HO)).statusCode, 403, 'a read key is never admin');
  assert.equal((await api('GET', listUrl, HM)).statusCode, 403, 'a member key cannot list schedules');
  assert.equal((await m.b.get(listUrl)).statusCode, 403, 'a member session cannot list schedules');
  const listed = (await t.b.get(listUrl)).json().schedules;
  assert.deepEqual(listed[0].calendars, [{ id: open, name: 'Inspections' }]);
  await t.b.post(`/api/v1/calendars/${open}/schedule`, { project: t.projectId, schedule_id: null });
  assert.equal((await one('SELECT schedule_id FROM crm_calendars WHERE id=?', [open])).schedule_id, null, 'detached; the calendar keeps its hours');
});

async function threeAppointments(t, m) {
  const shared = await openCalendar(t, 'Shared'); const secret = await openCalendar(t, 'Secret');
  await w32.setAccess(t.scope, { calendar_id: shared, user_id: m.id, level: 'own' });
  await w32.setAccess(t.scope, { calendar_id: secret, user_id: t.userId, level: 'manage' });
  const contact = await tx((db) => db.run("INSERT INTO crm_contacts (workspace_id, project_id, name, email, source) VALUES (?,?,?,?,'manual')", [t.workspaceId, t.projectId, 'Ann Tester', 'ann-lb@example.com']));
  const cid = contact.insertId;
  const book = (calId, assigned, hour) => calendar.bookAppointment(t.scope, { calendar_id: calId, contact_id: cid, assigned_user_id: assigned, start_at: calendar.localToIso(dayAhead(4), `${hour}:00`, 'America/New_York'), request_key: crypto.randomUUID(), title: `Visit ${hour}` });
  const ownerOnShared = await book(shared, t.userId, '09'); const mineOnShared = await book(shared, m.id, '10'); const onSecret = await book(secret, '', '11');
  return { cid, shared, secret, ids: { ownerOnShared: ownerOnShared.id, mineOnShared: mineOnShared.id, onSecret: onSecret.id } };
}

test('access everywhere off: the contact record and side card show every appointment, as before', async () => {
  const t = await tenant('lb-acc-off@example.com'); const m = await member(t, 'lb-acc-off-m@example.com');
  const { cid } = await threeAppointments(t, m);
  const feed = await cx.contactFeed(m.scope, cid, { kind: 'appointment' });
  assert.equal(feed.items ? feed.items.length : feed.length, 3);
  assert.equal((await cx.peekContact(m.scope, cid)).appointments.length, 3);
  assert.equal((await threadCards(m.scope, { id: cid })).filter((c) => c.type === 'appointment').length, 3);
});

test('access everywhere on: a member sees only what their calendar rights allow on the contact record, side card and report; owners see all', async () => {
  const t = await tenant('lb-acc@example.com'); const m = await member(t, 'lb-acc-m@example.com');
  const { cid, ids } = await threeAppointments(t, m);
  config.crm.calendarAccessAll = true;
  const feedOf = async (s) => { const f = await cx.contactFeed(s, cid, { kind: 'appointment' }); return (f.items || f).map((i) => Number(i.id)).sort(); };
  assert.deepEqual(await feedOf(m.scope), [ids.mineOnShared], 'own appointments only on Shared, nothing on Secret');
  assert.deepEqual(await feedOf(t.scope), Object.values(ids).map(Number).sort());
  assert.deepEqual((await cx.peekContact(m.scope, cid)).appointments.map((a) => a.id), [ids.mineOnShared]);
  assert.equal((await cx.peekContact(t.scope, cid)).appointments.length, 3);
  assert.deepEqual((await threadCards(m.scope, { id: cid })).filter((c) => c.type === 'appointment').map((c) => c.title), ['Appointment: Visit 10']);

  const report = async (b) => { const r = await b.get(`/crm/appointment-report?format=json&project=${t.projectId}&range=6m&from=${dayAhead(-1)}&to=${dayAhead(30)}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  assert.equal((await report(m.b)).kpis[0].value, 1, 'the member counts only the appointment they may read');
  assert.equal((await report(t.b)).kpis[0].value, 3);
  config.crm.calendarAccessAll = false;
  assert.equal((await report(m.b)).kpis[0].value, 3, 'flag off: the report is as before');
});

test('access everywhere on: a stored or emailed Appointment report (no session) counts as the person it runs as, so the owner keeps every calendar', async () => {
  const t = await tenant('lb-acc-stored@example.com'); const m = await member(t, 'lb-acc-stored-m@example.com');
  await threeAppointments(t, m);
  const { renderReport } = await import('../src/tools/reports.js');
  const stored = async (createdBy) => (await renderReport({ id: 0, workspace_id: t.workspaceId, project_id: t.projectId, widgets: JSON.stringify(['crm/appointment-report']), compare_to: 'none', created_by: createdBy })).widgets[0].vm.kpis[0].value;
  config.crm.calendarAccessAll = true;
  assert.equal(await stored(t.userId), 3, 'a report the owner made counts every calendar, as the live page does');
  assert.equal(await stored(m.id), 1, 'a report a member made counts only what that member may read');
  config.crm.calendarAccessAll = false;
  assert.equal(await stored(t.userId), 3);
  assert.equal(await stored(m.id), 3, 'flag off: as before');
});

test('access everywhere on, internal plan: POST /api/v1/reports/:id/run as owner keeps every calendar (synthetic owner id 0 is not a user); a member key stays limited', async () => {
  const t = await tenant('lb-acc-api@example.com'); const m = await member(t, 'lb-acc-api-m@example.com');
  await threeAppointments(t, m);
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [t.workspaceId]);
  const rep = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, created_by) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, 'Appts', JSON.stringify(['crm/appointment-report']), 'z'.repeat(48), t.userId]);
  const run = async (userId) => { const r = await api('POST', `/api/v1/reports/${rep.insertId}/run`, await key(t, userId, ['read', 'run']), { run: true }); assert.equal(r.statusCode, 200, r.body); return r.json().data.widgets[0].vm.kpis[0].value; };
  config.crm.calendarAccessAll = true;
  assert.equal(await run(t.userId), 3, 'the owner run counts every calendar');
  assert.equal(await run(m.id), 1, 'a member run counts only what that member may read');
  config.crm.calendarAccessAll = false;
  assert.equal(await run(t.userId), 3);
  assert.equal(await run(m.id), 3, 'flag off: as before');
});

test('access everywhere on: publishing a workflow that books on a calendar needs full sight of it; owners and the flag off are unchanged', async () => {
  const t = await tenant('lb-wf@example.com'); const m = await member(t, 'lb-wf-m@example.com');
  const { shared, secret } = await threeAppointments(t, m);
  const def = (calId, type = 'book_appointment') => ({ steps: [{ id: 's1', type, config: { calendar_id: String(calId) } }] });
  const problems = (scope, d) => tx((db) => extraPublishProblems(db, scope, d));
  assert.deepEqual(await problems(m.scope, def(secret)), [], 'flag off: as before');
  config.crm.calendarAccessAll = true;
  assert.match((await problems(m.scope, def(secret)))[0], /Step 1 \(book_appointment\): you have no access to that calendar/);
  assert.match((await problems(m.scope, def(shared)))[0], /only your own appointments/);
  assert.match((await problems(m.scope, def(secret, 'generate_one_time_booking_link')))[0], /no access to that calendar/);
  assert.deepEqual(await problems({ ...t.scope, customUrl: true }, def(secret)), [], 'an owner or admin publishes it');
  const open = await openCalendar(t, 'Open to all');
  assert.deepEqual(await problems(m.scope, def(open)), [], 'a calendar with no access list is open to everyone');
});
