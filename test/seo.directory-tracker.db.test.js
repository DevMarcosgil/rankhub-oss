// Directory Tracker DB suite (migration 528): seeding, tracking, status moves with their proof
// rules, and workspace/project isolation. Run one file at a time with the test DB:
//   TEST_DATABASE_URL=mysql://.../rankhub_test_<name> node --test test/seo.directory-tracker.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const store = await import('../src/directories/store.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}

test('ensureSeeded: 17 verified targets at not_started, once only', async () => {
  const t = await tenant('seed@example.com');
  assert.equal(await store.ensureSeeded(t.workspaceId, t.projectId), 17);
  assert.equal(await store.ensureSeeded(t.workspaceId, t.projectId), 0); // never refills
  const rows = await store.listTracker(t.workspaceId, t.projectId);
  assert.equal(rows.length, 17);
  assert.ok(rows.every((r) => r.status === 'not_started'));
  assert.ok(rows.some((r) => r.domain === 'therooferlist.com'));
  assert.ok(rows.some((r) => r.domain === 'yellowpages.com'));
});

test('trackDomain: adds a catalog directory, refuses unknown domains', async () => {
  const t = await tenant('track@example.com');
  const row = await store.trackDomain(t.workspaceId, t.projectId, 'houzz.com');
  assert.equal(row.status, 'not_started');
  const again = await store.trackDomain(t.workspaceId, t.projectId, 'houzz.com');
  assert.equal(again.id, row.id); // idempotent
  await assert.rejects(() => store.trackDomain(t.workspaceId, t.projectId, 'not-a-directory.example'), /not in the directory catalog/);
});

test('updateEntry: transitions enforced, blocked needs a reason, live needs its URL', async () => {
  const t = await tenant('flow@example.com');
  await store.ensureSeeded(t.workspaceId, t.projectId);
  const filled = await store.updateEntry(t.workspaceId, t.projectId, 'therooferlist.com', { status: 'filled', notes: 'form done' });
  assert.equal(filled.status, 'filled');
  assert.ok(filled.status_at);
  await assert.rejects(() => store.updateEntry(t.workspaceId, t.projectId, 'therooferlist.com', { status: 'live' }), /listing URL/);
  const live = await store.updateEntry(t.workspaceId, t.projectId, 'therooferlist.com', { status: 'live', listingUrl: 'https://therooferlist.com/Acme Roofing' });
  assert.equal(live.status, 'live');
  await assert.rejects(() => store.updateEntry(t.workspaceId, t.projectId, 'therooferlist.com', { status: 'submitted' }), /Cannot move/);
  await assert.rejects(() => store.updateEntry(t.workspaceId, t.projectId, 'therooferlist.com', { status: 'blocked' }), /reason/);
  const blocked = await store.updateEntry(t.workspaceId, t.projectId, 'therooferlist.com', { status: 'blocked', blockedReason: 'listing pulled by the directory' });
  assert.equal(blocked.status, 'blocked');
  const back = await store.updateEntry(t.workspaceId, t.projectId, 'therooferlist.com', { status: 'filled' });
  assert.equal(back.status, 'filled'); // blocked exits anywhere
  await assert.rejects(() => store.updateEntry(t.workspaceId, t.projectId, 'therooferlist.com', { listingUrl: 'https://example.com/x' }), /not on therooferlist\.com/);
});

test('isolation: another workspace/project sees none of these rows', async () => {
  const a = await tenant('iso-a@example.com');
  const b = await tenant('iso-b@example.com');
  await store.ensureSeeded(a.workspaceId, a.projectId);
  await store.updateEntry(a.workspaceId, a.projectId, 'bbb.org', { status: 'submitted' });
  assert.equal((await store.listTracker(b.workspaceId, b.projectId)).length, 0);
  assert.equal(await store.getEntry(b.workspaceId, b.projectId, 'bbb.org'), null);
  assert.equal((await store.getEntry(a.workspaceId, a.projectId, 'bbb.org')).status, 'submitted');
});
