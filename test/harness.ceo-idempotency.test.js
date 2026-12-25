// CEO-operability B4 (2026-12-20, Claude) — DB half. Run one file at a time with its
// own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_ceo4 node --test test/harness.ceo-idempotency.test.js
// Audit F10/N7: two identical crm_task_create calls created duplicate tasks 484 and
// 485 — a retrying agent (the normal failure mode of every agent runtime) silently
// double-books the business. Create-class writes now accept a caller-generated
// request_id: a repeat with the same request_id returns the original result flagged
// idempotent_replay and writes nothing; the same request_id with different args is
// a 409 request_id_conflict; without request_id, behavior is unchanged.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-ceo4';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'agency', email: `ceo4-${seq}@example.com`, password: 'longenough123', workspaceName: `CEO B4 ${seq}` });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `ceo4-${seq}.example`])).insertId);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const k = await createKey({ workspaceId, userId, name: 'ceo4 test', scopes: ['read', 'run', 'write'] });
  const keyRow = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user, workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: keyRow };
  return { workspaceId, userId, projectId, workspace, user, auth };
}
const taskCreate = (t, extra = {}) => runTool({ auth: t.auth, toolkit: 'crm', slug: 'tasks', args: { project: t.projectId, run: true, confirm: true, action: 'create', params: { internal: '1', title: 'Idempotency probe' }, ...extra }, log: { error() {} } });
const taskCount = (t) => one('SELECT COUNT(*) AS c FROM crm_tasks WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]).then((r) => Number(r.c));

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('B4: identical crm_task_create x2 with one request_id creates exactly one task; the repeat is a flagged replay', async () => {
  const t = await tenant();
  const first = await taskCreate(t, { request_id: 'ceo4-task-1' });
  assert.ok(first.status < 300, `first create answers success, got ${first.status}: ${JSON.stringify(first.body).slice(0, 200)}`);
  assert.ok(!first.body.idempotent_replay, 'the first call is not a replay');
  assert.equal(await taskCount(t), 1);
  const second = await taskCreate(t, { request_id: 'ceo4-task-1' });
  assert.equal(second.body.idempotent_replay, true, 'the repeat is flagged idempotent_replay');
  assert.equal(await taskCount(t), 1, 'the repeat wrote nothing — still exactly one task');
});

test('B4: the same request_id with different args is a 409 request_id_conflict and writes nothing', async () => {
  const t = await tenant();
  await taskCreate(t, { request_id: 'ceo4-task-2' });
  const conflict = await runTool({ auth: t.auth, toolkit: 'crm', slug: 'tasks', args: { project: t.projectId, run: true, confirm: true, action: 'create', params: { internal: '1', title: 'A different task entirely' }, request_id: 'ceo4-task-2' }, log: { error() {} } });
  assert.equal(conflict.status, 409, `conflicting reuse must be 409, got ${conflict.status}`);
  assert.equal(conflict.body.error, 'request_id_conflict');
  assert.equal(await taskCount(t), 1, 'the conflict wrote nothing');
});

test('B4: without request_id, behavior is unchanged — a repeat create still creates (the caller opted out)', async () => {
  const t = await tenant();
  await taskCreate(t);
  await taskCreate(t);
  assert.equal(await taskCount(t), 2, 'no request_id, no dedupe — exactly the pre-B4 behavior');
});

test('B4: field_job_create with one request_id x2 creates exactly one job', async () => {
  const t = await tenant();
  const jobCreate = () => runTool({ auth: t.auth, toolkit: 'field', slug: 'board', args: { project: t.projectId, run: true, confirm: true, action: 'create', params: { customer_name: 'Idem Customer', type: 'Repair' }, request_id: 'ceo4-job-1' }, log: { error() {} } });
  const first = await jobCreate();
  assert.ok(first.status < 300, `first job create answers success, got ${first.status}: ${JSON.stringify(first.body).slice(0, 200)}`);
  const jobs = () => one('SELECT COUNT(*) AS c FROM field_jobs WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]).then((r) => Number(r.c));
  assert.equal(await jobs(), 1);
  const second = await jobCreate();
  assert.equal(second.body.idempotent_replay, true);
  assert.equal(await jobs(), 1, 'the repeat created no second job');
});

test('B4: a refused call does not burn the request_id — the corrected retry executes', async () => {
  const t = await tenant();
  // A dispatch-level refusal (bulk ids must be positive numbers — the #189 guard)
  // must not store a result under the key.
  const refused = await runTool({ auth: t.auth, toolkit: 'crm', slug: 'tasks', args: { project: t.projectId, run: true, confirm: true, action: 'bulk-tasks', params: { ids: [null], op: 'delete', confirm: '1' }, request_id: 'ceo4-bulk-1' }, log: { error() {} } });
  assert.equal(refused.status, 400, `the garbage-ids bulk call is refused, got ${refused.status}`);
  assert.equal(refused.body.error, 'invalid_bulk_ids');
  // Corrected retry with the same request_id and real ids (a task this test owns):
  await taskCreate(t, { request_id: 'ceo4-seed' });
  const taskId = Number((await one('SELECT id FROM crm_tasks WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).id);
  const retried = await runTool({ auth: t.auth, toolkit: 'crm', slug: 'tasks', args: { project: t.projectId, run: true, confirm: true, action: 'bulk-tasks', params: { ids: [taskId], op: 'delete', confirm: '1' }, request_id: 'ceo4-bulk-1' }, log: { error() {} } });
  assert.ok(!retried.body.idempotent_replay, 'the corrected retry executes for real, it is not a replay of the refusal');
  assert.ok(retried.status < 300, `the corrected retry is accepted (queued or written), got ${retried.status}: ${JSON.stringify(retried.body).slice(0, 200)}`);
});
