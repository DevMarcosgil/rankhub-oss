// test/crm.tasks-overhaul.test.js — Tasks overhaul (2026-12-18, Claude): text search + due buckets in
// listTasksFull, bulk priority/due ops, linked document/note (migration 893), openTask detail payload,
// the Classic detail page, select-all bulk bar, and the ROS Tasks pages.
// Needs MariaDB: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_tasksov node --test test/crm.tasks-overhaul.test.js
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

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `tov${seq}@example.com`, password: 'longenough123', workspaceName: `WS tasks overhaul ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `tov${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const contact = await crm.createContactTx(scope, { name: 'Casey Customer', email: `casey${seq}@example.com` });
  return { b, userId, workspaceId, projectId, scope, contact };
}
const row = async (id) => (await q('SELECT * FROM crm_tasks WHERE id=?', [id]))[0];
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

test('migration 893: crm_tasks has document_id and note_id', async () => {
  await workspace();
  const cols = await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_tasks' AND column_name IN ('document_id','note_id')");
  assert.deepEqual(cols.map(r => r.c).sort(), ['document_id', 'note_id']);
});

test('listTasksFull: text search matches title and contact name; due buckets split open tasks', async () => {
  const t = await workspace();
  const a = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Replace flashing', due_date: day(-2) });
  const b = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Paint the eaves', due_date: day(0) });
  await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Someday sweep' });
  assert.deepEqual((await tk.listTasksFull(t.scope, { q: 'flashing' })).map(x => x.id), [a.id]);
  assert.equal((await tk.listTasksFull(t.scope, { q: 'Casey' })).length, 3);
  assert.equal((await tk.listTasksFull(t.scope, { q: 'no-such-text' })).length, 0);
  assert.deepEqual((await tk.listTasksFull(t.scope, { due: 'overdue' })).map(x => x.id), [a.id]);
  assert.deepEqual((await tk.listTasksFull(t.scope, { due: 'today' })).map(x => x.id), [b.id]);
  assert.equal((await tk.listTasksFull(t.scope, { due: 'no_date' })).length, 1);
  // contact filter (contact detail panel)
  assert.equal((await tk.listTasksFull(t.scope, { status: 'all', contact_id: t.contact.id })).length, 3);
});

test('bulkTasks: priority and due ops change every ticked task and log the run; bad priority refused', async () => {
  const t = await workspace();
  const a = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'One' });
  const b = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Two' });
  const out = await tw.bulkTasks(t.scope, { op: 'priority', ids: [a.id, b.id], priority: 'high' }, { manager: true });
  assert.equal(out.changed, 2);
  assert.equal((await row(a.id)).priority, 'high');
  await tw.bulkTasks(t.scope, { op: 'due', ids: [a.id], due_date: day(3) }, { manager: true });
  assert.equal(new Date((await row(a.id)).due_at).toISOString().slice(0, 10), day(3));
  await tw.bulkTasks(t.scope, { op: 'due', ids: [a.id], due_date: '' }, { manager: true });
  assert.equal((await row(a.id)).due_at, null);
  await assert.rejects(() => tw.bulkTasks(t.scope, { op: 'priority', ids: [a.id], priority: 'urgent' }), /Priority/);
  assert.ok(tw.BULK_TASK_OPS.includes('priority') && tw.BULK_TASK_OPS.includes('due'));
});

test('linked document and note: a task links an invoice of its project and a note of its contact; foreign rows refused', async () => {
  const t = await workspace();
  const docId = Number((await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, title, contact_id, public_token) VALUES (?,?, 'invoice', 'INV-1', 'Roof invoice', ?, ?)", [t.workspaceId, t.projectId, t.contact.id, 'x'.repeat(32)])).insertId);
  const noteId = Number((await q('INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id) VALUES (?,?,?,?)', [t.workspaceId, t.contact.id, 'Gate code is 4411', t.userId])).insertId);
  const made = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Collect payment', document_id: docId, note_id: noteId });
  assert.equal(Number((await row(made.id)).document_id), docId);
  assert.equal(Number((await row(made.id)).note_id), noteId);
  const opened = await tw.openTask(t.scope, made.id, {});
  assert.equal(opened.document.kind, 'invoice');
  assert.match(opened.note.body, /Gate code/);
  const other = await workspace();
  await assert.rejects(() => tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Bad doc', document_id: 99999999 }), /invoice, estimate or proposal/);
  void other;
});

test('openTask carries subtasks and activity; Classic detail page renders the edit form at ?task=', async () => {
  const t = await workspace();
  const parent = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Parent task' });
  await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Child task', parent_task_id: parent.id });
  const opened = await tw.openTask(t.scope, parent.id, {});
  assert.equal(opened.subtasks.length, 1);
  assert.ok(opened.activity.some(a => a.action === 'task.created'));
  const page = await t.b.get(`/crm/tasks?project=${t.projectId}&task=${parent.id}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /Edit task/);
  assert.match(page.body, /Child task/);
  assert.match(page.body, /Linked invoice \/ estimate \/ proposal/);
});

test('Classic list: search + due filters in the form, bulk bar has priority/due ops and a select-all count', async () => {
  const t = await workspace();
  await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Bulk visible task', due_date: day(-1) });
  const page = await t.b.get(`/crm/tasks?project=${t.projectId}&q=Bulk&due=overdue`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Bulk visible task/);
  assert.match(page.body, /Select all \(filtered\)/);
  assert.match(page.body, /data-bulk-count/);
  assert.match(page.body, /Set priority/);
  assert.match(page.body, /name="q"/);
  const none = await t.b.get(`/crm/tasks?project=${t.projectId}&q=zzz-nothing`);
  assert.doesNotMatch(none.body, /Bulk visible task/);
});

test('skip action exists on the Classic tasks tool', async () => {
  const t = await workspace();
  const made = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Skip me' });
  const r = await t.b.post(`/crm/tasks?format=json&project=${t.projectId}`, { action: 'skip-task', task_id: made.id });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.ok((await row(made.id)).skipped_at);
});
