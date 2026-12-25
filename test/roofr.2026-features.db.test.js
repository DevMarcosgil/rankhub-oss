import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { dbAvailable, resetTables } from './helpers.js';

const { closePool, q, one } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { evaluateStageBlockers, listBlockingTasksForJob, setTaskBlockingRule } = await import('../src/field/roofr-blocking-tasks.js');
const { computePlatformFee, getPlatformFeePolicy, savePlatformFeePolicy } = await import('../src/field/roofr-platform-fee.js');
const { expandRecurrence, saveEventRecurrence } = await import('../src/field/roofr-recurring-events.js');

before(async () => assert.ok(await dbAvailable(), 'test database must be available'));
beforeEach(resetTables);
after(closePool);

async function projectFor(workspace) {
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [workspace.workspaceId, 'Work', 'test.example']);
  return { ...workspace, projectId: project.insertId };
}
async function tenant(label) {
  return projectFor(await createWorkspaceWithOwner({ email: label + '@example.com', password: 'fixture-password', workspaceName: label }));
}
async function jobFor(scope, code) {
  return (await q('INSERT INTO field_jobs (workspace_id, project_id, job_code) VALUES (?, ?, ?)', [scope.workspaceId, scope.projectId, code])).insertId;
}
const missing = err => err.statusCode === 404;

test('stage blockers follow real job tasks and reject unrelated jobs, projects and workspaces', async () => {
  const a = await tenant('blockers-a');
  const next = await projectFor(a);
  const b = await tenant('blockers-b');
  const job = await jobFor(a, 'TEST-1');
  const otherJob = await jobFor(a, 'TEST-2');
  const task = (await q(`INSERT INTO crm_tasks (workspace_id, project_id, job_id, title, board_status) VALUES (?, ?, ?, ?, 'doing')`,
    [a.workspaceId, a.projectId, job, 'Measure the roof'])).insertId;
  const input = { fieldJobId: job, taskId: task, blocksStageKey: 'ready' };
  const saved = await setTaskBlockingRule(a, input);
  const list = await listBlockingTasksForJob(a, job);
  assert.deepEqual(list.map(row => [row.task_id, row.status]), [[task, 'doing']]);
  assert.equal(evaluateStageBlockers(list, 'ready').allowed, false);
  assert.equal(evaluateStageBlockers(list, 'draft').allowed, true);
  for (const scope of [next, b]) {
    await assert.rejects(() => setTaskBlockingRule(scope, input), missing);
    assert.deepEqual(await listBlockingTasksForJob(scope, job), []);
  }
  await assert.rejects(() => setTaskBlockingRule(a, { ...input, fieldJobId: otherJob }), missing);
  await q('UPDATE crm_tasks SET completed_at=NOW() WHERE id=?', [task]);
  assert.equal(evaluateStageBlockers(await listBlockingTasksForJob(a, job), 'ready').allowed, true);
  await q('UPDATE crm_tasks SET job_id=? WHERE id=?', [otherJob, task]);
  assert.deepEqual(await listBlockingTasksForJob(a, job), []);
  const moved = await setTaskBlockingRule(a, { ...input, fieldJobId: otherJob, isBlocking: '0' });
  assert.equal(moved.id, saved.id);
  assert.equal(moved.field_job_id, otherJob);
  assert.deepEqual(await listBlockingTasksForJob(a, otherJob), []);
});

test('build-in fees retain gross-up arithmetic after storage and stay within the project', async () => {
  const a = await tenant('fees-a');
  const next = await projectFor(a);
  const b = await tenant('fees-b');
  const inputs = { mode: 'build_in', rate_bp: 300, flat_cents: 30 };
  const saved = await savePlatformFeePolicy(a, inputs);
  assert.equal(saved.mode, 'build_in');
  assert.deepEqual(await getPlatformFeePolicy(a), saved);
  assert.equal(computePlatformFee(10000, saved).fee_cents, 340);
  assert.equal((await getPlatformFeePolicy(next)).mode, 'off');
  assert.equal((await getPlatformFeePolicy(b)).mode, 'off');
  const replacement = await savePlatformFeePolicy(a, { ...inputs, mode: 'pass_through' });
  assert.equal(computePlatformFee(10000, replacement).fee_cents, 330);
});

test('stored calendar recurrence exclusions and end dates survive readback only on the owning Field event', async () => {
  const a = await tenant('recurrence-a');
  const next = await projectFor(a);
  const b = await tenant('recurrence-b');
  const id = (await q(`INSERT INTO field_calendar_events (workspace_id, project_id, type, title, start_at, end_at)
    VALUES (?, ?, 'other', 'Inspection', '2027-01-01 12:00:00', '2027-01-01 13:00:00')`, [a.workspaceId, a.projectId])).insertId;
  const input = { frequency: 'daily', until_date: '2027-01-04', excluded_dates: ['2027-01-02'] };
  const saved = await saveEventRecurrence(a, id, input);
  assert.deepEqual(saved.excluded_dates, ['2027-01-02']);
  const raw = await one('SELECT * FROM field_calendar_recurrences WHERE id=?', [saved.id]);
  const source = await one('SELECT * FROM field_calendar_events WHERE id=?', [id]);
  for (const rule of [saved, raw]) {
    const events = expandRecurrence(source, rule, { rangeEnd: '2027-01-06T23:59:59Z' });
    assert.deepEqual(events.map(r => r.occurrence_date), ['2027-01-01', '2027-01-03', '2027-01-04']);
    assert.equal(events[2].ends_at, '2027-01-04T13:00:00.000Z');
  }
  for (const scope of [next, b]) await assert.rejects(() => saveEventRecurrence(scope, id, input), missing);
  await assert.rejects(() => saveEventRecurrence(a, id + 1000, input), missing);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_calendar_recurrences')).n), 1);
});
