// n8n 3.x Scoped Project Variables Store for RankHub Flows
// Variables are scoped by (workspace_id, project_id) and injected into {{ $vars.* }} at runtime.

const VAR_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,119}$/;

export function createVariablesStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createVariablesStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }

  const mem = new Map();

  function scopeKey(scope, varKey) {
    return `${scope.workspaceId}:${scope.projectId}:${varKey}`;
  }

  async function setVariable(scope, { var_key, var_value, description = null }) {
    const key = String(var_key || '').trim();
    if (!VAR_KEY_RE.test(key)) {
      throw new Error('Invalid variable key (must match /^[a-zA-Z_][a-zA-Z0-9_]{0,119}$/)');
    }
    const val = String(var_value ?? '');
    const desc = description != null ? String(description).slice(0, 255) : null;

    if (inMemory) {
      const rec = {
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        var_key: key,
        var_value: val,
        description: desc,
        updated_by: scope.userId || null,
        updated_at: new Date().toISOString(),
      };
      mem.set(scopeKey(scope, key), rec);
      return { ...rec };
    }

    await pool.query(
      `INSERT INTO va_flow_variables (workspace_id, project_id, var_key, var_value, description, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE var_value = VALUES(var_value), description = VALUES(description), updated_by = VALUES(updated_by)`,
      [scope.workspaceId, scope.projectId, key, val, desc, scope.userId || null]
    );
    return { workspace_id: scope.workspaceId, project_id: scope.projectId, var_key: key, var_value: val, description: desc };
  }

  async function listVariables(scope) {
    if (inMemory) {
      return [...mem.values()]
        .filter((v) => v.workspace_id === scope.workspaceId && v.project_id === scope.projectId)
        .sort((a, b) => a.var_key.localeCompare(b.var_key));
    }
    const [rows] = await pool.query(
      `SELECT id, var_key, var_value, description, updated_at
       FROM va_flow_variables
       WHERE workspace_id = ? AND project_id = ?
       ORDER BY var_key ASC`,
      [scope.workspaceId, scope.projectId]
    );
    return rows;
  }

  async function getVariablesMap(scope) {
    const list = await listVariables(scope);
    const map = {};
    for (const item of list) {
      map[item.var_key] = item.var_value;
    }
    return map;
  }

  async function deleteVariable(scope, varKey) {
    const key = String(varKey || '').trim();
    if (inMemory) {
      const existed = mem.delete(scopeKey(scope, key));
      return { deleted: existed ? 1 : 0 };
    }
    const [res] = await pool.query(
      `DELETE FROM va_flow_variables WHERE workspace_id = ? AND project_id = ? AND var_key = ?`,
      [scope.workspaceId, scope.projectId, key]
    );
    return { deleted: res.affectedRows || 0 };
  }

  return {
    setVariable,
    listVariables,
    getVariablesMap,
    deleteVariable,
  };
}
