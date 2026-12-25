// test/field.schedule-calendar.test.js — Field quick wins (B): an appointment booked on a job shows on /field/calendar
// linked to the job and its assignee, and in the ICS feed; an assigned-only crew sees only its own jobs' appointments
// (plus appointments with no job), on the page and in its feed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const calendar = await import('../src/crm/calendar.js');
const fcal = await import('../src/field/calendar.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { b, must };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS cal' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'cal.example']);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { id: u.insertId, scope: { ...t.scope, userId: u.insertId }, ...client(u.insertId, t.workspaceId, t.projectId) };
}
const dayAhead = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

test('mergeEvents: a job appointment links to the job and its assignee; a plain one is unchanged', () => {
  const base = { id: 1, title: 'Build', status: 'confirmed', start_ms: Date.parse('2026-10-20T13:00:00Z'), end_ms: Date.parse('2026-10-20T17:00:00Z'), calendar_name: 'Crew', owner_user_id: 5, contact_name: 'Ann' };
  const [onJob] = fcal.mergeEvents({ appointments: [{ ...base, job_id: 42, assigned_user_id: 7, job_code: '26-42-Ann' }] }, { from: '2026-10-01', to: '2026-11-01', projectId: 3 });
  assert.equal(onJob.href, '/field/job?project=3&job=42&tab=schedule');
  assert.equal(onJob.job_id, 42); assert.equal(onJob.user_id, 7); assert.equal(onJob.sub, '26-42-Ann · Ann');
  const [plain] = fcal.mergeEvents({ appointments: [base] }, { from: '2026-10-01', to: '2026-11-01', projectId: 3 });
  assert.equal(plain.href, '/crm/calendars?project=3&tab=list');
  assert.equal(plain.user_id, 5); assert.equal(plain.sub, 'Ann'); assert.ok(!('job_id' in plain));
});

test('Jobs calendar and ICS: job appointments show linked; an assigned-only crew sees only its jobs (and plain ones)', async () => {
  const t = await tenant();
  const week = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 360, end: 1200 })));
  const calId = (await q('INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, lead_minutes, owner_user_id, booking_secret) VALUES (?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, crypto.randomBytes(16).toString('hex'), 'Crew calendar', 'America/New_York', week, 0, t.userId, crypto.randomBytes(32).toString('hex')])).insertId;
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.assigned_only']);
  const mine = await t.must('board', { action: 'create', customer_name: 'Gil Mine', address: '1 Test Ln' });
  const theirs = await t.must('board', { action: 'create', customer_name: 'Hal Theirs', address: '2 Test Ln' });
  await team.assign(t.scope, { job_id: mine.id, user_id: crew.id });
  const day = dayAhead(7);
  const book = (j, time, extra = {}) => t.must('job', { action: 'schedule-job', job_id: j.id, calendar_id: calId, date: day, time, duration_minutes: '120', request_key: crypto.randomUUID(), ...extra });
  const a1 = await book(mine, '08:00', { assigned_user_id: crew.id });
  const a2 = await book(theirs, '13:00');
  const plainContact = (await q('SELECT contact_id FROM field_jobs WHERE id=?', [theirs.id]))[0].contact_id;
  const a3 = await calendar.bookAppointment(t.scope, { calendar_id: calId, contact_id: plainContact, start_at: calendar.localToIso(day, '17:00', 'America/New_York'), request_key: crypto.randomUUID(), title: 'Plain visit' });

  const owner = (await t.b.get(`/field/calendar?format=json&project=${t.projectId}&view=agenda&date=${day}`)).json();
  const ev = owner.extra.events.find((e) => e.kind === 'appointment' && e.id === a1.id);
  assert.equal(ev.href, `/field/job?project=${t.projectId}&job=${mine.id}&tab=schedule`);
  assert.equal(ev.user_id, crew.id);
  assert.deepEqual(owner.extra.events.filter((e) => e.kind === 'appointment').map((e) => e.id).sort(), [a1.id, a2.id, a3.id].sort());

  const crewView = (await crew.b.get(`/field/calendar?format=json&project=${t.projectId}&view=agenda&date=${day}`)).json();
  assert.deepEqual(crewView.extra.events.filter((e) => e.kind === 'appointment').map((e) => e.id).sort(), [a1.id, a3.id].sort(), 'never the other job\'s appointment');

  const ownerFeed = await fcal.createIcsToken(t.scope);
  const ics = (await app.inject({ method: 'GET', url: ownerFeed.path })).body;
  assert.match(ics, new RegExp(`UID:appointment-${a1.id}@`));
  assert.ok(ics.includes(String(mine.job_code)), 'the job code is in the feed');
  const crewFeed = await fcal.createIcsToken(crew.scope);
  const crewIcs = (await app.inject({ method: 'GET', url: crewFeed.path })).body;
  assert.match(crewIcs, new RegExp(`UID:appointment-${a1.id}@`));
  assert.doesNotMatch(crewIcs, new RegExp(`UID:appointment-${a2.id}@`), 'the crew feed never carries the other job');
  assert.match(crewIcs, new RegExp(`UID:appointment-${a3.id}@`));
});
