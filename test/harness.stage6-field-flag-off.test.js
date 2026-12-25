// Stage 6 flag-off: with HARNESS_FIELD_CAPTURE unset the field-capture tool
// does not exist at dispatch and the module refuses — byte-identical to the
// pre-Stage-6 surface.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_stage6fo
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
delete process.env.HARNESS_FIELD_CAPTURE;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage6fo';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const FC = await import('../src/harness/field-capture.js');
const K = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { parseScopes } = await import('../src/security.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: no field-capture tool at dispatch, and the module refuses syncs', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 's6fo@example.com', password: 'longenough123', workspaceName: 'S6FO Co', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme', 's6fo.example']);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const k = await K.createKey({ workspaceId, userId, name: 's6fo', scopes: ['read', 'run', 'write', 'toolkit:harness'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user, workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row };
  const res = await runTool({ auth, toolkit: 'harness', slug: 'field-capture', args: { project: Number(p.insertId), action: 'list' } });
  assert.equal(res.status, 404);
  await assert.rejects(
    () => FC.syncCaptures(workspaceId, Number(p.insertId), { items: [{ client_uuid: '123e4567-e89b-12d3-a456-426614174000', kind: 'note', job_id: 1, text: 'x' }] }),
    /HARNESS_FIELD_CAPTURE/);
});
