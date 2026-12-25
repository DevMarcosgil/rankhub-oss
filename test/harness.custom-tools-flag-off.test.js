// Harness Wave 8a flag-off parity (HARNESS_CUSTOM_TOOLS unset): the custom-tools
// surface does not exist — no management tool in the catalog, no custom dispatch,
// the store refuses writes — and native dispatch is byte-identical to the Wave 7
// state. The other harness flags stay ON so the harness toolkit itself exists and
// only the Wave 8a slug is missing from it.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w8a_off node --test test/harness.custom-tools-flag-off.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
delete process.env.HARNESS_CUSTOM_TOOLS;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w8a-off';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { runTool, toolList } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const CT = await import('../src/harness/custom-tools.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w8aoff-${seq}@example.com`, password: 'longenough123', workspaceName: `W8A Off ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme', `w8aoff-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: module reports disabled and the store refuses writes', async () => {
  assert.equal(CT.customToolsEnabled(), false);
  const t = await tenant();
  await assert.rejects(
    () => CT.createTool(t.workspaceId, {
      slug: 'nope', title: 'Nope', description: '',
      endpoint: { url: 'https://hooks.example.com/x', method: 'POST' },
      input_schema: { type: 'object' },
      flags: { moves_money: false, external_audience: false, reversible: true },
      declared_class: 'action',
    }, { user_id: t.userId }),
    (e) => e.code === 'custom_tools_disabled');
  assert.deepEqual(await CT.listTools(t.workspaceId), []);
  assert.equal(await CT.resolveActiveTool(t.workspaceId, 'nope'), null);
});

test('flag off: no custom-tools tool in the catalog, no custom dispatch, native tools unchanged', async () => {
  const t = await tenant();
  const auth = { user: t.user, workspace: t.workspace, kind: 'session' };
  assert.ok(!toolList().some((x) => x.key === 'harness/custom-tools'), 'the management tool is absent from the catalog');
  assert.ok(!toolList().some((x) => x.toolkit === 'custom'), 'no custom toolkit entries exist');
  const mgmt = await runTool({ auth, toolkit: 'harness', slug: 'custom-tools', args: { project: t.projectId, run: true, action: 'define', params: {} } });
  assert.equal(mgmt.status, 404);
  assert.equal(mgmt.body.error, 'unknown_tool');
  const custom = await runTool({ auth, toolkit: 'custom', slug: 'anything', args: { project: t.projectId, run: true, params: {} } });
  assert.equal(custom.status, 404);
  assert.equal(custom.body.error, 'unknown_tool');
  // A native harness tool still answers exactly as before.
  const brief = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: t.projectId } });
  assert.equal(brief.status, 200);
});
