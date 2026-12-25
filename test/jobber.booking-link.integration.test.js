import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ready = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { linkBookingToFieldJob, getBookingLinkRule, getBookingLinkForBooking } = await import('../src/field/booking-link.js');
let app;
const json = { accept: 'application/json' };
const date = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
before(async () => { assert.ok(ready, 'MariaDB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function tenant(tag) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: tag + '@example.org', password: 'longenough123', workspaceName: tag });
  const project = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, tag, tag + '.example']);
  const projectId = project.insertId;
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const staff = createBrowser(app, { cookie: 'rh_session=' + session });
  const response = await staff.post('/crm/calendars?format=json&project=' + projectId, {
    action: 'create-calendar', name: 'Roof visit', timezone: 'UTC', duration_minutes: 60, slot_interval_minutes: 60,
    lead_minutes: 0, availability: JSON.stringify(Array.from({ length: 7 }, (_, day) => ({ day, start: 540, end: 1020 }))),
  });
  assert.equal(response.statusCode, 200, response.body);
  const calendar = response.json().result;
  const scope = { workspaceId, userId, projectId };
  const save = (params) => staff.post('/crm/calendars/field-link?format=json&project=' + projectId, { calendar_id: calendar.id, mode: 'assessment', auto_create_visit: '1', ...params }, json);
  return { ...scope, scope, staff, calendar, save };
}

function booking(day) {
  return { name: 'Taylor Customer', email: 'taylor@example.org', start_at: date(day) + 'T12:00:00.000Z', request_key: randomUUID() };
}

test('a public booking creates one job and reuses the appointment as its visit across retries', async () => {
  const t = await tenant('field-booking');
  const saved = await t.save({ default_arrival_window_min: 90 });
  assert.equal(saved.statusCode, 200, saved.body);
  const visitor = createBrowser(app);
  const input = booking(4);
  const response = await visitor.post(t.calendar.path, input, json);
  assert.equal(response.statusCode, 200, response.body);
  const id = response.json().id;
  assert.ok(id);
  const replay = await visitor.post(t.calendar.path, input, json);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().id, id);
  assert.equal(response.json().field_job_id, undefined);
  const linked = await getBookingLinkForBooking(t.scope, id);
  assert.equal(Number(linked.field_visit_id), id);
  assert.equal(linked.link_kind, 'assessment');
  assert.equal(Number((await one('SELECT job_id FROM crm_appointments WHERE id=?', [id])).job_id), Number(linked.field_job_id));
  assert.equal(linked.arrival_window_label, '12:00 PM and 1:30 PM');
  const duplicates = await Promise.all([1, 2].map(() => linkBookingToFieldJob(t.scope, { booking_id: id })));
  assert.ok(duplicates.every((r) => !r.created && Number(r.link.field_job_id) === Number(linked.field_job_id)));
  for (const table of ['field_jobs', 'field_booking_job_links', 'crm_appointments']) {
    assert.equal(Number((await one('SELECT COUNT(*) n FROM ' + table + ' WHERE project_id=?', [t.projectId])).n), 1);
  }
  const detail = await t.staff.get('/crm/calendars?tab=list&project=' + t.projectId + '&from=' + date(4) + '&to=' + date(4));
  assert.equal(detail.statusCode, 200, detail.body);
  assert.match(detail.body, /Open Field assessment/);
  const schedule = await t.staff.get('/field/job?project=' + t.projectId + '&job=' + linked.field_job_id + '&tab=schedule');
  assert.equal(schedule.statusCode, 200, schedule.body);
  assert.match(schedule.body, new RegExp('Booking #' + id));
});

test('disabled rules keep bookings in Calendar and a one-off job can omit the Field visit', async () => {
  const t = await tenant('field-mode');
  const visitor = createBrowser(app);
  const first = await visitor.post(t.calendar.path, booking(4), json);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(await getBookingLinkForBooking(t.scope, first.json().id), null);
  const saved = await t.save({ mode: 'one_off_job', auto_create_visit: undefined });
  assert.equal(saved.statusCode, 200, saved.body);
  const attempts = await Promise.all([1, 2].map(() => linkBookingToFieldJob(t.scope, { booking_id: first.json().id })));
  assert.deepEqual(attempts.map((r) => r.created).sort(), [false, true]);
  assert.equal(attempts[0].link.field_job_id, attempts[1].link.field_job_id);
  const next = await visitor.post(t.calendar.path, booking(5), json);
  assert.equal(next.statusCode, 200, next.body);
  const link = await getBookingLinkForBooking(t.scope, next.json().id);
  assert.equal(link.link_kind, 'one_off_job');
  assert.equal(link.field_visit_id, null);
  assert.equal((await one('SELECT job_id FROM crm_appointments WHERE id=?', [next.json().id])).job_id, null);
});

test('one tenant cannot configure or link another tenant’s calendar and appointment', async () => {
  const a = await tenant('booking-a');
  const b = await tenant('booking-b');
  const otherRule = await a.save({ calendar_id: b.calendar.id });
  assert.equal(otherRule.statusCode, 404, otherRule.body);
  assert.equal((await getBookingLinkRule(b.scope, b.calendar.id)).mode, 'off');
  const receipt = await createBrowser(app).post(b.calendar.path, booking(4), json);
  assert.equal(receipt.statusCode, 200, receipt.body);
  const id = receipt.json().id;
  await assert.rejects(linkBookingToFieldJob(a.scope, { booking_id: id }), { statusCode: 404 });
  assert.equal(await getBookingLinkForBooking(a.scope, id), null);
  const otherProject = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [b.workspaceId, 'Second project', 'second.example']);
  const separate = { ...b.scope, projectId: otherProject.insertId };
  await assert.rejects(linkBookingToFieldJob(separate, { booking_id: id }), { statusCode: 404 });
  const wrongProject = await b.staff.post('/crm/calendars/field-link?project=' + separate.projectId, { calendar_id: b.calendar.id, mode: 'assessment' }, json);
  assert.equal(wrongProject.statusCode, 404);
});

test('a failed Field write rolls back the public booking and the same request key can be retried', async () => {
  const t = await tenant('field-rollback');
  const saved = await t.save({});
  assert.equal(saved.statusCode, 200, saved.body);
  const visitor = createBrowser(app);
  const input = booking(3);
  await q("CREATE TRIGGER jobber_test_link_failure BEFORE INSERT ON field_booking_job_links FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test link failure'");
  try {
    const failed = await visitor.post(t.calendar.path, input, json);
    assert.equal(failed.statusCode, 500, failed.body);
    for (const table of ['field_jobs', 'crm_appointments', 'field_booking_job_links']) {
      assert.equal(Number((await one('SELECT COUNT(*) n FROM ' + table + ' WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).n), 0);
    }
  } finally {
    await q('DROP TRIGGER jobber_test_link_failure');
  }
  const retried = await visitor.post(t.calendar.path, input, json);
  assert.equal(retried.statusCode, 200, retried.body);
  assert.ok(await getBookingLinkForBooking(t.scope, retried.json().id));
});
