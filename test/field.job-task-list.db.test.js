// test/field.job-task-list.db.test.js — Roofr L5 RX-w1-33 (migration 509): the inline task list on the job page. Quick add
// ("What needs to get done?"), complete, pencil edit (due date, Blocking), delete (kept in the trash), reorder (Move up / Move down
// and the drag order), hide-completed in the page, and the tenant and permission rules: a task id must belong to the job in the
// form (another job, project or workspace is a 404, nothing changes), jobs.edit for the writes, jobs.view to tick one done,
// an assigned-only login reaches only its own jobs. Fixture names are fake. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, act, must, projectId };
}
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { id: u.insertId, ...client(u.insertId, t.workspaceId, t.projectId) };
}
const newJob = (t, name) => t.must('board', { action: 'create', customer_name: name, address: '1 Fake St' });
const add = (t, job, title, extra = {}) => t.must('job', { action: 'quick-add-task', job_id: job.id, title, ...extra });
const row = (title) => one('SELECT * FROM crm_tasks WHERE title=?', [title]);
const tabBody = async (t, job, extra = '') => (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=tasks${extra}`)).body;
const openOrder = async (t, job) => (await q('SELECT title FROM crm_tasks WHERE job_id=? AND completed_at IS NULL AND parent_task_id IS NULL ORDER BY sort_order IS NULL, sort_order, due_at IS NULL, due_at, id DESC', [job.id])).map(r => r.title);

test('quick add needs no customer, lands at the bottom, can be Blocking with a due date; an empty title is refused', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Ann Inline');
  await add(t, job, 'Call the supplier');
  await add(t, job, 'Tarp the north side', { is_blocking: '1', due_date: '2026-12-01' });
  const a = await row('Call the supplier'); const b = await row('Tarp the north side');
  assert.equal(Number(a.job_id), Number(job.id)); assert.equal(Number(a.is_blocking), 0); assert.equal(Number(a.sort_order), 1);
  assert.equal(Number(b.is_blocking), 1); assert.equal(Number(b.sort_order), 2);
  assert.equal(new Date(b.due_at).toISOString().slice(0, 10), '2026-12-01');
  assert.equal((await t.act('job', { action: 'quick-add-task', job_id: job.id, title: '' })).statusCode, 400);
  const html = await tabBody(t, job);
  assert.match(html, /placeholder="What needs to get done\?"/);
  assert.match(html, /Call the supplier/); assert.match(html, />Blocking</);
  assert.deepEqual(await openOrder(t, job), ['Call the supplier', 'Tarp the north side']);
});

test('complete ticks and reopens a task of this job; a task id from another job is refused', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Bo Both'); const other = await newJob(t, 'Cy Other');
  await add(t, job, 'Order felt'); await add(t, other, 'Other job task');
  const a = await row('Order felt'); const o = await row('Other job task');
  await t.must('job', { action: 'complete-task', job_id: job.id, task_id: a.id });
  assert.ok((await row('Order felt')).completed_at);
  await t.must('job', { action: 'complete-task', job_id: job.id, task_id: a.id, completed: '0' });
  assert.equal((await row('Order felt')).completed_at, null);
  assert.equal((await t.act('job', { action: 'complete-task', job_id: job.id, task_id: o.id })).statusCode, 404);
  assert.equal((await row('Other job task')).completed_at, null);
});

test('pencil edit sets the due date and Blocking, a blank due date clears it, and what is not sent stays', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Di Edit');
  await add(t, job, 'Measure the eave');
  const a = await row('Measure the eave');
  await t.must('job', { action: 'edit-task', job_id: job.id, task_id: a.id, due_date: '2026-12-05', is_blocking: '1' });
  let r = await row('Measure the eave');
  assert.equal(new Date(r.due_at).toISOString().slice(0, 10), '2026-12-05'); assert.equal(Number(r.is_blocking), 1); assert.equal(Number(r.sort_order), 1);
  await t.must('job', { action: 'edit-task', job_id: job.id, task_id: a.id, is_blocking: '0' });
  r = await row('Measure the eave');
  assert.equal(Number(r.is_blocking), 0); assert.equal(new Date(r.due_at).toISOString().slice(0, 10), '2026-12-05', 'due date untouched');
  await t.must('job', { action: 'edit-task', job_id: job.id, task_id: a.id, due_date: '' });
  assert.equal((await row('Measure the eave')).due_at, null);
  assert.equal((await t.act('job', { action: 'edit-task', job_id: job.id, task_id: a.id, due_date: 'not-a-date' })).statusCode, 400);
});

test('delete removes the task (a copy stays in the trash) and refuses a task of another job', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Ed Delete'); const other = await newJob(t, 'Flo Other');
  await add(t, job, 'Remove me'); await add(t, other, 'Keep me');
  const a = await row('Remove me'); const k = await row('Keep me');
  assert.equal((await t.act('job', { action: 'delete-task', job_id: job.id, task_id: k.id })).statusCode, 404);
  assert.ok(await row('Keep me'));
  await t.must('job', { action: 'delete-task', job_id: job.id, task_id: a.id });
  assert.equal(await row('Remove me'), null);
  const trash = await q("SELECT label FROM crm_trash WHERE workspace_id=? AND project_id=? AND kind='task'", [t.workspaceId, t.projectId]);
  assert.deepEqual(trash.map(x => x.label), ['Remove me']);
});

test('Move up / Move down swap neighbours; the ends do nothing; a completed task cannot be moved', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Gus Order');
  for (const n of ['One', 'Two', 'Three']) await add(t, job, n);
  const id = async n => (await row(n)).id;
  await t.must('job', { action: 'move-task', job_id: job.id, task_id: await id('Three'), direction: 'up' });
  assert.deepEqual(await openOrder(t, job), ['One', 'Three', 'Two']);
  await t.must('job', { action: 'move-task', job_id: job.id, task_id: await id('One'), direction: 'down' });
  assert.deepEqual(await openOrder(t, job), ['Three', 'One', 'Two']);
  const end = await t.must('job', { action: 'move-task', job_id: job.id, task_id: await id('Three'), direction: 'up' });
  assert.equal(end.moved, false);
  assert.deepEqual(await openOrder(t, job), ['Three', 'One', 'Two']);
  assert.equal((await t.act('job', { action: 'move-task', job_id: job.id, task_id: await id('One'), direction: 'sideways' })).statusCode, 400);
  await t.must('job', { action: 'complete-task', job_id: job.id, task_id: await id('One') });
  assert.equal((await t.act('job', { action: 'move-task', job_id: job.id, task_id: await id('One'), direction: 'up' })).statusCode, 400);
  const html = await tabBody(t, job);
  const at = n => html.indexOf(`<span class="jt-title">${n}</span>`);
  assert.ok(at('Three') > 0 && at('Three') < at('Two'), 'the page shows the saved order');
});

test('drag order saves the full open list; a stale, partial or repeating list is refused and nothing moves', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Hal Drag');
  for (const n of ['A1', 'B2', 'C3']) await add(t, job, n);
  const ids = []; for (const n of ['A1', 'B2', 'C3']) ids.push((await row(n)).id);
  await t.must('job', { action: 'reorder-tasks', job_id: job.id, order: [ids[2], ids[0], ids[1]].join(',') });
  assert.deepEqual(await openOrder(t, job), ['C3', 'A1', 'B2']);
  assert.equal((await t.act('job', { action: 'reorder-tasks', job_id: job.id, order: [ids[0], ids[1]].join(',') })).statusCode, 409);
  assert.equal((await t.act('job', { action: 'reorder-tasks', job_id: job.id, order: [ids[0], ids[0], ids[1]].join(',') })).statusCode, 400);
  assert.equal((await t.act('job', { action: 'reorder-tasks', job_id: job.id, order: '' })).statusCode, 400);
  assert.deepEqual(await openOrder(t, job), ['C3', 'A1', 'B2']);
});

test('Hide completed: ?hide_done=1 marks the list hidden, the link flips, and a form post keeps the choice', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Ivy Hide');
  await add(t, job, 'Still open'); await add(t, job, 'Already done');
  await t.must('job', { action: 'complete-task', job_id: job.id, task_id: (await row('Already done')).id });
  const shown = await tabBody(t, job);
  assert.match(shown, /Hide completed/); assert.ok(!/class="jt-list jt-hide-done"/.test(shown));
  assert.match(shown, /hide_done=1/);
  const hidden = await tabBody(t, job, '&hide_done=1');
  assert.match(hidden, /class="jt-list jt-hide-done"/); assert.match(hidden, /Show completed/);
  assert.match(hidden, /name="hide_done" value="1"/, 'every row form carries the choice');
  const r = await t.b.post(`/field/job?project=${t.projectId}`, { action: 'complete-task', job_id: job.id, task_id: (await row('Still open')).id, hide_done: '1', tab: 'tasks' });
  assert.ok([302, 303].includes(r.statusCode), `${r.statusCode} ${r.body}`);
  assert.match(String(r.headers.location), /hide_done=1/);
  assert.match(String(r.headers.location), /tab=tasks/);
});

test('tenant isolation: another workspace and another project cannot touch these tasks; nothing changes', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await newJob(a, 'Jo Tenant'); await add(a, job, 'Private task');
  const priv = await row('Private task');
  const b = await tenant('owner-b@example.com');
  const bJob = await newJob(b, 'Kit Other');
  // workspace B names workspace A's job, and A's task on its own job
  for (const payload of [
    { action: 'quick-add-task', job_id: job.id, title: 'Injected' },
    { action: 'edit-task', job_id: job.id, task_id: priv.id, is_blocking: '1' },
    { action: 'delete-task', job_id: job.id, task_id: priv.id },
    { action: 'move-task', job_id: job.id, task_id: priv.id, direction: 'down' },
    { action: 'reorder-tasks', job_id: job.id, order: String(priv.id) },
    { action: 'complete-task', job_id: job.id, task_id: priv.id },
    { action: 'edit-task', job_id: bJob.id, task_id: priv.id, is_blocking: '1' }, // A's task id on B's own job
    { action: 'delete-task', job_id: bJob.id, task_id: priv.id },
  ]) assert.equal((await b.act('job', payload)).statusCode, 404, JSON.stringify(payload));
  // a second project in A's workspace
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Brand 2', 'second.example'])).insertId;
  const a2 = client(a.userId, a.workspaceId, p2);
  const job2 = await a2.must('board', { action: 'create', customer_name: 'Lee Second', address: '2 Fake St' });
  for (const payload of [
    { action: 'edit-task', job_id: job2.id, task_id: priv.id, is_blocking: '1' },
    { action: 'delete-task', job_id: job2.id, task_id: priv.id },
    { action: 'move-task', job_id: job2.id, task_id: priv.id, direction: 'up' },
    { action: 'edit-task', job_id: job.id, task_id: priv.id, is_blocking: '1' }, // A's job through project 2
  ]) assert.equal((await a2.act('job', payload)).statusCode, 404, JSON.stringify(payload));
  const after = await row('Private task');
  assert.equal(Number(after.is_blocking), 0); assert.equal(Number(after.sort_order), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks')).n), 1);
});

test('permissions: jobs.view may tick a task but not add, edit, move or delete; no jobs.view may do nothing', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Max Roles'); await add(t, job, 'Roles task'); await add(t, job, 'Second task');
  const task = await row('Roles task');
  const crew = await member(t, 'crew@example.com', ['jobs.view']);
  const none = await member(t, 'none@example.com', ['documents.view']);
  for (const who of [crew, none]) {
    for (const payload of [
      { action: 'quick-add-task', job_id: job.id, title: 'Nope' },
      { action: 'edit-task', job_id: job.id, task_id: task.id, is_blocking: '1' },
      { action: 'move-task', job_id: job.id, task_id: task.id, direction: 'down' },
      { action: 'reorder-tasks', job_id: job.id, order: `${task.id}` },
      { action: 'delete-task', job_id: job.id, task_id: task.id },
    ]) assert.equal((await who.act('job', payload)).statusCode, 403, JSON.stringify(payload));
  }
  assert.equal((await none.act('job', { action: 'complete-task', job_id: job.id, task_id: task.id })).statusCode, 403);
  assert.equal((await crew.act('job', { action: 'complete-task', job_id: job.id, task_id: task.id })).statusCode, 200);
  const html = (await crew.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=tasks`)).body;
  assert.ok(!html.includes('value="quick-add-task"') && !html.includes('value="delete-task"') && !html.includes('jt-handle'), 'a view-only login is not offered the edit controls');
  assert.equal((await row('Roles task')).is_blocking, 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks')).n), 2);
});

test('delete: a jobs.edit member may delete only a task they created or are assigned to; an owner may delete any', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Nia Delete'); await add(t, job, 'Owner made');
  const editor = await member(t, 'editor@example.com', ['jobs.view', 'jobs.edit']);
  const mine = await editor.must('job', { action: 'quick-add-task', job_id: job.id, title: 'Editor made' });
  assert.ok(mine.id);
  assert.equal((await editor.act('job', { action: 'delete-task', job_id: job.id, task_id: (await row('Owner made')).id })).statusCode, 403);
  assert.ok(await row('Owner made'));
  await editor.must('job', { action: 'delete-task', job_id: job.id, task_id: mine.id });
  assert.equal(await row('Editor made'), null);
  await t.must('job', { action: 'delete-task', job_id: job.id, task_id: (await row('Owner made')).id });
  assert.equal(await row('Owner made'), null);
});

test('an assigned-only login reaches the inline task actions only on a job it is assigned to', async () => {
  const t = await tenant();
  const job = await newJob(t, 'Oz Assigned'); await add(t, job, 'Owner task');
  const crew = await member(t, 'crew2@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  const task = await row('Owner task');
  for (const payload of [
    { action: 'quick-add-task', job_id: job.id, title: 'Sneaky' },
    { action: 'edit-task', job_id: job.id, task_id: task.id, is_blocking: '1' },
    { action: 'move-task', job_id: job.id, task_id: task.id, direction: 'down' },
    { action: 'complete-task', job_id: job.id, task_id: task.id },
  ]) assert.equal((await crew.act('job', payload)).statusCode, 404, JSON.stringify(payload));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks')).n), 1);
  await team.assign(t.scope, { job_id: job.id, user_id: crew.id });
  assert.equal((await crew.act('job', { action: 'quick-add-task', job_id: job.id, title: 'Now allowed' })).statusCode, 200);
  assert.equal((await crew.act('job', { action: 'edit-task', job_id: job.id, task_id: task.id, is_blocking: '1' })).statusCode, 200);
  assert.equal(Number((await row('Owner task')).is_blocking), 1);
});
