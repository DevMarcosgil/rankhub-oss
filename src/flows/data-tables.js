// n8n 3.x Built-in Data Tables Engine for RankHub Flows
// Scoped strictly by (workspace_id, project_id). Supports schema definition, row upsert by row_key,
// structured filter queries, row deletion, and RFC-4180 CSV export.

function sanitizeKey(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
}

function csvCell(val) {
  const s = val == null ? '' : typeof val === 'object' ? JSON.stringify(val) : String(val);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function createDataTablesStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createDataTablesStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }

  const memTables = new Map();
  const memRows = new Map();
  let nextTableId = 1;
  let nextRowId = 1;

  function matchesFilter(rowObj, where = {}) {
    if (!where || typeof where !== 'object') return true;
    for (const [k, expected] of Object.entries(where)) {
      if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
        const actual = rowObj[k];
        if ('eq' in expected && actual !== expected.eq) return false;
        if ('ne' in expected && actual === expected.ne) return false;
        if ('contains' in expected && !String(actual ?? '').toLowerCase().includes(String(expected.contains).toLowerCase())) return false;
        if ('gt' in expected && !(Number(actual) > Number(expected.gt))) return false;
        if ('gte' in expected && !(Number(actual) >= Number(expected.gte))) return false;
        if ('lt' in expected && !(Number(actual) < Number(expected.lt))) return false;
        if ('lte' in expected && !(Number(actual) <= Number(expected.lte))) return false;
      } else if (rowObj[k] !== expected) {
        return false;
      }
    }
    return true;
  }

  async function createTable(scope, { table_key, display_name, columns = [] }) {
    const key = sanitizeKey(table_key || display_name);
    if (!key) throw new Error('table_key is required');
    const name = String(display_name || key).slice(0, 180);
    const schema = Array.isArray(columns) ? columns : [];

    if (inMemory) {
      for (const t of memTables.values()) {
        if (t.workspace_id === scope.workspaceId && t.project_id === scope.projectId && t.table_key === key) {
          t.display_name = name;
          t.schema = schema;
          t.updated_at = new Date().toISOString();
          return { ...t };
        }
      }
      const id = nextTableId++;
      const rec = {
        id,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        table_key: key,
        display_name: name,
        schema,
        created_by: scope.userId || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      memTables.set(id, rec);
      return { ...rec };
    }

    await pool.query(
      `INSERT INTO va_flow_data_tables (workspace_id, project_id, table_key, display_name, schema_json, created_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE display_name = VALUES(display_name), schema_json = VALUES(schema_json)`,
      [scope.workspaceId, scope.projectId, key, name, JSON.stringify(schema), scope.userId || null]
    );
    return getTableByKey(scope, key);
  }

  async function listTables(scope) {
    if (inMemory) {
      return [...memTables.values()]
        .filter((t) => t.workspace_id === scope.workspaceId && t.project_id === scope.projectId)
        .map((t) => ({
          ...t,
          row_count: [...memRows.values()].filter((r) => r.table_id === t.id).length,
        }));
    }
    const [rows] = await pool.query(
      `SELECT t.*, (SELECT COUNT(*) FROM va_flow_data_rows r WHERE r.table_id = t.id) AS row_count
       FROM va_flow_data_tables t
       WHERE t.workspace_id = ? AND t.project_id = ?
       ORDER BY t.table_key ASC`,
      [scope.workspaceId, scope.projectId]
    );
    return rows.map((r) => ({ ...r, schema: JSON.parse(r.schema_json || '[]') }));
  }

  async function getTableByKey(scope, tableKey) {
    const key = sanitizeKey(tableKey);
    if (inMemory) {
      for (const t of memTables.values()) {
        if (t.workspace_id === scope.workspaceId && t.project_id === scope.projectId && t.table_key === key) {
          return { ...t };
        }
      }
      return null;
    }
    const [rows] = await pool.query(
      `SELECT * FROM va_flow_data_tables WHERE workspace_id = ? AND project_id = ? AND table_key = ? LIMIT 1`,
      [scope.workspaceId, scope.projectId, key]
    );
    if (!rows[0]) return null;
    return { ...rows[0], schema: JSON.parse(rows[0].schema_json || '[]') };
  }

  async function upsertRow(scope, tableKey, { row_key = null, data = {} }) {
    let table = await getTableByKey(scope, tableKey);
    if (!table) {
      table = await createTable(scope, { table_key: tableKey, display_name: tableKey });
    }
    const cleanRowKey = row_key != null && String(row_key).trim() !== '' ? String(row_key).trim().slice(0, 180) : null;
    const payload = data && typeof data === 'object' ? { ...data } : { value: data };

    if (inMemory) {
      if (cleanRowKey) {
        for (const r of memRows.values()) {
          if (r.table_id === table.id && r.row_key === cleanRowKey) {
            r.data = { ...r.data, ...payload };
            r.updated_at = new Date().toISOString();
            return { ...r };
          }
        }
      }
      const id = nextRowId++;
      const rec = {
        id,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        table_id: table.id,
        row_key: cleanRowKey,
        data: payload,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      memRows.set(id, rec);
      return { ...rec };
    }

    if (cleanRowKey) {
      await pool.query(
        `INSERT INTO va_flow_data_rows (workspace_id, project_id, table_id, row_key, row_json)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE row_json = VALUES(row_json)`,
        [scope.workspaceId, scope.projectId, table.id, cleanRowKey, JSON.stringify(payload)]
      );
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_data_rows WHERE workspace_id = ? AND project_id = ? AND table_id = ? AND row_key = ? LIMIT 1`,
        [scope.workspaceId, scope.projectId, table.id, cleanRowKey]
      );
      return rows[0] ? { ...rows[0], data: JSON.parse(rows[0].row_json || '{}') } : null;
    }

    const [res] = await pool.query(
      `INSERT INTO va_flow_data_rows (workspace_id, project_id, table_id, row_key, row_json)
       VALUES (?, ?, ?, NULL, ?)`,
      [scope.workspaceId, scope.projectId, table.id, JSON.stringify(payload)]
    );
    return { id: res.insertId, table_id: table.id, row_key: null, data: payload };
  }

  async function queryRows(scope, tableKey, { where = {}, limit = 100 } = {}) {
    const table = await getTableByKey(scope, tableKey);
    if (!table) return [];
    const maxRows = Math.min(Math.max(Number(limit) || 100, 1), 1000);

    if (inMemory) {
      return [...memRows.values()]
        .filter((r) => r.table_id === table.id && r.workspace_id === scope.workspaceId && r.project_id === scope.projectId)
        .filter((r) => matchesFilter(r.data, where))
        .slice(0, maxRows)
        .map((r) => ({ id: r.id, row_key: r.row_key, ...r.data }));
    }

    const [rows] = await pool.query(
      `SELECT id, row_key, row_json FROM va_flow_data_rows
       WHERE workspace_id = ? AND project_id = ? AND table_id = ?
       ORDER BY id DESC LIMIT 1000`,
      [scope.workspaceId, scope.projectId, table.id]
    );
    return rows
      .map((r) => ({ id: r.id, row_key: r.row_key, ...JSON.parse(r.row_json || '{}') }))
      .filter((r) => matchesFilter(r, where))
      .slice(0, maxRows);
  }

  async function deleteRow(scope, tableKey, { id = null, row_key = null }) {
    const table = await getTableByKey(scope, tableKey);
    if (!table) return { deleted: 0 };

    if (inMemory) {
      let deleted = 0;
      for (const [rid, r] of memRows.entries()) {
        if (r.table_id !== table.id || r.workspace_id !== scope.workspaceId || r.project_id !== scope.projectId) continue;
        if ((id != null && Number(r.id) === Number(id)) || (row_key != null && r.row_key === String(row_key))) {
          memRows.delete(rid);
          deleted++;
        }
      }
      return { deleted };
    }

    if (id != null) {
      const [res] = await pool.query(
        `DELETE FROM va_flow_data_rows WHERE workspace_id = ? AND project_id = ? AND table_id = ? AND id = ?`,
        [scope.workspaceId, scope.projectId, table.id, Number(id)]
      );
      return { deleted: res.affectedRows || 0 };
    }
    if (row_key != null) {
      const [res] = await pool.query(
        `DELETE FROM va_flow_data_rows WHERE workspace_id = ? AND project_id = ? AND table_id = ? AND row_key = ?`,
        [scope.workspaceId, scope.projectId, table.id, String(row_key)]
      );
      return { deleted: res.affectedRows || 0 };
    }
    return { deleted: 0 };
  }

  async function exportCsv(scope, tableKey) {
    const rows = await queryRows(scope, tableKey, { limit: 1000 });
    if (rows.length === 0) return '';
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const lines = [keys.map(csvCell).join(',')];
    for (const r of rows) {
      lines.push(keys.map((k) => csvCell(r[k])).join(','));
    }
    return lines.join('\n');
  }

  return {
    createTable,
    listTables,
    getTableByKey,
    upsertRow,
    queryRows,
    deleteRow,
    exportCsv,
  };
}
