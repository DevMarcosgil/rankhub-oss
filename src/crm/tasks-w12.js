// src/crm/tasks-w12.js — W1.2 tasks: internal tasks, several assignees, comments, formatted descriptions, series edit/delete,
// a trash with restore, bulk actions on ticked tasks, and the task board. Built on tasks-extra.js (one place a task row is born)
// and store.js. Every query carries workspace and project; an assigned-only login never reaches a task on a job it may not see.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, deletedActivity, quoted, taskVisibilitySql, confirmDelete } from './store.js';
import { notify } from './notifications.js';
import * as tk from './tasks-extra.js';
import { logRun, logFailure, trashPut, insertRow, restoreEntry, listTrash } from './bulk-runs.js';
import { inspectBulkIds } from './bulk-ids.js';

export const MAX_ASSIGNEES = 10;
export const BULK_TASKS_MAX = 500;
export const BOARD_STATUSES = [['todo', 'To do'], ['doing', 'In progress'], ['done', 'Done']];
export const BOARD_GROUPS = ['status', 'assignee', 'priority'];
const flag = v => ['1', 'true', 'on', true, 1].includes(v);
const arr = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const idsOf = v => [...new Set(arr(v).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];

// ---------- formatted descriptions (D-A1-059) ----------
// A small allow-list: bold, italic, underline, lists, paragraphs, line breaks and http/https/mailto links. Everything else is dropped as
// text, and the result is rebuilt tag by tag, so what is stored or shown can never carry a script, an event handler or a style.
const TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'p', 'br', 'a']);
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
export function richHtml(src) {
  const s = String(src ?? '');
  if (!s.includes('<')) return esc(unesc(s)).replace(/\r?\n/g, '<br>');
  const out = []; const open = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s[^<>]*)?)\/?>|([^<]+)|</g;
  let m;
  while ((m = re.exec(s))) {
    if (m[4] !== undefined) { out.push(esc(unesc(m[4]))); continue; }
    if (!m[2]) { out.push('&lt;'); continue; }
    const tag = m[2].toLowerCase();
    if (!TAGS.has(tag)) continue;
    if (m[1]) { const i = open.lastIndexOf(tag); if (i >= 0) { while (open.length > i) out.push(`</${open.pop()}>`); } continue; }
    if (tag === 'br') { out.push('<br>'); continue; }
    if (tag === 'a') {
      const href = /href\s*=\s*"([^"]*)"|href\s*=\s*'([^']*)'/i.exec(m[3] || '');
      const url = unesc(href?.[1] ?? href?.[2] ?? '').trim();
      if (!/^(https?:\/\/|mailto:)[^\s<>"']+$/i.test(url)) continue;
      out.push(`<a href="${esc(url)}" rel="noopener noreferrer" target="_blank">`); open.push('a'); continue;
    }
    out.push(`<${tag}>`); open.push(tag);
  }
  while (open.length) out.push(`</${open.pop()}>`);
  return out.join('');
}
// The text a formatted description holds, for a card or a list.
export const plainText = html => unesc(String(html ?? '').replace(/<br\s*\/?>|<\/(p|li)>/gi, ' ').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

// ---------- reading one task the login may see ----------
async function taskRow(db, scope, id, { lock = false } = {}) {
  const vis = await taskVisibilitySql(scope, 't', 'p');
  const t = await db.get(`SELECT t.* FROM crm_tasks t LEFT JOIN crm_tasks p ON p.id=t.parent_task_id WHERE t.id=? AND t.workspace_id=? AND t.project_id=?${vis.sql}${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Task'), scope.workspaceId, scope.projectId, ...vis.args]);
  if (!t) fail(404, 'Task not found');
  return t;
}
const canDelete = (t, scope, manager) => manager || t.assignee_id === (scope.userId ?? -1) || t.created_by === (scope.userId ?? -2);

// ---------- several assignees (D-A1-014) ----------
export function assigneeIdsOf(input) { return input.assignee_ids === undefined ? undefined : idsOf(input.assignee_ids); }
export async function setAssignees(db, scope, task, ids, { already = [] } = {}) {
  if (ids.length > MAX_ASSIGNEES) fail(400, `A task can have up to ${MAX_ASSIGNEES} people on it`);
  if (ids.length) {
    const ok = await db.all(`SELECT id FROM users WHERE workspace_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]);
    if (ok.length !== ids.length) fail(400, 'Everyone on a task must belong to this workspace');
  }
  const before = new Set((await db.all('SELECT user_id FROM crm_task_assignees WHERE task_id=? AND workspace_id=?', [task.id, scope.workspaceId])).map(r => r.user_id));
  await db.run('DELETE FROM crm_task_assignees WHERE task_id=? AND workspace_id=?', [task.id, scope.workspaceId]);
  for (const u of ids) await db.run('INSERT INTO crm_task_assignees (task_id, workspace_id, project_id, user_id) VALUES (?,?,?,?)', [task.id, scope.workspaceId, scope.projectId, u]);
  await db.run('UPDATE crm_tasks SET assignee_id=? WHERE id=? AND workspace_id=?', [ids[0] ?? null, task.id, scope.workspaceId]);
  const fresh = ids.filter(u => !before.has(u) && u !== scope.userId && !already.includes(u));
  if (fresh.length) await notify(scope, fresh, { kind: 'task_assigned', title: `Task assigned: ${task.title}`, url: `/crm/tasks?project=${scope.projectId}&task=${task.id}` }, { db });
  return ids;
}
export async function assigneesOf(scope, taskId) {
  return q('SELECT u.id, u.name, u.email FROM crm_task_assignees a JOIN users u ON u.id=a.user_id AND u.workspace_id=a.workspace_id WHERE a.task_id=? AND a.workspace_id=? ORDER BY u.name, u.id', [taskId, scope.workspaceId]);
}

// ---------- create / update on top of tasks-extra ----------
// Saving the core fields, people, board state and rich text is one owner action.
// Validation in any of these steps must roll back the write and its reminders.
async function saveTask(scope, input, created) {
  const ids = assigneeIdsOf(input);
  const statusIn = input.board_status;
  return tx(async db => {
    if (!created) await taskRow(db, scope, input.task_id, { lock: true });
    const fields = ids ? { ...input, assignee_id: ids[0] ?? '' } : input;
    const base = created ? await tk.createTaskFull(scope, fields, db) : await tk.updateTaskFull(scope, fields, db);
    const t = await taskRow(db, scope, base.id);
    if (ids !== undefined) await setAssignees(db, scope, t, ids, { already: created && t.assignee_id ? [t.assignee_id] : [] });
    else if (!created && input.assignee_id !== undefined) await setAssignees(db, scope, t, input.assignee_id === '' || input.assignee_id == null ? [] : [idOf(input.assignee_id, 'Assignee')]);
    else if (created && t.assignee_id) await setAssignees(db, scope, t, [t.assignee_id], { already: [t.assignee_id] });
    if (statusIn !== undefined && statusIn !== '') {
      if (!['todo', 'doing'].includes(statusIn)) fail(400, 'Status is todo or doing (done is completing the task)');
      await db.run('UPDATE crm_tasks SET board_status=? WHERE id=? AND workspace_id=? AND project_id=?', [statusIn, t.id, scope.workspaceId, scope.projectId]);
    }
    if (input.description !== undefined) {
      const clean = richHtml(input.description);
      await db.run('UPDATE crm_tasks SET description=? WHERE id=? AND workspace_id=? AND project_id=?', [clean ? clean.slice(0, 5000) : null, t.id, scope.workspaceId, scope.projectId]);
    }
    const result = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=?', [t.id, scope.workspaceId, scope.projectId]);
    return created ? result : { ...result, dueChanged: base.dueChanged };
  });
}
export async function createTask(scope, input) {
  return saveTask(scope, input, true);
}
export async function updateTask(scope, input) {
  return saveTask(scope, input, false);
}

// ---------- comments (D-A1-062) ----------
export async function listComments(scope, taskId) {
  await taskRow({ get: one }, scope, taskId);
  return q('SELECT c.id, c.user_id, c.body, c.created_at, u.name AS author FROM crm_task_comments c LEFT JOIN users u ON u.id=c.user_id AND u.workspace_id=c.workspace_id WHERE c.task_id=? AND c.workspace_id=? AND c.project_id=? ORDER BY c.id', [idOf(taskId, 'Task'), scope.workspaceId, scope.projectId]);
}
export async function addComment(scope, input) {
  const body = str(input.body, { max: 2000, min: 1, label: 'Comment' });
  return tx(async db => {
    const t = await taskRow(db, scope, input.task_id, { lock: true });
    const r = await db.run('INSERT INTO crm_task_comments (workspace_id, project_id, task_id, user_id, body) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, t.id, scope.userId ?? null, body]);
    await activity(db, scope, 'task.commented', t.id, t.title);
    const others = (await db.all('SELECT user_id FROM crm_task_assignees WHERE task_id=? AND workspace_id=?', [t.id, scope.workspaceId])).map(x => x.user_id).filter(u => u !== scope.userId);
    if (others.length) await notify(scope, others, { kind: 'task_assigned', title: `New comment on: ${t.title}`, body: body.slice(0, 120), url: `/crm/tasks?project=${scope.projectId}&task=${t.id}` }, { db });
    return { id: Number(r.insertId), task_id: t.id };
  });
}
export async function deleteComment(scope, input, { manager = false } = {}) {
  return tx(async db => {
    const c = await db.get('SELECT * FROM crm_task_comments WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.comment_id, 'Comment'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Comment not found');
    await taskRow(db, scope, c.task_id);
    if (!manager && c.user_id !== (scope.userId ?? -1)) fail(403, 'Only an owner or admin, or the person who wrote it, can delete a comment.');
    await db.run('DELETE FROM crm_task_comments WHERE id=? AND workspace_id=?', [c.id, scope.workspaceId]);
    return { deleted: true, id: c.id };
  });
}

// ---------- trash and restore (D-A1-007, D-A1-060) ----------
async function trashTask(db, scope, t) {
  const subs = await db.all('SELECT * FROM crm_tasks WHERE parent_task_id=? AND workspace_id=?', [t.id, scope.workspaceId]);
  const all = [t, ...subs];
  const assignees = await db.all(`SELECT * FROM crm_task_assignees WHERE workspace_id=? AND task_id IN (${all.map(() => '?').join(',')})`, [scope.workspaceId, ...all.map(x => x.id)]);
  const comments = await db.all(`SELECT * FROM crm_task_comments WHERE workspace_id=? AND task_id IN (${all.map(() => '?').join(',')})`, [scope.workspaceId, ...all.map(x => x.id)]);
  const id = await trashPut(db, scope, 'task', t.id, t.title, { tasks: all, assignees, comments });
  // A deliberate deletion must survive the recovery sweep. Keep the active
  // rule on the trashed row itself so Restore resumes it.
  for (const task of all) {
    if (task.series_id && !task.completed_at) {
      await db.run('UPDATE crm_tasks SET recurrence=NULL WHERE workspace_id=? AND project_id=? AND series_id=? AND id<? AND completed_at IS NOT NULL AND recurrence IS NOT NULL', [scope.workspaceId, scope.projectId, task.series_id, task.id]);
    }
  }
  const ids = all.map(x => x.id); const ph = ids.map(() => '?').join(',');
  await db.run(`DELETE FROM crm_task_assignees WHERE workspace_id=? AND task_id IN (${ph})`, [scope.workspaceId, ...ids]);
  await db.run(`DELETE FROM crm_task_comments WHERE workspace_id=? AND task_id IN (${ph})`, [scope.workspaceId, ...ids]);
  await db.run(`DELETE FROM crm_tasks WHERE workspace_id=? AND id IN (${ph})`, [scope.workspaceId, ...ids]);
  return { trash_id: id, subtasks: subs.length };
}
export const TRASH_HANDLERS = {
  async task(db, scope, p) {
    for (const t of p.tasks) {
      if (t.workspace_id !== scope.workspaceId || t.project_id !== scope.projectId) fail(409, 'This deleted item cannot be restored');
      if (await db.get('SELECT id FROM crm_tasks WHERE id=? AND workspace_id=?', [t.id, scope.workspaceId])) fail(409, 'That task already exists');
      if (t.contact_id && !await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND deleted_at IS NULL', [t.contact_id, scope.workspaceId])) fail(409, 'The contact on this task was deleted; restore the contact first');
    }
    for (const t of p.tasks) await insertRow(db, 'crm_tasks', t);
    for (const a of p.assignees) if (await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [a.user_id, scope.workspaceId])) await insertRow(db, 'crm_task_assignees', a);
    for (const c of p.comments) await insertRow(db, 'crm_task_comments', c);
  },
};
export async function restoreTask(scope, input) { return tx(db => restoreEntry(db, scope, input.trash_id, TRASH_HANDLERS)); }
export const listDeletedTasks = (scope) => listTrash(scope, 'task');

// A single delete (the Tasks page row button) now keeps a copy in the trash, so it can be restored.
export async function deleteTaskKeep(scope, input, { manager = false } = {}) {
  confirmDelete(input);
  return tx(async db => {
    const t = await taskRow(db, scope, input.task_id, { lock: true });
    if (!canDelete(t, scope, manager)) fail(403, 'Only an owner or admin, or the person the task is assigned to or who created it, can delete it.');
    const r = await trashTask(db, scope, t);
    await deletedActivity(db, scope, 'task.deleted', t.id, `task ${quoted(t.title)}${r.subtasks ? ` and ${r.subtasks} subtask${r.subtasks === 1 ? '' : 's'}` : ''}`);
    return { deleted: true, id: t.id, subtasks: r.subtasks };
  });
}

// ---------- series (D-A1-060) ----------
async function seriesRows(db, scope, t, { openOnly = true } = {}) {
  if (!t.series_id) return [t];
  return db.all(`SELECT * FROM crm_tasks WHERE workspace_id=? AND project_id=? AND series_id=? ${openOnly ? 'AND completed_at IS NULL' : ''} ORDER BY id`, [scope.workspaceId, scope.projectId, t.series_id]);
}
export async function editSeries(scope, input) {
  return tx(async db => {
    const t = await taskRow(db, scope, input.task_id, { lock: true });
    const rows = await seriesRows(db, scope, t);
    const sets = []; const args = [];
    if (input.title !== undefined) { sets.push('title=?'); args.push(str(input.title, { max: 160, min: 1, label: 'Title' })); }
    if (input.priority !== undefined) { if (!tk.PRIORITIES.includes(input.priority)) fail(400, 'Priority must be low, normal or high'); sets.push('priority=?'); args.push(input.priority); }
    if (input.description !== undefined) { sets.push('description=?'); args.push(richHtml(input.description).slice(0, 5000) || null); }
    if (input.task_type_id !== undefined) { sets.push('task_type_id=?'); args.push(await tk.typeRow(db, scope, input.task_type_id)); }
    const ids = assigneeIdsOf(input);
    if (!sets.length && ids === undefined) fail(400, 'Choose something to change');
    for (const r of rows) {
      if (sets.length) await db.run(`UPDATE crm_tasks SET ${sets.join(', ')} WHERE id=? AND workspace_id=?`, [...args, r.id, scope.workspaceId]);
      if (ids !== undefined) await setAssignees(db, scope, r, ids);
    }
    await activity(db, scope, 'task.series_updated', t.id, `${t.title} (${rows.length} open)`);
    return { updated: rows.length };
  });
}
export async function deleteSeries(scope, input, { manager = false } = {}) {
  confirmDelete(input);
  return tx(async db => {
    const t = await taskRow(db, scope, input.task_id, { lock: true });
    const rows = await seriesRows(db, scope, t);
    for (const r of rows) if (!canDelete(r, scope, manager)) fail(403, 'Only an owner or admin, or the person a task is assigned to or who created it, can delete it.');
    for (const r of rows) await trashTask(db, scope, await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]));
    await deletedActivity(db, scope, 'task.series_deleted', t.id, `${rows.length} open task${rows.length === 1 ? '' : 's'} of the series ${quoted(t.title)}`);
    return { deleted: rows.length };
  });
}

// ---------- bulk actions on ticked tasks (F-114, D-A1-007) ----------
export const BULK_TASK_OPS = ['complete', 'reopen', 'assign', 'delete', 'priority', 'due'];
export async function bulkTasks(scope, input, { manager = false, gate = null } = {}) {
  // Strict ids (Tasks bugfix 2026-12-19): the lenient idsOf silently DROPPED bad
  // entries, so a list like [432, null] would act on 432 alone and [null, null]
  // reached the owner-approval queue (approval #189). Any null/garbage entry now
  // rejects the whole call before anything is touched.
  const checked = inspectBulkIds(input.ids ?? input['ids[]']);
  if (checked.error === 'invalid') fail(400, 'Every selected task id must be a number — nothing was changed');
  const ids = checked.ids || [];
  if (!ids.length || ids.length > BULK_TASKS_MAX) fail(400, `Select 1-${BULK_TASKS_MAX} tasks`);
  const op = BULK_TASK_OPS.includes(input.op) ? input.op : fail(400, 'Choose complete, reopen, assign, delete, priority or due');
  if (op === 'delete') confirmDelete(input);
  const assignChecked = op === 'assign' ? inspectBulkIds(input.assignee_ids ?? input.assignee_id) : null;
  if (assignChecked?.error === 'invalid') fail(400, 'Every assignee id must be a number — nothing was changed');
  const assignIds = assignChecked?.ids || [];
  if (op === 'assign' && !assignIds.length) fail(400, 'Choose who to assign');
  // Tasks overhaul: bulk priority + bulk due date. Due accepts a YYYY-MM-DD date, or '' to clear the date.
  const bulkPriority = op === 'priority' ? (tk.PRIORITIES.includes(input.priority) ? input.priority : fail(400, 'Priority must be low, normal or high')) : null;
  let bulkDue = null;
  if (op === 'due') {
    const raw = String(input.due_date ?? input.due_at ?? '').trim();
    if (raw === '') bulkDue = null;
    else { if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) fail(400, 'Due date must be YYYY-MM-DD, or blank to clear it'); bulkDue = new Date(`${raw}T12:00:00Z`); if (Number.isNaN(bulkDue.getTime())) fail(400, 'Due date is invalid'); }
  }
  try {
    const out = await tx(async db => {
      const vis = await taskVisibilitySql(scope, 't', 'p');
      const rows = await db.all(`SELECT t.* FROM crm_tasks t LEFT JOIN crm_tasks p ON p.id=t.parent_task_id WHERE t.workspace_id=? AND t.project_id=? AND t.id IN (${ids.map(() => '?').join(',')})${vis.sql} FOR UPDATE`, [scope.workspaceId, scope.projectId, ...ids, ...vis.args]);
      if (rows.length !== ids.length) fail(404, 'Some selected tasks were not found');
      if (gate) await gate(rows);
      let changed = 0;
      if (op === 'delete') {
        for (const t of rows) if (!canDelete(t, scope, manager)) fail(403, 'You can delete only tasks you made or are assigned to, unless you are an owner or admin.');
        for (const t of rows) { if (!await db.get('SELECT id FROM crm_tasks WHERE id=? AND workspace_id=?', [t.id, scope.workspaceId])) continue; await trashTask(db, scope, t); changed++; }
      } else if (op === 'assign') {
        for (const t of rows) { await setAssignees(db, scope, t, assignIds); changed++; }
      } else if (op === 'priority') {
        for (const t of rows) { if (t.priority === bulkPriority) continue; await db.run('UPDATE crm_tasks SET priority=? WHERE id=? AND workspace_id=? AND project_id=?', [bulkPriority, t.id, scope.workspaceId, scope.projectId]); changed++; }
      } else if (op === 'due') {
        for (const t of rows) { await db.run('UPDATE crm_tasks SET due_at=?, reminded_at=NULL WHERE id=? AND workspace_id=? AND project_id=?', [bulkDue, t.id, scope.workspaceId, scope.projectId]); changed++; }
      } else {
        for (const t of rows) {
          const done = op === 'complete';
          if (!!t.completed_at === done) continue;
          await tk.completeTaskFull(scope, { task_id: t.id, completed: done }, db);
          changed++;
        }
      }
      await logRun(db, scope, { kind: 'task', op, matched: rows.length, changed });
      await activity(db, scope, `bulk.tasks.${op}`, null, `${changed} of ${rows.length} task(s)`);
      return { op, matched: rows.length, changed, ids: rows.map(t => t.id) };
    });
    return out;
  } catch (e) { await logFailure(scope, 'task', op, e, ids.length); throw e; }
}

// ---------- the task board (D-A1-015) ----------
// Columns by status (To do, In progress, Done), by person, or by priority. Dragging a card sets that column's value.
export async function board(scope, { group = 'status', assignee_id, priority, type_id, job_id } = {}) {
  const g = BOARD_GROUPS.includes(group) ? group : 'status';
  const all = (await tk.listTasksFull(scope, { status: 'all', assignee_id, priority, type_id, job_id })).filter(t => !t.parent_task_id);
  const cardOf = t => ({ ...t, board_col: t.completed_at ? 'done' : t.board_status === 'doing' ? 'doing' : 'todo', description_text: plainText(t.description) });
  const cards = all.map(cardOf);
  let columns;
  if (g === 'status') columns = BOARD_STATUSES.map(([id, label]) => ({ id, label, cards: cards.filter(c => c.board_col === id) }));
  else if (g === 'priority') columns = ['high', 'normal', 'low'].map(id => ({ id, label: id[0].toUpperCase() + id.slice(1), cards: cards.filter(c => c.priority === id) }));
  else {
    const members = await q('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY name IS NULL, name, id LIMIT 200', [scope.workspaceId]);
    const have = new Set(cards.map(c => c.assignee_id).filter(Boolean));
    columns = [{ id: 'none', label: 'Nobody', cards: cards.filter(c => !c.assignee_id) }, ...members.filter(m => have.has(m.id)).map(m => ({ id: String(m.id), label: m.name || m.email, cards: cards.filter(c => c.assignee_id === m.id) }))];
  }
  return { group: g, columns, total: cards.length };
}
export async function moveTask(scope, input) {
  const g = BOARD_GROUPS.includes(input.group) ? input.group : 'status';
  const to = String(input.to ?? '');
  const t = await tx(db => taskRow(db, scope, input.task_id));
  if (g === 'status') {
    if (!BOARD_STATUSES.some(([k]) => k === to)) fail(400, 'Move a task to To do, In progress or Done');
    if (to === 'done') { if (!t.completed_at) await tk.completeTaskFull(scope, { task_id: t.id, completed: '1' }); }
    else {
      if (t.completed_at) await tk.completeTaskFull(scope, { task_id: t.id, completed: '0' });
      await q('UPDATE crm_tasks SET board_status=? WHERE id=? AND workspace_id=? AND project_id=?', [to, t.id, scope.workspaceId, scope.projectId]);
    }
  } else if (g === 'priority') {
    if (!tk.PRIORITIES.includes(to)) fail(400, 'Priority must be low, normal or high');
    await q('UPDATE crm_tasks SET priority=? WHERE id=? AND workspace_id=? AND project_id=?', [to, t.id, scope.workspaceId, scope.projectId]);
  } else {
    await tx(async db => { const row = await taskRow(db, scope, t.id, { lock: true }); await setAssignees(db, scope, row, to === 'none' || to === '' ? [] : [idOf(to, 'Assignee')]); });
  }
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'task.moved',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, t.id, `${t.title} -> ${g}:${to}`.slice(0, 250)]);
  return { id: t.id, group: g, to };
}

// One task with its people and comments, for the panel on the Tasks page. A login without jobs.view sees nothing of a task on a job.
export async function openTask(scope, id, perms = {}) {
  let t;
  try { t = await taskRow({ get: one }, scope, id); } catch (e) { if (e.crm) return null; throw e; }
  if (t.job_id && perms.jobs_view === false) return null;
  const contact = t.contact_id ? await one('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=?', [t.contact_id, scope.workspaceId]) : null;
  // Tasks overhaul: the detail page also carries subtasks, the task's own activity history, and its
  // linked document (invoice / estimate / proposal) and note, so one URL shows the whole task.
  const subtasks = await q('SELECT id, title, priority, due_at, completed_at, assignee_id FROM crm_tasks WHERE parent_task_id=? AND workspace_id=? AND project_id=? ORDER BY completed_at IS NOT NULL, due_at IS NULL, due_at, id', [t.id, scope.workspaceId, scope.projectId]);
  const activityRows = await q("SELECT a.action, a.detail, a.created_at, u.name AS actor FROM crm_activity a LEFT JOIN users u ON u.id=a.actor_id AND u.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND a.entity_id=? AND a.action LIKE 'task.%' ORDER BY a.id DESC LIMIT 50", [scope.workspaceId, scope.projectId, t.id]).catch(() => []);
  const document = t.document_id ? await one('SELECT id, kind, number, title, status FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [t.document_id, scope.workspaceId, scope.projectId]).catch(() => null) : null;
  const note = t.note_id ? await one('SELECT id, body, created_at FROM crm_notes WHERE id=? AND workspace_id=?', [t.note_id, scope.workspaceId]).catch(() => null) : null;
  return { task: t, contact, assignees: await assigneesOf(scope, t.id), comments: await listComments(scope, t.id), subtasks, activity: activityRows, document, note, series: t.series_id ? Number((await one("SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND series_id=? AND completed_at IS NULL", [scope.workspaceId, scope.projectId, t.series_id])).n) : 0 };
}
