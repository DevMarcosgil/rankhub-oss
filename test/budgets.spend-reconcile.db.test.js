import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { listStaleSpend, releaseStaleSpend } = await import('../src/budgets.js');

let ws;

async function seed(id, provider, state) {
  await q(
    'INSERT INTO spend_reservations (id, workspace_id, provider, endpoint, idempotency_key, dedupe_key, estimated_usd, state, created_at, review_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL 1 DAY))',
    [id, ws.workspaceId, provider, 'seo/keyword-overview', `idem-${id}`, `dedupe-${id}`, 0.03, state],
  );
}

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  ws = await createWorkspaceWithOwner({ email: 'spend-reconcile@test.local', password: 'longenough123', name: 'Spend Reconcile WS' });
  await seed('res-dfs-reserved', 'dataforseo', 'reserved');
  await seed('res-dfs-uncertain', 'dataforseo', 'uncertain');
  await seed('res-dfs-settled', 'dataforseo', 'settled');
  await seed('res-other-reserved', 'openai', 'reserved');
});

after(async () => { await closePool(); });

test('listStaleSpend returns only open holds, provider-filtered', async () => {
  const all = await listStaleSpend({ workspaceId: ws.workspaceId });
  assert.equal(all.length, 3);
  const dfs = await listStaleSpend({ workspaceId: ws.workspaceId, provider: 'dataforseo' });
  assert.equal(dfs.length, 2);
  assert.deepEqual(dfs.map((r) => r.id).sort(), ['res-dfs-reserved', 'res-dfs-uncertain']);
});

test('releaseStaleSpend releases only the matching open holds', async () => {
  const out = await releaseStaleSpend({
    workspaceId: ws.workspaceId,
    provider: 'dataforseo',
    reason: 'DataForSEO HTTP 402 2026-12-14, no charge; released after top-up',
  });
  assert.equal(out.found, 2);
  assert.equal(out.released, 2);
  const states = await q('SELECT id, state FROM spend_reservations ORDER BY id');
  const byId = Object.fromEntries(states.map((r) => [r.id, r.state]));
  assert.equal(byId['res-dfs-reserved'], 'released');
  assert.equal(byId['res-dfs-uncertain'], 'released');
  assert.equal(byId['res-dfs-settled'], 'settled');
  assert.equal(byId['res-other-reserved'], 'reserved');
});

test('releaseStaleSpend is idempotent — a second run finds nothing', async () => {
  const out = await releaseStaleSpend({
    workspaceId: ws.workspaceId,
    provider: 'dataforseo',
    reason: 'DataForSEO HTTP 402 2026-12-14, no charge; released after top-up',
  });
  assert.equal(out.found, 0);
  assert.equal(out.released, 0);
});
