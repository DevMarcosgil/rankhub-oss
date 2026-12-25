// GHL parity W4.1: the database side of the new workflow triggers, filters and actions. src/crm/workflows.js imports this and
// registers what is exported here with the engine that already exists; there is no second engine.
//
//   triggers   user_replied (a signed-in user's reply went out; raised by emitUserReplied from messaging.requestSend)
//              task_reminder and shopify_order_placed are catalogue rows made live in workflows.js
//   filters    dbFilters(): in workflow / not in workflow, has tag / not has tag, modified by, event type, scenario (read in dispatch)
//   actions    record_add_task, record_send_email (company and custom-record workflows), associate_contact_company
//
// Every query carries workspace_id and project_id. Nothing here sends directly: an email goes through queueMoneyMessage, the same
// gate as every other customer message (consent, the workspace's Outbound email switch), and is a blocked draft while that is off.
import { one } from '../db.js';
import { tx } from './store.js';
import { emitEvent } from './events.js';
import { resumeWaiters } from './workflow-resume.js';
import { lfOn, TEAM_REPLY_EVENT } from './workflow-lane-f.js';
import { queueMoneyMessage } from './pay-messages.js';
import { eOn, calendarGroupOk, taskWithoutContact } from './workflow-e13.js';
import { isDbFilter, modifiedByOk, scenariosOf } from './workflow-filters.js';

export const W41_TRIGGERS = [
  { key: 'user_replied', label: 'User Replied', category: 'Events', what: 'Starts when a team member sends a reply to a contact, filterable by channel and by the user.' },
];

// ---------- dispatch-time filters ----------
const ids = (v) => String(v ?? '').split('|').map((x) => Number(x.trim())).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 20);
const words = (v) => String(v ?? '').split('|').map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 20);
// e: the crm_workflow_events row (contact_id, event_type, actor). payload: its parsed payload. Returns true when every database filter passes.
export async function dbFilters(db, scope, e, payload, filters) {
  const f = filters || {};
  const used = Object.keys(f).filter((k) => isDbFilter(k) && f[k] !== '' && f[k] != null);
  if (!used.length) return true;
  const contactId = e.contact_id ?? null;
  const W = scope.workspaceId; const P = scope.projectId;
  for (const k of used) {
    const v = f[k];
    if (k === 'in_workflow' || k === 'not_in_workflow') {
      const list = ids(v);
      let inside = false;
      if (contactId != null && list.length) {
        inside = !!await db.get(`SELECT 1 AS x FROM crm_workflow_runs WHERE workspace_id=? AND project_id=? AND contact_id=? AND status IN ('active','waiting') AND workflow_id IN (${list.map(() => '?').join(',')}) LIMIT 1`, [W, P, contactId, ...list]);
      }
      if ((k === 'in_workflow') !== inside) return false;
    } else if (k === 'has_tag' || k === 'not_has_tag') {
      const list = words(v);
      let has = false;
      if (contactId != null && list.length) {
        has = !!await db.get(`SELECT 1 AS x FROM crm_contact_tags WHERE workspace_id=? AND contact_id=? AND tag IN (${list.map(() => '?').join(',')}) LIMIT 1`, [W, contactId, ...list]);
      }
      if ((k === 'has_tag') !== has) return false;
    } else if (k === 'modified_by') {
      if (!modifiedByOk(v, e.actor)) return false;
    } else if (k === 'event_type') {
      const cal = payload?.calendar_id != null ? await db.get('SELECT calendar_type FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [Number(payload.calendar_id) || 0, W, P]) : null;
      if (!cal || !words(v).includes(String(cal.calendar_type || '').toLowerCase())) return false;
    } else if (k === 'calendar_group') {
      if (!eOn('workflowCalendarGroupFilter') || !(await calendarGroupOk(db, scope, payload, v))) return false; // lane E D-A3-041: a filter that cannot be applied enrolls nobody
    } else if (k === 'scenario') {
      const appt = payload?.appointment_id != null ? await db.get('SELECT id, calendar_id, contact_id, series_id FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=?', [Number(payload.appointment_id) || 0, W, P]) : null;
      if (!appt) return false;
      const rebooked = e.event_type === 'appointment_booked' && appt.contact_id != null
        && !!await db.get("SELECT 1 AS x FROM crm_appointments WHERE workspace_id=? AND project_id=? AND contact_id=? AND calendar_id=? AND status='cancelled' AND id<? LIMIT 1", [W, P, appt.contact_id, appt.calendar_id, appt.id]);
      const have = scenariosOf({ type: e.event_type, status: payload?.status, rebooked, recurring: appt.series_id != null });
      if (!words(v).some((w) => have.has(w))) return false;
    }
  }
  return true;
}

// ---------- User Replied ----------
// Called after a staff send has been released (messaging.requestSend). Never throws: a failed event must not fail the send.
export async function emitUserReplied(scope, messageId, { automated = false } = {}) { // automated: a bot or bulk send, which never wakes a team-reply wait (lane F)
  try {
    const m = await one("SELECT m.id, m.channel, m.body, m.conversation_id, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound'", [Number(messageId) || 0, scope.workspaceId, scope.projectId]);
    if (!m || m.contact_id == null) return false;
    return await tx(async (db) => {
      // lane F D-A3-036: only a person's reply wakes a 'wait until a team member replies' (flag CRM_WORKFLOW_TEAM_REPLY_WAIT); Conversation AI and bulk SMS do not
      if (!automated && scope.userId != null && lfOn('workflowTeamReplyWait')) await resumeWaiters(db, scope, TEAM_REPLY_EVENT, m.contact_id);
      return emitEvent(db, scope, 'user_replied', m.contact_id, { channel: m.channel, user_id: scope.userId != null ? String(scope.userId) : '', conversation_id: Number(m.conversation_id), message_id: Number(m.id), body: String(m.body || '').slice(0, 500) });
    });
  } catch (e) { console.error('user_replied failed:', e.message); return false; }
}

// ---------- Task Reminder ----------
// Called by crm/followups.js when a task's reminder time arrives (inside nothing: its own transaction). Never throws.
export async function emitTaskReminder(task) {
  try {
    if (task.contact_id == null) return false;
    const scope = { workspaceId: task.workspace_id, projectId: task.project_id, userId: null };
    return await tx((db) => emitEvent(db, scope, 'task_reminder', task.contact_id, { task_id: Number(task.id), title: String(task.title || '').slice(0, 160), reminder_at: task.reminder_at ? new Date(task.reminder_at).toISOString() : '', object_key: `taskrem:${task.id}:${task.reminder_at ? new Date(task.reminder_at).getTime() : 0}` }));
  } catch (e) { console.error('task_reminder failed:', e.message); return false; }
}

// ---------- actions for company and custom-record workflows ----------
export const W41_STEP_TYPES = new Set(['record_add_task', 'record_send_email', 'associate_contact_company']);
export const W41_STEP_LABELS = { record_add_task: 'Add task (company or custom record)', record_send_email: 'Send email (company or custom record)', associate_contact_company: 'Link or unlink contact and company' };
export const W41_STEP_FIELDS = {
  record_add_task: [['title', 'Task (merge fields allowed)', 'text'], ['due_in_days', 'Due in (days)', 'number'], ['assignee_id', 'Assign to', 'user']],
  record_send_email: [['subject', 'Subject (merge fields allowed)', 'text'], ['body', 'Body (merge fields allowed)', 'textarea']],
  associate_contact_company: [['mode', 'Do', 'select:add|remove'], ['company', 'Company', 'select:run|name'], ['name', 'Company name (when "name"; merge fields allowed)', 'text'], ['create_if_missing', 'Create it when no company has that name', 'select:|yes']],
};
export const W41_STEP_REQUIRED = { record_add_task: ['title'], record_send_email: ['subject', 'body'], associate_contact_company: ['mode', 'company'] };

// The person a company or record run acts through: the run's contact, else the first contact linked to the record or filed under the company.
async function personFor(db, run, c) {
  if (c) return c;
  const W = run.workspace_id; const P = run.project_id;
  if (run.record_id != null) {
    const l = await db.get("SELECT k.* FROM crm_object_links l JOIN crm_contacts k ON k.id=l.target_id AND k.workspace_id=l.workspace_id AND k.project_id=l.project_id AND k.deleted_at IS NULL AND k.merged_into_id IS NULL WHERE l.record_id=? AND l.workspace_id=? AND l.project_id=? AND l.target_kind='contact' ORDER BY l.id LIMIT 1", [run.record_id, W, P]);
    if (l) return l;
  }
  if (run.company_id != null) return db.get('SELECT * FROM crm_contacts WHERE company_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [run.company_id, W, P]);
  return null;
}

// executeStep hands over: db (the step's transaction), scope, run, step, cfg, c (the contact or null), mergeText, dry, next.
export async function runW41Step(db, scope, run, step, cfg, c, { mergeText, dry, next }) {
  const ok = (detail) => ({ outcome: 'ok', detail, next });
  const skip = (detail) => ({ outcome: 'skipped', detail, next });
  const W = run.workspace_id; const P = run.project_id;
  if (step.type === 'record_add_task') {
    const person = await personFor(db, run, c);
    if (!person && eOn('workflowCompanyTasks')) { const t = await taskWithoutContact(db, run, cfg, { mergeText, dry, next }); if (t) return t; } // lane E D-A3-063
    if (!person) return skip('This company or record has no contact to hold the task; link a contact to it first');
    const title = (await mergeText(String(cfg.title || 'Follow up'))).slice(0, 160);
    if (!title.trim()) return skip('The task came out empty');
    const days = Math.max(0, Math.min(365, Number(cfg.due_in_days) || 0));
    let assignee = null;
    if (cfg.assignee_id && await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [Number(cfg.assignee_id), W])) assignee = Number(cfg.assignee_id);
    if (dry) return ok(`Would add task "${title}"`);
    const r = await db.run('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, assignee_id) VALUES (?,?,?,?,?,?)', [W, P, person.id, title, new Date(Date.now() + days * 86400000), assignee]);
    // The task also shows on the company's or the record's own panel.
    if (run.company_id != null && await db.get('SELECT id FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [run.company_id, W, P])) {
      await db.run("INSERT IGNORE INTO crm_activity_links (workspace_id, project_id, kind, activity_id, target_kind, target_id) VALUES (?,?,'task',?,'company',?)", [W, P, r.insertId, run.company_id]);
    }
    if (run.record_id != null && await db.get('SELECT id FROM crm_object_records WHERE id=? AND workspace_id=? AND project_id=?', [run.record_id, W, P])) {
      await db.run("INSERT IGNORE INTO crm_activity_links (workspace_id, project_id, kind, activity_id, target_kind, target_id) VALUES (?,?,'task',?,'record',?)", [W, P, r.insertId, run.record_id]);
    }
    return ok(`Task "${title}" added for ${person.name || 'the contact'}`);
  }
  if (step.type === 'record_send_email') {
    const person = await personFor(db, run, c);
    if (!person) return skip('This company or record has no contact to email; link a contact to it first');
    const subject = (await mergeText(String(cfg.subject || ''))).slice(0, 200);
    const body = (await mergeText(String(cfg.body || ''))).slice(0, 10000);
    if (!subject.trim() || !body.trim()) return skip('The subject or the body came out empty');
    if (dry) return { outcome: 'blocked', detail: `Would email "${subject}"; not sent from a test run`, next };
    const m = await queueMoneyMessage(db, scope, person, { channel: 'email', subject, body });
    if (m.status === 'queued') return ok(`"${subject}" queued to the contact`);
    if (m.status === 'drafted') return { outcome: 'blocked', detail: `Email drafted in the conversation; not sent: ${m.reason}`, next };
    return skip(m.reason);
  }
  if (step.type === 'associate_contact_company') {
    const person = await personFor(db, run, c);
    if (!person) return skip('This run has no contact to link');
    let co = null;
    if (cfg.company === 'name') {
      const name = (await mergeText(String(cfg.name || ''))).trim().slice(0, 160);
      if (!name) return skip('The company name came out empty');
      co = await db.get('SELECT id, name FROM crm_companies WHERE workspace_id=? AND project_id=? AND name=? AND archived_at IS NULL LIMIT 1', [W, P, name]);
      if (!co && cfg.create_if_missing === 'yes' && cfg.mode !== 'remove') {
        if (dry) return ok(`Would create the company "${name}" and link the contact`);
        const r = await db.run('INSERT INTO crm_companies (workspace_id, project_id, name) VALUES (?,?,?)', [W, P, name]);
        co = { id: r.insertId, name };
      }
    } else if (run.company_id != null) co = await db.get('SELECT id, name FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [run.company_id, W, P]);
    if (!co) return skip('No company to link');
    if (dry) return ok(`Would ${cfg.mode === 'remove' ? 'unlink the contact from' : 'link the contact to'} ${co.name}`);
    if (cfg.mode === 'remove') {
      const r = await db.run('UPDATE crm_contacts SET company_id=NULL, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=? AND company_id=?', [person.id, W, P, co.id]);
      return ok(r.affectedRows ? `Contact unlinked from ${co.name}` : `The contact was not linked to ${co.name}`);
    }
    if (Number(person.company_id) === Number(co.id)) return ok(`Contact already linked to ${co.name}`);
    await db.run('UPDATE crm_contacts SET company_id=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [co.id, person.id, W, P]);
    return ok(`Contact linked to ${co.name}`);
  }
  return { outcome: 'failed', detail: 'Unknown W4.1 step', next: '' };
}
