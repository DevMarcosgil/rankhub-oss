// Sandboxed Declarative Custom / Community Node SDK for RankHub Flows
// Zero eval / new Function: custom nodes are strictly declarative JSON field-mapping manifests
// that execute through the safe expression evaluator.

import { resolveParametersDeep } from './expressions.js';

const CUSTOM_TYPE_RE = /^custom\.[a-z][a-z0-9_]{1,60}$/;

export function validateCustomNodeManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, errors: ['manifest must be an object'] };
  }
  if (!CUSTOM_TYPE_RE.test(String(manifest.node_type || ''))) {
    errors.push('node_type must match /^custom\\.[a-z][a-z0-9_]{1,60}$/');
  }
  if (!manifest.label || String(manifest.label).trim().length < 2) {
    errors.push('label is required (min 2 chars)');
  }
  if (manifest.code || manifest.script || manifest.js) {
    errors.push('arbitrary JavaScript execution is forbidden; use declarative output_template');
  }
  if (!manifest.output_template || typeof manifest.output_template !== 'object') {
    errors.push('output_template object is required');
  }
  return { valid: errors.length === 0, errors };
}

export function createCustomNodesStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createCustomNodesStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }

  const mem = new Map();
  let nextId = 1;

  function keyOf(scope, nodeType) {
    return `${scope.workspaceId}:${scope.projectId}:${nodeType}`;
  }

  async function registerCustomNode(scope, manifest) {
    const check = validateCustomNodeManifest(manifest);
    if (!check.valid) {
      const err = new Error('invalid_custom_node_manifest: ' + check.errors.join('; '));
      err.validationErrors = check.errors;
      throw err;
    }
    const clean = {
      node_type: String(manifest.node_type),
      label: String(manifest.label).trim().slice(0, 160),
      description: String(manifest.description || '').slice(0, 255),
      output_template: manifest.output_template,
      merge_input: manifest.merge_input !== false,
    };

    if (inMemory) {
      const k = keyOf(scope, clean.node_type);
      const existing = mem.get(k);
      const rec = {
        id: existing ? existing.id : nextId++,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        ...clean,
        updated_at: new Date().toISOString(),
      };
      mem.set(k, rec);
      return { ...rec };
    }

    await pool.query(
      `INSERT INTO va_flow_custom_nodes (workspace_id, project_id, node_type, label, description, manifest_json, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE label = VALUES(label), description = VALUES(description), manifest_json = VALUES(manifest_json)`,
      [scope.workspaceId, scope.projectId, clean.node_type, clean.label, clean.description, JSON.stringify(clean), scope.userId || null]
    );
    return getCustomNode(scope, clean.node_type);
  }

  async function getCustomNode(scope, nodeType) {
    if (inMemory) {
      const rec = mem.get(keyOf(scope, nodeType));
      return rec ? { ...rec } : null;
    }
    const [rows] = await pool.query(
      `SELECT * FROM va_flow_custom_nodes WHERE workspace_id = ? AND project_id = ? AND node_type = ? LIMIT 1`,
      [scope.workspaceId, scope.projectId, String(nodeType)]
    );
    if (!rows[0]) return null;
    return { ...rows[0], ...JSON.parse(rows[0].manifest_json || '{}') };
  }

  async function listCustomNodes(scope) {
    if (inMemory) {
      return [...mem.values()].filter((n) => n.workspace_id === scope.workspaceId && n.project_id === scope.projectId);
    }
    const [rows] = await pool.query(
      `SELECT * FROM va_flow_custom_nodes WHERE workspace_id = ? AND project_id = ? ORDER BY node_type ASC`,
      [scope.workspaceId, scope.projectId]
    );
    return rows.map((r) => ({ ...r, ...JSON.parse(r.manifest_json || '{}') }));
  }

  async function deleteCustomNode(scope, nodeType) {
    if (inMemory) {
      return { deleted: mem.delete(keyOf(scope, nodeType)) ? 1 : 0 };
    }
    const [res] = await pool.query(
      `DELETE FROM va_flow_custom_nodes WHERE workspace_id = ? AND project_id = ? AND node_type = ?`,
      [scope.workspaceId, scope.projectId, String(nodeType)]
    );
    return { deleted: res.affectedRows || 0 };
  }

  function executeDeclarativeCustomNode(manifest, { items, exprBase }) {
    const out = items.map((it, idx) => {
      const rendered = resolveParametersDeep(manifest.output_template, { ...exprBase, json: it.json, itemIndex: idx });
      return { json: manifest.merge_input ? { ...(it.json || {}), ...rendered } : rendered };
    });
    return { outputs: [out] };
  }

  return { registerCustomNode, getCustomNode, listCustomNodes, deleteCustomNode, executeDeclarativeCustomNode };
}
