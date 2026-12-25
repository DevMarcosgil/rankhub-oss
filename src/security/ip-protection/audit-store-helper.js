/**
 * audit-store-helper.js
 * Thin, parameterized MariaDB store adapter for Migration 737 tables.
 * Delegates directly to RankHub's existing DB pool (no parallel connection).
 */

export function createIpProtectionStore(db) {
  if (!db || (typeof db.execute !== 'function' && typeof db.query !== 'function')) {
    throw new Error('createIpProtectionStore requires an existing MariaDB pool with execute() or query()');
  }
  const run = (sql, params) => (typeof db.execute === 'function' ? db.execute(sql, params) : db.query(sql, params));

  return {
    async recordIpEvent(event) {
      const sql = `
        INSERT INTO ip_protection_events
          (workspace_id, project_id, user_id, event_type, severity,
           request_method, request_path, client_ip_hash, user_agent, action_taken, details_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      const params = [
        Number(event.workspace_id || 0),
        Number(event.project_id || 0),
        event.user_id != null ? Number(event.user_id) : null,
        String(event.event_type || 'unknown').slice(0, 64),
        ['low', 'medium', 'high', 'critical'].includes(event.severity) ? event.severity : 'high',
        String(event.request_method || 'GET').slice(0, 16),
        String(event.request_path || '').slice(0, 512),
        String(event.client_ip_hash || '').slice(0, 64),
        String(event.user_agent || '').slice(0, 255),
        String(event.action_taken || 'blocked').slice(0, 64),
        typeof event.details_json === 'string' ? event.details_json : JSON.stringify(event.details_json || {}),
      ];
      return run(sql, params);
    },

    async upsertWatermark({ workspaceId, projectId = 0, userId, watermarkToken, keyVersion = 1 }) {
      const sql = `
        INSERT INTO ip_protection_watermarks
          (workspace_id, project_id, user_id, watermark_token, key_version, issued_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        ON DUPLICATE KEY UPDATE last_seen_at = CURRENT_TIMESTAMP
      `;
      return run(sql, [
        Number(workspaceId),
        Number(projectId),
        Number(userId),
        String(watermarkToken).slice(0, 24),
        Number(keyVersion),
      ]);
    },

    async listRecentIpEvents({ workspaceId, projectId = 0, limit = 50 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
      const sql = `
        SELECT id, workspace_id, project_id, user_id, event_type, severity,
               request_method, request_path, action_taken, details_json, created_at
        FROM ip_protection_events
        WHERE workspace_id = ? AND project_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `;
      const [rows] = await run(sql, [Number(workspaceId), Number(projectId), safeLimit]);
      return rows || [];
    },

    async resolveWatermark({ workspaceId, projectId = 0, watermarkToken }) {
      const cleanToken = String(watermarkToken || '').replace(/^rh-\d+-/, '').slice(0, 24);
      const sql = `
        SELECT workspace_id, project_id, user_id, watermark_token, key_version, issued_at, last_seen_at
        FROM ip_protection_watermarks
        WHERE workspace_id = ? AND project_id = ? AND watermark_token = ?
        LIMIT 1
      `;
      const [rows] = await run(sql, [Number(workspaceId), Number(projectId), cleanToken]);
      return (rows && rows[0]) || null;
    },
  };
}
