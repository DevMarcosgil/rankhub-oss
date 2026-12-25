// test/field.jn105.test.js — JobNimbus batch 2 (migration 105) through the HTTP tool pages, same harness as
// test/field.store.test.js. Contact extras, statuses, relations, lead sources, feed, contact -> job, global search,
// task types / subtasks / recurrence / duplicate, the job Tasks tab, the calendar (with and without field_dispatch),
// the ICS feed, the map list and the appointment reminder drafts. Test data only; no real customers.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const cal = await import('../src/field/calendar.js');
const tk = await import('../src/crm/tasks-extra.js');
const probe = await import('../src/field/schema-probe.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tkey, tool, extra = '') => `/${tkey}/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tkey, tool, extra = '') => { const r = await b.get(url(tkey, tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tkey, tool, payload) => b.post(url(tkey, tool), payload);
  const must = async (tkey, tool, payload) => { const r = await act(tkey, tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}

test('contact extras: Canadian address, phones, status workflow, display name, lead sources', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Pat Example', email: 'pat@rankhub-fixtures.com', phone_mobile: '555-0100', address_line1: '1 Test Ave', city: 'Ottawa', state: 'on', postal: 'k1a0b1', country: 'CA', source: 'Yard sign', description: 'Test record' });
  assert.equal(c.postal, 'K1A 0B1'); assert.equal(c.state, 'ON'); assert.equal(c.country, 'CA'); assert.equal(c.status_key, 'lead'); assert.equal(c.phone_mobile, '555-0100');
  assert.equal((await a.act('crm', 'contacts', { action: 'create', name: 'Bad Postal', postal: '12345', country: 'CA' })).statusCode, 400);
  // statuses are seeded on first read, editable, and refused when unknown
  const page = await a.read('crm', 'contacts', `&contact=${c.id}`);
  assert.deepEqual(page.extra.statuses.map(s => s.label), ['Lead', 'Contacted', 'Appointment Set', 'Estimate Sent', 'Customer', 'Lost', 'Inactive']);
  await a.must('crm', 'contacts', { action: 'set-status', contact_id: c.id, status_key: 'appointment_set' });
  assert.equal((await one('SELECT status_key FROM crm_contacts WHERE id=?', [c.id])).status_key, 'appointment_set');
  assert.equal((await a.act('crm', 'contacts', { action: 'set-status', contact_id: c.id, status_key: 'nope' })).statusCode, 400);
  const st = await a.must('crm', 'contacts', { action: 'create-status', label: 'Needs inspection' });
  assert.equal(st.status_key, 'needs_inspection');
  // update keeps the revision check
  const row = await one('SELECT revision FROM crm_contacts WHERE id=?', [c.id]);
  await a.must('crm', 'contacts', { action: 'update', contact_id: c.id, revision: row.revision, name: 'Pat Example', city: 'Toronto', postal: 'M5V 3L9' });
  assert.equal((await a.act('crm', 'contacts', { action: 'update', contact_id: c.id, revision: row.revision, name: 'Stale' })).statusCode, 409);
  // display-name format
  await a.must('crm', 'contacts', { action: 'save-settings', display_name_format: 'last_first' });
  const list = await a.read('crm', 'contacts');
  assert.equal(list.extra.contacts.find(x => x.id === c.id).display_name, 'Example, Pat');
  // lead sources: seeded table + add + duplicate refused
  await a.must('crm', 'contacts', { action: 'create-source', name: 'Door knock' });
  assert.equal((await a.act('crm', 'contacts', { action: 'create-source', name: 'Door knock' })).statusCode, 409);
  assert.ok((await a.read('crm', 'contacts')).extra.leadSources.some(l => l.name === 'Door knock'));
});

test('related contacts both ways; contact -> job and back; activity feed merges the job log', async () => {
  const a = await tenant('owner-a@example.com');
  const one1 = await a.must('crm', 'contacts', { action: 'create', name: 'Lee Tester', address_line1: '9 Oak Ln', city: 'Richmond', state: 'KY', postal: '40475' });
  const two = await a.must('crm', 'contacts', { action: 'create', name: 'Sam Tester' });
  await a.must('crm', 'contacts', { action: 'add-relation', contact_id: one1.id, related_contact_id: two.id, relation: 'spouse' });
  assert.equal((await a.act('crm', 'contacts', { action: 'add-relation', contact_id: one1.id, related_contact_id: two.id })).statusCode, 409);
  assert.equal((await a.act('crm', 'contacts', { action: 'add-relation', contact_id: one1.id, related_contact_id: one1.id })).statusCode, 400);
  const back = await a.read('crm', 'contacts', `&contact=${two.id}`);
  assert.equal(back.extra.relations[0].related_name, 'Lee Tester');
  await a.must('crm', 'contacts', { action: 'remove-relation', relation_id: back.extra.relations[0].id });
  assert.equal((await a.read('crm', 'contacts', `&contact=${one1.id}`)).extra.relations.length, 0, 'removing one side removes both');
  // new job from contact: address carried over, contact page lists it, the job page shows the customer
  const job = await a.must('crm', 'contacts', { action: 'new-job', contact_id: one1.id });
  assert.equal(job.contact_id, one1.id); assert.equal(job.address, '9 Oak Ln, Richmond KY 40475');
  await a.must('crm', 'contacts', { action: 'add-note', contact_id: one1.id, body: 'Called about the leak' });
  const page = await a.read('crm', 'contacts', `&contact=${one1.id}`);
  assert.equal(page.extra.jobs[0].job_code, job.job_code);
  const kinds = new Set(page.extra.feed.map(f => f.kind));
  assert.ok(kinds.has('note') && kinds.has('job') && kinds.has('activity'), [...kinds].join(','));
  assert.ok(page.extra.feed.some(f => f.kind === 'job' && f.title.startsWith(job.job_code)));
  const onlyNotes = await a.read('crm', 'contacts', `&contact=${one1.id}&feed=note`);
  assert.ok(onlyNotes.extra.feed.length >= 1 && onlyNotes.extra.feed.every(f => f.kind === 'note'));
  const jobPage = await a.read('field', 'job', `&job=${job.id}`);
  assert.equal(jobPage.extra.record.job.contact_id, one1.id);
});

test('custom fields: required and currency', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Field Test' });
  await a.must('crm', 'custom-fields', { action: 'create-field', object_type: 'contact', label: 'Deductible', field_type: 'currency', required: '1' });
  await a.must('crm', 'contacts', { action: 'save-fields', contact_id: c.id, values: { deductible: '$1,500' } });
  assert.equal((await one('SELECT value_text FROM crm_custom_field_values WHERE record_id=?', [c.id])).value_text, '1500.00');
  assert.equal((await a.act('crm', 'contacts', { action: 'save-fields', contact_id: c.id, values: { deductible: 'about 1500' } })).statusCode, 400);
  assert.equal((await a.act('crm', 'contacts', { action: 'save-fields', contact_id: c.id, values: { deductible: '' } })).statusCode, 400, 'required field cannot be emptied');
});

test('tasks: types seeded, job link, subtasks, priority, recurrence makes the next one, duplicate, done + next, Upcoming', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Task Tester' });
  const job = await a.must('crm', 'contacts', { action: 'new-job', contact_id: c.id });
  const page = await a.read('crm', 'tasks');
  assert.deepEqual(page.extra.types.map(t => t.name), ['Call', 'Email', 'Meeting', 'Site Visit', 'Follow-up', 'To-do']);
  const call = page.extra.types[0];
  // a task on a job takes the job's customer as its contact
  const parent = await a.must('crm', 'tasks', { action: 'create', job_id: job.id, title: 'Measure roof', task_type_id: call.id, priority: 'high', due_date: '2026-10-05' });
  assert.equal(parent.contact_id, c.id); assert.equal(parent.job_id, job.id); assert.equal(parent.priority, 'high');
  const sub = await a.must('crm', 'tasks', { action: 'create', contact_id: c.id, parent_task_id: parent.id, title: 'Photos of chimney' });
  assert.equal((await a.act('crm', 'tasks', { action: 'create', contact_id: c.id, parent_task_id: sub.id, title: 'Too deep' })).statusCode, 400, 'one level of subtasks');
  assert.equal((await a.act('crm', 'tasks', { action: 'create', contact_id: c.id, title: 'x', priority: 'urgent' })).statusCode, 400);
  const nested = (await a.read('crm', 'tasks')).extra.tasks.find(t => t.id === parent.id);
  assert.deepEqual(nested.subtasks.map(t => t.id), [sub.id]);
  // recurrence: completing creates the next occurrence with the same settings
  const weekly = await a.must('crm', 'tasks', { action: 'create', contact_id: c.id, title: 'Weekly check-in', due_date: '2026-10-05', recur_freq: 'weekly', recur_interval: '1' });
  const done = await a.must('crm', 'tasks', { action: 'complete', task_id: weekly.id, completed: '1' });
  assert.ok(done.next_id);
  const next = await one('SELECT * FROM crm_tasks WHERE id=?', [done.next_id]);
  assert.equal(new Date(next.due_at).toISOString(), '2026-10-12T09:00:00.000Z');
  assert.equal(next.title, 'Weekly check-in'); assert.ok(next.recurrence);
  // the daily sweep finds nothing left to make (successor exists), and makes one when it is missing
  assert.equal((await tk.runTaskRecurrence()).made, 0);
  await q('DELETE FROM crm_tasks WHERE id=?', [done.next_id]);
  assert.equal((await tk.runTaskRecurrence()).made, 1);
  // duplicate + done-with-next
  const dup = await a.must('crm', 'tasks', { action: 'duplicate', task_id: parent.id });
  const dupRow = await one('SELECT * FROM crm_tasks WHERE id=?', [dup.id]);
  assert.equal(dupRow.title, 'Measure roof'); assert.equal(dupRow.job_id, job.id); assert.equal(dupRow.priority, 'high');
  const cn = await a.must('crm', 'tasks', { action: 'complete-next', task_id: dup.id, next_title: 'Send estimate', next_due_date: '2026-10-09' });
  assert.equal((await one('SELECT title, job_id FROM crm_tasks WHERE id=?', [cn.next_id])).title, 'Send estimate');
  // reminder_at drives the follow-up job time
  const rem = await a.must('crm', 'tasks', { action: 'create', contact_id: c.id, title: 'Remind me', due_date: '2026-12-01', reminder_at: '2026-11-30T14:00:00Z' });
  const jobRow = await one("SELECT run_after FROM jobs WHERE type='crm_followup_due' AND JSON_EXTRACT(payload, '$.taskId')=?", [rem.id]);
  assert.equal(new Date(jobRow.run_after).toISOString(), '2026-11-30T14:00:00.000Z');
  // Upcoming view and the job page Tasks tab
  const up = await a.read('crm', 'tasks', '&view=upcoming');
  assert.ok(up.extra.upcoming && 'overdue' in up.extra.upcoming.groups);
  const tab = await a.read('field', 'job', `&job=${job.id}&tab=tasks`);
  assert.equal(tab.extra.tab, 'tasks');
  assert.ok(tab.extra.tasks.flat.some(t => t.title === 'Measure roof'));
  await a.must('field', 'job', { action: 'add-task', job_id: job.id, title: 'Order shingles' });
  assert.ok((await a.read('field', 'job', `&job=${job.id}&tab=tasks`)).extra.tasks.flat.some(t => t.title === 'Order shingles'));
});

async function seedCalendar(a) {
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Cal Tester', email: 'cal@rankhub-fixtures.com' });
  const job = await a.must('crm', 'contacts', { action: 'new-job', contact_id: c.id });
  const rev = (await one('SELECT revision FROM field_jobs WHERE id=?', [job.id])).revision;
  await a.must('field', 'job', { action: 'update', job_id: job.id, revision: rev, date_build_start: '2026-10-08', date_material_del: '2026-10-07', crew: 'Crew A' });
  const k = await q('INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, owner_user_id, booking_secret) VALUES (?,?,?,?,?,?,?,?)',
    [a.workspaceId, a.projectId, crypto.randomBytes(16).toString('hex'), 'Inspections', 'America/New_York', '[]', a.userId, crypto.randomBytes(32).toString('hex')]);
  const start = Date.parse('2026-10-20T14:00:00Z'); // the month view tests read this date; the reminder test moves it out of the 24 h window
  await q('INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, request_key, payload_hash, manage_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [a.workspaceId, a.projectId, k.insertId, c.id, 'Roof inspection', start, start + 3600000, start, start + 3600000, crypto.randomUUID(), 'x'.repeat(64), 'y'.repeat(64)]);
  await a.must('crm', 'tasks', { action: 'create', job_id: job.id, title: 'Call supplier', due_date: '2026-10-06', assignee_id: a.userId });
  return { c, job, calendarId: k.insertId };
}

test('calendar: month merges appointments, tasks and job dates; filters; colours; without field_dispatch', async () => {
  const a = await tenant('owner-a@example.com');
  const { job } = await seedCalendar(a);
  const dispatchExists = await probe.hasTable('field_dispatch');
  const m = await a.read('field', 'calendar', '&month=2026-10');
  const kinds = m.extra.events.map(e => `${e.kind}:${e.date}`);
  for (const k of ['appointment:2026-10-20', 'task:2026-10-06', 'milestone:2026-10-07', 'milestone:2026-10-08']) assert.ok(kinds.includes(k), `${k} in ${kinds}`);
  // Since the 10/12 live check, scheduled work orders (field_work_orders, r11) are the crew dispatch rows when 099 is absent.
  if (!dispatchExists) { assert.equal(m.extra.dispatch.present, await probe.hasTable('field_work_orders')); assert.ok(!kinds.some(k => k.startsWith('dispatch')), 'no work orders seeded, so no dispatch events'); }
  assert.equal(m.extra.grid.weeks.length, 5);
  const mine = await a.read('field', 'calendar', `&month=2026-10&user=${a.userId}`);
  assert.deepEqual([...new Set(mine.extra.events.map(e => e.kind))].sort(), ['appointment', 'task']);
  const crew = await a.read('field', 'calendar', '&month=2026-10&crew=Crew%20A&kind=milestone');
  assert.ok(crew.extra.events.every(e => e.kind === 'milestone' && e.crew === 'Crew A'), JSON.stringify(crew.extra.events.map(e => e.kind + ':' + e.date)));
  for (const d of ['2026-10-07', '2026-10-08']) assert.ok(crew.extra.events.some(e => e.date === d), d);
  const agenda = await a.read('field', 'calendar', '&view=agenda&date=2026-10-20');
  assert.ok(agenda.extra.events.some((e) => e.kind === 'appointment' && e.date === '2026-10-20'), JSON.stringify(agenda.extra.events.map((e) => e.kind + ':' + e.date))); // not events[0]: a job date that lands on the day the suite runs sorts first
  await a.must('field', 'calendar', { action: 'set-color', kind: 'crew', ref: 'Crew A', color_key: 'c5' });
  assert.ok((await a.read('field', 'calendar', '&month=2026-10&kind=milestone')).extra.events.every(e => e.color_key === 'c5'));
  assert.equal((await a.act('field', 'calendar', { action: 'set-color', kind: 'crew', ref: 'Crew A', color_key: '#ff0000' })).statusCode, 400, 'never a literal colour');
  await a.must('field', 'calendar', { action: 'save-hours', cal_hours_start: '6', cal_hours_end: '20' });
  assert.deepEqual((await a.read('field', 'calendar')).extra.hours, { start: 6, end: 20 });
  assert.equal((await a.act('field', 'calendar', { action: 'save-hours', cal_hours_start: '20', cal_hours_end: '6' })).statusCode, 400);
  // trashed jobs (peer 095) never reach the calendar when the column exists
  if (await probe.hasColumn('field_jobs', 'deleted_at')) {
    await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=?', [job.id]);
    assert.ok(!(await a.read('field', 'calendar', '&month=2026-10')).extra.events.some(e => e.kind === 'milestone'));
  }
  const html = await a.b.get(`/field/calendar?project=${a.projectId}&month=2026-10`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /cal-month/); assert.match(html.body, /Google Calendar two-way sync/); assert.match(html.body, /Connect Google Calendar|Not set up/); assert.doesNotMatch(html.body, /Parked/);
});

test('calendar route planner orders only untimed geocoded jobs and preserves scheduled appointments', async () => {
  const a = await tenant('route-a@example.com');
  const { job } = await seedCalendar(a);
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=? AND workspace_id=? AND project_id=?', [38.05, -85.7, job.id, a.workspaceId, a.projectId]);
  const plan = await a.read('field', 'calendar', '&route=1&route_date=2026-10-08&kind=milestone&crew=Crew%20A');
  assert.equal(plan.extra.route.date, '2026-10-08');
  assert.deepEqual(plan.extra.route.stops.map(s => Number(s.job_id)), [Number(job.id)]);
  assert.match(plan.extra.route.directionsUrl, /google\.com\/maps\/dir/);
  assert.equal(plan.extra.route.distanceMeters, 0);
  assert.match(plan.extra.route.estimateNote, /Straight-line distance/);

  const bad = await a.read('field', 'calendar', '&route=1&route_date=2026-02-31');
  assert.equal(bad.extra.route, null, 'invalid dates do not reach the route query');
  const html = await a.b.get(`/field/calendar?project=${a.projectId}&route=1&route_date=2026-10-08&kind=milestone&crew=Crew%20A`);
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /Plan a crew route/);
  assert.match(html.body, /Open ordered stops in Google Maps/);
});

test('calendar with field_dispatch present (a stand-in table when 099 is not installed)', async (t) => {
  if (await probe.hasTable('field_dispatch')) { t.skip('real 099 table present; shape covered by its own tests'); return; }
  const a = await tenant('owner-a@example.com');
  const { job } = await seedCalendar(a);
  await q('CREATE TABLE field_dispatch (id BIGINT AUTO_INCREMENT PRIMARY KEY, workspace_id INT NOT NULL, project_id INT NOT NULL, job_id BIGINT NULL, start_at DATETIME NOT NULL, end_at DATETIME NULL)');
  try {
    await q('INSERT INTO field_dispatch (workspace_id, project_id, job_id, start_at, end_at) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, job.id, new Date('2026-10-09T12:00:00Z'), new Date('2026-10-09T20:00:00Z')]);
    const m = await a.read('field', 'calendar', '&month=2026-10');
    assert.equal(m.extra.dispatch.present, true);
    const d = m.extra.events.filter(e => e.kind === 'dispatch');
    assert.equal(d.length, 1); assert.equal(d[0].date, '2026-10-09'); assert.equal(d[0].time, '08:00'); assert.match(d[0].title, new RegExp(job.job_code));
  } finally { await q('DROP TABLE IF EXISTS field_dispatch'); }
  assert.equal((await a.read('field', 'calendar', '&month=2026-10')).extra.dispatch.present, await probe.hasTable('field_work_orders'), 'checked per request (scheduled work orders are the dispatch rows since the 10/12 live check)');
});

test('ICS feed: token link, valid calendar, revoke = 404, other tenants cannot read it', async () => {
  const a = await tenant('owner-a@example.com');
  await seedCalendar(a);
  const r = await a.b.post(`/field/calendar?format=json&project=${a.projectId}`, { action: 'create-feed', label: 'Phone' });
  assert.equal(r.statusCode, 200, r.body);
  const feed = r.json().result;
  assert.match(feed.path, /^\/ics\/[a-f0-9]{32}\.ics$/);
  const res = await app.inject({ method: 'GET', url: feed.path }); // no cookie: the token is the credential
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/calendar/);
  assert.ok(res.body.startsWith('BEGIN:VCALENDAR\r\n') && res.body.endsWith('END:VCALENDAR\r\n'));
  // the window is today -30..+180 days, so the seeded October 2026 events show only when near; the shape is what matters
  assert.equal((res.body.match(/BEGIN:VEVENT/g) || []).length, (res.body.match(/END:VEVENT/g) || []).length);
  await a.must('field', 'calendar', { action: 'revoke-feed', token_id: feed.id });
  assert.equal((await app.inject({ method: 'GET', url: feed.path })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/ics/${'0'.repeat(32)}.ics` })).statusCode, 404);
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('field', 'calendar', { action: 'revoke-feed', token_id: feed.id })).statusCode, 404);
});

test('global search across contacts, jobs and tasks; map list with needs-geocode count', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Quinn Searchable', phone_mobile: '555-0199', address_line1: '7 Elm St', city: 'Berea', state: 'KY' });
  const job = await a.must('crm', 'contacts', { action: 'new-job', contact_id: c.id, description: 'Ridge vent leak' });
  await a.must('crm', 'tasks', { action: 'create', contact_id: c.id, title: 'Quote ridge vent' });
  const s1 = await a.read('field', 'search', `&q=${encodeURIComponent(job.job_code)}`);
  assert.equal(s1.extra.jobs[0].id, job.id, 'exact Job ID first');
  const s2 = await a.read('field', 'search', '&q=ridge');
  assert.ok(s2.extra.jobs.some(j => j.id === job.id) && s2.extra.tasks.some(t => t.title === 'Quote ridge vent'));
  assert.equal((await a.read('field', 'search', '&q=555-0199')).extra.contacts[0].id, c.id);
  assert.equal((await a.read('field', 'search', '&q=')).extra.total, 0);
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.read('field', 'search', '&q=Quinn')).extra.total, 0, 'other tenants see nothing');
  await q('UPDATE field_jobs SET lat=37.57, lng=-84.29 WHERE id=?', [job.id]);
  await a.must('crm', 'contacts', { action: 'new-job', contact_id: c.id, address: '9 Pine Rd, Richmond, KY 40475' });
  const map = await a.read('field', 'map');
  assert.equal(map.extra.total, 2); assert.equal(map.extra.pins.length, 1); assert.equal(map.extra.needs_geocode, 1);
  assert.deepEqual(map.extra.by_city.map(g => g.city).sort(), ['Berea', 'Richmond']);
  const html = await a.b.get(`/field/map?project=${a.projectId}`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /openstreetmap\.org/); assert.ok(!/maps\.google(apis)?\.com/.test(html.body), 'no Google tiles');
  // One Job Map page: main's Leaflet map and the jn105 list fallback render together.
  assert.match(html.body, /id="field-map"/); assert.match(html.body, /id="map-list"/); assert.match(html.body, /Jobs by city/);
  const only = await a.read('field', 'map', '&status=Needs%20Bid');
  assert.ok(only.extra.by_city.every(g => g.jobs.every(j => j.status === 'Needs Bid')));
});

test('#83 roles: no jobs.view = Calendar, Search and Map refused; crew may tick tasks but not add them; ICS needs a live token', async () => {
  const a = await tenant('owner-roles@example.com');
  const mk = async (email, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
    const role = await team.createRole(a.scope, { name: 'Role ' + email, permissions });
    await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
    return createBrowser(app, { cookie: 'rh_session=' + session(r.insertId, a.workspaceId) });
  };
  const none = await mk('none@example.com', ['documents.view']);
  const crew = await mk('crew@example.com', ['jobs.view']);
  for (const tool of ['calendar', 'search', 'map']) {
    const r = await none.get('/field/' + tool + '?format=json&project=' + a.projectId);
    assert.equal(r.statusCode, 403, tool + ': ' + r.body);
  }
  assert.equal((await none.post('/field/calendar?format=json&project=' + a.projectId, { action: 'create-feed', label: 'x' })).statusCode, 403);
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Task Tester' });
  const job = await a.must('crm', 'contacts', { action: 'new-job', contact_id: c.id, description: 'Gate test' });
  const jurl = '/field/job?format=json&project=' + a.projectId;
  assert.equal((await crew.post(jurl, { action: 'add-task', job_id: job.id, title: 'Crew cannot add' })).statusCode, 403);
  assert.equal((await none.post(jurl, { action: 'add-task', job_id: job.id, title: 'Nope' })).statusCode, 403);
  const added = await a.b.post(jurl, { action: 'add-task', job_id: job.id, title: 'Owner adds' });
  assert.equal(added.statusCode, 200, added.body);
  const task = await one("SELECT id FROM crm_tasks WHERE title='Owner adds'");
  assert.equal((await none.post(jurl, { action: 'complete-task', job_id: job.id, task_id: task.id })).statusCode, 403);
  const done = await crew.post(jurl, { action: 'complete-task', job_id: job.id, task_id: task.id });
  assert.equal(done.statusCode, 200, done.body);
  // The ICS path is public only in its exact token shape; anything else still needs a login.
  assert.equal((await app.inject({ method: 'GET', url: '/ics/' + 'a'.repeat(31) + '.ics' })).statusCode === 200, false);
  assert.equal((await app.inject({ method: 'GET', url: '/ics/' + 'f'.repeat(32) + '.ics' })).statusCode, 404, 'unknown token');
});

test('ICS feed is read as its creator: no jobs.view or deactivated = 404, and deactivation revokes their feeds', async () => {
  const a = await tenant('owner-ics@example.com');
  await seedCalendar(a);
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'crew-ics@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  const uid = r.insertId;
  const crewRole = await team.createRole(a.scope, { name: 'Crew ics', permissions: ['jobs.view'] });
  const blind = await team.createRole(a.scope, { name: 'No jobs ics', permissions: ['documents.view'] });
  await team.setUserRole(a.scope, { user_id: uid, role_id: crewRole.id });
  const crew = createBrowser(app, { cookie: 'rh_session=' + session(uid, a.workspaceId) });
  const made = await crew.post(`/field/calendar?format=json&project=${a.projectId}`, { action: 'create-feed', label: 'Crew phone' });
  assert.equal(made.statusCode, 200, made.body);
  const path = made.json().result.path;
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 200);
  // The creator's role loses jobs.view: the link stops serving (404), and comes back with the permission.
  await team.setUserRole(a.scope, { user_id: uid, role_id: blind.id });
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 404, 'creator without jobs.view');
  await team.setUserRole(a.scope, { user_id: uid, role_id: crewRole.id });
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 200);
  // Deactivated (even with the token row still live): 404.
  await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [uid]);
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 404, 'deactivated creator');
  await q('UPDATE users SET deactivated_at=NULL WHERE id=?', [uid]);
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 200);
  // Deactivating through Team revokes every feed the user made; reactivating does not bring them back.
  await team.deactivateUser(a.scope, { user_id: uid });
  const live = await one('SELECT COUNT(*) AS n FROM crm_ics_tokens WHERE user_id=? AND revoked_at IS NULL', [uid]);
  assert.equal(Number(live.n), 0, 'feeds revoked on deactivation');
  await team.reactivateUser(a.scope, { user_id: uid });
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 404, 'a revoked feed stays revoked');
});

test('New job from a contact needs jobs.edit (Crew 403, nothing created) and money.edit to set a price', async () => {
  const a = await tenant('owner-newjob@example.com');
  const mk = async (email, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
    const role = await team.createRole(a.scope, { name: 'Role ' + email, permissions });
    await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
    return createBrowser(app, { cookie: 'rh_session=' + session(r.insertId, a.workspaceId) });
  };
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Gate Contact' });
  const url = `/crm/contacts?format=json&project=${a.projectId}`;
  const crew = await mk('crew-nj@example.com', ['jobs.view', 'documents.view']);
  const refused = await crew.post(url, { action: 'new-job', contact_id: c.id });
  assert.equal(refused.statusCode, 403, refused.body);
  assert.match(refused.body, /jobs\.edit/);
  const lead = await mk('lead-nj@example.com', ['jobs.view', 'jobs.edit']);
  const priced = await lead.post(url, { action: 'new-job', contact_id: c.id, price: '1,200' });
  assert.equal(priced.statusCode, 403, priced.body);
  assert.match(priced.body, /money\.edit/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id=?', [a.workspaceId])).n), 0, 'nothing was created');
  const plain = await lead.post(url, { action: 'new-job', contact_id: c.id, price: '' });
  assert.equal(plain.statusCode, 200, plain.body);
  const job = await one('SELECT price_cents FROM field_jobs WHERE workspace_id=?', [a.workspaceId]);
  assert.equal(job.price_cents, null);
});

test('appointment reminders: one email draft 24 h before, never sent, none without an email', async () => {
  const a = await tenant('owner-a@example.com');
  const { calendarId } = await seedCalendar(a);
  const far = Date.now() + 30 * 86400000; // the seeded 2026-10-20 appointment falls inside the window on 10/19, so move it well past
  await q("UPDATE crm_appointments SET start_ms=?, end_ms=?, reserved_start_ms=?, reserved_end_ms=? WHERE calendar_id=? AND title='Roof inspection'", [far, far + 3600000, far, far + 3600000, calendarId]);
  const noEmail = await a.must('crm', 'contacts', { action: 'create', name: 'No Email Tester' });
  const soon = Date.now() + 3 * 3600000; const later = Date.now() + 3 * 86400000;
  const ins = (contactId, start) => q('INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, request_key, payload_hash, manage_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [a.workspaceId, a.projectId, calendarId, contactId, 'Estimate visit', start, start + 1800000, start, start + 1800000, crypto.randomUUID(), 'x'.repeat(64), 'y'.repeat(64)]);
  const cal1 = await one('SELECT id FROM crm_contacts WHERE email=?', ['cal@rankhub-fixtures.com']);
  const s1 = await ins(cal1.id, soon); await ins(noEmail.id, soon + 60000); await ins(cal1.id, later);
  const out = await cal.runAppointmentReminders();
  assert.equal(out.drafted, 1); assert.equal(out.no_email, 1);
  const appt = await one('SELECT reminder_draft_id FROM crm_appointments WHERE id=?', [s1.insertId]);
  const msg = await one('SELECT * FROM crm_messages WHERE id=?', [appt.reminder_draft_id]);
  assert.equal(msg.status, 'draft'); assert.equal(msg.direction, 'outbound'); assert.match(msg.body, /reminder of your appointment \(Estimate visit\)/);
  assert.equal((await cal.runAppointmentReminders()).drafted, 0, 'one draft per appointment');
});

test('#83 Crew probe: no money.view = no job price in Search (JSON + HTML), the contact record (jobs + feed, JSON + HTML) or Map pins', async () => {
  const a = await tenant('owner-probe@example.com');
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'crew-probe@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(a.scope, { name: 'Crew probe', permissions: ['jobs.view', 'jobs.edit', 'documents.view'] });
  await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
  const crew = createBrowser(app, { cookie: 'rh_session=' + session(r.insertId, a.workspaceId) });
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Probe Customer', email: 'probe@rankhub-fixtures.com' });
  const job = await a.must('crm', 'contacts', { action: 'new-job', contact_id: c.id, description: 'Probe roof', price: '4,321' });
  await q('UPDATE field_jobs SET lat=38.0, lng=-84.5 WHERE id=?', [job.id]);
  // A Job Log line with an amount in its text (the shape bid/A-P/A-R lines take).
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, source) VALUES (?,?,?,'update_job','Bid option Probe: $4,321.00','app')", [a.workspaceId, a.projectId, job.id]);
  const code = (await one('SELECT job_code, price_cents FROM field_jobs WHERE id=?', [job.id]));
  assert.equal(code.price_cents, 432100);
  const P = a.projectId;
  const AMOUNT = /4,321|432100/;
  // Owner sees the amount everywhere (the probe's control).
  const os = await a.read('field', 'search', '&q=Probe');
  assert.equal(os.extra.jobs[0].price_cents, 432100);
  const oc = await a.read('crm', 'contacts', `&contact=${c.id}`);
  assert.equal(oc.extra.jobs[0].price_cents, 432100);
  assert.ok(oc.extra.feed.some(f => /4,321/.test(f.text)), 'owner feed carries the amount');
  // Crew: Search JSON + HTML.
  const sj = await crew.get(`/field/search?format=json&project=${P}&q=Probe`);
  assert.equal(sj.statusCode, 200, sj.body);
  assert.equal(sj.json().extra.jobs.length, 1);
  assert.equal(sj.json().extra.jobs[0].price_cents, null);
  assert.doesNotMatch(sj.body, AMOUNT);
  const sh = await crew.get(`/field/search?project=${P}&q=Probe`);
  assert.equal(sh.statusCode, 200);
  assert.doesNotMatch(sh.body, AMOUNT);
  // Crew: the contact record (its jobs list and the activity feed with the Job Log line), JSON + HTML.
  const cj = await crew.get(`/crm/contacts?format=json&project=${P}&contact=${c.id}`);
  assert.equal(cj.statusCode, 200, cj.body);
  assert.equal(cj.json().extra.jobs[0].price_cents, null);
  assert.ok(cj.json().extra.feed.some(f => f.kind === 'job'), 'the Job Log line is still there');
  assert.doesNotMatch(cj.body, AMOUNT);
  const ch = await crew.get(`/crm/contacts?project=${P}&contact=${c.id}`);
  assert.equal(ch.statusCode, 200);
  assert.doesNotMatch(ch.body, AMOUNT);
  // Feed search runs after the mask: searching the amount finds nothing.
  const fq = await crew.get(`/crm/contacts?format=json&project=${P}&contact=${c.id}&feed_q=4%2C321`);
  assert.equal(fq.json().extra.feed.length, 0, 'feed search cannot locate a hidden amount');
  // Crew: Map pins (JSON + HTML).
  const mj = await crew.get(`/field/map?format=json&project=${P}`);
  assert.equal(mj.statusCode, 200, mj.body);
  const pin = (mj.json().extra.pins || []).find(p => p.id === job.id);
  assert.ok(pin, 'the job is pinned');
  assert.equal(pin.price_cents, null);
  assert.doesNotMatch(mj.body, AMOUNT);
  const mh = await crew.get(`/field/map?project=${P}`);
  assert.doesNotMatch(mh.body, AMOUNT);
  assert.ok(code.job_code);
});

test('#83 Crew probe: /crm/tasks create, update, duplicate and complete-next on a job need jobs.edit (like the Job Tasks tab); ticking done needs jobs.view; contact-only tasks stay open to Crew', async () => {
  const a = await tenant('owner-crmtasks@example.com');
  const mk = async (email, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
    const role = await team.createRole(a.scope, { name: 'Role ' + email, permissions });
    await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
    return createBrowser(app, { cookie: 'rh_session=' + session(r.insertId, a.workspaceId) });
  };
  const crew = await mk('crew-crmtasks@example.com', ['jobs.view']);
  const blind = await mk('blind-crmtasks@example.com', ['documents.view']);
  const turl = '/crm/tasks?format=json&project=' + a.projectId;
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Crm Task Probe' });
  const job = await a.must('crm', 'contacts', { action: 'new-job', contact_id: c.id, description: 'Crm task gate' });
  const count = async () => Number((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=?', [a.workspaceId])).n);
  // create with a job_id: Crew 403, nothing written
  const before = await count();
  assert.equal((await crew.post(turl, { action: 'create', contact_id: c.id, job_id: job.id, title: 'Crew job task' })).statusCode, 403);
  assert.equal(await count(), before, 'refused create wrote nothing');
  // owner creates the job task
  const made = await a.must('crm', 'tasks', { action: 'create', contact_id: c.id, job_id: job.id, title: 'Owner job task' });
  // a subtask under a job's task is job data too
  assert.equal((await crew.post(turl, { action: 'create', contact_id: c.id, parent_task_id: made.id, title: 'Crew subtask' })).statusCode, 403);
  // update: Crew 403 on the job task, title unchanged; moving it off the job is refused too
  assert.equal((await crew.post(turl, { action: 'update', task_id: made.id, title: 'Crew renamed' })).statusCode, 403);
  assert.equal((await crew.post(turl, { action: 'update', task_id: made.id, job_id: '' })).statusCode, 403);
  assert.equal((await one('SELECT title, job_id FROM crm_tasks WHERE id=?', [made.id])).title, 'Owner job task');
  // duplicate and complete-next: Crew 403, nothing written
  const mid = await count();
  assert.equal((await crew.post(turl, { action: 'duplicate', task_id: made.id })).statusCode, 403);
  assert.equal((await crew.post(turl, { action: 'complete-next', task_id: made.id, next_title: 'Next' })).statusCode, 403);
  assert.equal(await count(), mid, 'refused duplicate/complete-next wrote nothing');
  assert.equal((await one('SELECT completed_at FROM crm_tasks WHERE id=?', [made.id])).completed_at, null);
  // ticking done: no jobs.view = 403; Crew (jobs.view) may
  assert.equal((await blind.post(turl, { action: 'complete', task_id: made.id })).statusCode, 403);
  const done = await crew.post(turl, { action: 'complete', task_id: made.id });
  assert.equal(done.statusCode, 200, done.body);
  assert.ok((await one('SELECT completed_at FROM crm_tasks WHERE id=?', [made.id])).completed_at);
  // a contact-only task is not job data: Crew may still add, change and duplicate it
  const own = await crew.post(turl, { action: 'create', contact_id: c.id, title: 'Crew call back' });
  assert.equal(own.statusCode, 200, own.body);
  const ownId = own.json().result.id;
  assert.equal((await crew.post(turl, { action: 'update', task_id: ownId, title: 'Crew call back 2' })).statusCode, 200);
  assert.equal((await crew.post(turl, { action: 'duplicate', task_id: ownId })).statusCode, 200);
  // ...but cannot attach it to a job
  assert.equal((await crew.post(turl, { action: 'update', task_id: ownId, job_id: job.id })).statusCode, 403);
  // owner: duplicate of the job task works and keeps the job
  const dup = await a.must('crm', 'tasks', { action: 'duplicate', task_id: made.id });
  assert.equal(Number((await one('SELECT job_id FROM crm_tasks WHERE id=?', [dup.id])).job_id), Number(job.id));
});

test('#83: "Task due" notices on the Time page lose their amounts without money.view (hideLaborMoney)', () => {
  const vm = team.hideLaborMoney({ state: 'ok', kpis: [], tables: [], extra: { notices: [{ text: 'Task due: collect $5,000 deposit' }] } });
  assert.equal(vm.extra.notices[0].text, 'Task due: collect $*** deposit');
});
test('JN-016: a contact books its own calendar interval; repeat submissions reuse the appointment', async () => {
  const a = await tenant('contact-schedule@example.com');
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Appointment contact' });
  const k = await a.must('crm', 'calendars', { action: 'create-calendar', name: 'Office hours', timezone: 'America/New_York' });
  const day = new Date(Date.now() + 7 * 86400000);
  while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
  const date = day.toISOString().slice(0, 10);
  const html = await a.b.get(`/crm/contacts?project=${a.projectId}&contact=${c.id}`);
  assert.match(html.body, /name="action" value="book-contact"/);
  const input = { action: 'book-contact', contact_id: c.id, calendar_id: k.id, date, start_time: '10:00', end_time: '10:45', title: 'Measure roof', request_key: crypto.randomUUID() };
  const saved = await a.must('crm', 'contacts', input);
  assert.equal((await a.must('crm', 'contacts', input)).id, saved.id);
  const events = (await a.read('field', 'calendar', `&view=day&date=${date}`)).extra.events;
  const e = events.find(row => row.kind === 'appointment' && Number(row.id) === saved.id);
  assert.ok(e);
  assert.equal(Date.parse(e.end) - Date.parse(e.start), 45 * 60000);
  assert.equal((await one('SELECT contact_id FROM crm_appointments WHERE id=?', [saved.id])).contact_id, c.id);
  assert.equal((await a.act('crm', 'contacts', { ...input, end_time: '09:00', request_key: crypto.randomUUID() })).statusCode, 400);
  const other = await tenant('other-calendar@example.com');
  const foreign = await other.must('crm', 'calendars', { action: 'create-calendar', name: 'Other office' });
  assert.equal((await a.act('crm', 'contacts', { ...input, calendar_id: foreign.id, request_key: crypto.randomUUID() })).statusCode, 404);
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_appointments WHERE contact_id=?', [c.id])).n, 1);
});

test('JN-015: Field search returns visible matching file names and excludes archived files', async () => {
  const a = await tenant('file-search@example.com');
  async function file(name, archived) {
    return q('INSERT INTO field_documents (workspace_id, project_id, name, mime, size_bytes, sha256, storage_key, archived_at) VALUES (?,?,?,?,?,?,?,?)',
      [a.workspaceId, a.projectId, name, 'application/pdf', 1, 'a'.repeat(64), 'test', archived]);
  }
  const wanted = await file('Permit 101.pdf', null);
  await file('Permit archived.pdf', new Date());
  await file('Other file.pdf', null);
  const r = await a.read('field', 'search', '&types=documents&q=Permit');
  assert.deepEqual(r.extra.documents.map(d => d.id), [wanted.insertId]);
  assert.equal(r.extra.total, 1);
  const html = await a.b.get(`/field/search?project=${a.projectId}&types=documents&q=Permit`);
  assert.match(html.body, /Permit 101\.pdf/);
  assert.doesNotMatch(html.body, /Permit archived/);
  const restricted = await file('Permit owner only.pdf', null);
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [restricted.insertId]);
  const u = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())",
    [a.workspaceId, 'file-member@example.com', hashPassword('longenough123'), 'File reader', 'member']);
  const role = await team.createRole(a.scope, { name: 'File reader', permissions: ['jobs.view', 'documents.view'] });
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: role.id });
  const member = createBrowser(app, { cookie: 'rh_session=' + session(u.insertId, a.workspaceId) });
  const result = await member.get(`/field/search?format=json&project=${a.projectId}&q=Permit&types=documents`);
  assert.deepEqual(result.json().extra.documents.map(d => d.id), [wanted.insertId]);
});
test('JN-015: the Field header searches custom fields and suppliers without showing archived contacts', async () => {
  const a = await tenant('more-search@example.com');
  const c = await a.must('crm', 'contacts', { action: 'create', name: 'Contact search' });
  await a.must('crm', 'custom-fields', { action: 'create-field', object_type: 'contact', label: 'Badge', field_type: 'text' });
  await a.must('crm', 'contacts', { action: 'save-fields', contact_id: c.id, values: { badge: 'RafterBlue' } });
  const item = await a.must('field', 'catalog', { action: 'create', name: 'Fixture shingle', supplier: 'RafterBlue Supply' });
  const matches = (await a.read('field', 'search', '&q=RafterBlue')).extra;
  assert.deepEqual(matches.contacts.map(row => row.id), [c.id]);
  assert.ok(matches.catalog.some(row => row.id === item.id));
  const page = await a.b.get(`/field/board?project=${a.projectId}`);
  assert.match(page.body, /action="\/field\/search"[^>]+role="search"/);
  await q('UPDATE crm_contacts SET archived_at=NOW() WHERE id=?', [c.id]);
  assert.equal((await a.read('field', 'search', '&q=RafterBlue')).extra.contacts.length, 0);
});
test('JN-015: selecting a contact boosts it before the result limit, without changing matches', async () => {
  const a = await tenant('recent-search@example.com');
  const target = await a.must('crm', 'contacts', { action: 'create', name: 'ZZ Fixture customer' });
  for (let i = 0; i < 21; i++) await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [a.workspaceId, a.projectId, `AA Fixture ${i}`]);
  const url = `/field/search?format=json&project=${a.projectId}&q=Fixture&types=contacts`;
  assert.ok(!(await a.b.get(url)).json().extra.contacts.some(c => c.id === target.id));
  const cookie = `rh_fs_${a.workspaceId}_${a.projectId}_${a.userId}=contacts-${target.id}`;
  assert.equal((await a.b.get(url, { cookie })).json().extra.contacts[0].id, target.id);
  assert.equal((await a.b.get(url.replace('q=Fixture', 'q=nonexistent'))).json().extra.contacts.length, 0);
});
test('JN-015: internal tasks without a contact can be opened from search', async () => {
  const a = await tenant('task-search@example.com');
  const task = await a.must('crm', 'tasks', { action: 'create', internal: '1', title: 'Confirm fixture delivery' });
  const page = await a.b.get(`/field/search?project=${a.projectId}&q=Confirm%20fixture&types=tasks`);
  assert.match(page.body, new RegExp(`/crm/tasks\\?project=${a.projectId}&(?:amp;)?task=${task.id}`));
});
test('JN-006 and JN-010: contact activity can be filtered to a linked contact only', async () => {
  const a = await tenant('link-feed@example.com');
  const left = await a.must('crm', 'contacts', { action: 'create', name: 'Resident' });
  const right = await a.must('crm', 'contacts', { action: 'create', name: 'Owner' });
  const third = await a.must('crm', 'contacts', { action: 'create', name: 'Unrelated' });
  await a.must('crm', 'contacts', { action: 'add-relation', contact_id: left.id, related_contact_id: right.id });
  await a.must('crm', 'contacts', { action: 'add-note', contact_id: right.id, body: 'Schedule with resident' });
  await a.must('crm', 'contacts', { action: 'add-note', contact_id: third.id, body: 'Unrelated detail' });
  const feed = id => a.read('crm', 'contacts', `&contact=${left.id}&feed=note&feed_contact=${id}`);
  assert.ok((await feed(right.id)).extra.feed.some(row => row.text.includes('Schedule with resident')));
  assert.ok(!(await feed(third.id)).extra.feed.some(row => row.text.includes('Unrelated detail')));
  const page = await a.b.get(`/crm/contacts?project=${a.projectId}&contact=${left.id}&feed=note&feed_contact=${right.id}`);
  assert.match(page.body, /name="feed_contact"/);
  assert.match(page.body, /Schedule with resident/);
  await q('UPDATE crm_contacts SET archived_at=NOW() WHERE id=?', [right.id]);
  assert.ok(!(await feed(right.id)).extra.feed.some(row => row.text.includes('Schedule with resident')));
});

test('JN-031: estimated job minutes survive edits, may be cleared, and share the record with tracked time and task count', async () => {
  const a = await tenant('duration-jn@example.com');
  const job = await a.must('field', 'board', { action: 'create', customer_name: 'Time fixture', estimated_minutes: '125' });
  const jobPage = () => a.read('field', 'job', `&job=${job.id}`);
  let j = (await jobPage()).extra.record.job;
  assert.equal(j.estimated_minutes, 125);
  await a.must('field', 'job', { action: 'update', job_id: job.id, revision: j.revision, description: 'Keep the time' });
  j = (await jobPage()).extra.record.job;
  assert.equal(j.estimated_minutes, 125);
  assert.equal(j.actual_minutes, 0);
  assert.equal(j.task_count, 0);
  const worker = await a.must('field', 'timesheets', { action: 'add-worker', name: 'Test crew' });
  await a.must('field', 'job', { action: 'add-time', job_id: job.id, worker_id: worker.id, date: '2026-11-28', minutes: '90' });
  const task = await a.must('field', 'job', { action: 'add-task', job_id: job.id, title: 'Inspect shed' });
  await a.must('field', 'job', { action: 'complete-task', job_id: job.id, task_id: task.id });
  j = (await jobPage()).extra.record.job;
  assert.equal(j.actual_minutes, 90);
  assert.equal(j.task_count, 1, 'count includes completed tasks');
  const detail = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}`);
  assert.match(detail.body, /Estimated labor: 125 min/);
  assert.match(detail.body, /Tracked labor: 90 min/);
  const bad = await a.act('field', 'job', { action: 'update', job_id: job.id, revision: j.revision, estimated_minutes: '-1' });
  assert.equal(bad.statusCode, 400);
  await a.must('field', 'job', { action: 'update', job_id: job.id, revision: j.revision, estimated_minutes: '' });
  assert.equal((await jobPage()).extra.record.job.estimated_minutes, null);
});
