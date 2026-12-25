// test/roofr-l5.calendar-triggers.test.js - Roofr RX-w5-10: workflow triggers on Jobs calendar events. Created, updated
// and deleted fire where the event is written; coming up and finished come from the hourly pass. Only an event on a job
// fires, the event type narrows it, and the job's workflow runs. Nothing is sent (the step is a job note).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const field = await import('../src/field/store.js');
const ce = await import('../src/field/calendar-events.js');
const tt = await import('../src/crm/time-triggers.js');
const cal = await import('../src/crm/calendar-event-triggers.js');
const wf = await import('../src/crm/workflows.js');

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
  const must = async (tool, payload) => { const r = await b.post(`/crm/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, must };
}
async function drain(rounds = 6) {
  for (let i = 0; i < rounds; i++) { await q("UPDATE jobs SET state='done', active_dedupe_key=NULL WHERE type IN ('crm_webhook_deliver','crm_doc_email') AND state='queued'"); const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
}
async function build(a, name, trigger) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger, steps: [{ id: 'n', type: 'add_job_note', config: { body: `${name} {{job.code}}` } }] }) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  return w;
}
const runs = async (w) => Number((await q('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id]))[0].n);
const etDate = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const etTime = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });

test('pure: registered live with filters, job-scoped; the scan bound and which occurrences are due', () => {
  for (const k of Object.keys(cal.CAL_TRIGGERS)) {
    assert.ok(wf.TRIGGER_FILTERS[k].includes('calendar_type'), k);
    assert.ok(wf.JOB_SCOPED_TRIGGERS.has(k), k);
  }
  assert.deepEqual(tt.TIME_TRIGGERS.filter(t => t.startsWith('calendar_event.')), ['calendar_event.upcoming', 'calendar_event.finished']);
  assert.equal(cal.maxHoursLeftOf([{ trigger: { filters: {} } }]), 24);
  assert.equal(cal.maxHoursLeftOf([{ trigger: { filters: { hours_left_max: '2' } } }, JSON.stringify({ trigger: { filters: { hours_left_max: 48 } } })]), 48);
  assert.equal(cal.maxHoursLeftOf([{ trigger: { filters: { hours_left_max: 99999 } } }]), cal.UPCOMING_MAX_HOURS);
  const now = new Date('2026-11-23T15:00:00Z');
  const occ = [
    { event_id: 1, job_id: 5, start: '2026-11-23T17:00:00Z', end: '2026-11-23T18:00:00Z', all_day: false },
    { event_id: 2, job_id: 5, start: '2026-11-25T17:00:00Z', end: '2026-11-25T18:00:00Z', all_day: false },
    { event_id: 3, job_id: 5, start: '2026-11-23T12:00:00Z', end: '2026-11-23T13:00:00Z', all_day: false },
    { event_id: 4, start: '2026-11-23T16:00:00Z', end: '2026-11-23T17:00:00Z', all_day: false },
  ];
  assert.deepEqual(cal.dueOccurrences('calendar_event.upcoming', occ, { now, hours: 24 }).map(x => [x.o.event_id, x.hours_left]), [[1, 2]]);
  assert.deepEqual(cal.dueOccurrences('calendar_event.finished', occ, { now }).map(x => x.o.event_id), [3]);
  assert.equal(wf.matches({ calendar_type: 'inspection|estimate_visit', hours_left_max: '4' }, { calendar_type: 'inspection', hours_left: 2 }), true);
  assert.equal(wf.matches({ calendar_type: 'inspection', hours_left_max: '1' }, { calendar_type: 'inspection', hours_left: 2 }), false);
});

test('pure: an occurrence from the hourly scan carries its numeric event id, not the "id:date" occurrence key', () => {
  const p = cal.calPayload({ id: '12:2026-11-23', event_id: 12, event_type: 'inspection', job_id: 5, title: 'Visit' });
  assert.equal(p.event_id, 12);
  assert.equal(p.calendar_type, 'inspection');
  assert.equal(cal.calPayload({ id: 7, type: 'other', job_id: 5, title: 'x' }).event_id, 7, 'a row written by createEvent still reads id');
});

test('created / updated / deleted run the job workflow, narrowed by event type; an event with no job fires nothing', async () => {
  const a = await tenant('cal-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Lee Example', customer_email: 'lee@example.com' });
  const made = await build(a, 'Inspection booked', { type: 'calendar_event.created', filters: { calendar_type: 'inspection' } });
  const changed = await build(a, 'Event moved', { type: 'calendar_event.updated', filters: {} });
  const gone = await build(a, 'Event deleted', { type: 'calendar_event.deleted', filters: {} });
  const base = { title: 'Roof check', start_date: '2030-05-01', start_time: '09:00', end_time: '10:00' };
  await ce.createEvent(a.scope, { ...base, type: 'sales_meeting', job_id: String(job.id) });
  await ce.createEvent(a.scope, { ...base, type: 'inspection' });
  const ev = await ce.createEvent(a.scope, { ...base, type: 'inspection', job_id: String(job.id) });
  await ce.updateEvent(a.scope, { ...base, id: ev.id, type: 'inspection', job_id: String(job.id), start_time: '11:00', end_time: '12:00' });
  await ce.deleteEvent(a.scope, { id: ev.id });
  await drain();
  assert.equal(await runs(made), 1, 'only the inspection on a job');
  assert.equal(await runs(changed), 1);
  assert.equal(await runs(gone), 1);
  const [row] = await q('SELECT job_id FROM crm_workflow_runs WHERE workflow_id=?', [made.id]);
  assert.equal(Number(row.job_id), Number(job.id));
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_messages"))[0].n), 0, 'nothing is sent');
});

test('coming up and finished fire from the hourly pass, once per occurrence', async () => {
  const a = await tenant('cal-b@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Ana Example', customer_email: 'ana@example.com' });
  const soon = await build(a, 'Visit soon', { type: 'calendar_event.upcoming', filters: { calendar_type: 'inspection', hours_left_max: '6' } });
  const done = await build(a, 'Visit done', { type: 'calendar_event.finished', filters: {} });
  const now = Date.now();
  const startSoon = now + 3 * 3600000; const startPast = now - 3 * 3600000;
  await ce.createEvent(a.scope, { type: 'inspection', title: 'Soon', job_id: String(job.id), start_date: etDate(startSoon), start_time: etTime(startSoon), end_date: etDate(startSoon + 3600000), end_time: etTime(startSoon + 3600000) });
  await ce.createEvent(a.scope, { type: 'inspection', title: 'Later', job_id: String(job.id), start_date: etDate(now + 72 * 3600000), start_time: '09:00', end_time: '10:00' });
  await ce.createEvent(a.scope, { type: 'other', title: 'Past', job_id: String(job.id), start_date: etDate(startPast), start_time: etTime(startPast), end_date: etDate(startPast + 3600000), end_time: etTime(startPast + 3600000) });
  const first = await tt.runTimeTriggers();
  assert.equal(first.emitted, 2, JSON.stringify(first));
  assert.equal((await tt.runTimeTriggers()).emitted, 0, 'once per occurrence');
  await drain();
  assert.equal(await runs(soon), 1); assert.equal(await runs(done), 1);
});
