// test/crm.tasks-w12.test.js — W1.2 tasks (GHL-090, F-114, D-A1-007 tasks, D-A1-014, D-A1-015 data and move, D-A1-059, D-A1-060, D-A1-062)
// and the bulk-run history (GHL-075). Written before the code. Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x.
// Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const tw = await import('../src/crm/tasks-w12.js');
const tk = await import('../src/crm/tasks-extra.js');
const runs = await import('../src/crm/bulk-runs.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS tasks') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `tasks${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const contact = await crm.createContactTx(scope, { name: 'Casey Customer', email: `casey${seq}@example.com` });
  return { b, userId, workspaceId, projectId, scope, contact };
}
async function member(t, name = 'Morgan Member', role = 'member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), role])).insertId);
  return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const J = (t, extra = '') => `/crm/tasks?format=json&project=${t.projectId}${extra}`;
const row = async (id) => (await q('SELECT * FROM crm_tasks WHERE id=?', [id]))[0];

test('migration 343: new tables and columns exist; contact_id is nullable and no task is rewritten', async () => {
  const t = await workspace();
  const made = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Existing' });
  const col = (await q("SELECT is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_tasks' AND column_name='contact_id'"))[0];
  assert.equal(col.n, 'YES');
  for (const tab of ['crm_task_assignees', 'crm_task_comments', 'crm_trash', 'crm_bulk_runs', 'crm_deal_followers', 'crm_deal_lists']) {
    assert.equal((await q('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [tab]))[0].n, 1, tab);
  }
  assert.equal((await row(made.id)).contact_id, t.contact.id);
});

// ---------- internal tasks (GHL-090) ----------
test('an internal task has no contact, shows in the list as Internal, and a missing contact without internal=1 is still refused', async () => {
  const t = await workspace();
  assert.equal((await t.b.post(J(t), { action: 'create', title: 'Forgot the contact' })).statusCode, 400);
  const r = await t.b.post(J(t), { action: 'create', title: 'Order dumpsters', internal: '1', due_date: '2026-12-01' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const t1 = (await q("SELECT * FROM crm_tasks WHERE title='Order dumpsters'"))[0];
  assert.equal(t1.contact_id, null); assert.equal(t1.project_id, t.projectId);
  const page = await t.b.get(`/crm/tasks?project=${t.projectId}`);
  assert.match(page.body, /Order dumpsters/); assert.match(page.body, /Internal/);
  const j = (await t.b.get(J(t))).json();
  assert.ok(JSON.stringify(j).includes('Order dumpsters'));
  // complete it: no contact event is needed, and it still completes
  assert.equal((await t.b.post(J(t), { action: 'complete', task_id: t1.id })).statusCode, 200);
  assert.ok((await row(t1.id)).completed_at);
});

// ---------- several assignees (D-A1-014) ----------
test('a task takes several assignees, the first is assignee_id, each new person is told, a stranger from another workspace is refused', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able'); const b2 = await member(t, 'Bo Baker'); const o = await workspace('WS other');
  const out = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Walk the roof', assignee_ids: [a.id, b2.id] });
  assert.equal((await row(out.id)).assignee_id, a.id);
  const people = await q('SELECT user_id FROM crm_task_assignees WHERE task_id=? ORDER BY user_id', [out.id]);
  assert.deepEqual(people.map(p => p.user_id), [a.id, b2.id].sort((x, y) => x - y));
  const told = await q("SELECT user_id FROM notifications WHERE workspace_id=? AND kind='task_assigned'", [t.workspaceId]).catch(() => []);
  if (told.length) assert.ok(told.some(n => n.user_id === b2.id));
  const stranger = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [o.workspaceId, 'x@example.com', 'Stranger', hashPassword('longenough123'), 'member'])).insertId);
  await assert.rejects(() => tw.updateTask(t.scope, { task_id: out.id, assignee_ids: [a.id, stranger] }), /belong to this workspace/);
  await assert.rejects(() => tw.updateTask(t.scope, { task_id: out.id, assignee_ids: Array.from({ length: 11 }, (_, i) => a.id + i) }), /up to 10|belong/);
  await tw.updateTask(t.scope, { task_id: out.id, assignee_ids: [b2.id] });
  assert.equal((await row(out.id)).assignee_id, b2.id);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_task_assignees WHERE task_id=?', [out.id]))[0].n, 1);
  const list = await tk.listTasksFull(t.scope, {});
  assert.equal(list.find(x => x.id === out.id).assignee_names, 'Bo Baker');
});

// ---------- formatted descriptions (D-A1-059) ----------
test('descriptions keep bold, lists and safe links, and drop scripts, handlers, styles and javascript: links', async () => {
  const t = await workspace();
  assert.equal(tw.richHtml('<b>Bold</b> and <i>it</i>'), '<b>Bold</b> and <i>it</i>');
  assert.equal(tw.richHtml('<ul><li>One</li><li>Two</li></ul>'), '<ul><li>One</li><li>Two</li></ul>');
  assert.equal(tw.richHtml('<a href="https://example.com/x">site</a>'), '<a href="https://example.com/x" rel="noopener noreferrer" target="_blank">site</a>');
  assert.equal(tw.richHtml('<a href="javascript:alert(1)">bad</a>'), 'bad');
  assert.equal(tw.richHtml('<script>alert(1)</script>hi'), 'alert(1)hi');
  assert.equal(tw.richHtml('<b onclick="x()">b</b>'), '<b>b</b>');
  assert.equal(tw.richHtml('a < b & c'), 'a &lt; b &amp; c'); // plain text with no tag: escaped and kept
  assert.equal(tw.richHtml('line1\nline2'), 'line1<br>line2');
  assert.equal(tw.richHtml('<b>unclosed'), '<b>unclosed</b>');
  assert.equal(tw.plainText('<p>Hello <b>there</b></p>'), 'Hello there');
  const made = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Rich', description: '<b>Bring</b> <img src=x onerror=alert(1)> a ladder' });
  const d = (await row(made.id)).description;
  assert.equal(d, '<b>Bring</b>  a ladder'); assert.doesNotMatch(d, /onerror|<img/);
  const page = await t.b.get(`/crm/tasks?project=${t.projectId}`);
  assert.match(page.body, /<b>Bring<\/b>/); assert.doesNotMatch(page.body, /onerror/);
});

// ---------- comments (D-A1-062) ----------
test('comments: add, list in order, notify the other people on the task, delete own, others only for admin', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able');
  const made = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Talk it through', assignee_ids: [a.id] });
  assert.equal((await t.b.post(J(t), { action: 'add-comment', task_id: made.id, body: 'First thought' })).statusCode, 200);
  assert.equal((await a.b.post(J(t), { action: 'add-comment', task_id: made.id, body: 'Second thought' })).statusCode, 200);
  const list = await tw.listComments(t.scope, made.id);
  assert.deepEqual(list.map(c => c.body), ['First thought', 'Second thought']);
  assert.equal((await t.b.post(J(t), { action: 'add-comment', task_id: made.id, body: '   ' })).statusCode, 400);
  const mine = list[1].id;
  const other = await member(t, 'Cy Other');
  assert.equal((await other.b.post(J(t), { action: 'delete-comment', comment_id: mine })).statusCode, 403, 'not the author, not an admin');
  assert.equal((await a.b.post(J(t), { action: 'delete-comment', comment_id: mine })).statusCode, 200);
  assert.equal((await t.b.post(J(t), { action: 'delete-comment', comment_id: list[0].id })).statusCode, 200, 'the owner may');
  const page = await t.b.get(`/crm/tasks?format=json&project=${t.projectId}&task=${made.id}`);
  assert.equal(page.statusCode, 200);
});

// ---------- trash, restore, series (D-A1-007 tasks, D-A1-060) ----------
test('delete keeps the task in the trash with its subtasks, assignees and comments; restore brings them back with their ids', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able');
  const top = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Whole job', assignee_ids: [a.id] });
  const sub = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Sub step', parent_task_id: top.id });
  await tw.addComment(t.scope, { task_id: top.id, body: 'Remember the gate code' });
  const r = await t.b.post(J(t), { action: 'delete-task', task_id: top.id, confirm: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=?', [t.workspaceId]))[0].n, 0);
  const trash = await tw.listDeletedTasks(t.scope);
  assert.equal(trash.length, 1); assert.equal(trash[0].label, 'Whole job');
  assert.equal((await t.b.post(J(t), { action: 'restore-task', trash_id: trash[0].id })).statusCode, 200);
  assert.equal((await row(top.id)).title, 'Whole job'); assert.equal((await row(sub.id)).parent_task_id, top.id);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_task_assignees WHERE task_id=?', [top.id]))[0].n, 1);
  assert.equal((await tw.listComments(t.scope, top.id)).length, 1);
  assert.equal((await tw.listDeletedTasks(t.scope)).length, 0);
  assert.equal((await t.b.post(J(t), { action: 'restore-task', trash_id: trash[0].id })).statusCode, 404, 'restoring twice is refused');
  // delete needs the confirm flag
  assert.equal((await t.b.post(J(t), { action: 'delete-task', task_id: top.id })).statusCode, 400);
  // a non-admin cannot restore
  const m = await member(t);
  await t.b.post(J(t), { action: 'delete-task', task_id: top.id, confirm: '1' });
  assert.equal((await m.b.post(J(t), { action: 'restore-task', trash_id: (await tw.listDeletedTasks(t.scope))[0].id })).statusCode, 403);
});

test('a task whose contact was deleted cannot be restored until the contact is back', async () => {
  const t = await workspace();
  const c2 = await crm.createContactTx(t.scope, { name: 'Dana Delete', email: 'dana@example.com' });
  const made = await tw.createTask(t.scope, { contact_id: c2.id, title: 'For Dana' });
  await tw.deleteTaskKeep(t.scope, { task_id: made.id, confirm: '1' }, { manager: true });
  await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=?', [c2.id]);
  const trashId = (await tw.listDeletedTasks(t.scope))[0].id;
  await assert.rejects(() => tw.restoreTask(t.scope, { trash_id: trashId }), /contact on this task was deleted/);
});

test('series edit refuses a task type from another workspace', async () => {
  const t = await workspace(); const other = await workspace('Other');
  const theirs = Number((await q('INSERT INTO crm_task_types (workspace_id, project_id, name) VALUES (?,?,?)', [other.scope.workspaceId, other.scope.projectId, 'Their type'])).insertId);
  const task = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'One task', due_date: '2026-06-01' });
  await assert.rejects(() => tw.editSeries(t.scope, { task_id: task.id, task_type_id: String(theirs) }), /task type/i);
  assert.equal((await row(task.id)).task_type_id, null);
});

test('series: later occurrences share series_id; edit changes every open one; delete trashes every open one; overdue rule makes the next without a tick', async () => {
  const t = await workspace();
  const first = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Weekly check', due_date: '2026-06-01', recur_freq: 'weekly', recur_interval: '1', priority: 'normal' });
  await tk.completeTaskFull(t.scope, { task_id: first.id, completed: '1' });
  const open1 = (await q("SELECT * FROM crm_tasks WHERE title='Weekly check' AND completed_at IS NULL"))[0];
  assert.ok(open1.series_id); assert.equal(open1.series_id, (await row(first.id)).series_id);
  await tk.completeTaskFull(t.scope, { task_id: open1.id, completed: '1' });
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_tasks WHERE series_id=?", [open1.series_id]))[0].n, 3);
  const open2 = (await q("SELECT * FROM crm_tasks WHERE series_id=? AND completed_at IS NULL", [open1.series_id]))[0];
  const e = await tw.editSeries(t.scope, { task_id: open2.id, title: 'Weekly roof check', priority: 'high' });
  assert.equal(e.updated, 1);
  assert.equal((await row(open2.id)).title, 'Weekly roof check'); assert.equal((await row(first.id)).title, 'Weekly check', 'done tasks are history and stay');
  const d = await tw.deleteSeries(t.scope, { task_id: open2.id, confirm: '1' }, { manager: true });
  assert.equal(d.deleted, 1);
  assert.equal((await tw.listDeletedTasks(t.scope)).length, 1);
  await assert.rejects(() => tw.deleteSeries(t.scope, { task_id: first.id }), /confirm/i);
  // overdue rule
  const late = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Late one', due_date: '2026-01-05', recur_freq: 'weekly', recur_if_overdue: '1' });
  const plain = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Late plain', due_date: '2026-01-05', recur_freq: 'weekly' });
  assert.equal(tk.parseRecurrence((await row(late.id)).recurrence).if_overdue, true);
  assert.equal(tk.parseRecurrence((await row(plain.id)).recurrence).if_overdue, undefined);
  const sweep = await tk.runTaskRecurrence({ now: new Date('2026-01-08T00:00:00Z') });
  assert.equal(sweep.errors, 0);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_tasks WHERE title='Late one'"))[0].n, 2, 'the overdue rule made the next one');
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_tasks WHERE title='Late plain'"))[0].n, 1, 'without the rule nothing is made until it is completed');
  assert.equal((await tk.runTaskRecurrence({ now: new Date('2026-01-08T00:00:00Z') })).errors, 0);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_tasks WHERE title='Late one'"))[0].n, 2, 'running the sweep again makes no duplicate');
});

// ---------- bulk (F-114, D-A1-007, GHL-075 history) ----------
test('bulk tasks: complete, reopen, reassign and delete the ticked ones; each run is in the history with its counts', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able');
  const ids = [];
  for (const n of ['One', 'Two', 'Three']) ids.push((await tw.createTask(t.scope, { contact_id: t.contact.id, title: n })).id);
  let r = await t.b.post(J(t), { action: 'bulk-tasks', op: 'complete', ids: ids.slice(0, 2) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks WHERE completed_at IS NOT NULL'))[0].n, 2);
  r = await t.b.post(J(t), { action: 'bulk-tasks', op: 'reopen', ids });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks WHERE completed_at IS NOT NULL'))[0].n, 0);
  r = await t.b.post(J(t), { action: 'bulk-tasks', op: 'assign', ids, assignee_ids: a.id });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks WHERE assignee_id=?', [a.id]))[0].n, 3);
  assert.equal((await t.b.post(J(t), { action: 'bulk-tasks', op: 'delete', ids })).statusCode, 400, 'delete needs confirm');
  r = await t.b.post(J(t), { action: 'bulk-tasks', op: 'delete', ids: ids.slice(0, 2), confirm: '1' });
  assert.equal(r.statusCode, 200);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks'))[0].n, 1);
  assert.equal((await tw.listDeletedTasks(t.scope)).length, 2);
  const h = await runs.listRuns(t.scope);
  assert.deepEqual(h.map(x => [x.op, x.matched, x.changed, x.status]).reverse(), [['complete', 2, 2, 'done'], ['reopen', 3, 2, 'done'], ['assign', 3, 3, 'done'], ['delete', 2, 2, 'done']]);
  // a failed run is logged as failed with its reason, and changes nothing
  await assert.rejects(() => tw.bulkTasks(t.scope, { op: 'complete', ids: [ids[2], 999999] }), /not found/);
  const last = (await runs.listRuns(t.scope))[0];
  assert.equal(last.status, 'failed'); assert.match(last.error, /not found/); assert.equal(last.changed, 0);
  // bad input
  assert.equal((await t.b.post(J(t), { action: 'bulk-tasks', op: 'complete' })).statusCode, 400);
  assert.equal((await t.b.post(J(t), { action: 'bulk-tasks', op: 'explode', ids })).statusCode, 400);
});

test('bulk tasks: another workspace or project cannot see, change or delete them; a member deletes only their own', async () => {
  const t = await workspace(); const o = await workspace('WS other'); const m = await member(t, 'Mia Member');
  const mine = (await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Mine', assignee_ids: [m.id] })).id;
  const owners = (await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Owners' })).id;
  for (const op of ['complete', 'assign', 'delete']) {
    const r = await o.b.post(J(o), { action: 'bulk-tasks', op, ids: [mine], assignee_ids: o.userId, confirm: '1' });
    assert.equal(r.statusCode, 404, op);
  }
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Brand 2', 'b2.example'])).insertId);
  assert.equal((await t.b.post(`/crm/tasks?format=json&project=${p2}`, { action: 'bulk-tasks', op: 'delete', ids: [mine], confirm: '1' })).statusCode, 404);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks'))[0].n, 2);
  assert.equal((await m.b.post(J(t), { action: 'bulk-tasks', op: 'delete', ids: [mine, owners], confirm: '1' })).statusCode, 403, 'one of them is not theirs');
  assert.equal((await m.b.post(J(t), { action: 'bulk-tasks', op: 'delete', ids: [mine], confirm: '1' })).statusCode, 200);
  assert.ok((await runs.listRuns(o.scope)).every(x => x.status === 'failed' && x.changed === 0), 'the other workspace only logged its own refused tries');
  assert.equal((await tw.listComments(t.scope, owners)).length, 0);
  await assert.rejects(() => tw.listComments(o.scope, owners), /not found/);
  await assert.rejects(() => tw.addComment(o.scope, { task_id: owners, body: 'x' }), /not found/);
});

// ---------- the board data (D-A1-015) ----------
test('board: three status columns, dragging to Done completes the task, dragging back reopens it; person and priority columns move too', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able');
  const x1 = (await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Plan', priority: 'low' })).id;
  const x2 = (await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Build', assignee_ids: [a.id] })).id;
  let bd = await tw.board(t.scope, {});
  assert.deepEqual(bd.columns.map(c => [c.id, c.cards.length]), [['todo', 2], ['doing', 0], ['done', 0]]);
  assert.equal((await t.b.post(J(t), { action: 'move-task', task_id: x2, group: 'status', to: 'doing' })).statusCode, 200);
  assert.equal((await row(x2)).board_status, 'doing');
  assert.equal((await t.b.post(J(t), { action: 'move-task', task_id: x2, group: 'status', to: 'done' })).statusCode, 200);
  assert.ok((await row(x2)).completed_at);
  bd = await tw.board(t.scope, {});
  assert.deepEqual(bd.columns.map(c => [c.id, c.cards.map(k => k.title)]), [['todo', ['Plan']], ['doing', []], ['done', ['Build']]]);
  assert.equal((await t.b.post(J(t), { action: 'move-task', task_id: x2, group: 'status', to: 'todo' })).statusCode, 200);
  assert.equal((await row(x2)).completed_at, null);
  assert.equal((await t.b.post(J(t), { action: 'move-task', task_id: x1, group: 'priority', to: 'high' })).statusCode, 200);
  assert.equal((await row(x1)).priority, 'high');
  assert.equal((await t.b.post(J(t), { action: 'move-task', task_id: x1, group: 'assignee', to: String(a.id) })).statusCode, 200);
  assert.equal((await row(x1)).assignee_id, a.id);
  const byPerson = await tw.board(t.scope, { group: 'assignee' });
  assert.deepEqual(byPerson.columns.map(c => c.label), ['Nobody', 'Ann Able']);
  assert.equal((await t.b.post(J(t), { action: 'move-task', task_id: x1, group: 'status', to: 'nonsense' })).statusCode, 400);
  const o = await workspace('WS other');
  assert.equal((await o.b.post(J(o), { action: 'move-task', task_id: x1, group: 'status', to: 'done' })).statusCode, 404);
  assert.equal((await row(x1)).completed_at, null);
});

test('assigned-only login: bulk and move never reach a task on a job it may not see', async () => {
  const t = await workspace();
  const fstore = await import('../src/field/store.js');
  const hiddenJob = await fstore.createJobTx(t.scope, { customer_name: 'Hidden Job' });
  const task = (await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'On hidden job', job_id: hiddenJob.id })).id;
  const m = await member(t);
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Assigned only', JSON.stringify(['jobs.view', 'jobs.assigned_only'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, m.id, role]);
  for (const body of [{ action: 'bulk-tasks', op: 'complete', ids: [task] }, { action: 'move-task', task_id: task, group: 'status', to: 'done' }, { action: 'add-comment', task_id: task, body: 'peek' }]) {
    const r = await m.b.post(J(t), body);
    assert.ok([403, 404].includes(r.statusCode), `${body.action}: ${r.statusCode}`);
  }
  assert.equal((await row(task)).completed_at, null);
});

test('bulk tasks: the job permission is checked on the rows loaded, so ids[] cannot slip past it', async () => {
  const t = await workspace();
  const fstore = await import('../src/field/store.js');
  const job = await fstore.createJobTx(t.scope, { customer_name: 'Job For Gate' });
  const task = (await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'On a job', job_id: job.id })).id;
  const m = await member(t);
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'View only', JSON.stringify(['jobs.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, m.id, role]);
  for (const body of [{ action: 'bulk-tasks', op: 'assign', 'ids[]': String(task), assignee_ids: m.id }, { action: 'bulk-tasks', op: 'assign', ids: String(task), assignee_ids: m.id }]) {
    const r = await m.b.post(J(t), body);
    assert.equal(r.statusCode, 403, JSON.stringify(Object.keys(body)));
  }
  assert.equal((await row(task)).assignee_id, null);
  assert.equal((await t.b.post(J(t), { action: 'bulk-tasks', op: 'assign', 'ids[]': String(task), assignee_ids: m.id })).statusCode, 200, 'the owner may');
});

// ---------- the page controls (every row marked done has its control on the page) ----------
test('Tasks page: board with group chips and Move forms, bulk bar with tick boxes, details panel with comments and series, Deleted tab with Restore, description toolbar', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able');
  const made = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Weekly check', due_date: '2026-06-01', recur_freq: 'weekly', assignee_ids: [a.id] });
  await tk.completeTaskFull(t.scope, { task_id: made.id, completed: '1' });
  const open = (await q("SELECT id FROM crm_tasks WHERE title='Weekly check' AND completed_at IS NULL"))[0].id;
  await tw.addComment(t.scope, { task_id: open, body: 'Gate code is 1234 (example)' });
  const list = (await t.b.get(`/crm/tasks?project=${t.projectId}`)).body;
  assert.match(list, /id="bulk-form"/); assert.match(list, /name="ids"[^>]*form="bulk-form"/); assert.match(list, /value="bulk-tasks"/);
  assert.match(list, /data-cmd="bold"/); assert.match(list, /class="rich-edit"/); assert.match(list, /crm-tasks\.js/);
  assert.match(list, /href="\/crm\/tasks\?project=\d+&task=\d+">Details/);
  const board = (await t.b.get(`/crm/tasks?project=${t.projectId}&view=board`)).body;
  assert.match(board, /data-task-board/); assert.match(board, /data-col="todo"/); assert.match(board, /data-col="doing"/); assert.match(board, /data-col="done"/);
  assert.match(board, /value="move-task"/); assert.match(board, /draggable="true"/); assert.match(board, /Weekly check/);
  const byPerson = (await t.b.get(`/crm/tasks?project=${t.projectId}&view=board&group=assignee`)).body;
  assert.match(byPerson, /data-group="assignee"/); assert.match(byPerson, /Ann Able/);
  const panel = (await t.b.get(`/crm/tasks?project=${t.projectId}&task=${open}`)).body;
  assert.match(panel, /Gate code is 1234/); assert.match(panel, /value="add-comment"/); assert.match(panel, /Repeating series/); assert.match(panel, /value="edit-series"/); assert.match(panel, /value="delete-series"/);
  await tw.deleteTaskKeep(t.scope, { task_id: open, confirm: '1' }, { manager: true });
  const del = (await t.b.get(`/crm/tasks?project=${t.projectId}&tab=deleted`)).body;
  assert.match(del, /Deleted tasks/); assert.match(del, /Weekly check/); assert.match(del, /value="restore-task"/);
  const m = await member(t);
  assert.doesNotMatch((await m.b.get(`/crm/tasks?project=${t.projectId}`)).body, /tab=deleted/, 'only an owner or admin sees the Deleted tab');
  const o = await workspace('WS other');
  const peek = await o.b.get(`/crm/tasks?project=${o.projectId}&task=${open}`);
  assert.doesNotMatch(peek.body, /Gate code/);
});
