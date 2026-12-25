// Harness Wave 5 flag-off parity: with HARNESS_SOPS / HARNESS_DELEGATE unset, the
// Wave 5 tools do not exist, the config reads off, and the Wave 1 brief keeps its
// Wave 1 SOP-index placeholder byte-for-byte — flag-off is today's behavior.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_w5_flagoff
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.HARNESS_SOPS;
delete process.env.HARNESS_DELEGATE;

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { runTool, toolList } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { assembleBrief } = await import('../src/harness/brief.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('config reads both Wave 5 flags off by default', async () => {
  assert.equal(config.harness.sops, false);
  assert.equal(config.harness.delegate, false);
});

test('no Wave 5 tools are in the catalog while the flags are off', async () => {
  const slugs = toolList('harness').map((t) => t.slug);
  for (const slug of ['sop-list', 'sop-get', 'sop-propose', 'delegate', 'delegate-progress', 'delegate-evaluate']) {
    assert.ok(!slugs.includes(slug), `${slug} absent`);
  }
});

test('a Wave 5 tool call is an unknown-tool 404 while the flags are off', async () => {
  const res = await runTool({ auth: { user: { id: 1 }, workspace: { id: 1 }, kind: 'session' }, toolkit: 'harness', slug: 'sop-list', args: { project: 1 } });
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'unknown_tool');
});

test('the brief SOP index is the Wave 1 placeholder, unchanged', async () => {
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'flagoff@example.com', password: 'longenough123', workspaceName: 'Flagoff Co', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Flagoff Project', 'flagoff.example']);
  const brief = await assembleBrief({ workspaceId, projectId: Number(p.insertId) });
  assert.deepEqual(brief.sop_index, { available: false, reason: 'The SOP library lands in Harness Wave 5.', items: [] });
});
