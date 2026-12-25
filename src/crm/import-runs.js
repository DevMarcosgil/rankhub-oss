// KW Wave 2 F8: one history row for EVERY import that writes contacts or records, whichever door it came through.
// crm_import_batches already tracks the CSV and record imports (preview, apply, error report), but the GoHighLevel
// import wrote nothing at all, and there was no single list to answer "what ran, when, and what came of it".
// crm_import_runs (migration 938) is that list: written at each importer's finish, surfaced on Contacts > Imports
// beside the batch list. Bookkeeping never breaks an import: a failed run-row write returns null instead of throwing.
import { q, one } from '../db.js';

const SOURCES = ['csv', 'records', 'ghl', 'api'];

export async function recordRun(scope, { source, file_name = null, rows_in = 0, created = 0, updated = 0, skipped = 0, failed = 0, error_csv_path = null, batch_id = null } = {}, db = null) {
  if (!SOURCES.includes(source)) return null;
  const run = db ? (sql, a) => db.run(sql, a) : (sql, a) => q(sql, a);
  try {
    const r = await run(`INSERT INTO crm_import_runs (workspace_id, project_id, source, file_name, rows_in, created_count, updated_count, skipped_count, failed_count, error_csv_path, batch_id, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      // file_name is NOT NULL DEFAULT '' in the schema: an import with no file name
      // (a pasted-CSV preview, an API apply) must store '', never NULL — a NULL here
      // failed the whole insert and the run was silently lost (caught by the F8 suite).
      [scope.workspaceId, scope.projectId, source, file_name ? String(file_name).slice(0, 255) : '',
       Number(rows_in) || 0, Number(created) || 0, Number(updated) || 0, Number(skipped) || 0, Number(failed) || 0,
       error_csv_path ? String(error_csv_path).slice(0, 500) : null, batch_id ? Number(batch_id) : null, scope.userId || null]);
    return { id: Number(r.insertId) };
  } catch { return null; } // history is a witness, never a gate: the import itself already succeeded
}

export async function listRuns(scope, { limit = 100 } = {}) {
  const rows = await q(`SELECT id, source, file_name, rows_in, created_count, updated_count, skipped_count, failed_count, error_csv_path, batch_id, created_by, created_at
    FROM crm_import_runs WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Math.min(500, Math.max(1, Number(limit) || 100))]);
  return rows.map((r) => ({ ...r, id: Number(r.id), rows_in: Number(r.rows_in), created_count: Number(r.created_count), updated_count: Number(r.updated_count), skipped_count: Number(r.skipped_count), failed_count: Number(r.failed_count), batch_id: r.batch_id == null ? null : Number(r.batch_id), created_by: r.created_by == null ? null : Number(r.created_by) }));
}

export async function runCount(scope) {
  const r = await one('SELECT COUNT(*) AS n FROM crm_import_runs WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return Number(r?.n || 0);
}
