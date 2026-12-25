// Battery Fail 2 (type 201) regression — an unknown scoping param (project_id=…)
// sent to dispatch was silently ignored and the workspace's FIRST project was
// served. The invalidScope rule existed but was enforced only in the strict
// HARNESS_RUNTIME mode (dark in production). This suite runs the production
// posture (BRIEF + WORKLOG on, RUNTIME off) and asserts: unknown/conflicting
// scoping params refuse loudly with 400 invalid_project_parameter, the correct
// project= param still scopes, and an unknown project still 404s. (The last
// assertion of the original battery — an unscoped READ keeping the
// first-project default — was superseded for business tools by CEO B5,
// Dec 20: an unscoped harness/brief now refuses project_required; the default
// survives only outside the business toolkits. See the updated test below and
// test/harness.ceo-project-scope.test.js.)
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_harness_scope
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
delete process.env.HARNESS_RUNTIME; // production posture: the strict runtime is OFF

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
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: `hs-${seq}@example.com`, password: 'longenough123', workspaceName: `HS Co ${seq}`, plan: 'pro',
  });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [workspaceId, 'First Project', `first-${seq}.example`])).insertId);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [workspaceId, 'Second Project', `second-${seq}.example`])).insertId);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const k = await createKey({ workspaceId, userId, name: 'scope test', scopes: ['read'] });
  await q('UPDATE api_keys SET scopes=? WHERE id=?', [JSON.stringify(['read']), k.id]);
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user, workspace, kind: 'api-key', scopes: ['read'], apiKeyId: k.id, apiKey: row };
  return { workspaceId, userId, p1, p2, auth };
}
const brief = (auth, args) => runTool({ auth, toolkit: 'harness', slug: 'brief', args });
const logRows = (ws) => q('SELECT * FROM harness_work_log WHERE workspace_id=? ORDER BY id', [ws]);

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('project_id is refused loudly, never silently served from project 1', async () => {
  const t = await tenant();
  const r = await brief(t.auth, { project_id: t.p2 });
  assert.equal(r.status, 400, JSON.stringify(r.body).slice(0, 200));
  assert.equal(r.body.error, 'invalid_project_parameter');
  const rows = await logRows(t.workspaceId);
  assert.ok(rows.some((x) => x.state === 'refused' && x.tool === 'harness/brief'),
    'the refusal is written to the work log like every other dispatch refusal');
  assert.ok(!rows.some((x) => x.state === 'read' && Number(x.project_id) === t.p1),
    'no read was served from project 1 under the wrong param');
});

test('projectId (camelCase) is refused loudly too', async () => {
  const t = await tenant();
  const r = await brief(t.auth, { projectId: t.p2 });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_project_parameter');
});

test('a project-ish key smuggled in params is refused', async () => {
  const t = await tenant();
  const r = await brief(t.auth, { project: t.p2, params: { project_id: t.p2 } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_project_parameter');
});

test('project + project_domain together are refused as conflicting scope', async () => {
  const t = await tenant();
  const r = await brief(t.auth, { project: t.p1, project_domain: 'second.example' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_project_parameter');
});

test('the correct project= param still scopes to the named project', async () => {
  const t = await tenant();
  const r = await brief(t.auth, { project: t.p2 });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  const rows = await logRows(t.workspaceId);
  const read = rows.find((x) => x.state === 'read' && x.tool === 'harness/brief');
  assert.ok(read, 'the dispatch read is logged');
  assert.equal(Number(read.project_id), t.p2, 'the call was scoped to project 2, not project 1');
});

test('an unknown project id still 404s', async () => {
  const t = await tenant();
  const r = await brief(t.auth, { project: 999999 });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'unknown_project');
});

test('an unscoped business read refuses project_required (B5 supersedes the first-project default for business tools)', async () => {
  const t = await tenant();
  const r = await brief(t.auth, {});
  assert.equal(r.status, 400, JSON.stringify(r.body).slice(0, 200));
  assert.equal(r.body.error, 'project_required');
});

test('another tenant\'s project id still 404s (isolation unchanged)', async () => {
  const a = await tenant();
  const b = await tenant();
  const r = await brief(a.auth, { project: b.p1 });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'unknown_project');
});
