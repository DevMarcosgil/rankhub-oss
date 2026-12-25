// Workflow Version History & Node-Level Graph Diffing (n8n 2.29 / 3.1 Next-Gen Environments parity)
// Supports immutable version snapshots, structural diffs for selective promotion, and 1-click rollback.

function parseGraph(raw) {
  if (!raw) return { nodes: [], connections: {} };
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return {
        nodes: Array.isArray(parsed?.nodes) ? parsed.nodes : [],
        connections: parsed?.connections && typeof parsed.connections === 'object' ? parsed.connections : {},
      };
    } catch {
      return { nodes: [], connections: {} };
    }
  }
  return {
    nodes: Array.isArray(raw.nodes) ? raw.nodes : [],
    connections: raw.connections && typeof raw.connections === 'object' ? raw.connections : {},
  };
}

export function diffWorkflowGraphs(prevRaw, nextRaw) {
  const prev = parseGraph(prevRaw);
  const next = parseGraph(nextRaw);

  const prevByKey = new Map(prev.nodes.map((n) => [n.id || n.name, n]));
  const nextByKey = new Map(next.nodes.map((n) => [n.id || n.name, n]));

  const addedNodes = [];
  const removedNodes = [];
  const modifiedNodes = [];

  for (const [key, node] of nextByKey.entries()) {
    if (!prevByKey.has(key)) {
      addedNodes.push({ id: node.id || key, name: node.name || key, type: node.type });
    } else {
      const before = prevByKey.get(key);
      const changedFields = [];
      if (before.name !== node.name) changedFields.push('name');
      if (before.type !== node.type) changedFields.push('type');
      if (Boolean(before.disabled) !== Boolean(node.disabled)) changedFields.push('disabled');
      if (JSON.stringify(before.parameters || {}) !== JSON.stringify(node.parameters || {})) {
        changedFields.push('parameters');
      }
      if (changedFields.length > 0) {
        modifiedNodes.push({
          id: node.id || key,
          name: node.name || key,
          type: node.type,
          changed_fields: changedFields,
        });
      }
    }
  }

  for (const [key, node] of prevByKey.entries()) {
    if (!nextByKey.has(key)) {
      removedNodes.push({ id: node.id || key, name: node.name || key, type: node.type });
    }
  }

  const connectionsChanged = JSON.stringify(prev.connections) !== JSON.stringify(next.connections);
  const hasChanges = addedNodes.length > 0 || removedNodes.length > 0 || modifiedNodes.length > 0 || connectionsChanged;

  return {
    has_changes: hasChanges,
    added_nodes: addedNodes,
    removed_nodes: removedNodes,
    modified_nodes: modifiedNodes,
    connections_changed: connectionsChanged,
    summary: hasChanges
      ? `+${addedNodes.length} added, -${removedNodes.length} removed, ~${modifiedNodes.length} modified${connectionsChanged ? ', wires changed' : ''}`
      : 'No structural changes',
  };
}

export function createVersionStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    const err = new Error('version_store_requires_mysql_pool_or_explicit_in_memory_flag');
    err.code = 'VERSION_STORE_POOL_REQUIRED';
    throw err;
  }

  if (!pool && inMemory) {
    let seq = 1;
    const versions = [];

    return {
      isInMemory: true,

      async recordSnapshot(scope, { workflow_id, version_num, graph, settings = null, change_summary = null }) {
        const graphStr = typeof graph === 'string' ? graph : JSON.stringify(graph || { nodes: [], connections: {} });
        const settingsStr = settings ? (typeof settings === 'string' ? settings : JSON.stringify(settings)) : null;
        const existingIdx = versions.findIndex(
          (v) => v.workflow_id === Number(workflow_id) && v.version_num === Number(version_num)
        );
        const rec = {
          id: existingIdx >= 0 ? versions[existingIdx].id : seq++,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          workflow_id: Number(workflow_id),
          version_num: Number(version_num),
          change_summary: change_summary ? String(change_summary).slice(0, 240) : null,
          graph_json: graphStr,
          settings_json: settingsStr,
          created_by_user_id: scope.userId ?? null,
          created_at: new Date().toISOString(),
        };
        if (existingIdx >= 0) versions[existingIdx] = rec;
        else versions.push(rec);
        return rec;
      },

      async listVersions(scope, workflowId, limit = 30) {
        return versions
          .filter((v) => v.workspace_id === scope.workspaceId && v.project_id === scope.projectId && v.workflow_id === Number(workflowId))
          .sort((a, b) => b.version_num - a.version_num)
          .slice(0, limit);
      },

      async getVersion(scope, workflowId, versionNum) {
        return (
          versions.find(
            (v) =>
              v.workspace_id === scope.workspaceId &&
              v.project_id === scope.projectId &&
              v.workflow_id === Number(workflowId) &&
              v.version_num === Number(versionNum)
          ) || null
        );
      },
    };
  }

  return {
    isInMemory: false,

    async recordSnapshot(scope, { workflow_id, version_num, graph, settings = null, change_summary = null }) {
      const graphStr = typeof graph === 'string' ? graph : JSON.stringify(graph || { nodes: [], connections: {} });
      const settingsStr = settings ? (typeof settings === 'string' ? settings : JSON.stringify(settings)) : null;
      await pool.query(
        `INSERT INTO va_flow_versions
           (workspace_id, project_id, workflow_id, version_num, change_summary, graph_json, settings_json, created_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE change_summary = VALUES(change_summary), graph_json = VALUES(graph_json), settings_json = VALUES(settings_json)`,
        [
          scope.workspaceId,
          scope.projectId,
          Number(workflow_id),
          Number(version_num),
          change_summary ? String(change_summary).slice(0, 240) : null,
          graphStr,
          settingsStr,
          scope.userId ?? null,
        ]
      );
      return this.getVersion(scope, workflow_id, version_num);
    },

    async listVersions(scope, workflowId, limit = 30) {
      const [rows] = await pool.query(
        `SELECT id, workspace_id, project_id, workflow_id, version_num, change_summary, graph_json, settings_json, created_by_user_id, created_at
         FROM va_flow_versions
         WHERE workspace_id = ? AND project_id = ? AND workflow_id = ?
         ORDER BY version_num DESC
         LIMIT ?`,
        [scope.workspaceId, scope.projectId, Number(workflowId), Number(limit)]
      );
      return rows;
    },

    async getVersion(scope, workflowId, versionNum) {
      const [rows] = await pool.query(
        `SELECT id, workspace_id, project_id, workflow_id, version_num, change_summary, graph_json, settings_json, created_by_user_id, created_at
         FROM va_flow_versions
         WHERE workspace_id = ? AND project_id = ? AND workflow_id = ? AND version_num = ?
         LIMIT 1`,
        [scope.workspaceId, scope.projectId, Number(workflowId), Number(versionNum)]
      );
      return rows[0] || null;
    },
  };
}
