// Tasks bugfix (2026-12-19, Claude) — DB half. Run one file at a time with its own
// database (repo AGENTS.md rule 12): TEST_DATABASE_URL=mysql://.../rankhub_test_tasksbugfix
// Bug 1: approval #189 was queued holding bulk-delete ids [null, null]. A bulk call
// with null/garbage ids must be refused BEFORE the policy gateway queues anything,
// a bulk call with real ids must queue with those exact ids in the stored payload,
// and the bulk engine itself must reject a list containing a bad id instead of
// silently filtering it out. Bug 2 (server half): the Classic Deleted view renders
// deleted tasks with a Restore action and the list page links to it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_POLICY = '1';
process.env.HARNESS_WORKLOG = '1';
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const tw = await import('../src/crm/tasks-w12.js');
const crm = await import('../src/crm/store.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'agency', email: `tbf${seq}@example.com`, password: 'longenough123', workspaceName: `WS tasks bugfix ${seq}` });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `tbf${seq}.example`])).insertId);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const k = await createKey({ workspaceId, userId, name: 'bugfix test', scopes: ['read', 'run', 'write'] });
  const keyRow = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user, workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: keyRow };
  const scope = { workspaceId, projectId, userId };
  const contact = await crm.createContactTx(scope, { name: 'Casey Customer', email: `casey${seq}@example.com` });
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  const b = createBrowser(app, { cookie: `rh_session=${session}` });
  return { workspaceId, userId, projectId, workspace, user, auth, scope, contact, b, app };
}
const approvalsFor = async (ws) => q('SELECT id, payload_json FROM harness_approvals WHERE workspace_id=? ORDER BY id', [ws]);
const bulkCall = (t, ids, op = 'delete') => runTool({ auth: t.auth, toolkit: 'crm', slug: 'tasks', args: { project: t.projectId, run: true, confirm: true, action: 'bulk-tasks', params: { ids, op, ...(op === 'delete' ? { confirm: '1' } : {}) } }, log: { error() {} } });

let app;
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

test('bug1: a bulk delete with null ids is refused before queueing — nothing is stored', async () => {
  const t = await tenant(); app = t.app;
  const a = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Keep me' });
  const before0 = await approvalsFor(t.workspaceId);
  const r = await bulkCall(t, [null, null]);
  assert.equal(r.status, 400, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.error, 'invalid_bulk_ids');
  const after0 = await approvalsFor(t.workspaceId);
  assert.equal(after0.length, before0.length, 'no approval may be queued for a null-id bulk call');
  assert.ok(await one('SELECT id FROM crm_tasks WHERE id=?', [a.id]), 'task untouched');
});

test('bug1: a bulk delete with real ids queues with those exact ids in the stored payload', async () => {
  const t = await tenant(); app = t.app;
  const a = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Delete me later' });
  const r = await bulkCall(t, [a.id]);
  assert.equal(r.status, 202, JSON.stringify(r.body).slice(0, 300));
  const rows = await approvalsFor(t.workspaceId);
  const mine = rows.map((x) => ({ id: x.id, payload: typeof x.payload_json === 'string' ? JSON.parse(x.payload_json) : x.payload_json })).find((x) => x.payload?.args?.action === 'bulk-tasks');
  assert.ok(mine, 'a bulk-tasks approval was queued');
  assert.deepEqual(mine.payload.args.params.ids, [a.id], 'stored payload must carry the real numeric id, not null');
});

test('bug1: a bulk call with a garbage id is refused and queues nothing', async () => {
  const t = await tenant(); app = t.app;
  await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Keep me too' });
  const n0 = (await approvalsFor(t.workspaceId)).length;
  const r = await bulkCall(t, ['abc'], 'complete');
  assert.equal(r.status, 400, JSON.stringify(r.body).slice(0, 300));
  assert.equal((await approvalsFor(t.workspaceId)).length, n0);
});

test('bug1: the bulk engine rejects a list containing a bad id and changes nothing; string ids still work', async () => {
  const t = await tenant(); app = t.app;
  const a = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Engine keep' });
  await assert.rejects(() => tw.bulkTasks(t.scope, { ids: [a.id, null], op: 'delete', confirm: '1' }, { manager: true }), /id/i);
  assert.ok(await one('SELECT id FROM crm_tasks WHERE id=?', [a.id]), 'task must survive a rejected bulk call');
  const out = await tw.bulkTasks(t.scope, { ids: [String(a.id)], op: 'delete', confirm: '1' }, { manager: true });
  assert.equal(out.changed, 1);
  assert.ok(!(await one('SELECT id FROM crm_tasks WHERE id=?', [a.id])), 'task trashed by the valid bulk delete');
});

test('bug2: Classic Deleted view renders deleted tasks with Restore, and the list links to it', async () => {
  const t = await tenant(); app = t.app;
  const a = await tw.createTask(t.scope, { contact_id: t.contact.id, title: 'Trash bound' });
  await tw.bulkTasks(t.scope, { ids: [a.id], op: 'delete', confirm: '1' }, { manager: true });
  const list = (await t.b.get(`/crm/tasks?project=${t.projectId}`)).body;
  assert.match(list, new RegExp(`href="/crm/tasks\\?project=${t.projectId}&amp;tab=deleted"|href="/crm/tasks\\?project=${t.projectId}&tab=deleted"`), 'list page Deleted link points at the Classic deleted view');
  const del = (await t.b.get(`/crm/tasks?project=${t.projectId}&tab=deleted`)).body;
  assert.match(del, /Deleted tasks/);
  assert.match(del, /Trash bound/);
  assert.match(del, /value="restore-task"/);
});
