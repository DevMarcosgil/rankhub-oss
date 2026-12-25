// Harness Wave 2 with HARNESS_WORKLOG off (the default): the dispatch writes nothing, no W2 tool
// exists in the catalog, and the brief keeps Wave 1's honest empty states.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w2off
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool, toolList } = await import('../src/api/tools.js');
const { config } = await import('../src/config.js');
await import('../src/tools/index.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: no W2 tools in the catalog and dispatch writes no work-log rows', async () => {
  assert.equal(config.harness?.worklog, false);
  assert.ok(!toolList().some((x) => ['harness/worklog', 'harness/memory-update', 'harness/activity-verify'].includes(x.key)), 'no W2 tools while off');
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'w2off@example.com', password: 'longenough123', workspaceName: 'Off Co', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Off Brand', 'w2off.example']);
  const k = await createKey({ workspaceId, userId, name: 'off', scopes: ['read'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const auth = { user, workspace, kind: 'api-key', scopes: ['read'], apiKeyId: k.id, apiKey: row };
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: Number(p.insertId) } });
  assert.equal(res.status, 200);
  assert.ok(!('harness_meter' in res.body), 'no meter while off');
  const hasTable = await one("SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'harness_work_log'");
  if (Number(hasTable.c) > 0) {
    const count = await one('SELECT COUNT(*) AS c FROM harness_work_log WHERE workspace_id = ?', [workspaceId]);
    assert.equal(Number(count.c), 0, 'dispatch wrote nothing while the flag is off');
  }
  const w2 = await runTool({ auth, toolkit: 'harness', slug: 'worklog', args: { project: Number(p.insertId) } });
  assert.equal(w2.status, 404, 'the W2 tool itself does not exist while off');
});
