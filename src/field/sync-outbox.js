// App -> sheet outbox writer (migration 114). Called inside the store's own transaction right after a job, cost, A/P
// or A/R change, so the outbox row commits (or rolls back) with the change itself. Imports nothing from store.js.
// Nothing is queued unless the project's Sheet sync is enabled, or when the change came from the sheet itself
// (source 'sheet', the pull) or from the CSV importer (source 'import': those rows already are the sheet's rows;
// the pull links them instead of appending copies).
// Repeated edits of one record fold into one pending row (pending_key); the drain reads the record's state at drain
// time, so it always writes the latest values. A 'void' (the record was deleted in the app) replaces a pending upsert.
const SKIP_SOURCES = new Set(['sheet', 'import']);
export const ENTITIES = ['job', 'cost', 'ap', 'ar'];

let kick = null; // set by sheet-sync.js: (scope) => void, an after-commit in-process drain (spec rev 2 item 3)
export function onQueued(fn) { kick = fn; }

export async function queueSync(db, scope, entity, entityId, { op = 'upsert', source = 'app', payload = null } = {}) {
  if (SKIP_SOURCES.has(source) || !ENTITIES.includes(entity) || entityId == null) return false;
  // The table may be missing on a database that has not run 114 yet: never let the outbox break a job write.
  const on = await db.get('SELECT enabled FROM field_sync_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]).catch(() => null);
  if (!on || !Number(on.enabled)) return false;
  await db.run(`INSERT INTO field_sync_outbox (workspace_id, project_id, entity, entity_id, op, payload, pending_key, state)
    VALUES (?,?,?,?,?,?,?, 'pending')
    ON DUPLICATE KEY UPDATE op=VALUES(op), payload=COALESCE(VALUES(payload), payload), version=version+1, state='pending', last_error=''`,
  [scope.workspaceId, scope.projectId, entity, Number(entityId), op, payload == null ? null : JSON.stringify(payload), `${entity}:${Number(entityId)}`]);
  if (kick && typeof db.after === 'function') db.after(() => kick({ workspaceId: scope.workspaceId, projectId: scope.projectId }));
  return true;
}
