import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateJobEnqueue,
  buildTenantSafeDedupeKey,
  createTenantQueueQuota,
  computeSafeRetryBackoff,
} from '../src/security/job-queue-guard.js';

test('Wave 13: validates job type allowlist, workspaceId scope, prototype keys, and payload size', () => {
  assert.equal(validateJobEnqueue({ type: 'evil_shell', payload: {}, workspaceId: 10 }).ok, false);
  assert.equal(validateJobEnqueue({ type: 'ai_run', payload: {}, workspaceId: 0 }).ok, false);
  assert.equal(validateJobEnqueue({ type: 'ai_run', payload: { workspaceId: 99 }, workspaceId: 10 }).ok, false);
  assert.equal(validateJobEnqueue({ type: 'ai_run', payload: JSON.parse('{"__proto__":{"admin":true}}'), workspaceId: 10 }).ok, false);
  assert.equal(validateJobEnqueue({ type: 'ai_run', payload: { blob: 'x'.repeat(70000) }, workspaceId: 10 }).ok, false);

  const good = validateJobEnqueue({ type: 'ai_run', payload: { projectId: 22 }, workspaceId: 10 });
  assert.equal(good.ok, true);
});

test('Wave 13: isolates dedupe keys across tenants and enforces noisy-neighbor queue quotas + dead-letter backoff', () => {
  const k1 = buildTenantSafeDedupeKey({ type: 'report_email', workspaceId: 10, key: 'daily' });
  const k2 = buildTenantSafeDedupeKey({ type: 'report_email', workspaceId: 11, key: 'daily' });
  assert.notEqual(k1, k2);

  const quota = createTenantQueueQuota({ maxQueuedPerWorkspace: 100, maxPerTypePerWorkspace: 20 });
  assert.equal(quota.check({ workspaceId: 10, type: 'ai_run', currentWorkspaceQueued: 100, currentTypeQueued: 5 }).allowed, false);
  assert.equal(quota.check({ workspaceId: 10, type: 'ai_run', currentWorkspaceQueued: 25, currentTypeQueued: 20 }).allowed, false);
  assert.equal(quota.check({ workspaceId: 10, type: 'ai_run', currentWorkspaceQueued: 10, currentTypeQueued: 2 }).allowed, true);

  const retry1 = computeSafeRetryBackoff({ attempt: 1, maxAttempts: 5, baseDelayMs: 5000, randomFn: () => 0.5 });
  assert.equal(retry1.retry, true);
  assert.equal(retry1.deadLetter, false);
  assert.equal(retry1.delayMs, 5500);

  const dead = computeSafeRetryBackoff({ attempt: 5, maxAttempts: 5 });
  assert.equal(dead.retry, false);
  assert.equal(dead.deadLetter, true);
});
