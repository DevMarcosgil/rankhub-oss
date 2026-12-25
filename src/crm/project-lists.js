// src/crm/project-lists.js - W10.9 D-A1-063 (GHL parity: project management), built for the team's own jobs: a Project List is one body of
// work ("Johnson roof tear-off", "Spring open houses") and its items move across four fixed columns: To do, In progress, Waiting, Done.
// Team only: nothing here sends a message, calls a service, uses AI or deletes a row (lists and items are archived). Money never appears.
// Behind config.crm.projectLists (CRM_PROJECT_LISTS); off, the page and the tool do not exist. Migrations 477 (lists) and 478 (items).
// Privacy: a private list is seen only by its maker and by owners and admins; anyone else gets 404, never the row.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail, str, idOf } from './store.js';
import { requireContactOwn, contactOwnSql } from '../field/job-access.js';

export const projectListsOn = () => config.crm?.projectLists === true;
export const STATUSES = ['todo', 'doing', 'waiting', 'done'];
export const STATUS_LABELS = { todo: 'To do', doing: 'In progress', waiting: 'Waiting', done: 'Done' };
const isAdmin = (s) => ['owner', 'admin'].includes(s.role);
const canWrite = (s) => ['owner', 'admin', 'member'].includes(s.role);
const needWrite = (s) => { if (!canWrite(s)) fail(403, 'Your login can view project lists but not change them.'); };
const flag = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);
const log = (s, action, id, detail) => q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)', [s.workspaceId, s.projectId, s.userId ?? null, action, id ?? null, String(detail || '').slice(0, 500)]);

// A private list's name and item titles never go into crm_activity (the CRM page shows that feed to every login of the project).
const safe = (l, text) => (Number(l?.private) ? 'private list' : text);

// The SQL fragment and args that hide other people's private lists.
const visible = (s, alias = '') => (isAdmin(s) ? { sql: '', args: [] } : { sql: ` AND (${alias}private=0 OR ${alias}created_by=?)`, args: [s.userId ?? 0] });

export const listOut = (l) => ({ id: Number(l.id), name: l.name, private: !!Number(l.private), mine: l.created_by != null && Number(l.created_by) === Number(l.me ?? -1), archived: !!l.archived_at, created_at: l.created_at });

export async function listLists(s, { archived = false } = {}) {
  const v = visible(s, 'l.');
  const rows = await q(`SELECT l.*, (SELECT COUNT(*) FROM crm_project_items i WHERE i.list_id=l.id AND i.workspace_id=l.workspace_id AND i.project_id=l.project_id AND i.archived_at IS NULL AND i.status<>'done') AS open_items,
      (SELECT COUNT(*) FROM crm_project_items i WHERE i.list_id=l.id AND i.workspace_id=l.workspace_id AND i.project_id=l.project_id AND i.archived_at IS NULL AND i.status='done') AS done_items,
      (SELECT COUNT(*) FROM crm_project_items i WHERE i.list_id=l.id AND i.workspace_id=l.workspace_id AND i.project_id=l.project_id AND i.archived_at IS NULL AND i.status<>'done' AND i.due_date IS NOT NULL AND i.due_date < CURDATE()) AS overdue
    FROM crm_project_lists l WHERE l.workspace_id=? AND l.project_id=? AND l.archived_at IS ${archived ? 'NOT ' : ''}NULL${v.sql} ORDER BY l.id DESC LIMIT 200`, [s.workspaceId, s.projectId, ...v.args]);
  return rows.map((l) => ({ ...listOut({ ...l, me: s.userId }), open_items: Number(l.open_items), done_items: Number(l.done_items), overdue: Number(l.overdue) }));
}
export async function readList(s, id) {
  const v = visible(s);
  const l = await one(`SELECT * FROM crm_project_lists WHERE id=? AND workspace_id=? AND project_id=?${v.sql}`, [idOf(id, 'List'), s.workspaceId, s.projectId, ...v.args]);
  if (!l) fail(404, 'List not found');
  return l;
}
export async function saveList(s, input) {
  needWrite(s);
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  if (input.list_id) {
    const l = await readList(s, input.list_id);
    if (!isAdmin(s) && Number(l.created_by) !== Number(s.userId)) fail(403, 'Only the maker of a list or an admin can change it.');
    const priv = input.private === undefined ? (Number(l.private) ? 1 : 0) : (flag(input.private) ? 1 : 0); // a rename that does not send `private` keeps it
    await q('UPDATE crm_project_lists SET name=?, private=? WHERE id=? AND workspace_id=? AND project_id=?', [name, priv, l.id, s.workspaceId, s.projectId]);
    return { id: Number(l.id) };
  }
  const r = await q('INSERT INTO crm_project_lists (workspace_id, project_id, name, private, created_by) VALUES (?,?,?,?,?)', [s.workspaceId, s.projectId, name, flag(input.private) ? 1 : 0, s.userId ?? null]);
  await log(s, 'project_list.created', r.insertId, flag(input.private) ? 'private list' : name);
  return { id: Number(r.insertId) };
}
export async function archiveList(s, input) {
  needWrite(s);
  const l = await readList(s, input.list_id);
  if (!isAdmin(s) && Number(l.created_by) !== Number(s.userId)) fail(403, 'Only the maker of a list or an admin can archive it.');
  const on = ['0', 'false', 'off', false, 0].includes(input.archived) ? null : new Date();
  await q('UPDATE crm_project_lists SET archived_at=? WHERE id=? AND workspace_id=? AND project_id=?', [on, l.id, s.workspaceId, s.projectId]);
  return { archived: !!on };
}

const dueOf = (v) => {
  const t = String(v ?? '').trim();
  if (!t) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) fail(400, 'Due date must look like 2026-12-31');
  const [y, m, d] = t.split('-').map(Number);
  if (new Date(Date.UTC(y, m - 1, d)).getUTCDate() !== d) fail(400, 'That date does not exist');
  return t;
};
async function assigneeOf(s, v) {
  if (v == null || v === '') return null;
  const u = await one('SELECT id FROM users WHERE id=? AND workspace_id=?', [idOf(v, 'Assignee'), s.workspaceId]);
  if (!u) fail(404, 'No such person in this workspace');
  return Number(u.id);
}
async function contactOf(s, v) {
  if (v == null || v === '') return null;
  const c = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(v, 'Contact'), s.workspaceId, s.projectId]);
  if (!c) fail(404, 'No such contact in this project');
  await requireContactOwn(s, c.id, undefined, 'No such contact in this project'); // W1.7 D-A1-129: a login limited to its own contacts gets the same 404
  return Number(c.id);
}
const statusOf = (v, dflt = 'todo') => (v == null || v === '' ? dflt : STATUSES.includes(String(v)) ? String(v) : fail(400, `Status must be one of ${STATUSES.join(', ')}`));

export async function readItem(s, id, { archived = false } = {}) {
  const it = await one(`SELECT * FROM crm_project_items WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS ${archived ? 'NOT ' : ''}NULL`, [idOf(id, 'Item'), s.workspaceId, s.projectId]);
  if (!it) fail(404, 'Item not found');
  const l = await readList(s, it.list_id); // a private list hides its items too
  Object.defineProperty(it, 'list', { value: l, enumerable: false });
  return it;
}
export async function saveItem(s, input) {
  needWrite(s);
  if (input.item_id) {
    const it = await readItem(s, input.item_id);
    const status = statusOf(input.status, it.status);
    // A field that is missing from the input keeps its stored value; one sent empty is cleared.
    const sets = { status, done_at: status === 'done' ? (it.done_at || new Date()) : null };
    if (input.title !== undefined) sets.title = str(input.title, { max: 200, min: 1, label: 'Title' });
    if (input.notes !== undefined) sets.notes = str(input.notes, { max: 4000, label: 'Notes' }) || null;
    if (input.assignee_id !== undefined) sets.assignee_id = await assigneeOf(s, input.assignee_id);
    if (input.due_date !== undefined) sets.due_date = dueOf(input.due_date);
    if (input.contact_id !== undefined) sets.contact_id = await contactOf(s, input.contact_id);
    const keys = Object.keys(sets);
    await q(`UPDATE crm_project_items SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...keys.map((k) => sets[k]), it.id, s.workspaceId, s.projectId]);
    return { id: Number(it.id) };
  }
  const title = str(input.title, { max: 200, min: 1, label: 'Title' });
  const notes = str(input.notes, { max: 4000, label: 'Notes' });
  const l = await readList(s, input.list_id);
  if (l.archived_at) fail(409, 'This list is archived. Bring it back to add items.');
  const status = statusOf(input.status);
  const r = await q('INSERT INTO crm_project_items (workspace_id, project_id, list_id, title, notes, status, assignee_id, due_date, contact_id, created_by, done_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [s.workspaceId, s.projectId, l.id, title, notes || null, status, await assigneeOf(s, input.assignee_id), dueOf(input.due_date), await contactOf(s, input.contact_id), s.userId ?? null, status === 'done' ? new Date() : null]);
  await log(s, 'project_item.created', r.insertId, safe(l, `${title} on ${l.name}`));
  return { id: Number(r.insertId) };
}
// The one-tap move between columns (a phone tap on the board).
export async function moveItem(s, input) {
  needWrite(s);
  const it = await readItem(s, input.item_id);
  const status = statusOf(input.status, '');
  if (!status) fail(400, 'Choose a column');
  await q('UPDATE crm_project_items SET status=?, done_at=? WHERE id=? AND workspace_id=? AND project_id=?', [status, status === 'done' ? (it.done_at || new Date()) : null, it.id, s.workspaceId, s.projectId]);
  if (status !== it.status) await log(s, 'project_item.moved', it.id, safe(it.list, `${it.title}: ${STATUS_LABELS[it.status]} to ${STATUS_LABELS[status]}`));
  return { id: Number(it.id), status };
}
// Removing an item hides it; the row stays. archived=0 brings it back.
export async function archiveItem(s, input) {
  needWrite(s);
  const restore = ['0', 'false', 'off', false, 0].includes(input.archived);
  const it = await readItem(s, input.item_id, { archived: restore });
  await q(`UPDATE crm_project_items SET archived_at=${restore ? 'NULL' : 'NOW(3)'} WHERE id=? AND workspace_id=? AND project_id=?`, [it.id, s.workspaceId, s.projectId]);
  await log(s, restore ? 'project_item.restored' : 'project_item.archived', it.id, safe(it.list, it.title));
  return { archived: !restore };
}
// The removed items of one list, newest first, so a mistaken Remove can be undone.
export async function removedItems(s, listId) {
  const l = await readList(s, listId);
  return (await q('SELECT id, title, status, archived_at FROM crm_project_items WHERE workspace_id=? AND project_id=? AND list_id=? AND archived_at IS NOT NULL ORDER BY archived_at DESC, id DESC LIMIT 100', [s.workspaceId, s.projectId, l.id]))
    .map((r) => ({ id: Number(r.id), title: r.title, status: r.status }));
}

export async function board(s, listId, { mine = false } = {}) {
  const l = await readList(s, listId);
  const where = ['i.workspace_id=?', 'i.project_id=?', 'i.list_id=?', 'i.archived_at IS NULL'];
  const args = [s.workspaceId, s.projectId, l.id];
  if (mine) { where.push('i.assignee_id=?'); args.push(s.userId ?? 0); }
  const own = await contactOwnSql(s, 'c'); // a login limited to its own contacts sees a blank name for the others
  const rows = await q(`SELECT i.*, COALESCE(u.name, u.email) AS assignee, c.name AS contact_name FROM crm_project_items i
    LEFT JOIN users u ON u.id=i.assignee_id AND u.workspace_id=i.workspace_id LEFT JOIN crm_contacts c ON c.id=i.contact_id AND c.workspace_id=i.workspace_id AND c.project_id=i.project_id${own.sql}
    WHERE ${where.join(' AND ')} ORDER BY i.due_date IS NULL, i.due_date, i.id LIMIT 500`, [...own.args, ...args]);
  const today = new Date().toISOString().slice(0, 10);
  const columns = STATUSES.map((k) => ({ key: k, label: STATUS_LABELS[k], items: [] }));
  for (const r of rows) {
    const due = r.due_date ? (r.due_date instanceof Date ? r.due_date.toISOString().slice(0, 10) : String(r.due_date).slice(0, 10)) : null;
    columns.find((c) => c.key === r.status)?.items.push({ id: Number(r.id), title: r.title, notes: r.notes || '', status: r.status, assignee_id: r.assignee_id == null ? null : Number(r.assignee_id), assignee: r.assignee || '', due_date: due, overdue: !!due && r.status !== 'done' && due < today, contact_id: r.contact_id == null ? null : Number(r.contact_id), contact_name: r.contact_name || '' });
  }
  return { list: listOut({ ...l, me: s.userId }), columns, total: rows.length };
}
export const teamMembers = (s) => q('SELECT id, COALESCE(name, email) AS name FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY id LIMIT 100', [s.workspaceId]);
// The default screen: what is on MY plate across every list I can see, soonest due first (open items only).
export async function myItems(s, limit = 30) {
  const v = visible(s, 'l.');
  const rows = await q(`SELECT i.id, i.title, i.status, i.due_date, i.list_id, l.name AS list_name FROM crm_project_items i JOIN crm_project_lists l ON l.id=i.list_id AND l.workspace_id=i.workspace_id AND l.project_id=i.project_id
    WHERE i.workspace_id=? AND i.project_id=? AND i.assignee_id=? AND i.archived_at IS NULL AND i.status<>'done' AND l.archived_at IS NULL${v.sql} ORDER BY i.due_date IS NULL, i.due_date, i.id LIMIT ${Math.max(1, Math.min(100, Number(limit) || 30))}`, [s.workspaceId, s.projectId, s.userId ?? 0, ...v.args]);
  const today = new Date().toISOString().slice(0, 10);
  return rows.map((r) => { const due = r.due_date ? (r.due_date instanceof Date ? r.due_date.toISOString().slice(0, 10) : String(r.due_date).slice(0, 10)) : null; return { id: Number(r.id), title: r.title, status: r.status, status_label: STATUS_LABELS[r.status], due_date: due, overdue: !!due && due < today, list_id: Number(r.list_id), list_name: r.list_name }; });
}
