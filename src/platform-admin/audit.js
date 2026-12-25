// Platform audit log: append-only, hash-chained, platform-owned (migration 898).
// No UPDATE/DELETE path exists in this module, and DB triggers refuse them outright.
// Fail-closed: callers await appendPlatformAudit BEFORE the action it records; a failed
// insert throws and the action never runs. Detail payloads carry hashes and ids, never
// tenant business values and never secrets.
import crypto from 'node:crypto';
import { q, one } from '../db.js';

export const GENESIS_HASH = '0'.repeat(64);

// Deterministic JSON: sorted keys at every level, so the chain hash is stable
// regardless of the key order a caller built the object with.
export function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function rowHash({ prevHash, sessionId, adminUserId, targetWorkspaceId, action, detail, createdAt }) {
  const stamp = createdAt instanceof Date ? createdAt.toISOString() : String(createdAt);
  return crypto.createHash('sha256')
    .update([prevHash, sessionId ?? '', adminUserId, targetWorkspaceId ?? '', action, canonical(detail ?? null), stamp].join('‖'))
    .digest('hex');
}

// Serialize chain appends inside this process so two concurrent actions cannot both
// extend the same prev_hash. (Single-app deployment; the verify endpoint is the
// cross-check if that assumption ever changes.)
let chainTail = Promise.resolve();

export function appendPlatformAudit({ sessionId = null, adminUserId, targetWorkspaceId = null, action, detail = null }) {
  const run = async () => {
    const last = await one('SELECT row_hash FROM platform_audit_log ORDER BY id DESC LIMIT 1');
    const prevHash = last?.row_hash || GENESIS_HASH;
    const createdAt = new Date();
    const hash = rowHash({ prevHash, sessionId, adminUserId, targetWorkspaceId, action, detail, createdAt });
    const r = await q(
      'INSERT INTO platform_audit_log (session_id, admin_user_id, target_workspace_id, action, detail, prev_hash, row_hash, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [sessionId, adminUserId, targetWorkspaceId, action, detail ? JSON.stringify(detail) : null, prevHash, hash, createdAt],
    );
    return r.insertId;
  };
  const p = chainTail.then(run, run);
  chainTail = p.catch(() => {});
  return p;
}

export async function verifyPlatformAuditChain() {
  const rows = await q('SELECT id, session_id, admin_user_id, target_workspace_id, action, detail, prev_hash, row_hash, created_at FROM platform_audit_log ORDER BY id ASC');
  let prev = GENESIS_HASH;
  for (const row of rows) {
    if (row.prev_hash !== prev) return { ok: false, rows: rows.length, firstBadId: row.id };
    let detail = row.detail;
    if (typeof detail === 'string') { try { detail = JSON.parse(detail); } catch { /* keep raw */ } }
    const expect = rowHash({ prevHash: row.prev_hash, sessionId: row.session_id, adminUserId: row.admin_user_id, targetWorkspaceId: row.target_workspace_id, action: row.action, detail, createdAt: row.created_at });
    if (expect !== row.row_hash) return { ok: false, rows: rows.length, firstBadId: row.id };
    prev = row.row_hash;
  }
  return { ok: true, rows: rows.length };
}

export async function listPlatformAudit({ targetWorkspaceId = null, adminUserId = null, limit = 50, before = null } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  return q(
    `SELECT id, session_id, admin_user_id, target_workspace_id, action, detail, created_at
     FROM platform_audit_log
     WHERE (? IS NULL OR target_workspace_id = ?) AND (? IS NULL OR admin_user_id = ?) AND (? IS NULL OR id < ?)
     ORDER BY id DESC LIMIT ${lim}`,
    [targetWorkspaceId, targetWorkspaceId, adminUserId, adminUserId, before, before],
  );
}
