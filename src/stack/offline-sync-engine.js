// Pack E — Step 5 Mobile Offline Sprint (SQLite outbox, UUIDs, tombstones, conflict resolution, exactly-once sync)
// + Step 6 Fastify Hygiene Audit.

export function createOfflineQueue() {
  const queue = [];
  return {
    enqueue({ clientUuid, entityType, operation = 'create', payload = {}, baseVersion = 0, tombstone = false }) {
      queue.push({
        client_uuid: String(clientUuid),
        entity_type: String(entityType),
        operation,
        payload,
        base_version: Number(baseVersion || 0),
        tombstone: Boolean(tombstone),
        synced: false,
      });
    },
    unsyncedCount() {
      return queue.filter((i) => !i.synced).length;
    },
    pending() {
      return queue.filter((i) => !i.synced);
    },
    markSynced(uuid) {
      const item = queue.find((i) => i.client_uuid === uuid);
      if (item) item.synced = true;
    },
  };
}

export function applyOfflineOutboxBatch({ workspaceId, existingByUuid = new Map(), batch = [], currentVersions = new Map() } = {}) {
  const applied = [];
  const duplicatesSkipped = [];
  const conflicts = [];

  for (const op of batch) {
    const key = `${workspaceId}:${op.client_uuid}`;
    if (existingByUuid.has(key)) {
      duplicatesSkipped.push(op.client_uuid);
      continue;
    }
    const serverVer = Number(currentVersions.get(op.entity_key || op.client_uuid) || 0);
    if (op.operation === 'update' && op.base_version < serverVer) {
      conflicts.push({ client_uuid: op.client_uuid, client_version: op.base_version, server_version: serverVer });
      continue;
    }
    const rec = {
      workspace_id: Number(workspaceId),
      client_uuid: op.client_uuid,
      entity_type: op.entity_type,
      operation: op.operation,
      tombstoned: Boolean(op.tombstone),
      payload: op.payload,
    };
    existingByUuid.set(key, rec);
    applied.push(rec);
  }

  return { applied, duplicates_skipped: duplicatesSkipped, conflicts };
}

export function auditNonFastifySurfaces(sourceFiles = []) {
  const legacy = sourceFiles.filter((f) => /express\(|app\.use\(require\(['"]express['"]\)\)/.test(f.content || ''));
  return {
    fastify_only_clean: legacy.length === 0,
    legacy_files: legacy.map((f) => f.path),
  };
}
