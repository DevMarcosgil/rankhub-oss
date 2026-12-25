// test/field.schedule.test.js — Field quick wins (B): migration 150, job-aware staff bookings (job, assignee, length) and
// Schedule from the job page (Task 6). Calendars here are open 06:00-20:00 every day with no notice, America/New_York.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool, migrate } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const calendar = await import('../src/crm/calendar.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, act, must };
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
  return { id: u.insertId, scope: { ...t.scope, userId: u.insertId }, ...client(u.insertId, t.workspaceId, t.projectId) };
}
async function openCalendar(t, name = 'Crew calendar') {
  const week = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 360, end: 1200 })));
  return (await q('INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, lead_minutes, owner_user_id, booking_secret) VALUES (?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, crypto.randomBytes(16).toString('hex'), name, 'America/New_York', week, 0, t.userId, crypto.randomBytes(32).toString('hex')])).insertId;
}
const dayAhead = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const at = (day, time) => calendar.localToIso(day, time, 'America/New_York');
const job = (t, name) => t.must('board', { action: 'create', customer_name: name, address: '1 Test Ln' });

test('migration 150: columns and the job index exist; replaying the migrations is a no-op', async () => {
  const cols = async (table) => (await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [table])).map((r) => r.c || r.COLUMN_NAME);
  assert.ok((await cols('crm_appointments')).includes('job_id'));
  assert.ok((await cols('crm_appointments')).includes('assigned_user_id'));
  assert.ok((await cols('crm_tasks')).includes('skipped_at'));
  const idx = await q("SELECT index_name AS i FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='crm_appointments' AND index_name='idx_crm_appts_job'");
  assert.ok(idx.length, 'idx_crm_appts_job');
  const uniq = await q("SELECT index_name AS i FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='crm_appointments' AND column_name='job_id' AND non_unique=0");
  assert.equal(uniq.length, 0, 'a nullable column is never in a UNIQUE key');
  await migrate();
});

test('bookAppointment: a staff booking carries its job, assignee and own length; the job must be this customer\'s', async () => {
  const t = await tenant();
  const helper = await member(t, 'helper@example.com', ['jobs.view']);
  const calId = await openCalendar(t);
  const j1 = await job(t, 'Ann Tester'); const j2 = await job(t, 'Bo Tester');
  const day = dayAhead(10);
  const appt = await calendar.bookAppointment(t.scope, { calendar_id: calId, contact_id: j1.contact_id, job_id: j1.id, assigned_user_id: helper.id, duration_minutes: '240', start_at: at(day, '08:00'), request_key: crypto.randomUUID(), title: 'Build day' });
  assert.equal(appt.job_id, Number(j1.id)); assert.equal(appt.assigned_user_id, helper.id);
  const row = await one('SELECT * FROM crm_appointments WHERE id=?', [appt.id]);
  assert.equal((Number(row.end_ms) - Number(row.start_ms)) / 60000, 240);

  const fail = async (input, code) => { await assert.rejects(calendar.bookAppointment(t.scope, { calendar_id: calId, start_at: at(day, '14:00'), request_key: crypto.randomUUID(), ...input }), (e) => e.statusCode === code); };
  await fail({ contact_id: j1.contact_id, job_id: j2.id }, 409);
  const other = await tenant('other@example.com'); const foreign = await job(other, 'Cy Other');
  await fail({ contact_id: j1.contact_id, job_id: foreign.id }, 404);
  await fail({ contact_id: j1.contact_id, assigned_user_id: other.userId }, 400);
  await fail({ contact_id: j1.contact_id, duration_minutes: '7' }, 400);
  await fail({ contact_id: j1.contact_id, duration_minutes: '1000' }, 400);

  const moved = await calendar.rescheduleAppointment(t.scope, { appointment_id: appt.id, start_at: at(dayAhead(11), '09:00'), expected_start_at: appt.start_at });
  assert.equal((Date.parse(moved.end_at) - Date.parse(moved.start_at)) / 60000, 240, 'a job appointment keeps its length when moved');

  const plain = await calendar.bookAppointment(t.scope, { calendar_id: calId, contact_id: j2.contact_id, start_at: at(day, '15:00'), request_key: crypto.randomUUID() });
  assert.equal((Date.parse(plain.end_at) - Date.parse(plain.start_at)) / 60000, 30, 'no length given: the calendar length, as before');
  assert.ok(!('job_id' in plain) && !('assigned_user_id' in plain), 'no new keys on a plain booking');
});

test('Schedule from the job page: books with the job title, fills Build Start once, lists upcoming, replays safely', async () => {
  const t = await tenant();
  const helper = await member(t, 'helper@example.com', ['jobs.view']);
  const calId = await openCalendar(t);
  const j = await job(t, 'Dee Tester');
  const day = dayAhead(9); const later = dayAhead(12);
  const tab = (await t.b.get(`/field/job?format=json&project=${t.projectId}&job=${j.id}&tab=schedule`)).json();
  assert.equal(tab.extra.tab, 'schedule');
  assert.ok(tab.extra.schedule.title.startsWith(`${j.job_code} · Dee Tester`), tab.extra.schedule.title);
  assert.deepEqual(tab.extra.schedule.calendars.map((c) => c.id), [calId]);

  const key = crypto.randomUUID();
  const form = { action: 'schedule-job', job_id: j.id, calendar_id: calId, date: day, time: '08:00', duration_minutes: '240', assigned_user_id: helper.id, title: tab.extra.schedule.title, request_key: key };
  const r1 = await t.must('job', form);
  assert.equal(r1.job_id, Number(j.id)); assert.equal(r1.build_start_filled, true); assert.equal(r1.build_start, day);
  const row = await one('SELECT * FROM crm_appointments WHERE id=?', [r1.id]);
  assert.equal(Number(row.contact_id), Number(j.contact_id)); assert.equal(Number(row.assigned_user_id), helper.id);
  const fmt = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
  assert.equal(fmt((await one('SELECT date_build_start FROM field_jobs WHERE id=?', [j.id])).date_build_start), day);

  const again = await t.must('job', form);
  assert.equal(again.id, r1.id, 'same request key = same appointment');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_appointments WHERE job_id=?', [j.id])).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE job_id=? AND kind='schedule'", [j.id])).n), 1, 'a replay never logs twice');

  const r2 = await t.must('job', { ...form, date: later, request_key: crypto.randomUUID() });
  assert.equal(r2.build_start_filled, false, 'Build Start is only filled when blank');
  assert.equal(fmt((await one('SELECT date_build_start FROM field_jobs WHERE id=?', [j.id])).date_build_start), day);

  const after = (await t.b.get(`/field/job?format=json&project=${t.projectId}&job=${j.id}&tab=schedule`)).json();
  assert.deepEqual(after.extra.schedule.upcoming.map((a) => a.id), [r1.id, r2.id]);
  assert.equal(after.extra.schedule.upcoming[0].minutes, 240);
  assert.equal(after.extra.schedule.upcoming[0].assignee_name, 'helper');
  assert.equal(after.extra.schedule_count, 2);
  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${j.id}`)).body;
  assert.match(html, /Schedule 2/, 'the tab label counts upcoming appointments');

  const outside = await t.act('job', { ...form, time: '05:00', request_key: crypto.randomUUID() });
  assert.equal(outside.statusCode, 409, 'the calendar\'s opening hours still apply');
  const other = await tenant('other@example.com'); const otherCal = await openCalendar(other);
  assert.equal((await t.act('job', { ...form, calendar_id: otherCal, request_key: crypto.randomUUID() })).statusCode, 404);
});

test('Schedule needs jobs.edit, and an assigned-only crew gets 404 on a job it is not on', async () => {
  const t = await tenant();
  const calId = await openCalendar(t);
  const mine = await job(t, 'Eve Tester'); const theirs = await job(t, 'Fay Tester');
  const viewer = await member(t, 'viewer@example.com', ['jobs.view']);
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  await team.assign(t.scope, { job_id: mine.id, user_id: crew.id });
  const form = (j) => ({ action: 'schedule-job', job_id: j.id, calendar_id: calId, date: dayAhead(8), time: '09:00', duration_minutes: '60', request_key: crypto.randomUUID() });
  assert.equal((await viewer.act('job', form(mine))).statusCode, 403);
  assert.equal((await crew.act('job', form(theirs))).statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_appointments WHERE job_id=?', [theirs.id])).n), 0);
  const okRes = await crew.must('job', form(mine));
  assert.equal(okRes.job_id, Number(mine.id));
});
