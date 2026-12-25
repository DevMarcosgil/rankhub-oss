// src/security/offline-sync-guard.js
// Defensive guard for Pack E Capacitor/SQLite offline sync outbox (src/stack/offline-sync-engine.js).
// Prevents cross-tenant entity hijacking, disallowed entity/operation escalation, batch memory bombs,
// invalid client UUIDs, and clock-skew/version-rollback conflict tampering.
// Node 22 ESM, zero external deps.

const UUID_V4_OR_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const DEFAULT_OFFLINE_SYNC_ENTITIES = Object.freeze([
  'field_job',
  'job_photo',
  'job_note',
  'job_checklist_item',
  'facility_task',
  'equipment_service_log',
]);

export const DEFAULT_OFFLINE_SYNC_OPS = Object.freeze(['create', 'update', 'delete']);

export function validateOfflineSyncBatch({
  items,
  workspaceId,
  userId,
  allowedEntities = DEFAULT_OFFLINE_SYNC_ENTITIES,
  allowedOperations = DEFAULT_OFFLINE_SYNC_OPS,
  maxBatchItems = 100,
  maxItemPayloadBytes = 32 * 1024,
  nowMs = Date.now(),
  maxFutureSkewMs = 5 * 60 * 1000,
} = {}) {
  const wid = Number(workspaceId);
  const uid = Number(userId);
  if (!Number.isInteger(wid) || wid <= 0 || !Number.isInteger(uid) || uid <= 0) {
    return { ok: false, status: 403, error: 'Authenticated workspaceId and userId are required for offline sync' };
  }
  if (!Array.isArray(items)) {
    return { ok: false, status: 400, error: 'Sync batch items must be an array' };
  }
  if (items.length > maxBatchItems) {
    return { ok: false, status: 413, error: `Offline sync batch exceeds max size (${maxBatchItems} items)` };
  }

  const seenUuids = new Set();
  const validated = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, status: 400, error: `Item ${i} must be a plain object` };
    }
    const clientUuid = String(item.client_uuid || item.clientUuid || '').trim();
    if (!UUID_V4_OR_V7_RE.test(clientUuid)) {
      return { ok: false, status: 400, error: `Item ${i} has invalid client_uuid` };
    }
    if (seenUuids.has(clientUuid)) {
      return { ok: false, status: 400, error: `Duplicate client_uuid in same sync batch: ${clientUuid}` };
    }
    seenUuids.add(clientUuid);

    const entityType = String(item.entity_type || item.entityType || '').trim();
    if (!allowedEntities.includes(entityType)) {
      return { ok: false, status: 403, error: `Entity type "${entityType}" is not permitted for offline sync` };
    }

    const operation = String(item.operation || '').trim().toLowerCase();
    if (!allowedOperations.includes(operation)) {
      return { ok: false, status: 400, error: `Operation "${operation}" is not permitted` };
    }

    const baseVersion = Number(item.base_version ?? item.baseVersion ?? 0);
    if (!Number.isInteger(baseVersion) || baseVersion < 0 || baseVersion > 1_000_000) {
      return { ok: false, status: 400, error: `Item ${i} has invalid base_version` };
    }

    if (item.client_timestamp_ms !== undefined && item.client_timestamp_ms !== null) {
      const ts = Number(item.client_timestamp_ms);
      if (!Number.isFinite(ts) || ts < 1_577_836_800_000 || ts > nowMs + maxFutureSkewMs) {
        return { ok: false, status: 400, error: `Item ${i} client_timestamp_ms is outside acceptable clock skew` };
      }
    }

    const payload = item.payload ?? {};
    if (typeof payload !== 'object' || Array.isArray(payload) || payload === null) {
      return { ok: false, status: 400, error: `Item ${i} payload must be a plain object` };
    }
    if ('workspace_id' in payload && Number(payload.workspace_id) !== wid) {
      return { ok: false, status: 403, error: `Item ${i} payload workspace_id does not match authenticated workspace` };
    }
    if ('workspaceId' in payload && Number(payload.workspaceId) !== wid) {
      return { ok: false, status: 403, error: `Item ${i} payload workspaceId does not match authenticated workspace` };
    }
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (bytes > maxItemPayloadBytes) {
      return { ok: false, status: 413, error: `Item ${i} payload exceeds limit (${maxItemPayloadBytes} bytes)` };
    }

    validated.push({
      client_uuid: clientUuid.toLowerCase(),
      entity_type: entityType,
      operation,
      base_version: baseVersion,
      tombstone: Boolean(item.tombstone),
      workspace_id: wid,
      actor_user_id: uid,
      payload,
    });
  }

  return { ok: true, items: validated };
}

export function evaluateOptimisticConflict({ serverVersion, clientBaseVersion, serverDeleted = false } = {}) {
  const sv = Number(serverVersion);
  const cv = Number(clientBaseVersion);
  if (!Number.isInteger(sv) || sv < 0 || !Number.isInteger(cv) || cv < 0) {
    return { ok: false, action: 'reject', reason: 'Invalid version numbers' };
  }
  if (serverDeleted) {
    return { ok: false, action: 'conflict_deleted', reason: 'Server record was already deleted (tombstone wins)' };
  }
  if (cv > sv) {
    return { ok: false, action: 'reject', reason: 'Client base_version cannot exceed server version' };
  }
  if (cv < sv) {
    return { ok: false, action: 'conflict_stale', reason: `Stale base_version (${cv} < ${sv}); merge or refresh required` };
  }
  return { ok: true, action: 'apply', nextVersion: sv + 1 };
}
