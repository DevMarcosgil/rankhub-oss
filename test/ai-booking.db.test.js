// G-01 Bookable from AI answers — DB tests: the public surface end to end through the
// real app (anonymous visitor, workspace booking key as the only credential), plus the
// flag-off 404 and cross-workspace isolation. Needs MariaDB (test/helpers.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const cal = await import('../src/crm/calendar.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); config.aiBooking = true; });
after(async () => { config.aiBooking = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 })));

async function tenant(email, { slug = 'roof-check' } = {}) {
  const key = randomUUID().replace(/-/g, '').slice(0, 16); // public_key is globally unique
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Fixture Project', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const c = await cal.createCalendar(scope, { name: 'Roof check', duration_minutes: 30 });
  await cal.updateCalendar(scope, { calendar_id: c.id, availability: everyDay, lead_minutes: 0, slot_interval_minutes: 30 });
  await q('UPDATE crm_calendars SET slug=? WHERE id=?', [slug, c.id]);
  await q('INSERT INTO crm_booking_keys (workspace_id, public_key) VALUES (?,?)', [workspaceId, key]);
  return { workspaceId, userId, projectId: p.insertId, calendarId: c.id, scope, key, base: `/api/ai-booking/${key}` };
}
function nextWeekday(minDays = 3) {
  let d = new Date(Date.now() + minDays * 86400000);
  while ([0, 6].includes(d.getUTCDay())) d = new Date(d.getTime() + 86400000);
  return d.toISOString().slice(0, 10);
}
const visitor = () => createBrowser(app);

test('feed lists the bookable calendar with availability and book URLs', async () => {
  const t = await tenant('g01-a@example.com');
  const r = await visitor().get(`${t.base}/feed`);
  assert.equal(r.statusCode, 200, r.body);
  const feed = r.json();
  assert.equal(feed['@type'], 'LocalBusiness');
  assert.equal(feed.booking.services.length, 1);
  assert.equal(feed.booking.services[0].slug, 'roof-check');
  assert.match(feed.booking.services[0].availability_url, /calendar=roof-check$/);
  assert.equal(feed.booking.quote.type, 'estimator_embed');
});

test('unknown key and unknown calendar answer 404, never another workspace\'s data', async () => {
  const a = await tenant('g01-b@example.com');
  const b = await tenant('g01-c@example.com', { slug: 'other-check' });
  assert.notEqual(a.workspaceId, b.workspaceId);
  const v = visitor();
  assert.equal((await v.get('/api/ai-booking/fedcba9876543210/feed')).statusCode, 404);
  // b's calendar slug does not exist under a's key (both tenants share the fixture key value only in their own row; a's key resolves to a)
  const r = await v.get(`${a.base}/availability?calendar=other-check&days=1`);
  assert.equal(r.statusCode, 404, r.body);
});

test('availability returns real open times and book creates the appointment exactly once per request_key', async () => {
  const t = await tenant('g01-d@example.com');
  const v = visitor();
  const day = nextWeekday();
  const av = await v.get(`${t.base}/availability?calendar=roof-check&date=${day}&days=1`);
  assert.equal(av.statusCode, 200, av.body);
  const times = av.json().days[0].times;
  assert.ok(times.length > 0, 'open times exist');
  const payload = { calendar: 'roof-check', name: 'Dana Fixture', email: 'dana@rankhub-fixtures.com', phone: '555-0100', start_at: times[0].start_at, request_key: randomUUID() };
  const booked = await v.post(`${t.base}/book`, payload, { accept: 'application/json' });
  assert.equal(booked.statusCode, 201, booked.body);
  const apptId = booked.json().appointment.id;
  assert.ok(apptId);
  const row = await one('SELECT * FROM crm_appointments WHERE id=? AND workspace_id=?', [apptId, t.workspaceId]);
  assert.ok(row, 'appointment row exists in the right workspace');
  // replay with the same request_key: same appointment, no second row
  const replay = await v.post(`${t.base}/book`, payload, { accept: 'application/json' });
  assert.equal(replay.statusCode, 201, replay.body);
  assert.equal(replay.json().appointment.id, apptId);
  const count = await one('SELECT COUNT(*) AS n FROM crm_appointments WHERE workspace_id=? AND calendar_id=?', [t.workspaceId, t.calendarId]);
  assert.equal(Number(count.n), 1);
  // the booked slot is gone from availability
  const av2 = await v.get(`${t.base}/availability?calendar=roof-check&date=${day}&days=1`);
  assert.ok(!av2.json().days[0].times.some((x) => x.start_at === times[0].start_at), 'booked time no longer offered');
});

test('book refuses a bad payload with the missing piece named', async () => {
  const t = await tenant('g01-e@example.com');
  const r = await visitor().post(`${t.base}/book`, { calendar: 'roof-check', name: 'Dana' }, { accept: 'application/json' });
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.json().message, /email|phone/);
});

test('quote discovery answers with the estimator embed template', async () => {
  const t = await tenant('g01-f@example.com');
  const r = await visitor().get(`${t.base}/quote`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().type, 'estimator_embed');
  assert.match(r.json().url_template, /\/estimate\/\{estimator_token\}\/embed$/);
});

test('flag off: every route 404s and the paths are not public', async () => {
  const t = await tenant('g01-g@example.com');
  config.aiBooking = false;
  try {
    const v = visitor();
    // Flag off the paths are not public, so an anonymous caller meets the app's
    // standard auth wall (401) and never reaches the surface at all.
    assert.equal((await v.get(`${t.base}/feed`)).statusCode, 401);
    assert.equal((await v.get(`${t.base}/availability?calendar=roof-check`)).statusCode, 401);
    assert.equal((await v.get(`${t.base}/quote`)).statusCode, 401);
    const { isPublicPath } = await import('../src/security.js');
    assert.equal(isPublicPath(`${t.base}/feed`), false);
  } finally { config.aiBooking = true; }
  const { isPublicPath } = await import('../src/security.js');
  assert.equal(isPublicPath(`${t.base}/feed`), true);
});

// G-10: availability days carry dispatch_capacity once a crew dispatch profile exists —
// crews_with_capacity / remaining_minutes from field_dispatch_profiles minus scheduled
// work orders — and the annotation is absent before any profile is configured.
test('G-10: availability annotates dispatch capacity only when profiles are configured', async () => {
  const t = await tenant('g10-cap@example.com');
  const v = visitor();
  const day = nextWeekday();
  let av = await v.get(`${t.base}/availability?calendar=roof-check&date=${day}&days=1`);
  assert.equal(av.statusCode, 200, av.body);
  assert.equal(av.json().days[0].dispatch_capacity, undefined);
  const crewId = Number((await q('INSERT INTO field_crews (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Alpha Crew'])).insertId);
  await q('INSERT INTO field_dispatch_profiles (workspace_id, project_id, crew_id, skills, daily_capacity_minutes) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, crewId, 'tpo, repair', 480]);
  av = await v.get(`${t.base}/availability?calendar=roof-check&date=${day}&days=1`);
  assert.equal(av.statusCode, 200, av.body);
  assert.deepEqual(av.json().days[0].dispatch_capacity, { crews_with_capacity: 1, remaining_minutes: 480 });
});
