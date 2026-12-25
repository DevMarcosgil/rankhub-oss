// Saved and shared inbox views (GHL parity lane 2, GHL-040). A view is a named filter set. Private views belong to one
// person; shared views are visible to everyone in the workspace. Only the owner of a view, or a workspace owner/admin,
// can change or delete it. Every query is scoped by workspace_id.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { cleanFilters, parseStoredFilters, canEditView, MAX_PRIVATE_VIEWS, MAX_SHARED_VIEWS } from './view-rules.js';

const shape = (r, userId) => ({ id: Number(r.id), name: r.name, shared: !!r.shared, owner_user_id: r.owner_user_id, owner_name: r.owner_name || '', mine: Number(r.owner_user_id) === Number(userId), filters: parseStoredFilters(r.filters) });

export async function listViews(scope) {
  const rows = await q(`SELECT w.*, u.name AS owner_name FROM crm_inbox_views w LEFT JOIN users u ON u.id=w.owner_user_id AND u.workspace_id=w.workspace_id
    WHERE w.workspace_id=? AND (w.shared=1 OR w.owner_user_id=?) ORDER BY w.shared, w.name LIMIT 150`, [scope.workspaceId, scope.userId ?? 0]);
  return rows.map((r) => shape(r, scope.userId));
}

// A view the person may see: their own, or shared in this workspace. Anything else is "not found".
export async function readView(scope, id) {
  const r = await one('SELECT * FROM crm_inbox_views WHERE id=? AND workspace_id=? AND (shared=1 OR owner_user_id=?)', [idOf(id, 'View'), scope.workspaceId, scope.userId ?? 0]);
  if (!r) fail(404, 'View not found');
  return shape(r, scope.userId);
}

const flag = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);

export async function saveView(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'View name' });
  const shared = flag(input.shared) ? 1 : 0;
  const filters = JSON.stringify(cleanFilters(input));
  return tx(async (db) => {
    if (input.view_id) {
      const v = await db.get('SELECT * FROM crm_inbox_views WHERE id=? AND workspace_id=? AND (shared=1 OR owner_user_id=?) FOR UPDATE', [idOf(input.view_id, 'View'), scope.workspaceId, scope.userId ?? 0]);
      if (!v) fail(404, 'View not found');
      if (!canEditView(v, scope.userId, scope.role)) fail(403, 'Only the person who made this view, or an admin, can change it');
      await db.run('UPDATE crm_inbox_views SET name=?, shared=?, filters=? WHERE id=? AND workspace_id=?', [name, shared, filters, v.id, scope.workspaceId]);
      await activity(db, scope, 'inbox_view.updated', v.id, name);
      return { id: v.id };
    }
    const dup = await db.get('SELECT id FROM crm_inbox_views WHERE workspace_id=? AND owner_user_id=? AND name=?', [scope.workspaceId, scope.userId ?? 0, name]);
    if (dup) fail(409, 'You already have a view with that name');
    const own = Number((await db.get('SELECT COUNT(*) AS n FROM crm_inbox_views WHERE workspace_id=? AND owner_user_id=? AND shared=0', [scope.workspaceId, scope.userId ?? 0])).n);
    const all = Number((await db.get('SELECT COUNT(*) AS n FROM crm_inbox_views WHERE workspace_id=? AND shared=1', [scope.workspaceId])).n);
    if (!shared && own >= MAX_PRIVATE_VIEWS) fail(400, `Keep up to ${MAX_PRIVATE_VIEWS} private views`);
    if (shared && all >= MAX_SHARED_VIEWS) fail(400, `Keep up to ${MAX_SHARED_VIEWS} shared views`);
    const r = await db.run('INSERT INTO crm_inbox_views (workspace_id, owner_user_id, name, shared, filters) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.userId ?? 0, name, shared, filters]);
    await activity(db, scope, 'inbox_view.created', r.insertId, `${name}${shared ? ' (shared)' : ''}`);
    return { id: r.insertId };
  });
}

export async function deleteView(scope, input) {
  return tx(async (db) => {
    const v = await db.get('SELECT * FROM crm_inbox_views WHERE id=? AND workspace_id=? AND (shared=1 OR owner_user_id=?) FOR UPDATE', [idOf(input.view_id, 'View'), scope.workspaceId, scope.userId ?? 0]);
    if (!v) fail(404, 'View not found');
    if (!canEditView(v, scope.userId, scope.role)) fail(403, 'Only the person who made this view, or an admin, can delete it');
    await db.run('DELETE FROM crm_inbox_views WHERE id=? AND workspace_id=?', [v.id, scope.workspaceId]);
    await activity(db, scope, 'inbox_view.deleted', v.id, v.name);
    return { deleted: true };
  });
}
