// Pack D persistence layer — the database side of the launch routes
// (tables from migrations 683 va_work_log, 684 va_learn_catalog_items,
// 686 va_mcp_tokens / va_mcp_external_servers). The phase modules stay pure
// builders; this is the only Pack D module that talks to the database.
// Every query is scoped by workspace_id.

import { q, one } from '../db.js';

function iso(value) {
  if (value instanceof Date) return value.toISOString();
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// ---------- #6 Work Log (va_work_log, append-only) ----------

export function workLogRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspace_id: Number(row.workspace_id),
    project_id: Number(row.project_id || 0),
    actor_type: String(row.actor_type || 'system'),
    actor_label: String(row.actor_label || ''),
    category: String(row.category || ''),
    summary_text: String(row.summary_text || ''),
    payload_json: row.payload_json ?? null,
    append_only: true,
    created_at: iso(row.created_at),
  };
}

export async function appendWorkLogEntry(entry) {
  const res = await q(
    `INSERT INTO va_work_log (workspace_id, project_id, actor_type, actor_label, category, summary_text, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(entry.workspace_id),
      Number(entry.project_id || 0),
      String(entry.actor_type || 'system'),
      String(entry.actor_label || 'System'),
      String(entry.category || 'record_change'),
      String(entry.summary_text || ''),
      entry.payload_json ?? null,
    ]
  );
  const row = await one('SELECT * FROM va_work_log WHERE id = ?', [res.insertId]);
  return workLogRow(row);
}

export async function listWorkLogEntries({ workspaceId, actor = '', day = '', limit = 500 } = {}) {
  const capped = Math.max(1, Math.min(5000, Number(limit) || 500));
  let sql = 'SELECT * FROM va_work_log WHERE workspace_id = ?';
  const params = [Number(workspaceId)];
  if (actor) {
    sql += ' AND LOWER(actor_label) = LOWER(?)';
    params.push(String(actor));
  }
  if (day) {
    sql += ' AND DATE(created_at) = ?';
    params.push(String(day));
  }
  sql += ` ORDER BY id ASC LIMIT ${capped}`;
  const rows = await q(sql, params);
  return rows.map(workLogRow);
}

// ---------- #11 Learn catalog (va_learn_catalog_items) ----------

export function learnCatalogRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspace_id: Number(row.workspace_id),
    project_id: Number(row.project_id || 0),
    external_key: String(row.external_key || ''),
    source_kind: String(row.source_kind || ''),
    title: String(row.title || ''),
    stage_tag: String(row.stage_tag || ''),
    trade_tag: String(row.trade_tag || ''),
    language_code: String(row.language_code || ''),
    sort_order: Number(row.sort_order || 0),
    created_at: iso(row.created_at),
  };
}

// Idempotent: the (workspace_id, external_key) unique key makes a re-ingest of
// the same batch update rows in place instead of duplicating them.
export async function upsertLearnCatalogItems(items = [], projectId = 0) {
  let stored = 0;
  for (const item of items) {
    await q(
      `INSERT INTO va_learn_catalog_items
         (workspace_id, project_id, external_key, source_kind, title, stage_tag, trade_tag, language_code, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         source_kind = VALUES(source_kind),
         title = VALUES(title),
         stage_tag = VALUES(stage_tag),
         trade_tag = VALUES(trade_tag),
         language_code = VALUES(language_code),
         sort_order = VALUES(sort_order)`,
      [
        Number(item.workspace_id || 0),
        Number(projectId || 0),
        String(item.external_key),
        String(item.source_kind),
        String(item.title),
        String(item.stage_tag || 'start'),
        String(item.trade_tag || 'general'),
        String(item.language_code || 'en'),
        Number(item.sort_order || 0),
      ]
    );
    stored += 1;
  }
  return stored;
}

export async function listLearnCatalogItems(workspaceId) {
  const rows = await q(
    'SELECT * FROM va_learn_catalog_items WHERE workspace_id = ? ORDER BY sort_order ASC, external_key ASC',
    [Number(workspaceId)]
  );
  return rows.map(learnCatalogRow);
}

// ---------- #15 MCP tokens + external servers (migration 686) ----------

export function mcpTokenRow(row) {
  if (!row) return null;
  let scopes = [];
  try {
    scopes = JSON.parse(row.scopes_json || '[]');
  } catch {
    scopes = [];
  }
  return {
    id: Number(row.id),
    workspace_id: Number(row.workspace_id),
    project_id: Number(row.project_id || 0),
    token_label: String(row.token_label || ''),
    scopes: Array.isArray(scopes) ? scopes : [],
    revoked: Boolean(row.revoked),
    created_at: iso(row.created_at),
  };
}

export async function insertMcpToken(record, projectId = 0) {
  const res = await q(
    `INSERT INTO va_mcp_tokens (workspace_id, project_id, token_label, token_hash, scopes_json, revoked)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      Number(record.workspace_id),
      Number(projectId || 0),
      String(record.token_label),
      String(record.token_hash),
      JSON.stringify(record.scopes || []),
      record.revoked ? 1 : 0,
    ]
  );
  const row = await one('SELECT * FROM va_mcp_tokens WHERE id = ?', [res.insertId]);
  return mcpTokenRow(row);
}

export async function listMcpTokens(workspaceId) {
  const rows = await q(
    'SELECT * FROM va_mcp_tokens WHERE workspace_id = ? ORDER BY id ASC',
    [Number(workspaceId)]
  );
  return rows.map(mcpTokenRow);
}

export async function findMcpToken(workspaceId, tokenId) {
  const row = await one('SELECT * FROM va_mcp_tokens WHERE id = ? AND workspace_id = ?', [
    Number(tokenId),
    Number(workspaceId),
  ]);
  return mcpTokenRow(row);
}

export async function revokeMcpToken(workspaceId, tokenId) {
  await q('UPDATE va_mcp_tokens SET revoked = 1 WHERE id = ? AND workspace_id = ?', [
    Number(tokenId),
    Number(workspaceId),
  ]);
  return findMcpToken(workspaceId, tokenId);
}

export function mcpExternalServerRow(row) {
  if (!row) return null;
  let scopes = [];
  try {
    scopes = JSON.parse(row.scopes_json || '[]');
  } catch {
    scopes = [];
  }
  return {
    id: Number(row.id),
    workspace_id: Number(row.workspace_id),
    project_id: Number(row.project_id || 0),
    server_name: String(row.server_name || ''),
    endpoint_url: String(row.endpoint_url || ''),
    scopes: Array.isArray(scopes) ? scopes : [],
    live_enabled: Boolean(row.live_enabled),
    created_at: iso(row.created_at),
  };
}

export async function insertMcpExternalServer(record) {
  const res = await q(
    `INSERT INTO va_mcp_external_servers (workspace_id, project_id, server_name, endpoint_url, scopes_json, live_enabled)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      Number(record.workspace_id),
      Number(record.project_id || 0),
      String(record.server_name),
      String(record.endpoint_url),
      JSON.stringify(record.scopes || []),
      record.live_enabled ? 1 : 0,
    ]
  );
  const row = await one('SELECT * FROM va_mcp_external_servers WHERE id = ?', [res.insertId]);
  return mcpExternalServerRow(row);
}

export async function listMcpExternalServers(workspaceId) {
  const rows = await q(
    'SELECT * FROM va_mcp_external_servers WHERE workspace_id = ? ORDER BY id ASC',
    [Number(workspaceId)]
  );
  return rows.map(mcpExternalServerRow);
}

// ---------- #23 Trust: real migration state ----------

// Migration files are named "<number>-<slug>.sql" and tracked by full file name
// in schema_migrations; the current schema state is the highest applied number.
export async function getLatestMigrationNumber() {
  const rows = await q('SELECT name FROM schema_migrations');
  let max = null;
  for (const row of rows) {
    const m = /^(\d+)/.exec(String(row.name || ''));
    if (!m) continue;
    const n = Number(m[1]);
    if (max === null || n > max) max = n;
  }
  return max;
}
