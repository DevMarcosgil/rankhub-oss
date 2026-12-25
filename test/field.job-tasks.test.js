// test/field.job-tasks.test.js — Field quick wins (C): the job Tasks tab's reminder time (Eastern wall time, across the
// 2026-11-01 DST change), the note, Skip (with recurrence), and the reminder delivered as an in-app notification to the
// assignee or, with nobody assigned, to whoever created the task, linking back to the job.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const tk = await import('../src/crm/tasks-extra.js');
const { runFollowup } = await import('../src/crm/followups.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS tasks' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'tasks.example']);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (tool, payload) => b.post(`/field/${tool}?format=json&project=${p.insertId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, b, act, must };
}
const taskNamed = (title) => one('SELECT * FROM crm_tasks WHERE title=?', [title]);

test('reminderFromForm: Eastern wall time to UTC on both sides of the DST change; due date + time; nothing = null', () => {
  assert.equal(tk.reminderFromForm({ reminder_date: '2026-10-30', reminder_time: '07:30' }), '2026-10-30T11:30:00.000Z');
  assert.equal(tk.reminderFromForm({ reminder_date: '2026-11-02', reminder_time: '07:30' }), '2026-11-02T12:30:00.000Z');
  assert.equal(tk.reminderFromForm({ due_date: '2026-11-02', reminder_time: '07:30' }), '2026-11-02T12:30:00.000Z');
  assert.equal(tk.reminderFromForm({ reminder_date: '2026-11-02' }), '2026-11-02T13:00:00.000Z', 'a date alone reminds at 08:00 Eastern');
  assert.equal(tk.reminderFromForm({}), null);
  assert.throws(() => tk.reminderFromForm({ reminder_date: '2026-11-02', reminder_time: '7:30' }), (e) => e.statusCode === 400);
});

test('add-task on the job stores the Eastern reminder and the note; the tab shows both and offers Skip', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Ivy Tester', address: '3 Test Ln' });
  await t.must('job', { action: 'add-task', job_id: job.id, title: 'Order coping', assignee_id: '', due_date: '2026-11-02', reminder_date: '2026-11-02', reminder_time: '07:30', description: 'Ask for the 24 ga. color match' });
  const row = await taskNamed('Order coping');
  assert.equal(new Date(row.reminder_at).toISOString(), '2026-11-02T12:30:00.000Z');
  assert.equal(row.description, 'Ask for the 24 ga. color match');
  assert.equal(Number(row.job_id), Number(job.id));
  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=tasks`)).body;
  assert.match(html, /Ask for the 24 ga\. color match/);
  assert.match(html, /name="reminder_time"/);
  assert.match(html, /value="skip-task"/);
});

test('Skip closes a task as skipped, a recurring one makes its next occurrence, Reopen clears it, a second skip is refused', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Jo Tester', address: '4 Test Ln' });
  await t.must('job', { action: 'add-task', job_id: job.id, title: 'Weekly walk', due_date: '2026-10-12', recur_freq: 'weekly' });
  const first = await taskNamed('Weekly walk');
  const res = await t.must('job', { action: 'skip-task', job_id: job.id, task_id: first.id });
  assert.equal(res.skipped, true); assert.ok(res.next_id, 'the next occurrence exists');
  const skipped = await one('SELECT * FROM crm_tasks WHERE id=?', [first.id]);
  assert.ok(skipped.completed_at && skipped.skipped_at);
  assert.ok(!(await one("SELECT id FROM crm_activity WHERE action='task.completed' AND entity_id=?", [first.id])), 'skipping is not completing');
  assert.equal(new Date((await one('SELECT due_at FROM crm_tasks WHERE id=?', [res.next_id])).due_at).toISOString().slice(0, 10), '2026-10-19');
  assert.match((await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=tasks`)).body, /Skipped/);
  assert.equal((await t.act('job', { action: 'skip-task', job_id: job.id, task_id: first.id })).statusCode, 409);
  await t.must('job', { action: 'complete-task', job_id: job.id, task_id: first.id, completed: '0' });
  const reopened = await one('SELECT completed_at, skipped_at FROM crm_tasks WHERE id=?', [first.id]);
  assert.equal(reopened.completed_at, null); assert.equal(reopened.skipped_at, null);
});

test('a due reminder is an in-app notification: the assignee, or the creator when nobody is assigned, with a job link', async () => {
  const t = await tenant();
  const helper = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'helper@example.com', hashPassword('longenough123'), 'helper', 'member'])).insertId;
  const job = await t.must('board', { action: 'create', customer_name: 'Kai Tester', address: '5 Test Ln' });
  await t.must('job', { action: 'add-task', job_id: job.id, title: 'Nobody assigned', assignee_id: '', reminder_date: '2026-01-05', reminder_time: '07:00', description: 'Bring the ladder' });
  await t.must('job', { action: 'add-task', job_id: job.id, title: 'For the helper', assignee_id: helper, reminder_date: '2026-01-05', reminder_time: '07:00' });
  await t.must('job', { action: 'add-task', job_id: job.id, title: 'Skipped one', assignee_id: '', reminder_date: '2026-01-05', reminder_time: '07:00' });
  const nobody = await taskNamed('Nobody assigned'); const forHelper = await taskNamed('For the helper'); const skipped = await taskNamed('Skipped one');
  await t.must('job', { action: 'skip-task', job_id: job.id, task_id: skipped.id });
  for (const task of [nobody, forHelper, skipped]) await runFollowup({ payload: { taskId: task.id }, workspace_id: t.workspaceId });
  const mine = await q("SELECT * FROM crm_notifications WHERE user_id=? AND kind='task_due'", [t.userId]);
  assert.deepEqual(mine.map((n) => n.title), ['Task due: Nobody assigned'], 'the creator gets the unassigned one, never the skipped one');
  assert.equal(mine[0].url, `/field/job?project=${t.projectId}&job=${job.id}&tab=tasks`);
  assert.equal(mine[0].body, 'Bring the ladder');
  const theirs = await q("SELECT * FROM crm_notifications WHERE user_id=? AND kind='task_due'", [helper]);
  assert.deepEqual(theirs.map((n) => n.title), ['Task due: For the helper']);
});
