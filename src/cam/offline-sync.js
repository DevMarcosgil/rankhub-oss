/**
 * CompanyCam Pro — Offline-First Mobile Capture Sync Queue State Machine
 */

import crypto from 'node:crypto';

export const SYNC_STATES = new Set(['queued', 'uploading', 'synced', 'retry', 'failed', 'duplicate']);

export function computeIdempotencyKey({ workspace_id, project_id, job_id, filename, captured_at, size_bytes }) {
  const payload = [workspace_id, project_id, job_id ?? 0, filename || '', captured_at || '', size_bytes || 0].join('|');
  return `ccam_sync_${crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32)}`;
}

export function computeRetryDelayMs(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(15 * 60 * 1000, 5000 * 3 ** (n - 1));
}

export function createSyncQueueItem(input = {}, existingHashes = new Set()) {
  const filename = String(input.filename || 'photo.jpg').trim().slice(0, 255);
  const size_bytes = Math.max(0, Number(input.size_bytes ?? 0));
  const idempotency_key =
    input.idempotency_key ||
    computeIdempotencyKey({
      workspace_id: input.workspace_id,
      project_id: input.project_id,
      job_id: input.job_id,
      filename,
      captured_at: input.captured_at || new Date().toISOString(),
      size_bytes,
    });

  const content_sha256 = input.content_sha256 ? String(input.content_sha256).toLowerCase().slice(0, 64) : null;
  const isDuplicate = Boolean(content_sha256 && existingHashes.has(content_sha256));

  return {
    job_id: input.job_id != null ? Number(input.job_id) : null,
    idempotency_key,
    content_sha256,
    filename,
    mime_type: String(input.mime_type || 'image/jpeg').slice(0, 80),
    size_bytes,
    metadata: input.metadata && typeof input.metadata === 'object' ? input.metadata : {},
    status: isDuplicate ? 'duplicate' : 'queued',
    attempts: 0,
    last_error: isDuplicate ? 'Duplicate content_sha256 already synced' : null,
    next_retry_at: null,
    synced_photo_id: null,
  };
}

export function transitionSyncItem(item, outcome, nowMs = Date.now()) {
  const next = { ...item };
  if (outcome.ok) {
    next.status = 'synced';
    next.synced_photo_id = Number(outcome.photo_id);
    next.last_error = null;
    next.next_retry_at = null;
    return next;
  }
  const attempts = Number(item.attempts || 0) + 1;
  const maxAttempts = Number(outcome.maxAttempts ?? 5);
  next.attempts = attempts;
  next.last_error = String(outcome.error || 'Upload failed').slice(0, 255);
  if (attempts >= maxAttempts) {
    next.status = 'failed';
    next.next_retry_at = null;
  } else {
    next.status = 'retry';
    next.next_retry_at = new Date(nowMs + computeRetryDelayMs(attempts)).toISOString();
  }
  return next;
}

export function selectNextSyncBatch(items = [], { limit = 5, nowMs = Date.now() } = {}) {
  return items
    .filter((it) => {
      if (it.status === 'queued') return true;
      if (it.status === 'retry') {
        return !it.next_retry_at || Date.parse(it.next_retry_at) <= nowMs;
      }
      return false;
    })
    .sort((a, b) => Number(a.size_bytes || 0) - Number(b.size_bytes || 0))
    .slice(0, Math.max(1, Number(limit) || 5));
}
