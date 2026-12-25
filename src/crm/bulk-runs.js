// src/crm/bulk-runs.js — W1.2 (GHL-075, D-A1-007): the history of bulk runs, and the trash that makes a bulk delete reversible.
// A bulk run is one call that changes many records at once (the contact Bulk tab, deals, tasks, companies, records). Each writes one
// crm_bulk_runs row: what, on which kind of record, how many matched and changed, who, when and whether it finished.
// The trash keeps a deleted task, company, record, deal or pipeline as JSON in crm_trash (migration 343) and puts it back with its own id.
// Every query carries workspace and project; nothing here reads a tenant id from request input.
import { q } from '../db.js';
import { BULK_CONTACT_TRASH_KIND } from './bulk-contact-restore.js';
import { fail, idOf, activity, deleterName } from './store.js';

export const KINDS = ['contact', 'deal', 'task', 'company', 'record', 'tag', 'pipeline'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const revive = (_k, v) => (typeof v === 'string' && ISO.test(v) ? new Date(v) : v);

// One history row. `db` is the caller's transaction when it has one, so a run that rolls back leaves no row; a failed run is logged
// afterwards by logFailure with the error text.
export async function logRun(db, scope, { kind, op, detail = '', matched = 0, changed = 0, status = 'done', error = '' }) {
  const result = await db.run('INSERT INTO crm_bulk_runs (workspace_id, project_id, object_kind, op, detail, matched, changed, status, error, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, KINDS.includes(kind) ? kind : 'contact', String(op).slice(0, 32), String(detail).slice(0, 255), matched, changed, status, String(error).slice(0, 255), scope.userId ?? null]);
  return Number(result.insertId);
}
export async function logFailure(scope, kind, op, err, matched = 0) {
  try { await logRun({ run: q }, scope, { kind, op, matched, changed: 0, status: 'failed', error: err?.message || String(err) }); } catch { /* the history must never hide the real error */ }
}
// GHL parity W4.7 D-A3-093: status and kind filter the history (a value outside the lists is ignored). notDone keeps only the runs
// that did not finish cleanly (partial or failed): the error log.
export const RUN_STATUSES = ['done', 'partial', 'failed'];
export async function listRuns(scope, { limit = 50, status = '', kind = '', notDone = false } = {}) {
  const where = []; const args = [scope.workspaceId, scope.projectId];
  if (RUN_STATUSES.includes(status)) { where.push('AND r.status=?'); args.push(status); }
  if (KINDS.includes(kind)) { where.push('AND r.object_kind=?'); args.push(kind); }
  if (notDone) where.push("AND r.status<>'done'");
  const cap = notDone ? 1000 : 200;
  const rows = await q(`SELECT r.id, r.object_kind, r.op, r.detail, r.matched, r.changed, r.status, r.error, r.created_at, u.name AS by_name
    FROM crm_bulk_runs r LEFT JOIN users u ON u.id=r.created_by AND u.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? ${where.join(' ')} ORDER BY r.id DESC LIMIT ?`, [...args, Math.min(cap, Math.max(1, Number(limit) || 50))]);
  return rows.map(r => ({ ...r, matched: Number(r.matched), changed: Number(r.changed) }));
}

// ---------- trash ----------
const COLS_OK = /^[a-z][a-z0-9_]{0,40}$/;
export async function trashPut(db, scope, kind, entityId, label, payload) {
  const r = await db.run('INSERT INTO crm_trash (workspace_id, project_id, kind, entity_id, label, payload, deleted_by) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, kind, entityId, String(label ?? '').slice(0, 190), JSON.stringify(payload), scope.userId ?? null]);
  return Number(r.insertId);
}
export async function listTrash(scope, kind = null) {
  const rows = await q(`SELECT t.id, t.kind, t.entity_id, t.label, t.deleted_at, u.name AS by_name FROM crm_trash t LEFT JOIN users u ON u.id=t.deleted_by AND u.workspace_id=t.workspace_id
    WHERE t.workspace_id=? AND t.project_id=? AND t.restored_at IS NULL AND t.kind<>? ${kind ? 'AND t.kind=?' : ''} ORDER BY t.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, BULK_CONTACT_TRASH_KIND, ...(kind ? [kind] : [])]);
  return rows;
}
// Put a row back with the columns it had. A key that is not a plain column name is refused, so a stored payload can never inject SQL.
export async function insertRow(db, table, row) {
  const keys = Object.keys(row);
  if (!keys.length || keys.some(k => !COLS_OK.test(k))) fail(409, 'This deleted item cannot be restored');
  await db.run(`INSERT INTO ${table} (${keys.map(k => `\`${k}\``).join(',')}) VALUES (${keys.map(() => '?').join(',')})`, keys.map(k => row[k]));
}
export const rowOf = (r) => ({ ...r });
// Restores one trash entry through `handlers[kind](db, scope, payload)`, inside the caller's transaction.
export async function restoreEntry(db, scope, trashId, handlers) {
  const e = await db.get('SELECT * FROM crm_trash WHERE id=? AND workspace_id=? AND project_id=? AND restored_at IS NULL FOR UPDATE', [idOf(trashId, 'Deleted item'), scope.workspaceId, scope.projectId]);
  if (!e) fail(404, 'That deleted item was not found, or it was already restored');
  const h = handlers[e.kind];
  if (!h) fail(409, 'This kind of deleted item cannot be restored here');
  const payload = JSON.parse(e.payload, revive);
  await h(db, scope, payload, e);
  await db.run('UPDATE crm_trash SET restored_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [e.id, scope.workspaceId]);
  await activity(db, scope, `${e.kind}.restored`, e.entity_id, `Restored by ${await deleterName(db, scope)}: ${e.label}`);
  return { restored: true, kind: e.kind, id: Number(e.entity_id) };
}
