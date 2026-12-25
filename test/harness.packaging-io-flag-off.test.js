// Harness Wave 8d flag-off parity (HARNESS_CUSTOM_TOOLS unset): packaging
// rides the custom-tools flag, so with it off the packaging store refuses
// every operation and no package surface exists — the Wave 8a flag-off state,
// unchanged. The other harness flags stay ON so only the 8d surface is absent.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w8doff node --test test/harness.packaging-io-flag-off.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SEATS = '1';
delete process.env.HARNESS_CUSTOM_TOOLS;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w8d-off';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { runTool, toolList } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const PKG = await import('../src/harness/packaging-io.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w8doff-${seq}@example.com`, password: 'longenough123', workspaceName: `W8D Off ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme', `w8doff-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: export, preview and import all refuse with custom_tools_disabled', async () => {
  const t = await tenant();
  await assert.rejects(() => PKG.buildExport(t.workspaceId, {}), (e) => e.code === 'custom_tools_disabled');
  await assert.rejects(() => PKG.previewExport(t.workspaceId, {}), (e) => e.code === 'custom_tools_disabled');
  await assert.rejects(
    () => PKG.importPackage(t.workspaceId, { format: 'rankhub-harness-package', format_version: 1, tools: [], seats: [] }, { user_id: t.userId, kind: 'session' }),
    (e) => e.code === 'custom_tools_disabled');
});

test('flag off: the custom-tools management tool (and with it the package actions) is not in the catalog', async () => {
  const keys = toolList().map((t) => `${t.toolkit}/${t.slug}`);
  assert.ok(!keys.includes('harness/custom-tools'));
  const t = await tenant();
  const res = await runTool({ auth: { user: t.user, workspace: t.workspace, kind: 'session' }, toolkit: 'harness', slug: 'custom-tools', args: { project: t.projectId, run: true, action: 'package-export', params: {} } });
  assert.equal(res.status, 404);
});
