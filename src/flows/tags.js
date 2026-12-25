// n8n 3.x Workflow Tags & Filtering Store for RankHub Flows
// Scoped strictly by (workspace_id, project_id).

function cleanTagName(str) {
  return String(str || '').trim().slice(0, 80);
}

export function createTagsStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createTagsStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }

  const memTags = new Map();
  const memLinks = new Set(); // "wfId:tagId"
  let nextId = 1;

  async function createTag(scope, { tag_name, color = 'slate' }) {
    const name = cleanTagName(tag_name);
    if (!name) throw new Error('tag_name is required');
    const cleanColor = String(color || 'slate').slice(0, 32);

    if (inMemory) {
      for (const t of memTags.values()) {
        if (t.workspace_id === scope.workspaceId && t.project_id === scope.projectId && t.tag_name.toLowerCase() === name.toLowerCase()) {
          t.color = cleanColor;
          return { ...t };
        }
      }
      const id = nextId++;
      const rec = { id, workspace_id: scope.workspaceId, project_id: scope.projectId, tag_name: name, color: cleanColor, created_at: new Date().toISOString() };
      memTags.set(id, rec);
      return { ...rec };
    }

    await pool.query(
      `INSERT INTO va_flow_tags (workspace_id, project_id, tag_name, color)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE color = VALUES(color)`,
      [scope.workspaceId, scope.projectId, name, cleanColor]
    );
    const [rows] = await pool.query(
      `SELECT * FROM va_flow_tags WHERE workspace_id = ? AND project_id = ? AND tag_name = ? LIMIT 1`,
      [scope.workspaceId, scope.projectId, name]
    );
    return rows[0] || null;
  }

  async function listTags(scope) {
    if (inMemory) {
      return [...memTags.values()]
        .filter((t) => t.workspace_id === scope.workspaceId && t.project_id === scope.projectId)
        .sort((a, b) => a.tag_name.localeCompare(b.tag_name));
    }
    const [rows] = await pool.query(
      `SELECT * FROM va_flow_tags WHERE workspace_id = ? AND project_id = ? ORDER BY tag_name ASC`,
      [scope.workspaceId, scope.projectId]
    );
    return rows;
  }

  async function assignTag(scope, workflowId, tagId) {
    if (inMemory) {
      const t = memTags.get(Number(tagId));
      if (!t || t.workspace_id !== scope.workspaceId || t.project_id !== scope.projectId) return false;
      memLinks.add(`${Number(workflowId)}:${Number(tagId)}`);
      return true;
    }
    await pool.query(
      `INSERT IGNORE INTO va_flow_workflow_tags (workflow_id, tag_id, workspace_id, project_id)
       VALUES (?, ?, ?, ?)`,
      [Number(workflowId), Number(tagId), scope.workspaceId, scope.projectId]
    );
    return true;
  }

  async function listWorkflowTags(scope, workflowId) {
    if (inMemory) {
      const out = [];
      for (const link of memLinks) {
        const [wfId, tagId] = link.split(':').map(Number);
        if (wfId !== Number(workflowId)) continue;
        const t = memTags.get(tagId);
        if (t && t.workspace_id === scope.workspaceId && t.project_id === scope.projectId) out.push({ ...t });
      }
      return out;
    }
    const [rows] = await pool.query(
      `SELECT t.* FROM va_flow_tags t
       INNER JOIN va_flow_workflow_tags wt ON wt.tag_id = t.id
       WHERE wt.workspace_id = ? AND wt.project_id = ? AND wt.workflow_id = ?
       ORDER BY t.tag_name ASC`,
      [scope.workspaceId, scope.projectId, Number(workflowId)]
    );
    return rows;
  }

  async function deleteTag(scope, tagId) {
    if (inMemory) {
      const t = memTags.get(Number(tagId));
      if (!t || t.workspace_id !== scope.workspaceId || t.project_id !== scope.projectId) return { deleted: 0 };
      memTags.delete(Number(tagId));
      for (const link of [...memLinks]) {
        if (link.endsWith(`:${Number(tagId)}`)) memLinks.delete(link);
      }
      return { deleted: 1 };
    }
    await pool.query(`DELETE FROM va_flow_workflow_tags WHERE workspace_id = ? AND project_id = ? AND tag_id = ?`, [scope.workspaceId, scope.projectId, Number(tagId)]);
    const [res] = await pool.query(`DELETE FROM va_flow_tags WHERE workspace_id = ? AND project_id = ? AND id = ?`, [scope.workspaceId, scope.projectId, Number(tagId)]);
    return { deleted: res.affectedRows || 0 };
  }

  return { createTag, listTags, assignTag, listWorkflowTags, deleteTag };
}
