// Brain Vault Sync — flag-off parity (BRAIN_VAULT_SYNC unset, HARNESS_BRAIN on):
// the brain-vault tool does not exist, and the Wave 6 Brain tools are unaffected.
// Run with its own database:
// TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_bvfo
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
delete process.env.BRAIN_VAULT_SYNC;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-bvfo';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { config } = await import('../src/config.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `bvfo-${seq}@example.com`, password: 'longenough123', workspaceName: `BVFO Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `bvfo-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: brain-vault tool does not exist (404), config flag is off', async () => {
  assert.equal(config.brainVaultSync, false);
  assert.equal(config.harness?.brain, true, 'HARNESS_BRAIN itself is on — only the vault flag gates the new tool');
  const t = await tenant();
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'bvfo', scopes: ['read', 'run', 'write'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: row };
  for (const args of [{ project: t.projectId }, { project: t.projectId, action: 'pull' }, { project: t.projectId, action: 'materialize', run: true }]) {
    const res = await runTool({ auth, toolkit: 'harness', slug: 'brain-vault', args });
    assert.equal(res.status, 404, `brain-vault does not exist while BRAIN_VAULT_SYNC is off (${JSON.stringify(args)})`);
  }
});
