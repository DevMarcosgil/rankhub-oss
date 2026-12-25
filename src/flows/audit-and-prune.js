// Immutable Audit Log & Execution Retention Pruner for RankHub Flows
// Scoped strictly by (workspace_id, project_id). Never prunes active waiting_approval or waiting_webhook runs.

import { normalizeRole } from './rbac.js';

export function createAuditAndPruneStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createAuditAndPruneStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }

  const memAudit = [];
  let nextId = 1;

  async function recordAudit(scope, { action, resource_type, resource_id = null, details = null }) {
    const rec = {
      id: nextId++,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      user_id: scope.userId || null,
      actor_role: normalizeRole(scope.role),
      action: String(action || 'unknown').slice(0, 80),
      resource_type: String(resource_type || 'flow').slice(0, 64),
      resource_id: resource_id != null ? String(resource_id).slice(0, 120) : null,
      details: details && typeof details === 'object' ? details : null,
      created_at: new Date().toISOString(),
    };

    if (inMemory) {
      memAudit.push(rec);
      return { ...rec };
    }

    const [res] = await pool.query(
      `INSERT INTO va_flow_audit_log (workspace_id, project_id, user_id, actor_role, action, resource_type, resource_id, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [rec.workspace_id, rec.project_id, rec.user_id, rec.actor_role, rec.action, rec.resource_type, rec.resource_id, rec.details ? JSON.stringify(rec.details) : null]
    );
    return { ...rec, id: res.insertId };
  }

  async function listAudit(scope, { action = null, limit = 100 } = {}) {
    const maxRows = Math.min(Math.max(Number(limit) || 100, 1), 500);
    if (inMemory) {
      return memAudit
        .filter((r) => r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && (!action || r.action === action))
        .slice(-maxRows)
        .reverse();
    }
    const params = [scope.workspaceId, scope.projectId];
    let sql = `SELECT * FROM va_flow_audit_log WHERE workspace_id = ? AND project_id = ?`;
    if (action) {
      sql += ` AND action = ?`;
      params.push(String(action));
    }
    sql += ` ORDER BY id DESC LIMIT ?`;
    params.push(maxRows);
    const [rows] = await pool.query(sql, params);
    return rows.map((r) => ({ ...r, details: r.details_json ? JSON.parse(r.details_json) : null }));
  }

  function pruneExecutionList(executions = [], { maxAgeDays = 30, keepMinPerWorkflow = 5, nowMs = Date.now() } = {}) {
    const cutoffMs = nowMs - Math.max(0, Number(maxAgeDays) || 0) * 86400000;
    const protectedStatuses = new Set(['waiting_approval', 'waiting_webhook', 'running']);
    const byWf = new Map();
    for (const ex of executions) {
      const wfId = ex.workflow_id ?? 0;
      if (!byWf.has(wfId)) byWf.set(wfId, []);
      byWf.get(wfId).push(ex);
    }

    const prunedIds = [];
    const kept = [];
    for (const list of byWf.values()) {
      const sorted = [...list].sort((a, b) => new Date(b.started_at || b.created_at || 0).getTime() - new Date(a.started_at || a.created_at || 0).getTime());
      sorted.forEach((ex, idx) => {
        const ts = new Date(ex.started_at || ex.created_at || nowMs).getTime();
        const isProtected = protectedStatuses.has(String(ex.status)) || idx < keepMinPerWorkflow;
        if (!isProtected && ts < cutoffMs) {
          prunedIds.push(ex.id);
        } else {
          kept.push(ex);
        }
      });
    }
    return { pruned_count: prunedIds.length, pruned_ids: prunedIds, kept_count: kept.length };
  }

  return { recordAudit, listAudit, pruneExecutionList };
}
