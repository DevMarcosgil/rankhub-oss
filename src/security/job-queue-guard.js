// src/security/job-queue-guard.js
// Defensive guard for src/jobs.js (enqueue/registerJob, 109 call sites) and src/worker.js.
// Prevents noisy-neighbor queue flooding, cross-tenant job payload poisoning, dedupe-key collisions,
// oversized job payloads, and poison-pill retry storms. Node 22 ESM, zero external deps.

import crypto from 'node:crypto';

export const DEFAULT_ALLOWED_JOB_TYPES = Object.freeze([
  'ai_run',
  'competitor_sitemaps',
  'crm_followup',
  'crm_workflow_dispatch',
  'gbp_monitor',
  'map_rank_run',
  'news_watch',
  'rank_check',
  'report_email',
  'sheet_sync',
  'bank_sheet_sync',
  'realty_sheet_sync',
]);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function containsDangerousKey(obj, depth = 0) {
  if (depth > 8) return true;
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) return obj.some((v) => containsDangerousKey(v, depth + 1));
  for (const key of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(key)) return true;
    if (containsDangerousKey(obj[key], depth + 1)) return true;
  }
  return false;
}

export function validateJobEnqueue({
  type,
  payload = {},
  workspaceId,
  allowedTypes = DEFAULT_ALLOWED_JOB_TYPES,
  maxPayloadBytes = 64 * 1024,
  requireWorkspaceId = true,
} = {}) {
  const cleanType = String(type || '').trim();
  if (!cleanType || !/^[a-z][a-z0-9_:-]{1,63}$/.test(cleanType)) {
    return { ok: false, error: 'Invalid job type format' };
  }
  if (Array.isArray(allowedTypes) && allowedTypes.length > 0 && !allowedTypes.includes(cleanType)) {
    return { ok: false, error: `Job type "${cleanType}" is not registered in the allowed job list` };
  }
  const wid = workspaceId === null || workspaceId === undefined ? null : Number(workspaceId);
  if (requireWorkspaceId && (!Number.isInteger(wid) || wid <= 0)) {
    return { ok: false, error: 'Valid positive integer workspaceId is required to enqueue tenant jobs' };
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Job payload must be a plain object' };
  }
  if (containsDangerousKey(payload)) {
    return { ok: false, error: 'Job payload rejected: disallowed prototype key or excessive nesting' };
  }
  if ('workspaceId' in payload && wid !== null && Number(payload.workspaceId) !== wid) {
    return { ok: false, error: 'Cross-tenant mismatch between job workspaceId and payload.workspaceId' };
  }
  if ('workspace_id' in payload && wid !== null && Number(payload.workspace_id) !== wid) {
    return { ok: false, error: 'Cross-tenant mismatch between job workspaceId and payload.workspace_id' };
  }
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return { ok: false, error: 'Job payload is not JSON-serializable' };
  }
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > maxPayloadBytes) {
    return { ok: false, error: `Job payload (${byteLength} bytes) exceeds max limit (${maxPayloadBytes} bytes)` };
  }
  return { ok: true, type: cleanType, workspaceId: wid, byteLength };
}

export function buildTenantSafeDedupeKey({ type, workspaceId, key }) {
  const cleanType = String(type || '').trim();
  const wid = Number(workspaceId);
  if (!cleanType || !Number.isInteger(wid) || wid <= 0) {
    throw new Error('type and positive integer workspaceId are required for tenant-safe dedupe keys');
  }
  const cleanKey = key === null || key === undefined ? 'default' : String(key).slice(0, 200);
  return crypto.createHash('sha256').update(JSON.stringify([cleanType, wid, cleanKey])).digest('hex');
}

export function createTenantQueueQuota({ maxQueuedPerWorkspace = 200, maxPerTypePerWorkspace = 50 } = {}) {
  return {
    check({ workspaceId, type, currentWorkspaceQueued = 0, currentTypeQueued = 0 }) {
      const wid = Number(workspaceId);
      if (!Number.isInteger(wid) || wid <= 0) {
        return { allowed: false, reason: 'Invalid workspaceId' };
      }
      if (currentWorkspaceQueued >= maxQueuedPerWorkspace) {
        return {
          allowed: false,
          reason: `Workspace ${wid} queued job limit reached (${maxQueuedPerWorkspace})`,
          retryAfterSec: 60,
        };
      }
      if (currentTypeQueued >= maxPerTypePerWorkspace) {
        return {
          allowed: false,
          reason: `Workspace ${wid} queued "${type}" job limit reached (${maxPerTypePerWorkspace})`,
          retryAfterSec: 60,
        };
      }
      return { allowed: true };
    },
  };
}

export function computeSafeRetryBackoff({
  attempt = 1,
  maxAttempts = 5,
  baseDelayMs = 5000,
  maxDelayMs = 30 * 60 * 1000,
  jitterFactor = 0.2,
  randomFn = Math.random,
} = {}) {
  const n = Math.max(1, Number(attempt) || 1);
  if (n >= maxAttempts) {
    return { retry: false, deadLetter: true, delayMs: 0 };
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, n - 1));
  const jitter = Math.floor(exp * jitterFactor * (Number(randomFn()) || 0));
  return {
    retry: true,
    deadLetter: false,
    delayMs: Math.min(maxDelayMs, exp + jitter),
  };
}
