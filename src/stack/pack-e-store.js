/** Pack E stores offline sync receipts (690). A receipt records submission
 * of an outbox item. This store does not write the underlying entity. */

function requireScope(workspaceId, projectId) {
  if (![workspaceId, projectId].every(id => Number.isSafeInteger(id) && id > 0)) {
    throw Object.assign(new Error('invalid_scope'), { statusCode: 400 });
  }
}

function conflict() {
  return Object.assign(new Error('conflict'), { statusCode: 409 });
}

function normalizeItem(item, index) {
  const clientUuid = item?.clientUuid ?? item?.client_uuid;
  const entityType = item?.entityType ?? item?.entity_type;
  const operation = item?.operation ?? 'create';
  const clientVersion = item?.clientVersion ?? item?.client_version ?? 1;
  if (typeof clientUuid !== 'string' || !clientUuid.trim() || clientUuid.trim().length > 64 ||
      typeof entityType !== 'string' || !entityType.trim() || entityType.trim().length > 32 ||
      typeof operation !== 'string' || !operation.trim() || operation.trim().length > 24 ||
      !Number.isSafeInteger(clientVersion) || clientVersion < 1 || clientVersion > 2147483647 ||
      ![true, false, 0, 1, undefined].includes(item.tombstoned)) {
    throw Object.assign(new Error('invalid_receipt'), { statusCode: 400 });
  }
  return {
    index, clientUuid: clientUuid.trim(), entityType: entityType.trim(), operation: operation.trim(),
    tombstoned: item.tombstoned ? 1 : 0, clientVersion,
  };
}

// The unique index on (workspace_id, client_uuid) decides who inserted first.
// A locking read sees that winner even when a concurrent batch just committed.
async function recordReceipt(conn, workspaceId, projectId, item) {
  const { clientUuid, entityType, operation, tombstoned, clientVersion } = item;
  let inserted = true;
  try {
    await conn.query(
      `INSERT INTO va_offline_sync_receipts (workspace_id, project_id, client_uuid, entity_type, operation, tombstoned, server_version)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [workspaceId, projectId, clientUuid, entityType, operation, tombstoned, clientVersion]
    );
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY') throw error;
    inserted = false;
  }
  const [rows] = await conn.query(
    `SELECT id, workspace_id, project_id, client_uuid, entity_type, operation, tombstoned, server_version, applied_at
     FROM va_offline_sync_receipts WHERE workspace_id = ? AND project_id = ? AND client_uuid = ? LOCK IN SHARE MODE`,
    [workspaceId, projectId, clientUuid]
  );
  if (!rows[0]) throw conflict();
  return { inserted, receipt: rows[0] };
}

export function createPackEStore(pool) {
  let memReceipts = new Map();

  async function persist(workspaceId, projectId, batch) {
    if (!pool) {
      const staged = new Map(memReceipts);
      const results = batch.map(({ clientUuid, entityType, operation, tombstoned, clientVersion }) => {
        const key = `${workspaceId}:${clientUuid}`;
        const existing = staged.get(key);
        if (existing && existing.project_id !== projectId) throw conflict();
        if (existing) return { inserted: false, receipt: existing };
        const receipt = {
          id: staged.size + 1, workspace_id: workspaceId, project_id: projectId, client_uuid: clientUuid,
          entity_type: entityType, operation, tombstoned, server_version: clientVersion,
        };
        staged.set(key, receipt);
        return { inserted: true, receipt };
      });
      memReceipts = staged;
      return results;
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const results = [];
      // Consistent lock order for overlapping retries. Preserve the caller's result order.
      const ordered = [...batch].sort((a, b) => a.clientUuid.localeCompare(b.clientUuid));
      for (const item of ordered) {
        results[item.index] = await recordReceipt(conn, workspaceId, projectId, item);
      }
      await conn.commit();
      return results;
    } catch (error) {
      await conn.rollback().catch(() => conn.destroy());
      throw error;
    } finally {
      conn.release();
    }
  }

  return {
    async applyOutboxBatch({ workspaceId, projectId, items = [] }) {
      requireScope(workspaceId, projectId);
      if (!Array.isArray(items)) throw Object.assign(new Error('invalid_batch'), { statusCode: 400 });
      const batch = items.map(normalizeItem);
      const results = await persist(workspaceId, projectId, batch);
      const applied = [];
      const deduplicated = [];
      const conflicts = [];
      for (const { index, clientUuid, entityType, operation, clientVersion } of batch) {
        const { inserted, receipt } = results[index];
        if (inserted) applied.push(receipt);
        else if (operation === 'update' && clientVersion < receipt.server_version) {
          conflicts.push({ clientUuid, entityType, serverVersion: receipt.server_version, clientVersion });
        } else deduplicated.push(receipt);
      }
      return {
        appliedCount: applied.length, deduplicatedCount: deduplicated.length, conflictCount: conflicts.length,
        applied, deduplicated, conflicts,
      };
    },

    async listReceipts({ workspaceId, projectId }) {
      if (!pool) {
        const rows = [...memReceipts.values()].filter(r => r.workspace_id === workspaceId);
        // Legacy single-project offline harness. Never infer project scope on a database.
        if (projectId === undefined && new Set(rows.map(r => r.project_id)).size === 1) projectId = rows[0].project_id;
        requireScope(workspaceId, projectId);
        return rows.filter(r => r.project_id === projectId).reverse().slice(0, 200);
      }
      requireScope(workspaceId, projectId);
      const [rows] = await pool.query(
        `SELECT id, workspace_id, project_id, client_uuid, entity_type, operation, tombstoned, server_version, applied_at
         FROM va_offline_sync_receipts WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 200`,
        [workspaceId, projectId]
      );
      return rows;
    },
  };
}
