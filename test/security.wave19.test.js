import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GENESIS_AUDIT_HASH,
  appendChainedAuditEntry,
  verifyAuditChain,
} from '../src/security/audit-log-integrity.js';

test('Wave 19: builds and verifies tamper-evident SHA-256 audit chain and detects mid-chain modification', () => {
  const e1 = appendChainedAuditEntry(GENESIS_AUDIT_HASH, {
    workspaceId: 22, actorUserId: 1, action: 'vault.rotate_key', targetType: 'workspace', targetId: '22', occurredAt: '2026-12-11T10:00:00Z',
  });
  const e2 = appendChainedAuditEntry(e1.entryHash, {
    workspaceId: 22, actorUserId: 1, action: 'session.revoke_all', targetType: 'user', targetId: '9', occurredAt: '2026-12-11T10:05:00Z',
  });
  const e3 = appendChainedAuditEntry(e2.entryHash, {
    workspaceId: 22, actorUserId: 1, action: 'killswitch.enable', targetType: 'subsystem', targetId: 'sms', occurredAt: '2026-12-11T10:06:00Z',
  });

  const valid = verifyAuditChain([e1, e2, e3]);
  assert.equal(valid.ok, true);
  assert.equal(valid.count, 3);

  const tampered = [e1, { ...e2, action: 'noop' }, e3];
  const bad = verifyAuditChain(tampered);
  assert.equal(bad.ok, false);
  assert.equal(bad.brokenAt, 1);
});
