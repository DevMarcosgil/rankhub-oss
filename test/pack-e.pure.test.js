import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineQueue, applyOfflineOutboxBatch, auditNonFastifySurfaces } from '../src/stack/offline-sync-engine.js';
import { mountPackE } from '../src/stack/mount-pack-e.js';

test('Step 5 Acceptance Gate: airplane-mode create job + add photo + edit status lands exactly once on reconnect', () => {
  const q = createOfflineQueue();
  q.enqueue({ clientUuid: 'u-job-1', entityType: 'job', operation: 'create', payload: { title: 'Roof Repair' } });
  q.enqueue({ clientUuid: 'u-photo-1', entityType: 'photo', operation: 'create', payload: { jobUuid: 'u-job-1' } });
  q.enqueue({ clientUuid: 'u-status-1', entityType: 'job_status', operation: 'update', payload: { status: 'In Progress' }, baseVersion: 1 });
  assert.equal(q.unsyncedCount(), 3);

  const serverReceipts = new Map();
  const firstSync = applyOfflineOutboxBatch({ workspaceId: 1, existingByUuid: serverReceipts, batch: q.pending() });
  assert.equal(firstSync.applied.length, 3);
  assert.equal(firstSync.duplicates_skipped.length, 0);

  // Simulate flaky reconnect retry with same batch -> zero duplicates applied
  const retrySync = applyOfflineOutboxBatch({ workspaceId: 1, existingByUuid: serverReceipts, batch: q.pending() });
  assert.equal(retrySync.applied.length, 0);
  assert.equal(retrySync.duplicates_skipped.length, 3);
});

test('Step 5 conflict detection and Step 6 Fastify hygiene audit', () => {
  const conflictRes = applyOfflineOutboxBatch({
    workspaceId: 1,
    batch: [{ client_uuid: 'u-2', entity_type: 'job', entity_key: 'job-9', operation: 'update', base_version: 1 }],
    currentVersions: new Map([['job-9', 3]]),
  });
  assert.equal(conflictRes.conflicts.length, 1);
  const audit = auditNonFastifySurfaces([{ path: 'src/app.js', content: 'fastify()' }]);
  assert.equal(audit.fastify_only_clean, true);
});

test('Pack E routes enforce 401 unauthenticated and 403 money.view on payments HTMX partial', async () => {
  const routes = new Map();
  mountPackE({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, { getScope: (r) => r._scope });
  const run = async (k, req) => {
    let statusCode = 200;
    const reply = { code(c) { statusCode = c; return this; }, send(p) { return p; } };
    await routes.get(k)(req, reply);
    return statusCode;
  };
  assert.equal(await run('GET /partials/classic/board-filter', { _scope: null }), 401);
  assert.equal(await run('GET /partials/classic/payments-filter', { _scope: { workspaceId: 1, canMoney: false } }), 403);
  assert.equal(await run('GET /partials/classic/payments-filter', { _scope: { workspaceId: 1, canMoney: true } }), 200);
});
