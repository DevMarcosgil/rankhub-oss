// test/r13-field.plans.test.js — round 13 track 4: maintenance plans / recurring jobs (Jobber core, Roofr #10).
// The generator is idempotent (keyed by plan + occurrence date), keeps Eastern wall time across the DST change of
// Nov 1 2026, never brings back a skipped or moved visit, makes draft work orders when asked, and follows job access
// (an assigned-only crew never sees plans or visits on jobs it is not assigned to; a crew sees no amounts).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const plans = await import('../src/field/plans.js');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const etClock = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(d));
const visitsOf = planId => q('SELECT * FROM field_plan_visits WHERE plan_id=? ORDER BY occurrence_date', [planId]);
const dayOf = v => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

test('pure: RRULE validation and DST-safe occurrences (Nov 1 2026, America/New_York)', () => {
  assert.equal(plans.ruleOf('RRULE:FREQ=WEEKLY;BYDAY=MO'), 'FREQ=WEEKLY;BYDAY=MO');
  assert.equal(plans.ruleOf({ freq: 'monthly', interval: '3' }), 'FREQ=MONTHLY;INTERVAL=3');
  for (const bad of ['FREQ=HOURLY', 'DTSTART:20261026T090000\nRRULE:FREQ=WEEKLY', 'FREQ=WEEKLY;BYHOUR=7', 'NOPE', 'FREQ=WEEKLY;INTERVAL=99']) {
    assert.throws(() => plans.ruleOf(bad), e => e.crm && e.statusCode === 400, bad);
  }
  const occ = plans.occurrences({ rule: 'FREQ=WEEKLY;BYDAY=MO', start_date: '2026-10-26', time: '09:00' }, { from: '2026-10-26', to: '2026-11-09' });
  assert.deepEqual(occ.map(o => o.date), ['2026-10-26', '2026-11-02', '2026-11-09']);
  assert.deepEqual(occ.map(o => o.time), ['09:00', '09:00', '09:00'], 'wall time never shifts');
  assert.equal(occ[0].start_at.toISOString(), '2026-10-26T13:00:00.000Z', 'EDT: UTC-4');
  assert.equal(occ[1].start_at.toISOString(), '2026-11-02T14:00:00.000Z', 'EST after Nov 1: UTC-5');
  // A daily rule over the change night itself keeps 09:00 local on Oct 31, Nov 1 and Nov 2.
  const daily = plans.occurrences({ rule: 'FREQ=DAILY', start_date: '2026-10-31', time: '09:00' }, { from: '2026-10-31', to: '2026-11-02' });
  assert.deepEqual(daily.map(o => etClock(o.start_at)), ['09:00', '09:00', '09:00']);
  assert.equal(plans.linesTotalCents([{ quantity: '1.5', unit_price_cents: 3333 }, { quantity: '2', unit_price_cents: 12500 }]), 5000 + 25000);
});

test('generator: twice = no duplicates; DST week keeps 09:00; a skipped or moved visit stays as it is; draft work orders', async () => {
  const t = await H.tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Mabel Maint', address: '10 Fake St, Testville, KY' });
  const crew = await q('INSERT INTO field_crews (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Roof crew']);
  const made = await t.must('plans', { action: 'create-plan', job_id: job.id, name: 'Weekly gutter check', rrule: 'FREQ=WEEKLY;BYDAY=MO', start_date: '2026-10-26', visit_time: '09:00', duration_minutes: '90', horizon_weeks: '6', make_work_orders: '1', crew_id: crew.insertId });
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: null };
  await plans.generatePlan(scope, made.id, { today: '2026-10-19' });
  const first = await visitsOf(made.id);
  const dates = first.map(v => dayOf(v.occurrence_date));
  for (const d of ['2026-10-26', '2026-11-02', '2026-11-09']) assert.ok(dates.includes(d), `visit on ${d}`);
  for (const v of first) assert.equal(etClock(v.start_at), '09:00', `${dayOf(v.occurrence_date)} at 09:00 ET`);
  const nov2 = first.find(v => dayOf(v.occurrence_date) === '2026-11-02');
  assert.equal(new Date(nov2.start_at).toISOString(), '2026-11-02T14:00:00.000Z');
  assert.equal(new Date(nov2.end_at).getTime() - new Date(nov2.start_at).getTime(), 90 * 60000);
  // Draft work orders, one per visit, for the plan's crew.
  const wos = await q('SELECT * FROM field_work_orders WHERE job_id=?', [job.id]);
  assert.equal(wos.length, first.length);
  assert.ok(wos.every(w => w.status === 'draft' && Number(w.crew_id) === crew.insertId));
  assert.ok(first.every(v => v.work_order_id), 'each visit links its work order');

  // Running again (and the worker's runPlans) adds nothing.
  const again = await plans.generatePlan(scope, made.id, { today: '2026-10-19' });
  assert.equal(again.visits, 0);
  await plans.runPlans({ today: '2026-10-19' });
  assert.equal((await visitsOf(made.id)).length, first.length, 'no duplicate visits');
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_work_orders WHERE job_id=?', [job.id]))[0].n, wos.length, 'no duplicate work orders');

  // Skip Nov 2: it stays skipped after regeneration and its work order is canceled.
  await t.must('plans', { action: 'skip-visit', plan_id: made.id, visit_id: nov2.id, note: 'holiday week' });
  const nov9 = first.find(v => dayOf(v.occurrence_date) === '2026-11-09');
  await t.must('plans', { action: 'move-visit', plan_id: made.id, visit_id: nov9.id, date: '2026-11-10', time: '10:30' });
  await plans.generatePlan(scope, made.id, { today: '2026-10-19' });
  await plans.generatePlan(scope, made.id, { today: '2026-10-26' });
  const after = await visitsOf(made.id);
  assert.equal(after.filter(v => dayOf(v.occurrence_date) === '2026-11-02').length, 1);
  assert.equal(after.find(v => v.id === nov2.id).status, 'skipped', 'skip stays skipped');
  assert.equal((await one('SELECT status FROM field_work_orders WHERE id=?', [nov2.work_order_id])).status, 'canceled');
  const moved = after.find(v => v.id === nov9.id);
  assert.equal(new Date(moved.start_at).toISOString(), '2026-11-10T15:30:00.000Z', 'moved to Nov 10 10:30 EST');
  assert.ok(moved.moved_from, 'moved_from kept');
  assert.equal(after.filter(v => dayOf(v.occurrence_date) === '2026-11-09').length, 1, 'the original date is not generated again');
  assert.equal(new Date((await one('SELECT scheduled_start FROM field_work_orders WHERE id=?', [nov9.work_order_id])).scheduled_start).toISOString(), '2026-11-10T15:30:00.000Z', 'its work order moved too');
  // Put back works; the Job Log says what happened.
  await t.must('plans', { action: 'restore-visit', plan_id: made.id, visit_id: nov2.id });
  assert.equal((await one('SELECT status FROM field_plan_visits WHERE id=?', [nov2.id])).status, 'draft');
  const log = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='plan' ORDER BY id", [job.id])).map(r => r.said).join('\n');
  assert.match(log, /Maintenance plan "Weekly gutter check" made/);
  assert.match(log, /skipped/);
  assert.match(log, /moved to 2026-11-10 10:30 ET/);

  // The page shows the plan with its visits.
  const page = await t.read('plans', `&plan=${made.id}`);
  assert.equal(page.extra.plan.id, made.id);
  assert.ok(page.extra.plan.visits.some(v => v.moved && v.date === '2026-11-10' && v.time === '10:30'));
  const html = await t.html(`/field/plans?project=${t.projectId}&plan=${made.id}`);
  assert.match(html, /moved from 2026-11-09/);
});

test('moving and skipping a visit honor its linked work order lifecycle', async () => {
  const t = await H.tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Plan Crew', address: '4 Fixture St' });
  const today = new Date().toISOString().slice(0, 10);
  const made = await t.must('plans', { action: 'create-plan', job_id: job.id, name: 'Daily visit', freq: 'DAILY', start_date: today, visit_time: '08:00', horizon_weeks: '2', make_work_orders: '1' });
  const visits = await visitsOf(made.id);
  const read = (id) => one('SELECT status, scheduled_start FROM field_work_orders WHERE id=?', [id]);
  const cases = [
    ['draft', true, true], ['dispatched', true, true], ['viewed', true, true], ['accepted', true, true],
    ['declined', false, false], ['in_progress', false, true], ['done', false, false], ['canceled', false, false],
  ];
  for (const [index, [status, canMove, canCancel]] of cases.entries()) {
    const v = visits[index];
    await q('UPDATE field_work_orders SET status=? WHERE id=?', [status, v.work_order_id]);
    const initial = await read(v.work_order_id);
    await t.must('plans', { action: 'move-visit', visit_id: v.id, date: today, time: '15:30' });
    const moved = await read(v.work_order_id);
    assert.equal(etClock(moved.scheduled_start), canMove ? '15:30' : etClock(initial.scheduled_start), status);
    await t.must('plans', { action: 'skip-visit', visit_id: v.id });
    assert.equal((await read(v.work_order_id)).status, canCancel ? 'canceled' : status, status);
    await t.must('plans', { action: 'restore-visit', visit_id: v.id });
    assert.equal((await read(v.work_order_id)).status, canCancel ? 'draft' : status, `restore ${status}`);
  }
});

test('a schedule change replaces only untouched future drafts; pause removes them; refusals', async () => {
  const t = await H.tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Rhea Rule', address: '11 Fake St' });
  const today = new Date().toISOString().slice(0, 10);
  const made = await t.must('plans', { action: 'create-plan', job_id: job.id, name: 'Daily walk', freq: 'DAILY', interval: '1', start_date: today, visit_time: '08:00', horizon_weeks: '1' });
  const before = await visitsOf(made.id);
  assert.ok(before.length >= 6, `generated on create (${before.length})`);
  const keep = before[before.length - 1];
  await t.must('plans', { action: 'skip-visit', visit_id: keep.id });
  const plan = await t.read('plans', `&plan=${made.id}`);
  await t.must('plans', { action: 'update-plan', plan_id: made.id, revision: plan.extra.plan.revision, visit_time: '07:00' });
  const after = await visitsOf(made.id);
  assert.equal(after.find(v => v.id === keep.id)?.status, 'skipped', 'the skipped visit survives a schedule change');
  assert.ok(after.filter(v => v.status === 'draft').every(v => etClock(v.start_at) === '07:00'), 'untouched drafts follow the new time');
  // Stale revision refused.
  const stale = await t.act('plans', { action: 'update-plan', plan_id: made.id, revision: plan.extra.plan.revision, visit_time: '06:00' });
  assert.equal(stale.statusCode, 409);
  // Pause: untouched future drafts go, the skipped one stays; generate does nothing while paused.
  await t.must('plans', { action: 'pause-plan', plan_id: made.id });
  assert.deepEqual((await visitsOf(made.id)).map(v => v.status), ['skipped']);
  assert.equal((await plans.generatePlan({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, made.id)).visits, 0);
  // Bad input.
  for (const bad of [{ rrule: 'FREQ=MINUTELY' }, { rrule: 'FREQ=WEEKLY', visit_time: '25:00' }, { rrule: 'FREQ=WEEKLY', start_date: '2026-02-30' }]) {
    const r = await t.act('plans', { action: 'create-plan', job_id: job.id, name: 'Bad', start_date: today, visit_time: '09:00', ...bad });
    assert.equal(r.statusCode, 400, JSON.stringify(bad));
  }
});

test('job access: an assigned-only crew sees only plans and visits of its jobs, cannot make plans, and sees no amounts', async () => {
  const t = await H.tenant();
  const a = await t.must('board', { action: 'create', customer_name: 'Assigned Ann', address: '1 Fake St' });
  const b = await t.must('board', { action: 'create', customer_name: 'Other Otto', address: '2 Fake St' });
  const start = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const pa = await t.must('plans', { action: 'create-plan', job_id: a.id, name: 'Plan A $450 visit', rrule: 'FREQ=WEEKLY', start_date: start, visit_time: '09:00', horizon_weeks: '2' });
  const pb = await t.must('plans', { action: 'create-plan', job_id: b.id, name: 'Plan B', rrule: 'FREQ=WEEKLY', start_date: start, visit_time: '10:00', horizon_weeks: '2' });
  await t.must('plans', { action: 'set-invoice', plan_id: pa.id, invoice_rrule: 'FREQ=MONTHLY', line_description_0: 'Monthly service', line_quantity_0: '1', line_price_0: '450.00' });
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const crew = await H.login(t, 'crew@example.com', 'Cal Crew');
  await team.setUserRole(t.scope, { user_id: crew.userId, role_id: crewRole.id });
  await team.assign(t.scope, { job_id: a.id, user_id: crew.userId });

  const list = await crew.read('plans');
  assert.deepEqual(list.extra.plans.map(p => p.id), [pa.id], 'only the plan on the assigned job');
  assert.ok(!('invoice_lines' in list.extra.plans[0]) && !('invoice_total_cents' in list.extra.plans[0]), 'no invoice fields without money.view');
  // Timestamps are blanked first: their milliseconds (e.g. "…:28.450Z") made this fail at random.
  assert.doesNotMatch(JSON.stringify(list.extra.plans).replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, ''), /450/, 'no amount reaches a crew, not even in a plan name');
  const other = await crew.get('plans', `&plan=${pb.id}`);
  assert.equal(other.statusCode, 404, 'another job\'s plan answers like a missing one');
  const mine = await crew.read('plans', `&plan=${pa.id}`);
  assert.equal(mine.extra.plan.invoices, undefined);
  // Calendar and dispatch: only visits of job A.
  const month = start.slice(0, 7);
  const cal = await crew.read('calendar', `&view=month&month=${month}`);
  const visits = cal.extra.events.filter(e => e.kind === 'visit');
  assert.ok(visits.length >= 1, 'the crew sees its job\'s visits');
  assert.ok(visits.every(e => e.job_id === a.id), 'never a visit of an unassigned job');
  const disp = await crew.read('dispatch', `&start=${start}&end=${new Date(Date.parse(start) + 20 * 86400000).toISOString().slice(0, 10)}`);
  assert.ok(disp.extra.events.filter(e => e.extendedProps.kind === 'visit').every(e => !/Plan B/.test(e.title)));
  // Writes: the crew has no jobs.edit.
  const refused = await crew.act('plans', { action: 'create-plan', job_id: a.id, name: 'X', rrule: 'FREQ=WEEKLY', start_date: start, visit_time: '09:00' });
  assert.equal(refused.statusCode, 403);
  const v = (await visitsOf(pa.id))[0];
  assert.equal((await crew.act('plans', { action: 'skip-visit', visit_id: v.id })).statusCode, 403);
  const vb = (await visitsOf(pb.id))[0];
  assert.equal((await team.can(crew.scope, 'jobs.edit')), false);
  await assert.rejects(plans.skipVisit(crew.scope, { visit_id: vb.id }), e => e.statusCode === 404, 'a visit on another job is a 404 even through the store');
});

// r13 review blocker 1: plan tables appear in a merge's `moved` only when something travelled (a plan-less merge answers
// exactly as before round 13, test/field.jobs-org.test.js test 5), and when they do travel the counts are reported.
test('merge: plans and visits follow the survivor and are counted; a plan-less merge carries no plan keys', async () => {
  const t = await H.tenant();
  const keep = await t.must('board', { action: 'create', customer_name: 'Kim Keep', address: '1 Fake St, Testville, KY' });
  const dup = await t.must('board', { action: 'create', customer_name: 'Kim Keep', address: '1 Fake St, Testville, KY' });
  const made = await t.must('plans', { action: 'create-plan', job_id: dup.id, name: 'Monthly check', rrule: 'FREQ=WEEKLY;BYDAY=MO', start_date: '2026-10-26', visit_time: '09:00', horizon_weeks: '3' });
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: null };
  await plans.generatePlan(scope, made.id, { today: '2026-10-19' });
  const nVisits = (await visitsOf(made.id)).length;
  assert.ok(nVisits >= 1);
  const r = await t.must('job', { action: 'merge', job_id: keep.id, merge_job_id: dup.id });
  assert.equal(r.moved.field_plans, 1);
  assert.equal(r.moved.field_plan_visits, nVisits);
  assert.equal(Number((await one('SELECT job_id FROM field_plans WHERE id=?', [made.id])).job_id), keep.id);
  const bare = await t.must('board', { action: 'create', customer_name: 'Bo Bare' });
  const bare2 = await t.must('board', { action: 'create', customer_name: 'Bo Bare' });
  const r2 = await t.must('job', { action: 'merge', job_id: bare.id, merge_job_id: bare2.id });
  assert.ok(!('field_plans' in r2.moved) && !('field_plan_visits' in r2.moved), JSON.stringify(r2.moved));
});
