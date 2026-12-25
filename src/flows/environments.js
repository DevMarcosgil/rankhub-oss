// n8n Enterprise Multi-Environment Promotion Store (dev -> staging -> prod)
// Enforces static graph linter gate before promoting to staging/prod, computes SHA-256
// release digests, and supports 1-click rollback to any prior release snapshot.

import crypto from 'node:crypto';
import { lintWorkflowGraph } from './linter.js';

const VALID_ENVS = new Set(['dev', 'staging', 'prod']);

function canonicalHash(graphObj) {
  const str = typeof graphObj === 'string' ? graphObj : JSON.stringify(graphObj || {});
  return crypto.createHash('sha256').update(str).digest('hex');
}

export function createEnvironmentPromotionStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createEnvironmentPromotionStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }

  const mem = [];
  let nextId = 1;

  async function promoteWorkflow(scope, { workflow, environment = 'staging', release_notes = '', customNodeTypes = [] }) {
    const envName = String(environment || '').trim().toLowerCase();
    if (!VALID_ENVS.has(envName)) {
      throw new Error(`invalid_environment:${envName} (must be dev, staging, or prod)`);
    }
    const graphStr = typeof workflow.graph_json === 'string'
      ? workflow.graph_json
      : JSON.stringify(workflow.graph || { nodes: [], connections: {} });

    // Mandatory Linter Gate for staging & prod promotions
    if (envName === 'staging' || envName === 'prod') {
      const lint = lintWorkflowGraph(graphStr, { customNodeTypes });
      if (!lint.ok) {
        const err = new Error('promotion_blocked_by_linter');
        err.lint = lint;
        throw err;
      }
    }

    const sha = canonicalHash(graphStr);
    const prior = await listReleases(scope, workflow.id, envName);
    const nextReleaseNum = prior.length > 0 ? Math.max(...prior.map((r) => r.release_num)) + 1 : 1;

    if (inMemory) {
      const rec = {
        id: nextId++,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        workflow_id: Number(workflow.id),
        environment: envName,
        release_num: nextReleaseNum,
        graph_sha256: sha,
        graph_json: graphStr,
        release_notes: String(release_notes || '').slice(0, 255),
        promoted_by: scope.userId || null,
        created_at: new Date().toISOString(),
      };
      mem.push(rec);
      return { ...rec };
    }

    const [res] = await pool.query(
      `INSERT INTO va_flow_env_releases (workspace_id, project_id, workflow_id, environment, release_num, graph_sha256, graph_json, release_notes, promoted_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [scope.workspaceId, scope.projectId, Number(workflow.id), envName, nextReleaseNum, sha, graphStr, String(release_notes || '').slice(0, 255), scope.userId || null]
    );
    return {
      id: res.insertId,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      workflow_id: Number(workflow.id),
      environment: envName,
      release_num: nextReleaseNum,
      graph_sha256: sha,
      graph_json: graphStr,
      release_notes: String(release_notes || '').slice(0, 255),
    };
  }

  async function listReleases(scope, workflowId, environment = null) {
    if (inMemory) {
      return mem
        .filter((r) => r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && r.workflow_id === Number(workflowId) && (!environment || r.environment === environment))
        .sort((a, b) => b.release_num - a.release_num);
    }
    const params = [scope.workspaceId, scope.projectId, Number(workflowId)];
    let sql = `SELECT * FROM va_flow_env_releases WHERE workspace_id = ? AND project_id = ? AND workflow_id = ?`;
    if (environment) {
      sql += ` AND environment = ?`;
      params.push(String(environment));
    }
    sql += ` ORDER BY release_num DESC`;
    const [rows] = await pool.query(sql, params);
    return rows;
  }

  async function getReleaseById(scope, workflowId, releaseId) {
    if (inMemory) {
      const rec = mem.find((r) => r.id === Number(releaseId) && r.workflow_id === Number(workflowId) && r.workspace_id === scope.workspaceId && r.project_id === scope.projectId);
      return rec ? { ...rec } : null;
    }
    const [rows] = await pool.query(
      `SELECT * FROM va_flow_env_releases WHERE workspace_id = ? AND project_id = ? AND workflow_id = ? AND id = ? LIMIT 1`,
      [scope.workspaceId, scope.projectId, Number(workflowId), Number(releaseId)]
    );
    return rows[0] || null;
  }

  return { promoteWorkflow, listReleases, getReleaseById };
}
