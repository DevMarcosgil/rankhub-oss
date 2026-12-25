// test/r13-field.calendar.test.js — round 13 track 4: recurring plan visits on /field/calendar (month, agenda, the ICS
// feed) and on the Dispatch Calendar (/field/dispatch). Skipped visits leave both; a moved one shows at its new time;
// a role without money.view never reads an amount in a visit title.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const plans = await import('../src/field/plans.js');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('plan visits are recurring events on the Calendar, its ICS feed and the Dispatch Calendar', async () => {
  const t = await H.tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Cora Calendar', address: '7 Fake St' });
  const plan = await t.must('plans', { action: 'create-plan', job_id: job.id, name: 'Roof check $95', rrule: 'FREQ=WEEKLY;BYDAY=MO', start_date: '2026-10-26', visit_time: '09:00', horizon_weeks: '5' });
  await plans.generatePlan({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, plan.id, { today: '2026-10-19' });
  const visits = await q('SELECT * FROM field_plan_visits WHERE plan_id=? ORDER BY occurrence_date', [plan.id]);
  const nov2 = visits.find(v => new Date(v.occurrence_date).toISOString().startsWith('2026-11-02'));
  const nov9 = visits.find(v => new Date(v.occurrence_date).toISOString().startsWith('2026-11-09'));
  await t.must('plans', { action: 'skip-visit', visit_id: nov2.id });

  const cal = await t.read('calendar', '&view=month&month=2026-11');
  const ev = cal.extra.events.filter(e => e.kind === 'visit');
  assert.ok(ev.length >= 2, `visits in November (${ev.length})`);
  assert.ok(!ev.some(e => e.date === '2026-11-02'), 'the skipped visit is not on the calendar');
  const e9 = ev.find(e => e.date === '2026-11-09');
  assert.equal(e9.time, '09:00', 'Eastern wall time after the DST change');
  assert.equal(e9.recurring, true);
  assert.match(e9.title, /Roof check/);
  assert.ok(cal.extra.kinds.includes('visit'));
  assert.equal(cal.extra.kind_labels.visit, 'Plan visit');
  // Only visits when asked for that kind.
  const only = await t.read('calendar', '&view=month&month=2026-11&kind=visit');
  assert.ok(only.extra.events.length && only.extra.events.every(e => e.kind === 'visit'));
  // Agenda HTML marks them recurring and links the plan.
  const html = await t.html(`/field/calendar?project=${t.projectId}&view=week&month=2026-11&date=2026-11-09`);
  assert.match(html, /title="Recurring plan visit">↻/);
  assert.match(html, new RegExp(`/field/plans\\?project=${t.projectId}&(amp;)?plan=${plan.id}#visit-${nov9.id}`));

  // Move one: the calendar follows.
  await t.must('plans', { action: 'move-visit', visit_id: nov9.id, date: '2026-11-11', time: '13:15' });
  const moved = (await t.read('calendar', '&view=month&month=2026-11')).extra.events.filter(e => e.kind === 'visit');
  assert.ok(moved.some(e => e.date === '2026-11-11' && e.time === '13:15'));
  assert.ok(!moved.some(e => e.date === '2026-11-09'));

  // ICS feed carries the visits (read as the feed's creator).
  const feed = await t.must('calendar', { action: 'create-feed', label: 'phone' });
  const { feedForToken, buildIcs, loadEvents } = await import('../src/field/calendar.js');
  const { events } = await loadEvents(t.scope, { from: '2026-11-01', to: '2026-11-30' });
  const ics = buildIcs(events);
  assert.match(ics, /UID:visit-\d+@rankhub/);
  assert.match(ics, /CATEGORIES:Plan visit/);
  assert.ok(typeof feedForToken === 'function' && feed.token);

  // Dispatch Calendar: kind 'visit', token colour, KPI.
  const disp = await t.read('dispatch', '&start=2026-11-01&end=2026-11-30');
  const dv = disp.extra.events.filter(e => e.extendedProps.kind === 'visit');
  assert.ok(dv.length >= 1);
  assert.ok(dv.every(e => e.backgroundColor === 'var(--chart-5)' && e.startEditable === false), 'read-only, token colour');
  assert.ok(dv.some(e => e.extendedProps.recurring === true));
  assert.equal(disp.kpis.find(k => k.label === 'Plan visits').value, dv.length);
  assert.ok(disp.extra.kinds.includes('visit'));

  // A role without money.view reads no amount in a visit title.
  const viewer = await H.withRole(t, 'viewer@example.com', ['jobs.view']);
  const vc = await viewer.read('calendar', '&view=month&month=2026-11&kind=visit');
  assert.ok(vc.extra.events.length);
  // Check the visible text only: ids and hrefs (project=1595, "id":95) are not amounts.
  assert.doesNotMatch(vc.extra.events.map(e => `${e.title} ${e.sub ?? ''}`).join('\n'), /(?<!\d)95(?:\.\d{2})?\b/);
  const vd = await viewer.read('dispatch', '&start=2026-11-01&end=2026-11-30');
  assert.doesNotMatch(JSON.stringify(vd.extra.events.filter(e => e.extendedProps.kind === 'visit')), /\$95/);
});
