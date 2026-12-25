// test/field.timesheets.test.js — time tracking (migration 089): workers, timers, typed entries, the week view, CSV
// export, the Tracked labor column on Job Profit, scoping and the read-only API. Same harness as
// test/field.checklists.test.js. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');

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
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
const logOf = jobId => q("SELECT kind, said FROM field_log WHERE job_id=? AND kind='time' ORDER BY id", [jobId]);
const timeOf = async (a, jobId) => (await a.read('job', `&job=${jobId}&tab=time`)).extra.record.time;
// Pushes a running timer's start back so a stop computes real minutes without waiting.
const backdate = (entryId, minutes) => q('UPDATE field_time_entries SET started_at = started_at - INTERVAL ? MINUTE WHERE id=?', [minutes, entryId]);

test('migration 089 creates field_workers and field_time_entries with the agreed columns and indexes', async () => {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('field_workers','field_time_entries')")).map(r => r.t || r.TABLE_NAME).sort();
  assert.deepEqual(tables, ['field_time_entries', 'field_workers']);
  const cols = async t => Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?", [t])).map(r => [r.c, r]));
  const w = await cols('field_workers');
  for (const c of ['workspace_id', 'project_id', 'name', 'hourly_rate_cents', 'user_id', 'active', 'created_at']) assert.ok(w[c], c);
  assert.equal(w.hourly_rate_cents.n, 'YES');
  assert.equal(w.user_id.n, 'YES');
  assert.equal(String(w.active.d), '1');
  const e = await cols('field_time_entries');
  for (const c of ['workspace_id', 'project_id', 'job_id', 'worker_id', 'started_at', 'ended_at', 'minutes', 'break_minutes', 'note', 'created_by', 'created_at']) assert.ok(e[c], c);
  assert.equal(e.job_id.n, 'NO', 'an entry always belongs to a job');
  assert.equal(e.ended_at.n, 'YES', 'NULL while the timer runs');
  assert.equal(e.minutes.n, 'YES');
  assert.equal(String(e.break_minutes.d), '0');
  const idx = (await q("SELECT index_name AS i, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS cols FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='field_time_entries' GROUP BY index_name")).map(r => `${r.i}:${r.cols}`).sort();
  assert.ok(idx.some(x => /job_id,id$/.test(x)), `by job: ${idx}`);
  assert.ok(idx.some(x => /worker_id,started_at$/.test(x)), `by worker+started_at: ${idx}`);
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name LIKE '089_field_timesheets%'"));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_workers')).n), 0, 'seeds nothing');
});

test('helpers: Eastern wall clock to UTC across DST, the Monday week, hour labels, clock and minute parsing', () => {
  assert.equal(field.fromBusinessTime('2026-07-01', '08:00').toISOString(), '2026-07-01T12:00:00.000Z', 'EDT is UTC-4');
  assert.equal(field.fromBusinessTime('2026-01-15', '08:00').toISOString(), '2026-01-15T13:00:00.000Z', 'EST is UTC-5');
  assert.equal(field.fromBusinessTime('2026-11-01', '03:00').toISOString(), '2026-11-01T08:00:00.000Z', 'after the fall-back hour');
  const w = field.weekOf('2026-10-03');
  assert.deepEqual([w.start, w.end, w.prev, w.next], ['2026-09-28', '2026-10-04', '2026-09-21', '2026-10-05']);
  assert.equal(w.days.length, 7);
  assert.equal(field.weekOf('2026-09-28').start, '2026-09-28', 'a Monday is its own week');
  assert.equal(field.weekOf('2026-10-04').start, '2026-09-28', 'Sunday closes the week');
  assert.equal(w.from.toISOString(), '2026-09-28T04:00:00.000Z');
  assert.throws(() => field.weekOf('next week'), { statusCode: 400 });
  assert.deepEqual([0, 60, 90, 195, 7].map(field.hoursLabel), ['0h', '1h', '1.5h', '3.25h', '0.12h']);
  assert.equal(field.clockOf('7:05'), '07:05');
  assert.equal(field.clockOf(''), null);
  assert.throws(() => field.clockOf('25:00'), { statusCode: 400 });
  assert.throws(() => field.clockOf('7am'), { statusCode: 400 });
  assert.equal(field.minutesOf('90'), 90);
  assert.throws(() => field.minutesOf('1.5'), { statusCode: 400 });
  assert.throws(() => field.minutesOf('-5'), { statusCode: 400 });
  assert.equal(field.laborCostCents(90, 2500), 3750);
  assert.equal(field.laborCostCents(90, null), null);
  assert.equal(field.laborCostCents(1, 2500), 42, 'rounded to the cent');
});

test('workers: add with a rate, fix the rate, clear it, tie to a login, deactivate and restore; bad input is a 400', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '25' });
  assert.equal(pat.hourly_rate_cents, 2500);
  const lee = await a.must('timesheets', { action: 'add-worker', name: 'Lee Larch' });
  assert.equal(lee.hourly_rate_cents, null, 'no rate is fine');
  assert.equal((await a.act('timesheets', { action: 'add-worker', name: '' })).statusCode, 400);
  assert.equal((await a.act('timesheets', { action: 'add-worker', name: 'Bad Rate', rate: 'twenty' })).statusCode, 400);
  assert.equal((await a.act('timesheets', { action: 'add-worker', name: 'Ghost', user_id: 999999 })).statusCode, 404, 'a login outside the workspace');
  let page = await a.read('timesheets');
  assert.deepEqual(page.extra.workers.map(w => [w.name, w.hourly_rate_cents, w.active]), [['Lee Larch', null, 1], ['Pat Pine', 2500, 1]]);
  assert.deepEqual(page.kpis.map(k => [k.label, k.value]), [['Hours this week', '0h'], ['Labor cost', '$0.00'], ['Workers', 0], ['Jobs', 0], ['Running timers', 0]]);

  await a.must('timesheets', { action: 'update-worker', worker_id: pat.id, name: 'Pat Pine Jr', rate: '27.50', user_id: a.userId });
  let row = await one('SELECT * FROM field_workers WHERE id=?', [pat.id]);
  assert.deepEqual([row.name, Number(row.hourly_rate_cents), row.user_id], ['Pat Pine Jr', 2750, a.userId]);
  assert.equal((await a.read('timesheets')).extra.workers.find(w => w.id === pat.id).user_email, 'owner-a@example.com');
  await a.must('timesheets', { action: 'update-worker', worker_id: pat.id, rate: '' });
  row = await one('SELECT * FROM field_workers WHERE id=?', [pat.id]);
  assert.equal(row.hourly_rate_cents, null, 'a blank rate clears it');
  assert.equal(row.name, 'Pat Pine Jr', 'fields not sent are kept');

  await a.must('timesheets', { action: 'deactivate-worker', worker_id: lee.id });
  assert.deepEqual((await field.listWorkers(a.scope)).map(w => w.name), ['Pat Pine Jr'], 'the start-timer list drops deactivated workers');
  page = await a.read('timesheets');
  assert.deepEqual(page.extra.workers.map(w => [w.name, w.active]), [['Pat Pine Jr', 1], ['Lee Larch', 0]], 'the workers panel still shows them');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  assert.equal((await a.act('job', { action: 'start-timer', job_id: job.id, worker_id: lee.id })).statusCode, 409, 'a deactivated worker cannot clock in');
  await a.must('timesheets', { action: 'restore-worker', worker_id: lee.id });
  assert.equal((await field.listWorkers(a.scope)).length, 2);
  await a.must('job', { action: 'start-timer', job_id: job.id, worker_id: lee.id });
  assert.equal((await a.act('timesheets', { action: 'deactivate-worker', worker_id: lee.id })).statusCode, 409, 'not while a timer runs');
  assert.equal((await a.act('timesheets', { action: 'update-worker', worker_id: 424242, name: 'x' })).statusCode, 404);
});

test('timers: start, a second start for the same worker is refused (409), stop computes minutes minus the break, cost = minutes x rate, everything logged', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '25' });
  const lee = await a.must('timesheets', { action: 'add-worker', name: 'Lee Larch' });
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const job2 = await a.must('board', { action: 'create', customer_name: 'Eli Elm' });
  const t1 = await a.must('job', { action: 'start-timer', job_id: job.id, worker_id: pat.id, note: 'Tear-off' });
  assert.equal(t1.running, true);
  const again = await a.act('job', { action: 'start-timer', job_id: job2.id, worker_id: pat.id });
  assert.equal(again.statusCode, 409, 'one running timer per worker, even on another job');
  assert.match(again.json().error, /already has a timer running on/);
  await a.must('job', { action: 'start-timer', job_id: job.id, worker_id: lee.id });
  let tm = await timeOf(a, job.id);
  assert.equal(tm.entries.length, 2);
  assert.ok(tm.entries.every(e => e.running && e.minutes == null && e.end_et == null));
  assert.deepEqual([tm.totals.minutes, tm.totals.running, tm.totals.cost_cents], [0, 2, 0], 'running time is not counted yet');
  const workers = (await a.read('job', `&job=${job.id}&tab=time`)).extra.workers;
  assert.deepEqual(workers.map(w => [w.name, w.running]), [['Lee Larch', 1], ['Pat Pine', 1]]);

  await backdate(t1.id, 95);
  assert.equal((await a.act('job', { action: 'stop-timer', entry_id: t1.id, break_minutes: 'ten' })).statusCode, 400);
  const stopped = await a.must('job', { action: 'stop-timer', entry_id: t1.id, break_minutes: '5' });
  assert.equal(stopped.minutes, 90);
  assert.equal(stopped.break_minutes, 5);
  assert.equal((await a.act('job', { action: 'stop-timer', entry_id: t1.id })).statusCode, 409, 'stopping twice');
  const row = await one('SELECT * FROM field_time_entries WHERE id=?', [t1.id]);
  assert.ok(row.ended_at instanceof Date);
  assert.equal(Number(row.minutes), 90);
  assert.equal(row.created_by, a.userId);
  tm = await timeOf(a, job.id);
  const done = tm.entries.find(e => e.id === t1.id);
  assert.deepEqual([done.running, done.minutes, done.cost_cents, done.worker_name, done.note], [false, 90, 3750, 'Pat Pine', 'Tear-off']);
  assert.match(done.start_et, /^\d{2}:\d{2}$/);
  assert.deepEqual([tm.totals.minutes, tm.totals.hours_label, tm.totals.running, tm.totals.cost_cents, tm.totals.unrated_minutes], [90, '1.5h', 1, 3750, 0]);
  assert.equal(tm.entries[0].running, true, 'running timers list first');

  const leeTimer = tm.entries.find(e => e.worker_id === lee.id);
  await backdate(leeTimer.id, 30);
  await a.must('job', { action: 'stop-timer', entry_id: leeTimer.id, note: 'Cleanup' });
  tm = await timeOf(a, job.id);
  assert.deepEqual([tm.totals.minutes, tm.totals.cost_cents, tm.totals.unrated_minutes], [120, 3750, 30], 'a worker without a rate adds hours, not cost');
  assert.equal(tm.entries.find(e => e.worker_id === lee.id).cost_cents, null);

  const said = (await logOf(job.id)).map(l => l.said);
  assert.match(said[0], /^Timer started: Pat Pine \(Tear-off\)$/);
  assert.match(said[1], /^Timer started: Lee Larch$/);
  assert.match(said[2], /^Timer stopped: Pat Pine 1\.5h \(break 5 min\) \(Tear-off\)$/);
  assert.match(said[3], /^Timer stopped: Lee Larch 0\.5h \(Cleanup\)$/);
  assert.equal((await logOf(job2.id)).length, 0, 'the refused start wrote nothing');

  const page = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=time`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Time 2h/, 'tab label carries the hours');
  assert.match(page.body, /name="action" value="start-timer"/);
  assert.match(page.body, /name="action" value="add-time"/);
  assert.match(page.body, /labor \$37\.50/);
  const overview = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}`);
  assert.doesNotMatch(overview.body, /name="action" value="start-timer"/, 'the section lives on its own tab');
  const board = await a.b.get(`/field/board?project=${a.projectId}`);
  assert.match(board.body, /<span class="chip" title="Hours tracked">2h<\/span>/, 'the board card chip');
  assert.equal((board.body.match(/title="Hours tracked"/g) || []).length, 1, 'no chip on the job without time');
  assert.deepEqual((await a.read('board')).extra.time_by_job, { [job.id]: { minutes: 120, label: '2h' } });
});

test('typed entries: start and end, or minutes; break handling; refusals; remove; archived jobs are read-only', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '30' });
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const e1 = await a.must('job', { action: 'add-time', job_id: job.id, worker_id: pat.id, date: '2026-09-29', start: '08:00', end: '12:30', break_minutes: '30', note: 'Decking' });
  assert.deepEqual([e1.date, e1.minutes, e1.break_minutes], ['2026-09-29', 240, 30]);
  const r1 = await one('SELECT started_at, ended_at FROM field_time_entries WHERE id=?', [e1.id]);
  assert.equal(r1.started_at.toISOString(), '2026-09-29T12:00:00.000Z', '08:00 Eastern stored as UTC');
  assert.equal(r1.ended_at.toISOString(), '2026-09-29T16:30:00.000Z');
  const e2 = await a.must('job', { action: 'add-time', job_id: job.id, worker_id: pat.id, date: '9/30/2026', minutes: '45' });
  assert.equal(e2.minutes, 45);
  const r2 = await one('SELECT started_at, ended_at, minutes FROM field_time_entries WHERE id=?', [e2.id]);
  assert.equal(r2.started_at.toISOString(), '2026-09-30T16:00:00.000Z', 'minutes with no start sit at noon Eastern');
  assert.equal((r2.ended_at - r2.started_at) / 60000, 45, 'ended = started + minutes so stored rows agree');
  const e3 = await a.must('job', { action: 'add-time', job_id: job.id, worker_id: pat.id, date: '2026-09-30', start: '13:00', minutes: '60', break_minutes: '15' });
  const r3 = await one('SELECT started_at, ended_at FROM field_time_entries WHERE id=?', [e3.id]);
  assert.equal((r3.ended_at - r3.started_at) / 60000, 75, 'the break is inside the stretch');
  const e4 = await a.must('job', { action: 'add-time', job_id: job.id, worker_id: pat.id, date: '2026-09-30', start: '14:00', end: '15:00', minutes: '60' });
  assert.equal(e4.minutes, 60, 'minutes that agree with start/end are accepted');

  const bad = async (payload, why) => { const r = await a.act('job', { action: 'add-time', job_id: job.id, worker_id: pat.id, ...payload }); assert.equal(r.statusCode, 400, why); return r.json().error; };
  assert.match(await bad({ date: '2026-09-30', start: '12:00', end: '09:00' }, 'end before start'), /End must be after start/);
  assert.match(await bad({ date: '2026-09-30', start: '09:00' }, 'nothing to measure'), /end time or the minutes/);
  assert.match(await bad({ date: '2026-09-30', end: '09:00' }, 'end without start'), /Start is required/);
  assert.match(await bad({ date: '2026-09-30', start: '9 am', end: '10:00' }, 'bad clock'), /time like 07:30/);
  assert.match(await bad({ date: '2026-09-30', start: '09:00', end: '10:00', minutes: '30' }, 'minutes disagree'), /make them agree/);
  assert.match(await bad({ date: '2026-09-30', start: '09:00', end: '09:30', break_minutes: '45' }, 'break longer than shift'), /Break is longer/);
  assert.match(await bad({ date: '2026-09-30', minutes: '1500' }, 'over a day'), /0 to 1440/);
  assert.match(await bad({ date: 'yesterday', minutes: '30' }, 'bad date'), /date like/);
  assert.equal((await a.act('job', { action: 'add-time', job_id: job.id, worker_id: 777777, date: '2026-09-30', minutes: '30' })).statusCode, 404);

  let tm = await timeOf(a, job.id);
  assert.equal(tm.entries.length, 4);
  assert.deepEqual([tm.totals.minutes, tm.totals.cost_cents], [405, 20250], '405 min x $30/h');
  assert.deepEqual(tm.entries.map(e => e.date), ['2026-09-30', '2026-09-30', '2026-09-30', '2026-09-29'], 'newest first');
  assert.deepEqual([tm.entries[3].start_et, tm.entries[3].end_et], ['08:00', '12:30']);

  await a.must('job', { action: 'remove-time', entry_id: e2.id });
  assert.equal((await a.act('job', { action: 'remove-time', entry_id: e2.id })).statusCode, 404);
  tm = await timeOf(a, job.id);
  assert.equal(tm.totals.minutes, 360);
  const said = (await logOf(job.id)).map(l => l.said);
  assert.match(said[0], /^Time added: Pat Pine 4h on 2026-09-29 from 08:00 to 12:30 \(break 30 min\) \(Decking\)$/);
  assert.match(said[1], /^Time added: Pat Pine 0\.75h on 2026-09-30$/);
  assert.match(said[4], /^Time removed: Pat Pine 0\.75h on 2026-09-30$/);
  await assert.rejects(field.addTimeEntry(a.scope, { job_id: job.id, worker_id: pat.id, date: '2026-09-30', minutes: '5', source: 'fax' }), { statusCode: 400 });

  const running = await a.must('job', { action: 'start-timer', job_id: job.id, worker_id: pat.id });
  await a.must('job', { action: 'archive', job_id: job.id });
  assert.equal((await a.act('job', { action: 'stop-timer', entry_id: running.id })).statusCode, 409, 'archived jobs are read-only');
  assert.equal((await a.act('job', { action: 'add-time', job_id: job.id, worker_id: pat.id, date: '2026-09-30', minutes: '5' })).statusCode, 409);
  assert.equal((await a.act('job', { action: 'remove-time', entry_id: e1.id })).statusCode, 409);
});

test('week view: Mon-Sun Eastern buckets per worker per day, totals, filters by worker and job, running timers listed not counted', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '20' });
  const lee = await a.must('timesheets', { action: 'add-worker', name: 'Lee Larch' });
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const job2 = await a.must('board', { action: 'create', customer_name: 'Eli Elm' });
  // A fixed week well away from "now" (June 2026, EDT) so the timer started below never lands inside it.
  const add = (worker_id, job_id, date, start, end, extra = {}) => a.must('job', { action: 'add-time', job_id, worker_id, date, start, end, ...extra });
  await add(pat.id, job.id, '2026-06-01', '08:00', '12:00');            // Mon 4h
  await add(pat.id, job.id, '2026-06-01', '13:00', '15:30');            // Mon 2.5h -> 6.5h
  await add(pat.id, job2.id, '2026-06-02', '23:30', '23:59');           // Tue 29 min at 23:30 ET (03:30 UTC Wed): stays on Tuesday
  await add(lee.id, job.id, '2026-06-03', '07:00', '11:00', { break_minutes: '60' }); // Wed 3h
  await add(lee.id, job2.id, '2026-06-07', '09:00', '10:00');           // Sun 1h
  await add(pat.id, job.id, '2026-06-08', '08:00', '09:00');            // next Monday: out of this week
  await add(pat.id, job.id, '2026-05-31', '08:00', '09:00');            // Sunday before: out
  const running = await a.must('job', { action: 'start-timer', job_id: job2.id, worker_id: lee.id });

  const vm = await a.read('timesheets', '&week=2026-06-04');
  const w = vm.extra.week;
  assert.deepEqual([w.start, w.end, w.prev, w.next], ['2026-06-01', '2026-06-07', '2026-05-25', '2026-06-08'], 'any day picks its Monday week');
  assert.deepEqual(w.days, ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05', '2026-06-06', '2026-06-07']);
  assert.deepEqual(vm.extra.rows.map(r => r.worker_name), ['Lee Larch', 'Pat Pine']);
  const patRow = vm.extra.rows[1]; const leeRow = vm.extra.rows[0];
  assert.deepEqual(patRow.days, { '2026-06-01': 390, '2026-06-02': 29, '2026-06-03': 0, '2026-06-04': 0, '2026-06-05': 0, '2026-06-06': 0, '2026-06-07': 0 });
  assert.deepEqual([patRow.minutes, patRow.hours_label, patRow.cost_cents, patRow.jobs], [419, '6.98h', Math.round(419 * 2000 / 60), [job.job_code, job2.job_code].sort()]);
  assert.deepEqual(leeRow.days, { '2026-06-01': 0, '2026-06-02': 0, '2026-06-03': 180, '2026-06-04': 0, '2026-06-05': 0, '2026-06-06': 0, '2026-06-07': 60 });
  assert.deepEqual([leeRow.minutes, leeRow.cost_cents, leeRow.running], [240, null, 0], 'no rate: hours yes, cost null; the running timer is in the current week, not this one');
  const t = vm.extra.totals;
  assert.deepEqual(t.by_day, { '2026-06-01': 390, '2026-06-02': 29, '2026-06-03': 180, '2026-06-04': 0, '2026-06-05': 0, '2026-06-06': 0, '2026-06-07': 60 });
  assert.deepEqual([t.minutes, t.hours_label, t.cost_cents, t.unrated_minutes, t.workers, t.jobs], [659, '10.98h', Math.round(419 * 2000 / 60), 240, 2, 2]);
  assert.equal(vm.extra.entries.length, 5, 'entries outside the week are out');
  assert.ok(vm.extra.entries.every(e => !e.running), 'the just-started timer belongs to the current week, not the fixture week');
  assert.deepEqual(vm.kpis.map(k => [k.label, k.value]), [['Hours this week', '10.98h'], ['Labor cost', '$139.67'], ['Workers', 2], ['Jobs', 2], ['Running timers', 0]]);
  assert.equal(vm.kpis[1].sub, '4h without a rate');

  const byWorker = await a.read('timesheets', `&week=2026-06-01&worker=${lee.id}`);
  assert.deepEqual(byWorker.extra.rows.map(r => r.worker_name), ['Lee Larch']);
  assert.equal(byWorker.extra.totals.minutes, 240);
  const byJob = await a.read('timesheets', `&week=2026-06-01&job=${job2.id}`);
  assert.deepEqual(byJob.extra.rows.map(r => [r.worker_name, r.minutes]), [['Lee Larch', 60], ['Pat Pine', 29]]);
  assert.equal(byJob.extra.totals.jobs, 1);
  const both = await a.read('timesheets', `&week=2026-06-01&job=${job2.id}&worker=${pat.id}`);
  assert.deepEqual(both.extra.rows.map(r => [r.worker_name, r.minutes]), [['Pat Pine', 29]]);

  // The current week holds the running timer: listed with elapsed minutes, counted in Running timers, not in hours.
  const now = await a.read('timesheets');
  const run = now.extra.entries.find(e => e.id === running.id);
  assert.ok(run && run.running && run.minutes == null && run.end_et == null && run.elapsed_minutes >= 0);
  assert.equal(now.extra.totals.running, 1);
  assert.equal(now.extra.rows.find(r => r.worker_id === lee.id).running, 1);
  assert.equal(now.extra.week.start, field.weekOf().start);
  assert.equal((await a.b.get(`/field/timesheets?format=json&project=${a.projectId}&week=soon`)).statusCode, 400);
  assert.equal((await a.b.get(`/field/timesheets?format=json&project=${a.projectId}&worker=abc`)).statusCode, 400);

  const html = await a.b.get(`/field/timesheets?project=${a.projectId}&week=2026-06-03`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Week of 2026-06-01 to 2026-06-07/);
  assert.match(html.body, /week=2026-05-25/, 'prev link');
  assert.match(html.body, /week=2026-06-08/, 'next link');
  assert.match(html.body, /format=csv&(amp;)?table=0/, 'Export CSV link');
  assert.match(html.body, /<strong>Pat Pine<\/strong>/);
  assert.match(html.body, /6\.5h/, 'Monday cell');
  assert.match(html.body, /name="action" value="add-worker"/);
  assert.match(html.body, /name="action" value="deactivate-worker"/);
  assert.match(html.body, new RegExp(`job=${job.id}&(amp;)?tab=time`), 'entries link to the job Time tab');
  assert.match(html.body, /href="\/field\/timesheets/, 'linked from the Jobs nav');
});

test('Job Profit: labor_minutes and labor_cost_cents are their own column on rows and totals; gross profit, margin and totals do not move', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '25' });
  const lee = await a.must('timesheets', { action: 'add-worker', name: 'Lee Larch' });
  const alder = await field.createJobTx(a.scope, { customer_name: 'Ada Alder', price: '1000' });
  await field.addCost(a.scope, { job_id: alder.id, materials: '300', employee_labor: '200' });
  const birch = await field.createJobTx(a.scope, { customer_name: 'Bo Birch', price: '500' });
  // r11 BUG-017: the after-labor fields move with tracked labor by design; every other column must not.
  const strip = r => { const { labor_minutes, labor_cost_cents, gross_profit_after_labor_cents, margin_after_labor_pct, negative_margin, ...rest } = r; return rest; };
  const before = await a.read('profit');
  assert.deepEqual(before.extra.jobs.map(j => [j.job_code, j.labor_minutes, j.labor_cost_cents]), [[alder.job_code, 0, 0], [birch.job_code, 0, 0]]);
  assert.deepEqual([before.extra.totals.labor_minutes, before.extra.totals.labor_cost_cents], [0, 0]);

  await a.must('job', { action: 'add-time', job_id: alder.id, worker_id: pat.id, date: '2026-09-29', start: '08:00', end: '09:30' }); // 90 min x $25 = $37.50
  await a.must('job', { action: 'add-time', job_id: alder.id, worker_id: pat.id, date: '2026-09-29', minutes: '1' });                   // 1 min -> $0.42 rounded
  await a.must('job', { action: 'add-time', job_id: alder.id, worker_id: lee.id, date: '2026-09-29', minutes: '120' });                 // no rate: hours only
  const t = await a.must('job', { action: 'start-timer', job_id: birch.id, worker_id: pat.id });                                        // running: not counted
  const after = await a.read('profit');
  const al = after.extra.jobs.find(j => j.job_code === alder.job_code); const bi = after.extra.jobs.find(j => j.job_code === birch.job_code);
  assert.deepEqual([al.labor_minutes, al.labor_cost_cents], [211, 3792]);
  assert.deepEqual([bi.labor_minutes, bi.labor_cost_cents], [0, 0], 'a running timer is not labor yet');
  assert.deepEqual([after.extra.totals.labor_minutes, after.extra.totals.labor_cost_cents], [211, 3792]);
  assert.deepEqual(after.extra.jobs.map(strip), before.extra.jobs.map(strip), 'no other column moved');
  assert.deepEqual(strip(after.extra.totals), strip(before.extra.totals), 'no other total moved');
  const kpisBut = list => list.filter(k => k.label !== 'GP after labor');
  assert.deepEqual(kpisBut(after.kpis), kpisBut(before.kpis), 'the KPI strip is unchanged (but GP after labor)');
  assert.equal(al.costs_cents, 50000, 'Job Costing labor stays what was typed');
  assert.equal(al.gross_profit_cents, 50000);
  await backdate(t.id, 60);
  await a.must('job', { action: 'stop-timer', entry_id: t.id });
  const stopped = await a.read('profit');
  assert.deepEqual(stopped.extra.jobs.map(j => [j.job_code, j.labor_minutes, j.labor_cost_cents]), [[alder.job_code, 211, 3792], [birch.job_code, 60, 2500]]);
  assert.equal(stopped.extra.totals.gross_profit_cents, before.extra.totals.gross_profit_cents);
  const sorted = await a.read('profit', '&sort=labor_cost&dir=desc');
  assert.deepEqual(sorted.extra.jobs.map(j => j.job_code), [alder.job_code, birch.job_code]);
  assert.ok(field.PROFIT_SORTS.includes('labor_cost') && field.PROFIT_SORTS.includes('labor_minutes'));
  const html = await a.b.get(`/field/profit?project=${a.projectId}`);
  assert.match(html.body, /Tracked labor/);
  assert.match(html.body, /\$37\.92 <small class="muted">3\.52h<\/small>/);
  assert.match(html.body, /\$62\.92 <small class="muted">4\.52h<\/small>/, 'totals row');
  const direct = await field.jobProfit(a.scope, {});
  assert.deepEqual(direct.totals, stopped.extra.totals);
});

test('project scoping: another project or workspace never sees or touches the other side\'s workers and entries', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '25' });
  const jobA = await a.must('board', { action: 'create', customer_name: 'Private A' });
  const entry = await a.must('job', { action: 'add-time', job_id: jobA.id, worker_id: pat.id, date: '2026-06-02', minutes: '60' });
  const timer = await a.must('job', { action: 'start-timer', job_id: jobA.id, worker_id: pat.id });
  const vb = await b.read('timesheets', '&week=2026-06-02');
  assert.equal(vb.extra.workers.length, 0);
  assert.equal(vb.extra.rows.length, 0);
  assert.equal(vb.extra.entries.length, 0);
  const jobB = await b.must('board', { action: 'create', customer_name: 'Private B' });
  assert.equal((await b.act('job', { action: 'start-timer', job_id: jobB.id, worker_id: pat.id })).statusCode, 404, 'another project\'s worker is invisible');
  assert.equal((await b.act('job', { action: 'add-time', job_id: jobB.id, worker_id: pat.id, date: '2026-06-02', minutes: '5' })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'stop-timer', entry_id: timer.id })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'remove-time', entry_id: entry.id })).statusCode, 404);
  assert.equal((await b.act('timesheets', { action: 'update-worker', worker_id: pat.id, name: 'Taken' })).statusCode, 404);
  assert.equal((await b.act('timesheets', { action: 'deactivate-worker', worker_id: pat.id })).statusCode, 404);
  assert.equal((await b.b.get(`/field/timesheets?format=json&project=${b.projectId}&worker=${pat.id}`)).json().extra.rows.length, 0, 'filtering by a foreign worker shows nothing');
  assert.equal((await b.act('timesheets', { action: 'add-worker', name: 'Spy', user_id: a.userId })).statusCode, 404, 'a login from another workspace cannot be tied');
  assert.equal((await one('SELECT name FROM field_workers WHERE id=?', [pat.id])).name, 'Pat Pine');
  assert.equal((await one('SELECT ended_at FROM field_time_entries WHERE id=?', [timer.id])).ended_at, null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_time_entries')).n), 2);
  assert.equal((await b.read('profit')).extra.totals.labor_minutes, 0);

  // A second project inside workspace A: same owner, still fenced by project.
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Brand 2', 'second.example'])).insertId;
  const r = await a.b.get(`/field/timesheets?format=json&project=${p2}&week=2026-06-02`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().extra.workers.length, 0);
  assert.equal(r.json().extra.entries.length, 0);
  const jobP2 = await a.b.post(`/field/board?format=json&project=${p2}`, { action: 'create', customer_name: 'Other Brand' });
  assert.equal((await a.b.post(`/field/job?format=json&project=${p2}`, { action: 'start-timer', job_id: jobP2.json().result.id, worker_id: pat.id })).statusCode, 404);
  assert.equal((await a.read('timesheets', '&week=2026-06-02')).extra.entries.length, 1, 'project A still has exactly its one stopped entry in that week');
});

test('CSV export carries worker name, Job ID, date, start, end, minutes, break and note only; the API serves the week read-only', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '25' });
  const job = await a.must('board', { action: 'create', customer_name: 'Zelda Zinnia', customer_phone: '555-0100', address: '12 Fake Lane', company: 'Zinnia Holdings' });
  await a.must('job', { action: 'add-time', job_id: job.id, worker_id: pat.id, date: '2026-06-02', start: '08:00', end: '10:15', break_minutes: '15', note: 'Flashing, "north" side' });
  const timer = await a.must('job', { action: 'start-timer', job_id: job.id, worker_id: pat.id });
  await q('UPDATE field_time_entries SET started_at=? WHERE id=?', [field.fromBusinessTime('2026-06-03', '09:00'), timer.id]);
  const csv = await a.b.get(`/field/timesheets?project=${a.projectId}&week=2026-06-01&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.headers['content-disposition'], /field-timesheets-0\.csv/);
  const lines = csv.body.trim().split('\r\n');
  assert.equal(lines[0], 'Worker,Job ID,Date,Start (ET),End (ET),Minutes,Break min,Note');
  assert.equal(lines[1], `Pat Pine,${job.job_code},2026-06-02,08:00,10:15,120,15,"Flashing, ""north"" side"`);
  assert.equal(lines[2], `Pat Pine,${job.job_code},2026-06-03,09:00,running,,0,`);
  assert.equal(lines.length, 3);
  // The Job ID itself carries the customer's last name by design (26-01-Zinnia); nothing else about the customer may.
  const scrubbed = csv.body.split(job.job_code).join('JOB');
  for (const pii of ['Zelda', 'Zinnia', '555-0100', 'Fake Lane', 'Holdings', 'owner-a@example.com']) assert.doesNotMatch(scrubbed, new RegExp(pii), `CSV must not carry ${pii}`);
  const emptyWeek = await a.b.get(`/field/timesheets?project=${a.projectId}&week=2026-08-03&format=csv&table=0`);
  assert.equal(emptyWeek.body.trim(), 'Worker,Job ID,Date,Start (ET),End (ET),Minutes,Break min,Note', 'a header-only file for an empty week');
  const filtered = await a.b.get(`/field/timesheets?project=${a.projectId}&week=2026-06-01&job=${job.id}&format=csv&table=0`);
  assert.equal(filtered.body.trim().split('\r\n').length, 3, 'filters apply to the export');
  const json = await a.read('timesheets', '&week=2026-06-01');
  assert.ok(!JSON.stringify(json.extra.entries).split(job.job_code).join('JOB').includes('Zinnia'), 'entries name the job by code, not the customer');

  const { toolList, runTool } = await import('../src/api/tools.js');
  assert.ok(toolList().find(x => x.key === 'field/timesheets')?.handler, 'exposed over REST/MCP like every ia.js tool');
  const ws = await one('SELECT * FROM workspaces WHERE id=?', [a.workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [a.userId]);
  const auth = { user, workspace: ws };
  const r = await runTool({ auth, toolkit: 'field', slug: 'timesheets', args: { project: a.projectId, week: '2026-06-01' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.extra.rows.map(x => [x.worker_name, x.minutes]), [['Pat Pine', 120]]);
  assert.equal(r.body.extra.totals.running, 1);
  assert.equal(r.body.spend.run, false);
  const apiCsv = await runTool({ auth, toolkit: 'field', slug: 'timesheets', args: { project: a.projectId, week: '2026-06-01' }, format: 'csv', table: 0 });
  assert.equal(apiCsv.status, 200);
  assert.equal(apiCsv.csv.split('\r\n')[0], 'Worker,Job ID,Date,Start (ET),End (ET),Minutes,Break min,Note');
  assert.doesNotMatch(apiCsv.csv.split(job.job_code).join('JOB'), /Zinnia|Zelda|555-0100/);
  const refused = await runTool({ auth, toolkit: 'field', slug: 'timesheets', args: { project: a.projectId, action: 'add-worker', name: 'Sneaky' } });
  assert.equal(refused.status, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_workers')).n), 1, 'without run:true the API never writes');
  const refusedTimer = await runTool({ auth, toolkit: 'field', slug: 'job', args: { project: a.projectId, job: job.id, tab: 'time', action: 'remove-time', entry_id: timer.id } });
  assert.equal(refusedTimer.status, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_time_entries')).n), 2);
  assert.equal(refusedTimer.body.extra.record.time.totals.running, 1, 'the job record carries time over the API too');
});
