// Harness Wave 6 — flag-off parity (HARNESS_BRAIN unset): the Brain tools do not exist,
// the brief Brain section keeps Wave 1's honest not_connected state, and the Wave 5
// substrate behaviour is unchanged. Run with its own database:
// TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w6fo
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
delete process.env.HARNESS_BRAIN;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w6fo';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { config } = await import('../src/config.js');
const { assembleBrief } = await import('../src/harness/brief.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w6fo-${seq}@example.com`, password: 'longenough123', workspaceName: `W6FO Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w6fo-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: no Brain tools, brief Brain section stays not_connected', async () => {
  assert.equal(config.harness?.brain, false);
  const t = await tenant();
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w6fo', scopes: ['read', 'run', 'write'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: row };
  for (const slug of ['brain-search', 'brain-get', 'brain-ingest', 'brain-connect', 'brain-learn']) {
    const res = await runTool({ auth, toolkit: 'harness', slug, args: { project: t.projectId } });
    assert.equal(res.status, 404, `${slug} does not exist while HARNESS_BRAIN is off`);
  }
  const brief = await assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: {} });
  assert.equal(brief.brain.status, 'not_connected');
});
