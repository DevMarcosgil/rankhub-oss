// test/field.visits-laneb.test.js: GHL parity lane B D-A2-136, the arrival window and visit statuses on the Job page Schedule tab
// (CRM_FIELD_VISITS, read on each request). Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/field.visits-laneb.test.js.
// Off: the tab and its actions are exactly as before. On: settings are admin only, a status is set by jobs.edit, goes in the Job Log,
// and an "alert" status tells the assigned person in the app. Another workspace reaches none of it. Fixture data only (example.com).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.fieldVisits = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.fieldVisits = false; await resetTables(); });

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  const tab = async (jobId) => { const r = await b.get(`/field/job?format=json&project=${projectId}&job=${jobId}&tab=schedule`); assert.equal(r.statusCode, 200, r.body); return r.json().extra.schedule; };
  return { b, act, must, tab };
}
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { id: u.insertId, ...client(u.insertId, t.workspaceId, t.projectId) };
}
async function openCalendar(t) {
  const week = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 360, end: 1200 })));
  return (await q('INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, lead_minutes, owner_user_id, booking_secret) VALUES (?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, crypto.randomBytes(16).toString('hex'), 'Crew calendar', 'America/New_York', week, 0, t.userId, crypto.randomBytes(32).toString('hex')])).insertId;
}
const dayAhead = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function scheduledJob(t, assignee = '') {
  const calId = await openCalendar(t);
  const job = await t.must('board', { action: 'create', customer_name: 'Ann Tester', address: '1 Test Ln' });
  const appt = await t.must('job', { action: 'schedule-job', job_id: job.id, calendar_id: calId, date: dayAhead(5), time: '08:00', duration_minutes: '240', assigned_user_id: assignee, request_key: crypto.randomUUID() });
  return { job, appt };
}

test('flag off: the Schedule tab has no visit columns and the visit actions change nothing', async () => {
  const t = await tenant();
  const { job, appt } = await scheduledJob(t);
  const S = await t.tab(job.id);
  assert.equal(S.visits, undefined);
  assert.equal(S.upcoming[0].arrival, undefined);
  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=schedule`)).body;
  assert.ok(!html.includes('Arrival window'));
  assert.ok(!html.includes('Visit settings'));
  await t.act('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'on_the_way' });
  await t.act('job', { action: 'visit-settings', job_id: job.id, arrival_window_minutes: '120', statuses: 'Done' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_visit_status')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_visit_settings')).n), 0);
});

test('flag on: the owner sets a 2-hour arrival window and statuses; each visit shows its window in the calendar time zone', async () => {
  const t = await tenant();
  const { job, appt } = await scheduledJob(t);
  config.crm.fieldVisits = true;
  let S = await t.tab(job.id);
  assert.equal(S.visits.arrival_window_minutes, 0);
  assert.equal(S.upcoming[0].arrival, '', 'no window until one is set');
  assert.deepEqual(S.visits.statuses.map((s) => s.key), ['scheduled', 'on_the_way', 'arrived', 'done']);
  await t.must('job', { action: 'visit-settings', job_id: job.id, arrival_window_minutes: '120', statuses: 'Scheduled\nOn my way | alert\nFinished' });
  S = await t.tab(job.id);
  assert.equal(S.upcoming[0].id, appt.id);
  assert.equal(S.upcoming[0].arrival, 'Arrives between 8:00 AM and 10:00 AM');
  assert.deepEqual(S.visits.statuses.map((s) => s.label), ['Scheduled', 'On my way', 'Finished']);
  assert.equal((await t.act('job', { action: 'visit-settings', job_id: job.id, arrival_window_minutes: '45' })).statusCode, 400);
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.edit']);
  assert.equal((await crew.act('job', { action: 'visit-settings', job_id: job.id, arrival_window_minutes: '60' })).statusCode, 403, 'settings are admin only');
  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=schedule`)).body;
  assert.ok(html.includes('Arrives between 8:00 AM and 10:00 AM'));
  assert.ok(html.includes('Visit settings'));
});

test('flag on: setting a status writes the Job Log; an alert status tells the assigned person; jobs.view alone is refused', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.edit']);
  const { job, appt } = await scheduledJob(t, String(crew.id));
  config.crm.fieldVisits = true;
  await crew.must('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'arrived' });
  assert.equal((await one('SELECT status_key FROM field_visit_status WHERE appointment_id=?', [appt.id])).status_key, 'arrived');
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='schedule' AND said LIKE '%is now Arrived%'", [job.id]));
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE kind='job_status'")).n), 0, '"Arrived" has no alert');
  await t.must('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'on_the_way' });
  const n = await q("SELECT user_id, title FROM crm_notifications WHERE workspace_id=? AND kind='job_status'", [t.workspaceId]);
  assert.deepEqual(n.map((r) => Number(r.user_id)), [crew.id], 'the assigned person is told; the owner who set it is not');
  assert.match(n[0].title, /visit On the way/);
  assert.equal((await t.tab(job.id)).upcoming[0].visit_status_label, 'On the way');
  assert.equal((await t.act('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'teleported' })).statusCode, 400);
  const viewer = await member(t, 'viewer@example.com', ['jobs.view']);
  assert.equal((await viewer.act('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'done' })).statusCode, 403);
  assert.equal((await one('SELECT status_key FROM field_visit_status WHERE appointment_id=?', [appt.id])).status_key, 'on_the_way');
});

test('flag on: another workspace cannot set a status on a visit it does not own', async () => {
  const a = await tenant('a@example.com'); const b = await tenant('b@example.com');
  const { appt } = await scheduledJob(a);
  const { job: bJob } = await scheduledJob(b);
  config.crm.fieldVisits = true;
  const r = await b.act('job', { action: 'visit-status', job_id: bJob.id, appointment_id: appt.id, status: 'done' });
  assert.equal(r.statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_visit_status')).n), 0);
});

test('flag on: a visit on a calendar hidden from the person, or someone else\'s on an own-only calendar, answers 404 like the Calendars page', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew3@example.com', ['jobs.view', 'jobs.edit']);
  const w32 = await import('../src/crm/calendar-w32.js');
  const { job, appt } = await scheduledJob(t); // booked to nobody on a calendar made by the owner
  config.crm.fieldVisits = true;
  const owner = { ...t.scope, role: 'owner' };
  const calId = Number((await one('SELECT calendar_id FROM crm_appointments WHERE id=?', [appt.id])).calendar_id);
  await w32.setAccess(owner, { calendar_id: calId, user_id: t.userId, level: 'manage' }); // only the owner is listed: the crew member has no view
  assert.equal((await crew.act('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'arrived' })).statusCode, 404);
  await w32.setAccess(owner, { calendar_id: calId, user_id: crew.id, level: 'own' }); // own appointments only; this one is nobody's
  assert.equal((await crew.act('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'arrived' })).statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_visit_status')).n), 0, 'nothing was written');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE kind='schedule' AND said LIKE '%is now%'")).n), 0);
  await t.must('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'arrived' }); // the owner still can
  await q('UPDATE crm_appointments SET assigned_user_id=? WHERE id=?', [crew.id, appt.id]);
  await crew.must('job', { action: 'visit-status', job_id: job.id, appointment_id: appt.id, status: 'done' }); // theirs: allowed
  assert.equal((await one('SELECT status_key FROM field_visit_status WHERE appointment_id=?', [appt.id])).status_key, 'done');
});
