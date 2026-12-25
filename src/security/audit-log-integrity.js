// src/security/audit-log-integrity.js
// Tamper-evident SHA-256 hash-chained security audit log for high-impact tenant events
// (impersonation, role escalation, purge, vault rotation, kill-switch toggles).
// Node 22 ESM, zero external deps.

import crypto from 'node:crypto';

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

function canonicalizeEvent(evt = {}) {
  return JSON.stringify([
    Number(evt.workspaceId || 0),
    Number(evt.actorUserId || 0),
    String(evt.action || ''),
    String(evt.targetType || ''),
    String(evt.targetId || ''),
    String(evt.occurredAt || ''),
    String(evt.summary || ''),
  ]);
}

export function computeAuditChainHash(prevHash, event) {
  const prev = typeof prevHash === 'string' && /^[a-f0-9]{64}$/i.test(prevHash)
    ? prevHash.toLowerCase()
    : GENESIS_AUDIT_HASH;
  return crypto
    .createHash('sha256')
    .update(prev + '|' + canonicalizeEvent(event), 'utf8')
    .digest('hex');
}

export function appendChainedAuditEntry(prevHash, event) {
  const occurredAt = event.occurredAt || new Date().toISOString();
  const normalized = {
    workspaceId: Number(event.workspaceId || 0),
    actorUserId: Number(event.actorUserId || 0),
    action: String(event.action || '').slice(0, 80),
    targetType: String(event.targetType || '').slice(0, 64),
    targetId: String(event.targetId || '').slice(0, 128),
    occurredAt,
    summary: String(event.summary || '').slice(0, 400),
  };
  const previousHash = typeof prevHash === 'string' && /^[a-f0-9]{64}$/i.test(prevHash)
    ? prevHash.toLowerCase()
    : GENESIS_AUDIT_HASH;
  const entryHash = computeAuditChainHash(previousHash, normalized);
  return {
    ...normalized,
    prevHash: previousHash,
    entryHash,
  };
}

export function verifyAuditChain(entries = []) {
  if (!Array.isArray(entries)) {
    return { ok: false, brokenAt: 0, reason: 'Audit chain must be an array' };
  }
  let expectedPrev = GENESIS_AUDIT_HASH;
  for (let i = 0; i < entries.length; i++) {
    const row = entries[i];
    if (!row || typeof row !== 'object') {
      return { ok: false, brokenAt: i, reason: 'Malformed audit entry' };
    }
    if (String(row.prevHash || '').toLowerCase() !== expectedPrev) {
      return { ok: false, brokenAt: i, reason: `prevHash mismatch at index ${i}` };
    }
    const recomputed = computeAuditChainHash(expectedPrev, row);
    if (String(row.entryHash || '').toLowerCase() !== recomputed) {
      return { ok: false, brokenAt: i, reason: `entryHash tamper detected at index ${i}` };
    }
    expectedPrev = recomputed;
  }
  return { ok: true, count: entries.length, headHash: expectedPrev };
}
