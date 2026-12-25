// test/field.calendar-events.test.js - Roofr walk lane L4 (RC-G, RX-w1-34, 47, 48, 49; migration 347): a typed event is saved
// from the calendar form, shows on the calendar (and repeats), links to a job, stays inside its workspace and project, can be
// edited and deleted, and a role without jobs.edit cannot add one. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const ce = await import('../src/field/calendar-events.js');
const fcal = await import('../src/field/calendar.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(name = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: name, password: 'longenough123', workspaceName: `WS ${name}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `cal-${workspaceId}.example`]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, b };
}
// Dates follow the Eastern clock the calendar uses, so an event stays upcoming after the day the test was written.
const today = fcal.etParts(new Date()).date;
const day = (n) => fcal.addDays(today, n);
const form = { type: 'install', title: 'Roof install', start_date: day(1), start_time: '09:00', end_time: '11:00' };

test('create, list on the calendar, edit and delete an event', async () => {
  const t = await tenant();
  const made = await ce.createEvent(t.scope, form);
  const { events } = await fcal.loadEvents(t.scope, { from: day(0), to: day(14) });
  const mine = events.filter(e => e.kind === 'event');
  assert.equal(mine.length, 1); assert.equal(mine[0].title, 'Roof install'); assert.equal(mine[0].time, '09:00'); assert.equal(mine[0].event_type, 'install');
  await ce.updateEvent(t.scope, { ...form, id: made.id, title: 'Roof install, day 1', repeat: 'daily', repeat_until: day(3) });
  const again = (await fcal.loadEvents(t.scope, { from: day(0), to: day(14) })).events.filter(e => e.kind === 'event');
  assert.equal(again.length, 3); assert.equal(again[0].title, 'Roof install, day 1');
  const back = await ce.getEvent(t.scope, made.id);
  assert.equal(back.start_time, '09:00'); assert.equal(back.end_time, '11:00'); assert.equal(back.repeat, 'daily'); assert.equal(back.repeat_until, day(3));
  await ce.deleteEvent(t.scope, { id: made.id });
  assert.equal((await fcal.loadEvents(t.scope, { from: day(0), to: day(14) })).events.filter(e => e.kind === 'event').length, 0);
});

test('an all-day event and an event on a job; the job page lists it as upcoming or past', async () => {
  const t = await tenant();
  const jobId = Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, '26-01-Elm', '12 Elm St'])).insertId);
  await ce.createEvent(t.scope, { type: 'unavailable', title: 'Out of office', all_day: '1', start_date: day(2), end_date: day(4) });
  const evs = (await fcal.loadEvents(t.scope, { from: day(0), to: day(40) })).events.filter(e => e.kind === 'event');
  assert.equal(evs.length, 1); assert.equal(evs[0].all_day, true); assert.equal(evs[0].date, day(2));
  await ce.createEvent(t.scope, { ...form, job_id: String(jobId) });
  await ce.createEvent(t.scope, { ...form, title: 'Old visit', start_date: '2020-01-06', job_id: String(jobId) });
  const r = await ce.eventsForJob(t.scope, jobId, { now: new Date(`${day(-1)}T16:00:00Z`) });
  assert.deepEqual(r.upcoming.map(i => i.title), ['Roof install']); assert.deepEqual(r.past.map(i => i.title), ['Old visit']);
});

test('workspace and project walls: another workspace never sees or changes an event, and a foreign job is refused', async () => {
  const a = await tenant('a@example.com'); const b = await tenant('b@example.com');
  const made = await ce.createEvent(a.scope, form);
  assert.equal((await fcal.loadEvents(b.scope, { from: day(0), to: day(14) })).events.filter(e => e.kind === 'event').length, 0);
  await assert.rejects(() => ce.updateEvent(b.scope, { ...form, id: made.id }), /does not exist/);
  await assert.rejects(() => ce.deleteEvent(b.scope, { id: made.id }), /does not exist/);
  assert.equal(await ce.getEvent(b.scope, made.id), null);
  await assert.rejects(() => ce.createEvent(a.scope, { ...form, job_id: '999999' }), /not in this project/);
});

test('the form over HTTP: jobs.edit is needed to add, a bad form is a 400 and nothing is saved', async () => {
  const t = await tenant();
  const post = (b, body) => b.post(`/field/calendar?project=${t.projectId}&format=json&action=add-event`, body);
  const bad = await post(t.b, { ...form, title: '' });
  assert.equal(bad.statusCode, 400, bad.body);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_calendar_events'))[0].n, 0);
  const good = await post(t.b, form);
  assert.equal(good.statusCode, 200, good.body);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_calendar_events'))[0].n), 1);
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'viewer@example.com', hashPassword('longenough123'), 'viewer', 'member']);
  const role = await team.createRole(t.scope, { name: 'Viewer', permissions: ['jobs.view'] });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  const vb = createBrowser(app, { cookie: `rh_session=${signSession({ uid: u.insertId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const denied = await post(vb, form);
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_calendar_events'))[0].n), 1);
});

test('job-level access: an assigned-only role cannot read, edit, delete or list an event on a job that is not theirs; money text is masked without money.view', async () => {
  const t = await tenant();
  const jobOf = async (code) => Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, code, '1 Test Ln'])).insertId);
  const mine = await jobOf('26-01-Mine'); const theirs = await jobOf('26-02-Theirs');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'crew', 'member']);
  const role = await team.createRole(t.scope, { name: 'Crew', permissions: ['jobs.view', 'jobs.edit', 'jobs.assigned_only'] });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  await team.assign(t.scope, { job_id: mine, user_id: u.insertId });
  const crew = { ...t.scope, userId: u.insertId };
  const evMine = await ce.createEvent(t.scope, { ...form, title: 'Mine, deposit $2,500', description: 'Collect $400', job_id: String(mine) });
  const evTheirs = await ce.createEvent(t.scope, { ...form, title: 'Theirs', job_id: String(theirs) });
  const evPlain = await ce.createEvent(t.scope, { ...form, title: 'Shop meeting', type: 'meeting' });
  assert.equal(await ce.getEvent(crew, evTheirs.id), null);
  assert.ok(await ce.getEvent(crew, evPlain.id));
  const seen = await ce.getEvent(crew, evMine.id);
  assert.equal(seen.title, 'Mine, deposit $***'); assert.equal(seen.description, 'Collect $***');
  await assert.rejects(() => ce.updateEvent(crew, { ...form, id: evTheirs.id, title: 'Changed' }), /does not exist/);
  await assert.rejects(() => ce.deleteEvent(crew, { id: evTheirs.id }), /does not exist/);
  assert.equal((await q('SELECT title FROM field_calendar_events WHERE id=?', [evTheirs.id]))[0].title, 'Theirs');
  assert.equal((await ce.eventsForJob(crew, theirs)).upcoming.length, 0);
  assert.equal((await ce.eventsForJob(t.scope, theirs)).upcoming.length, 1);
  const owner = await ce.getEvent(t.scope, evMine.id);
  assert.equal(owner.title, 'Mine, deposit $2,500');
});

test('an assigned-only role cannot create or move an event onto a job that is not theirs', async () => {
  const t = await tenant();
  const jobOf = async (code) => Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, code, '1 Test Ln'])).insertId);
  const mine = await jobOf('26-01-Mine'); const theirs = await jobOf('26-02-Theirs');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew2@example.com', hashPassword('longenough123'), 'crew2', 'member']);
  const role = await team.createRole(t.scope, { name: 'Crew2', permissions: ['jobs.view', 'jobs.edit', 'jobs.assigned_only'] });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  await team.assign(t.scope, { job_id: mine, user_id: u.insertId });
  const crew = { ...t.scope, userId: u.insertId };
  await assert.rejects(() => ce.createEvent(crew, { ...form, job_id: String(theirs) }), /not in this project/);
  const ok1 = await ce.createEvent(crew, { ...form, job_id: String(mine) });
  await assert.rejects(() => ce.updateEvent(crew, { ...form, id: ok1.id, job_id: String(theirs) }), /not in this project/);
});

test('calendar form saves, expands, edits and disables scoped recurrence with Eastern dates', async () => {
  const t = await tenant();
  const other = await tenant('other@example.com');
  const { saveEventRecurrence } = await import('../src/field/roofr-recurring-events.js');
  const entry = { type: 'meeting', title: 'Crew huddle', start_date: '2026-10-26', start_time: '09:00', end_time: '10:00' };
  const html = await t.b.get(`/field/calendar?project=${t.projectId}&view=day&date=2026-10-26&new=09:00`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /data-roofr-recurrence/);
  assert.match(html.body, /<option value="" selected>Does not repeat/);
  const saved = await t.b.post(`/field/calendar?project=${t.projectId}&format=json&action=add-event`, {
    ...entry, recurrence_freq: 'weekly', interval_count: '1', by_weekday: ['1', '3'],
    max_occurrences: '6', excluded_dates: '2026-11-02',
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const [r] = await q('SELECT * FROM field_calendar_recurrences WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  assert.deepEqual([r.frequency, r.by_weekday, Number(r.max_occurrences), Number(r.active)], ['weekly', '1,3', 6, 1]);
  const id = Number(r.source_event_id);
  const load = async scope => (await fcal.loadEvents(scope, { from: '2026-10-01', to: '2026-12-01' })).events.filter(e => e.kind === 'event');
  const first = await load(t.scope);
  assert.deepEqual(first.map(e => e.date), ['2026-10-26', '2026-10-28', '2026-11-04', '2026-11-09', '2026-11-11']);
  assert.equal(first[0].start, '2026-10-26T13:00:00.000Z');
  assert.equal(first[2].start, '2026-11-04T14:00:00.000Z');
  assert.ok(first.every(e => e.time === '09:00' && e.recurring && e.event_id === id));
  assert.deepEqual(await load(other.scope), []);
  await assert.rejects(saveEventRecurrence(other.scope, id, { freq: 'weekly' }), e => e.statusCode === 404);
  const ed = (await t.b.get(`/field/calendar?project=${t.projectId}&view=day&date=2026-10-26&edit=${id}`)).body;
  assert.match(ed, /<option value="weekly" selected>/);
  assert.match(ed, /name="excluded_dates" value="2026-11-02"/);
  await ce.updateEvent(t.scope, { ...entry, id, recurrence_freq: 'biweekly', recurrence_until: '2026-11-30' });
  assert.deepEqual((await load(t.scope)).map(e => e.date), ['2026-10-26', '2026-11-09', '2026-11-23']);
  await ce.updateEvent(t.scope, { ...entry, id, recurrence_freq: '' });
  assert.equal(Number((await q('SELECT active FROM field_calendar_recurrences WHERE source_event_id=?', [id]))[0].active), 0);
  assert.deepEqual((await load(t.scope)).map(e => [e.date, e.recurring]), [['2026-10-26', false]]);
  await ce.deleteEvent(t.scope, { id });
  assert.equal((await q('SELECT id FROM field_calendar_recurrences WHERE source_event_id=?', [id])).length, 0);
});

test('recurrence save, invalid rule rollback and date windows beyond the initial occurrence cap', async () => {
  const t = await tenant();
  const { saveRecurrenceRule, shiftEventRecurrenceIn } = await import('../src/field/roofr-recurring-events.js');
  const { tx } = await import('../src/crm/store.js');
  const job = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, '26-Cal', '1 Test Ln']);
  const form = { type: 'meeting', title: 'Monthly safety review', job_id: job.insertId, all_day: '1', start_date: '2024-01-31' };
  await assert.rejects(ce.createEvent(t.scope, { ...form, recurrence_freq: 'weekly', excluded_dates: '2026-02-31' }), e => e.statusCode === 400);
  assert.equal((await q('SELECT id FROM field_calendar_events WHERE workspace_id=?', [t.workspaceId])).length, 0);
  const { id } = await ce.createEvent(t.scope, form);
  await saveRecurrenceRule(t.scope, id, { freq: 'daily' });
  const reads = async (from, to) => (await fcal.loadEvents(t.scope, { from, to })).events.filter(e => e.kind === 'event');
  assert.deepEqual((await reads('2026-10-30', '2026-11-02')).map(e => e.date), ['2026-10-30', '2026-10-31', '2026-11-01']);
  assert.equal((await ce.eventsForJob(t.scope, job.insertId)).upcoming[0].id, id, 'an open-ended series stays upcoming');
  await saveRecurrenceRule(t.scope, id, { frequency: 'monthly', max_occurrences: 3, until_date: '2024-03-31' });
  assert.equal((await ce.eventsForJob(t.scope, job.insertId)).past[0].last_date, '2024-03-31');
  assert.deepEqual((await reads('2024-02-01', '2024-04-01')).map(e => e.date), ['2024-02-29', '2024-03-31']);
  await saveRecurrenceRule(t.scope, id, { frequency: 'weekly', weekdays: [3, 5], until_date: '2026-11-27', excluded_dates: ['2026-11-20'] });
  await tx(db => shiftEventRecurrenceIn(db, t.scope, id, 2));
  const changed = (await ce.getEvent(t.scope, id)).recurrence;
  assert.deepEqual([changed.weekdays, changed.until_date, changed.excluded_dates], [[0, 5], '2026-11-29', ['2026-11-22']]);
});
