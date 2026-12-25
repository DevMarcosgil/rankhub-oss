// Phase 6.2 — the /api/v1 project surface under key confinement, in the
// non-strict key mode those routes actually serve. (Under HARNESS_RUNTIME
// the app.js preHandler answers unknown_route for /api/v1/projects to ANY
// api key — the agent route table does not include it, exactly as the
// Dec 24 capability audit found — so the list/read-by-id proofs belong
// here, with HARNESS_KEYS on and the runtime off.)
//   - a confined key lists only its projects and gets the route's ordinary
//     not_found for a confined-out project id (indistinguishable from a
//     foreign project);
//   - an unconfined key lists and reads everything, as today;
//   - the dispatcher itself (runTool, the harness.keys.test.js pattern)
//     refuses the confined key's cross-project brief with unknown_project.
// Run with its own database: TEST_DATABASE_URL=... node --test test/harness.phase62-v1.db.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SIGNING_KEY = 'phase62-v1-lab-only';

const { dbAvailable, resetTables } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');

test('phase62 v1: the project list + read-by-id confine with the key', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'p62v1@example.com', password: 'longenough123', workspaceName: 'Phase62 v1', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const sandbox = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sandbox','sb62v1.example')", [workspaceId])).insertId);
  const prod = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Production','prod62v1.example')", [workspaceId])).insertId);
  const all = (await q('SELECT id FROM projects WHERE workspace_id = ? ORDER BY id', [workspaceId])).map((r) => Number(r.id));

  const confined = await K.createKey({
    workspaceId, userId, name: 'p62v1-dev', maxSpendUsdMonth: 5,
    scopes: K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps', 'crm'], projects: [sandbox] }),
  });
  const open = await K.createKey({
    workspaceId, userId, name: 'p62v1-open', maxSpendUsdMonth: 50,
    scopes: K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps', 'crm'] }),
  });
  const HC = { authorization: 'Bearer ' + confined.raw };
  const HO = { authorization: 'Bearer ' + open.raw };

  const list = await app.inject({ method: 'GET', url: '/api/v1/projects', headers: HC });
  assert.equal(list.statusCode, 200, list.body.slice(0, 300));
  assert.deepEqual(list.json().projects.map((p) => p.id), [sandbox], 'a confined key lists only its projects');
  assert.equal(list.json().count, 1);

  const prodRead = await app.inject({ method: 'GET', url: `/api/v1/projects/${prod}`, headers: HC });
  assert.equal(prodRead.statusCode, 404, prodRead.body.slice(0, 200));
  assert.equal(prodRead.json().error, 'not_found', 'a confined-out project reads as not_found — the same answer as a foreign project');
  const sandboxRead = await app.inject({ method: 'GET', url: `/api/v1/projects/${sandbox}`, headers: HC });
  assert.equal(sandboxRead.statusCode, 200, sandboxRead.body.slice(0, 200));
  assert.equal(sandboxRead.json().project.id, sandbox);

  const openList = await app.inject({ method: 'GET', url: '/api/v1/projects', headers: HO });
  assert.equal(openList.statusCode, 200);
  assert.deepEqual(openList.json().projects.map((p) => p.id), all, 'the unconfined key lists every project, as today');
  const openRead = await app.inject({ method: 'GET', url: `/api/v1/projects/${prod}`, headers: HO });
  assert.equal(openRead.statusCode, 200);

  // The dispatcher itself, called the way the Wave 4 suite calls it.
  const wsRow = await q('SELECT * FROM workspaces WHERE id = ?', [workspaceId]);
  const mkAuth = async (created) => {
    const hit = await K.lookupKey('Bearer ' + created.raw);
    return { kind: 'api-key', user: hit.user, workspace: wsRow[0], apiKeyId: hit.key.id, apiKey: hit.key, scopes: [] };
  };
  const denied = await runTool({ auth: await mkAuth(confined), toolkit: 'harness', slug: 'brief', args: { project: prod } });
  assert.equal(denied.status, 404);
  assert.equal(denied.body.error, 'unknown_project', 'runTool refuses the confined key cross-project');
  const allowed = await runTool({ auth: await mkAuth(confined), toolkit: 'harness', slug: 'brief', args: { project: sandbox } });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body).slice(0, 200));
  const openBrief = await runTool({ auth: await mkAuth(open), toolkit: 'harness', slug: 'brief', args: { project: prod } });
  assert.equal(openBrief.status, 200, 'the unconfined key brief is untouched');
});
