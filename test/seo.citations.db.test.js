// Citations tool DB suite (migration 814 extends directory_tracker): custom targets the closed
// catalog cannot hold, the workflow's status moves with the copy packet and submitted date, the
// AI My Pros seed states from the Dec 15, 2026 dominance run, and workspace/project isolation.
// Run one file at a time with the test DB:
//   TEST_DATABASE_URL=mysql://.../rankhub_test_<name> node --test test/seo.citations.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const store = await import('../src/directories/store.js');

// One wipe for the whole file (not per test): every test builds its own workspace + project,
// so tenants never share rows — and a full-schema DELETE pass is the slowest step on a shared
// test box.
before(async () => { assert.ok(ok, 'test database must be available'); await resetTables(); });
after(async () => { await closePool(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}

test('addCustomTarget: a target outside the catalog is tracked with name, URL and type', async () => {
  const t = await tenant('custom@example.com');
  const row = await store.addCustomTarget(t.workspaceId, t.projectId, { name: 'The Agentic AI Index', url: 'https://theagenticaiindex.com/providers', type: 'index' });
  assert.equal(row.domain, 'theagenticaiindex.com');
  assert.equal(row.display_name, 'The Agentic AI Index');
  assert.equal(row.target_url, 'https://theagenticaiindex.com/providers');
  assert.equal(row.target_type, 'index');
  assert.equal(row.status, 'not_started');
  const again = await store.addCustomTarget(t.workspaceId, t.projectId, { name: 'The Agentic AI Index', url: 'https://theagenticaiindex.com/providers', type: 'index' });
  assert.equal(again.id, row.id); // idempotent — one row per target per project
  await assert.rejects(() => store.addCustomTarget(t.workspaceId, t.projectId, { name: 'Bad', url: 'https://example.com/', type: 'billboard' }), /type/);
  await assert.rejects(() => store.addCustomTarget(t.workspaceId, t.projectId, { name: 'Bad', url: 'not a url' }), /URL/);
});

test('custom target lifecycle: prepared -> submitted (date stamped) -> rejected -> rework, packet kept', async () => {
  const t = await tenant('life@example.com');
  await store.addCustomTarget(t.workspaceId, t.projectId, { name: 'LocalAISource', url: 'https://localaisource.com/signup', type: 'directory' });
  const prepared = await store.updateEntry(t.workspaceId, t.projectId, 'localaisource.com', { status: 'prepared', copyPacket: 'Step 1 Account: ...' });
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.copy_packet, 'Step 1 Account: ...');
  const submitted = await store.updateEntry(t.workspaceId, t.projectId, 'localaisource.com', { status: 'submitted' });
  assert.equal(submitted.status, 'submitted');
  assert.ok(submitted.submitted_at, 'entering Submitted stamps the submitted date');
  const rejected = await store.updateEntry(t.workspaceId, t.projectId, 'localaisource.com', { status: 'rejected', notes: 'declined: needs a business email' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.copy_packet, 'Step 1 Account: ...'); // the packet survives the rejection
  const rework = await store.updateEntry(t.workspaceId, t.projectId, 'localaisource.com', { status: 'prepared' });
  assert.equal(rework.status, 'prepared');
});

test('updateEntry: an explicit submitted date wins over the stamp', async () => {
  const t = await tenant('date@example.com');
  await store.addCustomTarget(t.workspaceId, t.projectId, { name: 'Roofer AI Index', url: 'https://roofingaiindex.com/', type: 'index' });
  const row = await store.updateEntry(t.workspaceId, t.projectId, 'roofingaiindex.com', { status: 'submitted', submittedAt: '2026-12-15' });
  const d = row.submitted_at instanceof Date ? row.submitted_at : new Date(row.submitted_at);
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.equal(ymd, '2026-12-15');
});

test('updateEntry: a domain neither catalogued nor tracked is still refused', async () => {
  const t = await tenant('refuse@example.com');
  await assert.rejects(() => store.updateEntry(t.workspaceId, t.projectId, 'never-added.example', { status: 'prepared' }), /not in the directory catalog/);
});

test('the Dec 15 AI My Pros seed states, read back from the store', async () => {
  const t = await tenant('seedp28@example.com');
  // The 17 generic Directory Tracker targets are the same rows the Citations tool reads —
  // one table, one record per target; nothing is copied into a second tracker.
  assert.equal(await store.ensureSeeded(t.workspaceId, t.projectId), 17);
  await store.addCustomTarget(t.workspaceId, t.projectId, { name: 'The Agentic AI Index', url: 'https://theagenticaiindex.com/providers', type: 'index' });
  await store.updateEntry(t.workspaceId, t.projectId, 'theagenticaiindex.com', { status: 'submitted', submittedAt: '2026-12-15', copyPacket: 'Name: Workspace Owner - Company: AI My Pros', notes: 'Follow-up promised by email within 1-2 business days.' });
  await store.addCustomTarget(t.workspaceId, t.projectId, { name: 'LocalAISource', url: 'https://localaisource.com/signup', type: 'directory' });
  await store.updateEntry(t.workspaceId, t.projectId, 'localaisource.com', { status: 'prepared', copyPacket: 'Step 1 Account: owner@example.com' });
  await store.addCustomTarget(t.workspaceId, t.projectId, { name: 'Contractor ToolStack', url: 'https://contractortoolstack.com/for-vendors/', type: 'review' });
  await store.updateEntry(t.workspaceId, t.projectId, 'contractortoolstack.com', { status: 'submitted', submittedAt: '2026-12-15', notes: 'Free editorial-review request emailed Dec 15, 2026. $149/mo Verified Vendor Profile rejected by the owner — not a pending purchase.' });
  const rows = await store.listTracker(t.workspaceId, t.projectId);
  assert.equal(rows.length, 20); // 17 generic + 3 custom here (Roofer AI Index shares the Agentic row's packet in the real seed)
  const byDomain = new Map(rows.map((r) => [r.domain, r]));
  assert.equal(byDomain.get('theagenticaiindex.com').status, 'submitted');
  assert.equal(byDomain.get('localaisource.com').status, 'prepared');
  assert.equal(byDomain.get('contractortoolstack.com').status, 'submitted');
  assert.equal(byDomain.get('bbb.org').status, 'not_started'); // a generic target, untouched
});

test('isolation: custom targets never leak across workspaces or projects', async () => {
  const a = await tenant('ciso-a@example.com');
  const b = await tenant('ciso-b@example.com');
  await store.addCustomTarget(a.workspaceId, a.projectId, { name: 'The Agentic AI Index', url: 'https://theagenticaiindex.com/providers', type: 'index' });
  assert.equal(await store.getEntry(b.workspaceId, b.projectId, 'theagenticaiindex.com'), null);
  assert.equal((await store.listTracker(b.workspaceId, b.projectId)).length, 0);
  assert.equal((await store.listTracker(a.workspaceId, a.projectId)).length, 1);
});
