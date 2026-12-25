// src/crm/tasks-extra.js — JobNimbus batch 2 (migration 105): tasks beyond title + due date.
// Task types (per project list), priority, a task on a job, one level of subtasks, a recurrence rule that makes the
// next occurrence when one is completed, reminders (reminder_at: the crm_followup_due job flags the task then,
// nothing is sent), duplicate and complete-with-next, and the Upcoming grouping (today / this week / overdue).
// store.createTask stays the one place a task row is born (ownership, activity, the task_added event); this module
// runs it inside its own transaction and sets the 105 columns in the same statement block.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, dueOf, activity, createTask, taskVisibilitySql, dealVisibilitySql } from './store.js';
import { emitEvent } from './events.js';
import { enqueue, registerJob } from '../jobs.js';
import { scheduleFollowup } from './followups.js';
import { businessDay, fmtDate, BUSINESS_TZ } from '../field/store.js';
import { requireJobAccess } from '../field/job-access.js'; // r11: assigned-only roles
import { localToIso } from './calendar.js'; // field quick wins (C): a reminder typed in Eastern wall time
import { config } from '../config.js';

const reader = { all: q, get: one, run: q };
export const DEFAULT_TASK_TYPES = ['Call', 'Email', 'Meeting', 'Site Visit', 'Follow-up', 'To-do'];
export const PRIORITIES = ['low', 'normal', 'high'];
export const FREQS = ['daily', 'weekly', 'monthly'];
export const RECUR_JOB = 'crm_task_recur';
const RECUR_JOB_KEY = 'crm-task-recur-daily';

// ---------- task types ----------
export async function ensureTaskTypes(scope, db = reader) {
  const have = await db.get('SELECT COUNT(*) AS n FROM crm_task_types WHERE project_id=?', [scope.projectId]);
  if (Number(have.n)) return;
  let pos = 0;
  for (const name of DEFAULT_TASK_TYPES) await db.run('INSERT IGNORE INTO crm_task_types (workspace_id, project_id, name, position) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, pos++]);
}
export async function listTaskTypes(scope, { includeArchived = false } = {}) {
  await ensureTaskTypes(scope);
  return q(`SELECT * FROM crm_task_types WHERE workspace_id=? AND project_id=? ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY position, id`, [scope.workspaceId, scope.projectId]);
}
export async function createTaskType(scope, input) {
  const name = str(input.name, { max: 60, min: 1, label: 'Task type' });
  return tx(async db => {
    await ensureTaskTypes(scope, db);
    if (await db.get('SELECT id FROM crm_task_types WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, 'That task type already exists');
    const n = (await db.get('SELECT COUNT(*) AS n FROM crm_task_types WHERE project_id=?', [scope.projectId])).n;
    if (Number(n) >= 50) fail(409, 'Use up to 50 task types');
    const r = await db.run('INSERT INTO crm_task_types (workspace_id, project_id, name, position) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, Number(n)]);
    await activity(db, scope, 'task_type.created', r.insertId, name);
    return { id: r.insertId, name };
  });
}
export async function archiveTaskType(scope, input) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM crm_task_types WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.type_id, 'Task type'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Task type not found');
    const on = !['0', 'false', false, 0].includes(input.archived ?? '1');
    await db.run('UPDATE crm_task_types SET archived_at=? WHERE id=?', [on ? new Date() : null, row.id]);
    await activity(db, scope, on ? 'task_type.archived' : 'task_type.restored', row.id, row.name);
    return { id: row.id };
  });
}

// ---------- recurrence (pure) ----------
// Accepts {freq, interval, until} (object or JSON string) or the form fields recur_freq / recur_interval / recur_until.
// Returns null for "no recurrence". until is a date (inclusive) or null.
export function recurrenceOf(input) {
  let r = input.recurrence;
  if (typeof r === 'string') { const s = r.trim(); if (!s) r = null; else { try { r = JSON.parse(s); } catch { fail(400, 'Recurrence must be JSON'); } } }
  if (r === undefined && input.recur_freq !== undefined) r = input.recur_freq ? { freq: input.recur_freq, interval: input.recur_interval, until: input.recur_until, if_overdue: input.recur_if_overdue } : null;
  if (r == null) return null;
  if (typeof r !== 'object') fail(400, 'Recurrence is invalid');
  const freq = String(r.freq || '').toLowerCase();
  if (!FREQS.includes(freq)) fail(400, 'Repeat must be daily, weekly or monthly');
  const interval = r.interval === undefined || r.interval === '' ? 1 : Number(r.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) fail(400, 'Repeat interval must be a whole number from 1 to 365');
  let until = null;
  if (r.until) { until = String(r.until).slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || new Date(`${until}T00:00:00Z`).toISOString().slice(0, 10) !== until) fail(400, 'Repeat until must be a date'); }
  // W1.2 (D-A1-060): "create the next one even when this one is overdue" - the daily sweep then makes it without waiting for a tick.
  const ifOverdue = r.if_overdue === true || ['1', 'true', 'on', 1].includes(r.if_overdue);
  return ifOverdue ? { freq, interval, until, if_overdue: true } : { freq, interval, until };
}
export function parseRecurrence(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}
// The next due date after `from` (a Date, usually the completed occurrence's due_at). Months keep the day of the
// month and clamp (Jan 31 + 1 month = Feb 28/29). null when the rule has ended.
export function nextOccurrence(rule, from) {
  if (!rule || !from) return null;
  const d = new Date(from.getTime());
  if (Number.isNaN(d.getTime())) return null;
  const n = rule.interval || 1;
  if (rule.freq === 'daily') d.setUTCDate(d.getUTCDate() + n);
  else if (rule.freq === 'weekly') d.setUTCDate(d.getUTCDate() + 7 * n);
  else if (rule.freq === 'monthly') {
    const day = d.getUTCDate();
    d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  } else return null;
  if (rule.until && d.toISOString().slice(0, 10) > rule.until) return null;
  return d;
}

// ---------- validation of the 105 columns ----------
async function jobRow(db, scope, jobId) {
  if (jobId == null || jobId === '') return null;
  const j = await db.get('SELECT id, job_code, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!j) fail(404, 'Job not found');
  await requireJobAccess(scope, j.id); // r11: a task cannot be pinned to a job an assigned-only role may not see
  return j;
}
// GHLD-11: a task made on a deal's page is linked to the deal (same workspace and project) and belongs to the deal's contact.
async function dealRow(db, scope, dealId) {
  if (dealId == null || dealId === '') return null;
  // The board's own rule (assigned-only roles): a deal whose job the login may not see is not found, so a task cannot be pinned to it
  // and its contact is not inherited. Every path (Tasks page, deal page, API, MCP) reaches this one function.
  const vis = await dealVisibilitySql(scope, 'o');
  const d = await db.get(`SELECT o.id, o.contact_id FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [idOf(dealId, 'Deal'), scope.workspaceId, scope.projectId, ...vis.args]);
  if (!d) fail(404, 'Deal not found');
  return d;
}
export async function typeRow(db, scope, typeId) {
  if (typeId == null || typeId === '') return null;
  const t = await db.get('SELECT id FROM crm_task_types WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(typeId, 'Task type'), scope.workspaceId, scope.projectId]);
  if (!t) fail(400, 'Choose a task type from the list');
  return t.id;
}
async function parentRow(db, scope, parentId, selfId = 0) {
  if (parentId == null || parentId === '') return null;
  const p = await db.get('SELECT id, parent_task_id, contact_id FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=?', [idOf(parentId, 'Parent task'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Parent task not found');
  if (p.id === selfId) fail(400, 'A task cannot be its own subtask');
  if (p.parent_task_id) fail(400, 'Subtasks go one level deep: pick the top task as the parent');
  return p;
}
const priorityOf = (v, fallback = 'normal') => (v === undefined || v === '' ? fallback : PRIORITIES.includes(v) ? v : fail(400, 'Priority must be low, normal or high'));
const reminderOf = (v, fallback = null) => (v === undefined ? fallback : dueOf(v));
// Field quick wins (C): the job form's reminder date + time are Eastern wall time (DST-safe through localToIso). A time
// with no reminder date uses the due date; a date with no time reminds at 08:00. Nothing typed = no reminder (null).
export function reminderFromForm(input = {}) {
  const time = String(input.reminder_time ?? '').trim();
  const date = String(input.reminder_date ?? '').trim() || (time ? String(input.due_date ?? '').trim() : '');
  if (!date) return null;
  return localToIso(date, time || '08:00', BUSINESS_TZ);
}

// ---------- linked document / note (tasks overhaul, migration 893) ----------
// A task may point at one CRM document of this project (invoice, estimate or proposal — crm_documents.kind
// says which) and at one note. A note belongs to a contact, so it must sit on the task's own contact.
export async function documentRow(db, scope, value) {
  if (value === undefined || value === null || value === '') return null;
  const row = await db.get("SELECT id, kind, number, title FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? AND kind IN ('invoice','estimate','proposal')", [idOf(value, 'Document'), scope.workspaceId, scope.projectId]);
  if (!row) fail(400, 'Choose an invoice, estimate or proposal from this project');
  return row;
}
export async function noteRow(db, scope, value, contactId) {
  if (value === undefined || value === null || value === '') return null;
  const row = await db.get('SELECT id, contact_id FROM crm_notes WHERE id=? AND workspace_id=?', [idOf(value, 'Note'), scope.workspaceId]);
  if (!row) fail(400, 'Choose a note from this project');
  if (contactId && Number(row.contact_id) !== Number(contactId)) fail(400, 'That note belongs to a different contact');
  return row;
}
export async function listTaskLinkOptions(scope, contactId = null) {
  const docs = await q("SELECT id, kind, number, title, status FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind IN ('invoice','estimate','proposal') ORDER BY id DESC LIMIT 200", [scope.workspaceId, scope.projectId]);
  const notes = contactId ? await q('SELECT id, body, created_at FROM crm_notes WHERE workspace_id=? AND contact_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, idOf(contactId, 'Contact')]) : [];
  return { documents: docs, notes: notes.map(n => ({ ...n, label: String(n.body || '').replace(/\s+/g, ' ').slice(0, 80) })) };
}

// ---------- create / update ----------
// GHL parity W4.7 D-A3-100: a task can be about a company of this project. Blank means none; another project or workspace is refused.
async function companyRow(db, scope, value) {
  if (value === undefined || value === null || value === '') return null;
  const id = idOf(value, 'Company');
  const row = await db.get('SELECT id FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!row) fail(400, 'Company must belong to this project');
  return row;
}
export async function createTaskFull(scope, input, callerDb = null) {
  const recurrence = recurrenceOf(input);
  const priority = priorityOf(input.priority);
  const description = str(input.description, { max: 5000, label: 'Description' }) || null;
  const reminder = reminderOf(input.reminder_at ?? input.reminder_date);
  const create = async db => {
    const job = await jobRow(db, scope, input.job_id);
    const parent = await parentRow(db, scope, input.parent_task_id);
    const deal = await dealRow(db, scope, input.opportunity_id);
    const company = config.crm.taskCompany ? await companyRow(db, scope, input.company_id) : null; // W4.7 D-A3-100
    const contactId = deal?.contact_id || input.contact_id || job?.contact_id || parent?.contact_id;
    // W1.2 (GHL-090): an internal task has no contact. It must be asked for (internal=1), so a forgotten contact is still an error.
    const internal = !contactId && ['1', 'true', 'on', true, 1].includes(input.internal);
    if (!contactId && !internal) fail(400, job ? 'This job has no customer; add the contact first' : 'Choose a contact, or make it an internal task');
    const typeId = await typeRow(db, scope, input.task_type_id);
    const doc = await documentRow(db, scope, input.document_id);
    const note = await noteRow(db, scope, input.note_id, contactId);
    const made = internal ? await createInternal(db, scope, input) : await createTask(db, scope, { ...input, contact_id: contactId });
    await db.run('UPDATE crm_tasks SET job_id=?, task_type_id=?, priority=?, parent_task_id=?, description=?, recurrence=?, reminder_at=?, opportunity_id=?, document_id=?, note_id=? WHERE id=? AND workspace_id=?',
      [job?.id ?? null, typeId, priority, parent?.id ?? null, description, recurrence ? JSON.stringify(recurrence) : null, reminder, deal?.id ?? null, doc?.id ?? null, note?.id ?? null, made.id, scope.workspaceId]);
    if (company) await db.run('UPDATE crm_tasks SET company_id=? WHERE id=? AND workspace_id=? AND project_id=?', [company.id, made.id, scope.workspaceId, scope.projectId]);
    const task = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=?', [made.id, scope.workspaceId, scope.projectId]);
    db.after(() => scheduleFollowup({ workspaceId: scope.workspaceId, taskId: task.id, dueAt: task.reminder_at || task.due_at }));
    if (task.recurrence) db.after(ensureRecurJob);
    return task;
  };
  return callerDb ? create(callerDb) : tx(create);
}
// W1.2: the insert for a task that belongs to no contact (title, due date, assignee; the rest is set by the caller as for any task).
async function createInternal(db, scope, input) {
  const title = str(input.title, { max: 160, min: 1, label: 'Title' });
  const due = dueOf(input.due_date ?? input.due_at);
  let assignee = null;
  if (input.assignee_id !== undefined && input.assignee_id !== '' && input.assignee_id != null) {
    assignee = idOf(input.assignee_id, 'Assignee');
    if (!await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [assignee, scope.workspaceId])) fail(400, 'Assignee must belong to this workspace');
  }
  const r = await db.run('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, assignee_id, created_by) VALUES (?,?,NULL,?,?,?,?)', [scope.workspaceId, scope.projectId, title, due, assignee, scope.userId ?? null]);
  await activity(db, scope, 'task.created', r.insertId, title);
  return { id: r.insertId, due_at: due };
}
export async function updateTaskFull(scope, input, callerDb = null) {
  const update = async db => {
    const row = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.task_id, 'Task'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Task not found');
    const title = input.title === undefined ? row.title : str(input.title, { max: 160, min: 1, label: 'Title' });
    const due = input.due_date === undefined && input.due_at === undefined ? row.due_at : dueOf(input.due_date ?? input.due_at);
    let assignee = row.assignee_id;
    if (input.assignee_id !== undefined) {
      assignee = input.assignee_id === '' || input.assignee_id == null ? null : idOf(input.assignee_id, 'Assignee');
      if (assignee && !await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [assignee, scope.workspaceId])) fail(400, 'Assignee must belong to this workspace');
    }
    const job = input.job_id === undefined ? { id: row.job_id } : await jobRow(db, scope, input.job_id);
    const typeId = input.task_type_id === undefined ? row.task_type_id : await typeRow(db, scope, input.task_type_id);
    const parent = input.parent_task_id === undefined ? { id: row.parent_task_id } : await parentRow(db, scope, input.parent_task_id, row.id);
    if (parent?.id && await db.get('SELECT id FROM crm_tasks WHERE parent_task_id=? LIMIT 1', [row.id])) fail(400, 'A task with subtasks cannot become a subtask');
    const priority = priorityOf(input.priority, row.priority);
    const description = input.description === undefined ? row.description : (str(input.description, { max: 5000, label: 'Description' }) || null);
    const recurrence = input.recurrence === undefined && input.recur_freq === undefined ? parseRecurrence(row.recurrence) : recurrenceOf(input);
    const reminder = reminderOf(input.reminder_at ?? input.reminder_date, row.reminder_at);
    const ms = v => (v ? new Date(v).getTime() : '');
    const changed = ms(due) !== ms(row.due_at) || ms(reminder) !== ms(row.reminder_at);
    const doc = input.document_id === undefined ? { id: row.document_id } : await documentRow(db, scope, input.document_id);
    const note = input.note_id === undefined ? { id: row.note_id } : await noteRow(db, scope, input.note_id, row.contact_id);
    await db.run(`UPDATE crm_tasks SET title=?, due_at=?, assignee_id=?, job_id=?, task_type_id=?, parent_task_id=?, priority=?, description=?, recurrence=?, reminder_at=?, document_id=?, note_id=?${changed ? ', reminded_at=NULL' : ''} WHERE id=? AND workspace_id=? AND project_id=?`,
      [title, due, assignee, job?.id ?? null, typeId, parent?.id ?? null, priority, description, recurrence ? JSON.stringify(recurrence) : null, reminder, doc?.id ?? null, note?.id ?? null, row.id, scope.workspaceId, scope.projectId]);
    if (config.crm.taskCompany && input.company_id !== undefined) { // W4.7 D-A3-100: set, change or clear
      const co = await companyRow(db, scope, input.company_id);
      await db.run('UPDATE crm_tasks SET company_id=? WHERE id=? AND workspace_id=? AND project_id=?', [co?.id ?? null, row.id, scope.workspaceId, scope.projectId]);
    }
    await activity(db, scope, 'task.updated', row.id, title);
    const fresh = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    if (changed) db.after(() => scheduleFollowup({ workspaceId: scope.workspaceId, taskId: fresh.id, dueAt: fresh.reminder_at || fresh.due_at }));
    if (fresh.recurrence) db.after(ensureRecurJob);
    return { ...fresh, dueChanged: changed };
  };
  return callerDb ? update(callerDb) : tx(update);
}

// ---------- complete, with the next occurrence ----------
// Completing a recurring task writes the next one right away (same title, type, priority, assignee, contact, job,
// rule). The daily crm_task_recur sweep catches any completed recurring task that still has no successor.
async function spawnNext(db, scope, t) {
  const rule = parseRecurrence(t.recurrence);
  const next = nextOccurrence(rule, t.due_at ? new Date(t.due_at) : new Date());
  if (!next) return null;
  // Older rows can still carry the rule after advancing. A later occurrence in
  // this series counts even when the owner changed its title or completed it.
  const series = t.series_id || t.id;
  if (await db.get('SELECT id FROM crm_tasks WHERE workspace_id=? AND project_id=? AND series_id=? AND id>? LIMIT 1', [scope.workspaceId, scope.projectId, series, t.id])) return null;
  const made = t.contact_id
    ? await createTask(db, scope, { contact_id: t.contact_id, title: t.title, due_at: next.toISOString(), assignee_id: t.assignee_id })
    : { id: (await db.run('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, assignee_id, created_by) VALUES (?,?,NULL,?,?,?,?)', [scope.workspaceId, scope.projectId, t.title, next, t.assignee_id, scope.userId ?? null])).insertId }; // W1.2: an internal task repeats too
  await db.run('UPDATE crm_tasks SET job_id=?, task_type_id=?, priority=?, description=?, recurrence=?, series_id=? WHERE id=? AND workspace_id=? AND project_id=?', [t.job_id, t.task_type_id, t.priority, t.description, JSON.stringify(rule), series, made.id, scope.workspaceId, scope.projectId]);
  // Overdue open occurrences hand off their rule. A completed occurrence
  // keeps it for recovery if its successor goes missing outside the trash.
  await db.run('UPDATE crm_tasks SET series_id=?, recurrence=IF(completed_at IS NULL,NULL,recurrence) WHERE id=? AND workspace_id=? AND project_id=?', [series, t.id, scope.workspaceId, scope.projectId]);
  await db.run('INSERT IGNORE INTO crm_task_assignees (task_id, workspace_id, project_id, user_id) SELECT ?, workspace_id, project_id, user_id FROM crm_task_assignees WHERE task_id=? AND workspace_id=? AND project_id=?', [made.id, t.id, scope.workspaceId, scope.projectId]);
  return db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=?', [made.id, scope.workspaceId, scope.projectId]);
}
export async function completeTaskFull(scope, input, callerDb = null) {
  const update = async db => {
    const t = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.task_id, 'Task'), scope.workspaceId, scope.projectId]);
    if (!t || (input.expected_job_id != null && Number(t.job_id) !== Number(input.expected_job_id))) fail(404, 'Task not found');
    const done = ['1', 'true', 'on', true, 1].includes(input.completed ?? '1');
    await db.run('UPDATE crm_tasks SET completed_at=?, skipped_at=NULL WHERE id=?', [done ? new Date() : null, t.id]); // field quick wins (C): done or reopened is never "skipped"
    await activity(db, scope, done ? 'task.completed' : 'task.reopened', t.id, t.title);
    let next = null;
    if (done && !t.completed_at) {
      if (t.contact_id) await emitEvent(db, scope, 'task_completed', t.contact_id, { task_id: t.id }); // W1.2: an internal task has no contact to raise it on
      if (t.recurrence) next = await spawnNext(db, scope, t);
    }
    return { id: t.id, completed: done, next_id: next?.id ?? null, next_due_at: next?.due_at ?? null };
  };
  const out = callerDb ? await update(callerDb) : await tx(update);
  if (out.next_id) {
    const schedule = () => scheduleFollowup({ workspaceId: scope.workspaceId, taskId: out.next_id, dueAt: out.next_due_at });
    if (callerDb) callerDb.after(schedule); else await schedule();
  }
  return out;
}
// Field quick wins (C): Skip closes a task without counting it done (no task_completed event, no workflow trigger).
// A recurring task still makes its next occurrence. A closed task cannot be skipped; Reopen (completeTaskFull with
// completed=0) clears both stamps.
export async function skipTask(scope, input) {
  const out = await tx(async db => {
    const t = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.task_id, 'Task'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Task not found');
    if (t.job_id) await requireJobAccess(scope, t.job_id);
    if (t.completed_at) fail(409, t.skipped_at ? 'This task was already skipped' : 'This task is already done');
    const now = new Date();
    await db.run('UPDATE crm_tasks SET completed_at=?, skipped_at=? WHERE id=?', [now, now, t.id]);
    await activity(db, scope, 'task.skipped', t.id, t.title);
    const next = t.recurrence ? await spawnNext(db, scope, t) : null;
    return { id: t.id, skipped: true, next_id: next?.id ?? null, next_due_at: next?.due_at ?? null };
  });
  if (out.next_id) await scheduleFollowup({ workspaceId: scope.workspaceId, taskId: out.next_id, dueAt: out.next_due_at });
  return out;
}
// "Complete and add the next step": closes this task and opens a follow-on one on the same contact and job.
export async function completeWithNext(scope, input) {
  return tx(async db => {
    const base = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.task_id, 'Task'), scope.workspaceId, scope.projectId]);
    if (!base) fail(404, 'Task not found');
    if (base.completed_at) fail(409, 'This task is already closed. Refresh to see the next step.');
    const done = await completeTaskFull(scope, { task_id: base.id, completed: '1' }, db);
    if (done.next_id) return done;
    const next = await createTaskFull(scope, {
      contact_id: base.contact_id, internal: base.contact_id ? undefined : '1', job_id: base.job_id, title: input.next_title || base.title, due_date: input.next_due_date,
      assignee_id: input.next_assignee_id ?? base.assignee_id, task_type_id: input.next_task_type_id ?? base.task_type_id, priority: input.next_priority ?? base.priority,
    }, db);
    return { ...done, next_id: next.id, next_due_at: next.due_at };
  });
}
export async function duplicateTask(scope, input) {
  const t = await one('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.task_id, 'Task'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Task not found');
  const copy = await createTaskFull(scope, {
    contact_id: t.contact_id, internal: t.contact_id ? undefined : '1', job_id: t.job_id, title: t.title, due_at: t.due_at ? new Date(t.due_at).toISOString() : '', assignee_id: t.assignee_id,
    task_type_id: t.task_type_id, priority: t.priority, parent_task_id: t.parent_task_id, description: t.description, recurrence: parseRecurrence(t.recurrence),
    document_id: t.document_id ?? undefined, note_id: t.note_id ?? undefined,
  });
  return { id: copy.id, from: t.id };
}

// ---------- lists ----------
const TASK_SELECT = `SELECT t.*, c.name AS contact_name, u.name AS assignee_name, (SELECT GROUP_CONCAT(au.name ORDER BY au.name SEPARATOR ', ') FROM crm_task_assignees ta JOIN users au ON au.id=ta.user_id AND au.workspace_id=ta.workspace_id WHERE ta.task_id=t.id) AS assignee_names, (SELECT GROUP_CONCAT(ta.user_id) FROM crm_task_assignees ta WHERE ta.task_id=t.id) AS assignee_ids, ty.name AS type_name, j.job_code, p.title AS parent_title FROM crm_tasks t
    LEFT JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id
    LEFT JOIN users u ON u.id=t.assignee_id AND u.workspace_id=t.workspace_id
    LEFT JOIN crm_task_types ty ON ty.id=t.task_type_id LEFT JOIN field_jobs j ON j.id=t.job_id LEFT JOIN crm_tasks p ON p.id=t.parent_task_id`;
export function shapeTask(t) {
  return { ...t, recurrence: parseRecurrence(t.recurrence) };
}
// Parents first, each with its subtasks nested, in the list's own order.
export function nestTasks(rows) {
  const byId = new Map(rows.map(t => [t.id, { ...t, subtasks: [] }]));
  const out = [];
  for (const t of byId.values()) {
    const parent = t.parent_task_id ? byId.get(t.parent_task_id) : null;
    if (parent) parent.subtasks.push(t); else out.push(t);
  }
  return out;
}
export const DUE_BUCKETS = ['overdue', 'today', 'this_week', 'later', 'no_date'];
export async function listTasksFull(scope, { status = 'open', assignee_id, job_id, type_id, priority, opportunity_id, company_id, contact_id, q: search, due } = {}) {
  let where = `t.workspace_id=? AND t.project_id=? ${status === 'done' ? 'AND t.completed_at IS NOT NULL' : status === 'all' ? '' : 'AND t.completed_at IS NULL'}`;
  const args = [scope.workspaceId, scope.projectId];
  if (contact_id) { where += ' AND t.contact_id=?'; args.push(idOf(contact_id, 'Contact')); }
  if (search != null && String(search).trim() !== '') { // tasks overhaul: text search (none existed before)
    const like = `%${String(search).trim().slice(0, 120).replace(/[%_\\]/g, '\\$&')}%`;
    where += ' AND (t.title LIKE ? OR t.description LIKE ? OR c.name LIKE ?)';
    args.push(like, like, like);
  }
  if (assignee_id) { where += ' AND (t.assignee_id=? OR EXISTS (SELECT 1 FROM crm_task_assignees ta WHERE ta.task_id=t.id AND ta.workspace_id=t.workspace_id AND ta.user_id=?))'; args.push(idOf(assignee_id, 'Assignee'), idOf(assignee_id, 'Assignee')); }
  if (job_id) { where += ' AND t.job_id=?'; args.push(idOf(job_id, 'Job')); }
  if (opportunity_id) { where += ' AND t.opportunity_id=?'; args.push(idOf(opportunity_id, 'Deal')); } // GHLD-11: the tasks made on a deal's page
  if (company_id && config.crm.taskCompany) { where += ' AND t.company_id=?'; args.push(idOf(company_id, 'Company')); } // W4.7 D-A3-100: the tasks about a company
  if (type_id) { where += ' AND t.task_type_id=?'; args.push(idOf(type_id, 'Task type')); }
  if (priority) { where += ' AND t.priority=?'; args.push(priorityOf(priority)); }
  const vis = await taskVisibilitySql(scope, 't', 'p'); // r11-crm: assigned-only roles see no task on a job they may not see
  where += vis.sql; args.push(...vis.args);
  const rows = await q(`${TASK_SELECT} WHERE ${where} ORDER BY t.completed_at IS NOT NULL, t.due_at IS NULL, t.due_at, FIELD(t.priority,'high','normal','low'), t.created_at DESC LIMIT 500`, args);
  const shaped = rows.map(shapeTask);
  // Due bucket (overdue/today/this_week/later/no_date) is an Eastern-calendar grouping, so it reuses
  // upcomingGroups on the capped list rather than guessing time zones in SQL.
  if (due && DUE_BUCKETS.includes(due)) return upcomingGroups(shaped).groups[due] || [];
  return shaped;
}
export async function tasksForJob(scope, jobId) {
  await requireJobAccess(scope, idOf(jobId, 'Job')); // r11
  const rows = await q(`${TASK_SELECT} WHERE t.workspace_id=? AND t.project_id=? AND t.job_id=? ORDER BY t.completed_at IS NOT NULL, t.sort_order IS NULL, t.sort_order, t.due_at IS NULL, t.due_at, t.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, idOf(jobId, 'Job')]);
  return rows.map(shapeTask);
}

// ---------- Upcoming (pure) ----------
// Groups open tasks by their Eastern due date: overdue, today, this week (through Sunday), later, no date.
const ET_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const etDate = d => ET_DATE.format(d);
export function upcomingGroups(tasks, now = new Date()) {
  const today = etDate(now);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  const weekEnd = new Date(Date.parse(`${today}T12:00:00Z`) + (dow === 0 ? 0 : 7 - dow) * 86400000).toISOString().slice(0, 10);
  const groups = { overdue: [], today: [], this_week: [], later: [], no_date: [] };
  for (const t of tasks) {
    if (t.completed_at) continue;
    if (!t.due_at) { groups.no_date.push(t); continue; }
    const d = etDate(new Date(t.due_at));
    if (d < today) groups.overdue.push(t);
    else if (d === today) groups.today.push(t);
    else if (d <= weekEnd) groups.this_week.push(t);
    else groups.later.push(t);
  }
  return { today, week_end: weekEnd, groups, counts: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])) };
}
export const UPCOMING_LABELS = { overdue: 'Overdue', today: 'Today', this_week: 'This week', later: 'Later', no_date: 'No date' };

// ---------- the daily sweep ----------
// Every completed recurring task without a successor gets one. Returns counts; one failure never stops the rest.
export async function runTaskRecurrence({ now = new Date(), log = () => {} } = {}) {
  const out = { checked: 0, made: 0, errors: 0 };
  // The scheduled sweep discovers eligible projects. Each update below locks
  // and rechecks the task in the same workspace and project.
  const rows = await q(`SELECT t.id, t.workspace_id, t.project_id FROM crm_tasks t
    JOIN projects p ON p.workspace_id=t.workspace_id AND p.id=t.project_id
    WHERE t.workspace_id > 0 AND t.recurrence IS NOT NULL
    AND t.completed_at IS NOT NULL AND t.completed_at > DATE_SUB(?, INTERVAL 45 DAY)
    AND NOT EXISTS (SELECT 1 FROM crm_tasks n WHERE n.workspace_id=t.workspace_id AND n.project_id=t.project_id
      AND n.series_id=COALESCE(t.series_id,t.id) AND n.id>t.id) ORDER BY t.id LIMIT 5000`, [now]);
  for (const r of rows) {
    out.checked++;
    try {
      const made = await tx(async db => {
        const t = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [r.id, r.workspace_id, r.project_id]);
        if (!t || !t.completed_at || !t.recurrence) return null;
        return spawnNext(db, { workspaceId: t.workspace_id, projectId: t.project_id, userId: null }, t);
      });
      if (made) { out.made++; await scheduleFollowup({ workspaceId: r.workspace_id, taskId: made.id, dueAt: made.reminder_at || made.due_at }); }
    } catch (e) { out.errors++; log('error', `task recurrence ${r.id}: ${e.message}`); }
  }
  // W1.2 (D-A1-060): a repeating task set to "create even when the previous is overdue" makes its next one once its due date has passed.
  const late = await q("SELECT id, workspace_id, project_id FROM crm_tasks WHERE workspace_id IS NOT NULL AND recurrence IS NOT NULL AND completed_at IS NULL AND due_at IS NOT NULL AND due_at < ? AND JSON_EXTRACT(recurrence, '$.if_overdue') = true ORDER BY id LIMIT 2000", [now]);
  for (const r of late) {
    out.checked++;
    try {
      const made = await tx(async db => {
        const t = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [r.id, r.workspace_id, r.project_id]);
        if (!t || t.completed_at || !t.recurrence || !t.due_at || new Date(t.due_at) >= now) return null;
        const rule = parseRecurrence(t.recurrence);
        const nx = rule?.if_overdue ? nextOccurrence(rule, new Date(t.due_at)) : null;
        if (!nx || nx <= now) return null; // only a next date still ahead: a long-late task does not fill the list with past dates
        return spawnNext(db, { workspaceId: t.workspace_id, projectId: t.project_id, userId: null }, t);
      });
      if (made) { out.made++; await scheduleFollowup({ workspaceId: r.workspace_id, taskId: made.id, dueAt: made.reminder_at || made.due_at }); }
    } catch (e) { out.errors++; log('error', `task recurrence (overdue) ${r.id}: ${e.message}`); }
  }
  return out;
}
// One long-lived job row runs the sweep daily; idempotent (dedupe key), started by the first recurring task write.
export async function ensureRecurJob() {
  try { return await enqueue(RECUR_JOB, { key: RECUR_JOB_KEY }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
export function nextDailyRun(now = new Date()) {
  const d = new Date(`${etDate(now)}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1);
  return d; // noon UTC next day = morning Eastern
}
registerJob(RECUR_JOB, async (job, { log = () => {} } = {}) => {
  const result = await runTaskRecurrence({ log });
  const live = await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE recurrence IS NOT NULL AND completed_at IS NULL');
  if (!Number(live?.n)) return { done: true, result: { ...result, ended: 'no open recurring tasks' } };
  return { done: false, next: nextDailyRun(), payload: { ...job.payload, last: result } };
});

export { businessDay, fmtDate };
