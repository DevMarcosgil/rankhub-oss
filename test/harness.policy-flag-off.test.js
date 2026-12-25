// Harness Wave 3 with HARNESS_POLICY off (the default), Waves 1+2 on: the policy gateway must be
// inert — no policy/approvals tools in the catalog, dispatch behavior byte-identical to the
// Wave 2 state (no harness_policy metadata, the Wave 2 approver note on log entries), and a
// Tier 3-shaped call (a policy update) simply does not exist as a tool.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w3policyoff
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
// HARNESS_POLICY deliberately unset.
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool, toolList, toolDefinition } = await import('../src/api/tools.js');
const { config } = await import('../src/config.js');
await import('../src/tools/index.js');
const W = await import('../src/harness/worklog.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('the policy flag is off by default', () => {
  assert.equal(config.harness?.policy, false);
});

test('no policy or approvals tool exists while HARNESS_POLICY is off', () => {
  assert.ok(!toolList().some((x) => x.key === 'harness/policy'), 'no harness/policy tool');
  assert.ok(!toolList().some((x) => x.key === 'harness/approvals'), 'no harness/approvals tool');
  assert.equal(toolDefinition('harness', 'policy'), null);
  assert.equal(toolDefinition('harness', 'approvals'), null);
});

test('dispatch is unchanged: writes execute, no harness_policy metadata, Wave 2 approver note', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'w3off@example.com', password: 'longenough123', workspaceName: 'Policy Off Co', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Off Brand', 'w3off.example']);
  const projectId = Number(p.insertId);
  const k = await createKey({ workspaceId, userId, name: 'off', scopes: ['read', 'run', 'write'] });
  const keyRow = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const auth = { user, workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: keyRow };
  const res = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: projectId, run: true, body_md: 'Flag-off parity note.' } });
  assert.equal(res.status, 200, 'the write executes exactly as in Wave 2');
  assert.equal(res.body.harness_policy, undefined, 'no policy metadata is attached');
  const rows = await W.listEntries(workspaceId, { projectId });
  const entry = rows.find((e) => e.tool === 'harness/memory-update');
  assert.ok(entry, 'the Wave 2 work-log write still happens');
  assert.match(entry.approver?.note || '', /Wave 3 policy gateway not live/, 'the approver record is the pre-Wave-3 placeholder');
  const gone = await runTool({ auth, toolkit: 'harness', slug: 'policy', args: { project: projectId, run: true, action: 'update', params: { sends: 'owner_queue' } } });
  assert.equal(gone.status, 404);
  assert.equal(gone.body.error, 'unknown_tool');
});
