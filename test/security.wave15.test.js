import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateOfflineSyncBatch,
  evaluateOptimisticConflict,
} from '../src/security/offline-sync-guard.js';

test('Wave 15: validates offline sync batch UUIDs, entity allowlist, tenant isolation, and clock skew', () => {
  const now = Date.now();
  const validUuid = '550e8400-e29b-41d4-a716-446655440000';

  assert.equal(validateOfflineSyncBatch({
    workspaceId: 22, userId: 7, nowMs: now,
    items: [{ client_uuid: validUuid, entity_type: 'user_roles', operation: 'update', base_version: 1, payload: {} }],
  }).status, 403);

  assert.equal(validateOfflineSyncBatch({
    workspaceId: 22, userId: 7, nowMs: now,
    items: [{ client_uuid: validUuid, entity_type: 'field_job', operation: 'update', base_version: 1, payload: { workspace_id: 99 } }],
  }).status, 403);

  assert.equal(validateOfflineSyncBatch({
    workspaceId: 22, userId: 7, nowMs: now,
    items: [{ client_uuid: validUuid, entity_type: 'field_job', operation: 'create', base_version: 0, client_timestamp_ms: now + 3_600_000, payload: {} }],
  }).status, 400);

  const ok = validateOfflineSyncBatch({
    workspaceId: 22, userId: 7, nowMs: now,
    items: [{ client_uuid: validUuid, entity_type: 'field_job', operation: 'create', base_version: 0, client_timestamp_ms: now - 5000, payload: { title: 'Roof patch' } }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.items[0].workspace_id, 22);
});

test('Wave 15: enforces optimistic concurrency and tombstone-wins conflict rules', () => {
  assert.equal(evaluateOptimisticConflict({ serverVersion: 3, clientBaseVersion: 3 }).action, 'apply');
  assert.equal(evaluateOptimisticConflict({ serverVersion: 3, clientBaseVersion: 2 }).action, 'conflict_stale');
  assert.equal(evaluateOptimisticConflict({ serverVersion: 3, clientBaseVersion: 4 }).action, 'reject');
  assert.equal(evaluateOptimisticConflict({ serverVersion: 3, clientBaseVersion: 3, serverDeleted: true }).action, 'conflict_deleted');
});
