// Harness Tab flag-off parity (HARNESS_TAB unset): the tab does not exist — no nav
// entry in the app registry, both shells' tab routes 404 — while every underlying
// harness surface keeps working exactly as before (the flag gates ONLY the tab).
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_taboff
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.HARNESS_TAB;
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_DELEGATE = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_ORG = '1';
process.env.AGENT_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-taboff';
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const TAB = await import('../src/harness/tab.js');
const { appById } = await import('../src/ui/app-registry.js');

let app;
let seq = 0;
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `taboff-${seq}@example.com`, password: 'longenough123', workspaceName: `TabOff Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `taboff-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}

before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: no registry entry, both tab routes 404, underlying surfaces untouched', async () => {
  assert.equal(TAB.tabEnabled(), false);
  assert.equal(appById('harness'), null, 'the app registry carries no Harness destination while the flag is off');
  const t = await tenant();
  const b = createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` });
  assert.equal((await b.get(`/harness?project=${t.projectId}`)).statusCode, 404, 'Classic tab 404s while off');
  assert.equal((await b.get(`/ros/harness?project=${t.projectId}`)).statusCode, 404, 'ROS tab 404s while off');
  assert.equal((await b.post(`/harness/decide?project=${t.projectId}`, { approval_id: 1, decision: 'reject' })).statusCode, 404, 'tab actions 404 while off');
  for (const root of ['/harness','/ros/harness']) {
    assert.equal((await b.post(root + '/plan?project=' + t.projectId, {})).statusCode, 404);
  }
  // The surfaces the tab would aggregate keep working exactly as today.
  assert.equal((await b.get(`/harness/work-log?project=${t.projectId}`)).statusCode, 200, 'Classic work log still serves');
  assert.equal((await b.get(`/harness/approvals?project=${t.projectId}`)).statusCode, 200, 'Classic approvals still serve');
});
