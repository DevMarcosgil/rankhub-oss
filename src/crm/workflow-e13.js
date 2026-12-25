// src/crm/workflow-e13.js - GHL parity lane E (2026-11-13): workflow triggers and actions Marcos's own people asked for.
//   D-A3-063  a company or custom-record workflow can add a task even when no contact is linked (task held by the company / record)
//   D-A3-038  email replies carry the mailbox they came in on; filter inbox_contains / inbox_is
//   D-A3-041  appointment triggers can be narrowed to calendars in a calendar group (calendar_group filter)
//   D-A3-040  Client Portal File Uploaded trigger (posted to an inbound hook), filter by file type and name
//   GHL-454   a contact import raises Prospect Generated (source "import") for each person it creates
//   D-A3-064  Associate records step: link or unlink two custom records
// Each is behind its own flag in config.crm, default off (CRM_WORKFLOW_COMPANY_TASKS, _INBOX_FILTER, _CALENDAR_GROUP_FILTER,
// _PORTAL_UPLOAD, _PROSPECT_IMPORT, _RECORD_LINKS). Off, nothing here changes behaviour. Every query carries workspace_id and project_id.
// Nothing here messages a customer, calls an outside service or uses AI.
import { config } from '../config.js';

export const E13_FLAGS = ['workflowCompanyTasks', 'workflowInboxFilter', 'workflowCalendarGroupFilter', 'workflowPortalUpload', 'workflowProspectImport', 'workflowRecordLinks'];
export const eOn = (key) => config.crm?.[key] === true;

export const E13_TRIGGERS = [
  { key: 'client_portal_file_uploaded', label: 'Client Portal File Uploaded', category: 'Events', what: 'Starts when a client uploads a file in a portal (a portal or form posts it to an inbound hook with trigger client_portal_file_uploaded). Narrow by file type and file name.' },
];
export const E13_FILTERS = {
  customer_replied: ['inbox_contains', 'inbox_is'],
  appointment_booked: ['calendar_group'],
  appointment_status: ['calendar_group'],
  client_portal_file_uploaded: ['file_type_is', 'file_name_contains'],
};
// Which flag offers each filter key (a key whose flag is off is neither shown, saved nor evaluated as before this lane).
const E13_FILTER_FLAG = { inbox_contains: 'workflowInboxFilter', inbox_is: 'workflowInboxFilter', calendar_group: 'workflowCalendarGroupFilter', file_type_is: 'workflowPortalUpload', file_name_contains: 'workflowPortalUpload' };
export const e13FilterKeys = (type) => (E13_FILTERS[type] || []).filter((k) => eOn(E13_FILTER_FLAG[k]));
// The filter table with this lane's keys added only while their flag is on (for the builder, the form view, the AI prompt, saving).
export function withE13Filters(table) {
  const out = { ...table };
  for (const t of Object.keys(E13_FILTERS)) { const add = e13FilterKeys(t); if (add.length) out[t] = [...new Set([...(out[t] || []), ...add])]; }
  return out;
}
export const E13_STEP_TYPES = new Set(['associate_records']);
export const E13_STEP_LABELS = { associate_records: 'Associate records (link two custom records)' };
export const E13_STEP_FIELDS = {
  associate_records: [['mode', 'Do', 'select:add|remove'], ['record_type', 'Other record type key', 'text'], ['name', 'Other record name (merge fields allowed)', 'text'], ['create_if_missing', 'Create it when no record has that name', 'select:|yes']],
};
export const E13_STEP_REQUIRED = { associate_records: ['mode', 'record_type', 'name'] };

// ---------- D-A3-038: the mailbox an email came in on ----------
// Every address the mail reached: the personal mailbox address, else each To / Cc / Delivered-To address with any "+token" tag
// removed, lower case, de-duplicated, joined with "|" ('' when unknown). inbox_is / inbox_contains match when any of them does.
export function inboxOf(msg, mailbox = null) {
  const strip = (a) => String(a || '').trim().toLowerCase().replace(/\+[^@]*@/, '@');
  if (mailbox?.address) return strip(mailbox.address).slice(0, 200);
  const all = [...(msg?.to || []), ...(msg?.cc || []), ...(msg?.deliveredTo || [])].filter((a) => String(a || '').includes('@')).map((a) => strip(a).replace(/\|/g, '').slice(0, 200));
  return [...new Set(all)].slice(0, 10).join('|');
}
// inbox_is: the filter's alternatives against each address of the mail.
export function inboxIs(have, filter) {
  const want = String(filter ?? '').split('|').map((a) => a.trim().toLowerCase()).filter(Boolean);
  if (!want.length) return true;
  return String(have ?? '').split('|').some((a) => want.includes(a.trim().toLowerCase()));
}

// ---------- D-A3-041: calendar group filter ----------
// v: "3|4" group ids. True when the event's calendar belongs to any of those groups of this project.
export async function calendarGroupOk(db, scope, payload, v) {
  const list = String(v ?? '').split('|').map((x) => Number(x.trim())).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 20);
  if (!list.length) return String(v ?? '').trim() === ''; // a value that names no group id (e.g. a typed name) never matches
  const cal = Number(payload?.calendar_id);
  if (!Number.isSafeInteger(cal) || cal < 1) return false;
  return !!await db.get(`SELECT 1 AS x FROM crm_calendar_group_members WHERE workspace_id=? AND project_id=? AND calendar_id=? AND group_id IN (${list.map(() => '?').join(',')}) LIMIT 1`, [scope.workspaceId, scope.projectId, cal, ...list]);
}

// ---------- D-A3-040: client portal file ----------
const clean = (v, max) => (v == null ? '' : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max));
export function portalFileShape(d) {
  const name = clean(d.file_name, 200);
  const ext = (name.includes('.') ? name.split('.').pop() : clean(d.file_type, 20)).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
  return { file_name: name, file_type: ext, file_size: Math.max(0, Math.trunc(Number(d.file_size) || 0)), portal: clean(d.portal, 80) };
}

// ---------- D-A3-063: a task held by a company or record when no contact exists ----------
// Returns a step result, or null when the run has neither a company nor a record (the caller then skips as before).
export async function taskWithoutContact(db, run, cfg, { mergeText, dry, next }) {
  const W = run.workspace_id; const P = run.project_id;
  const company = run.company_id != null ? await db.get('SELECT id, name FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [run.company_id, W, P]) : null;
  const record = run.record_id != null ? await db.get('SELECT id, name FROM crm_object_records WHERE id=? AND workspace_id=? AND project_id=?', [run.record_id, W, P]) : null;
  if (!company && !record) return null;
  const title = (await mergeText(String(cfg.title || 'Follow up'))).slice(0, 160);
  if (!title.trim()) return { outcome: 'skipped', detail: 'The task came out empty', next };
  const days = Math.max(0, Math.min(365, Number(cfg.due_in_days) || 0));
  let assignee = null;
  if (cfg.assignee_id && await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [Number(cfg.assignee_id), W])) assignee = Number(cfg.assignee_id);
  const holder = company ? company.name : record.name;
  if (dry) return { outcome: 'ok', detail: `Would add task "${title}" for ${holder}`, next };
  const r = await db.run('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, company_id, title, due_at, assignee_id) VALUES (?,?,NULL,?,?,?,?)', [W, P, company ? company.id : null, title, new Date(Date.now() + days * 86400000), assignee]);
  if (company) await db.run("INSERT IGNORE INTO crm_activity_links (workspace_id, project_id, kind, activity_id, target_kind, target_id) VALUES (?,?,'task',?,'company',?)", [W, P, r.insertId, company.id]);
  if (record) await db.run("INSERT IGNORE INTO crm_activity_links (workspace_id, project_id, kind, activity_id, target_kind, target_id) VALUES (?,?,'task',?,'record',?)", [W, P, r.insertId, record.id]);
  return { outcome: 'ok', detail: `Task "${title}" added for ${holder}`, next };
}

// ---------- D-A3-064: Associate records ----------
// The run's own record (the trigger's) is linked to, or unlinked from, another record found by type key and name.
export async function runE13Step(db, scope, run, step, cfg, c, { mergeText, dry, next }) {
  const W = run.workspace_id; const P = run.project_id;
  const skip = (detail) => ({ outcome: 'skipped', detail, next });
  if (step.type !== 'associate_records') return { outcome: 'failed', detail: 'Unknown lane E step', next: '' };
  if (!eOn('workflowRecordLinks')) return skip('Associate records is turned off for this workspace');
  if (run.record_id == null) return skip('This run has no custom record to link from');
  const mine = await db.get('SELECT id, name FROM crm_object_records WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [run.record_id, W, P]);
  if (!mine) return skip('The run\'s record is gone or archived');
  const key = String(cfg.record_type || '').trim().toLowerCase().slice(0, 30);
  const type = key ? await db.get('SELECT id, singular FROM crm_object_types WHERE workspace_id=? AND project_id=? AND object_key=? AND archived_at IS NULL', [W, P, key]) : null;
  if (!type) return skip(`No active record type with the key "${key}"`);
  const name = (await mergeText(String(cfg.name || ''))).trim().slice(0, 190);
  if (!name) return skip('The record name came out empty');
  let other = await db.get('SELECT id, name FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=? AND name=? AND archived_at IS NULL ORDER BY id LIMIT 1', [W, P, type.id, name]);
  if (!other && cfg.create_if_missing === 'yes' && cfg.mode !== 'remove') {
    if (dry) return { outcome: 'ok', detail: `Would create a ${type.singular} called "${name}" and link it`, next };
    const obj = await import('./custom-objects.js'); // the normal path: caps, name lock, required fields, activity log and the Record Created trigger
    await db.run('SAVEPOINT e13_create');
    try {
      const made = await obj.createRecordTx(db, { workspaceId: W, projectId: P, userId: null }, { _workflow_id: run.workflow_id, type_id: type.id, name, values: {} });
      other = { id: made.id ?? made.insertId, name };
    } catch (e) { if (e?.statusCode >= 400 && e?.statusCode < 500) { await db.run('ROLLBACK TO SAVEPOINT e13_create'); return skip(`The ${type.singular} was not created: ${e.message}`); } throw e; }
  }
  if (!other) return skip('No matching record to link');
  if (Number(other.id) === Number(mine.id)) return skip('A record cannot be linked to itself');
  const [a, b] = Number(mine.id) < Number(other.id) ? [mine.id, other.id] : [other.id, mine.id];
  if (dry) return { outcome: 'ok', detail: `Would ${cfg.mode === 'remove' ? 'unlink' : 'link'} "${mine.name}" and "${other.name}"`, next };
  if (cfg.mode === 'remove') {
    const r = await db.run('DELETE FROM crm_record_links WHERE workspace_id=? AND project_id=? AND record_a=? AND record_b=?', [W, P, a, b]);
    return { outcome: 'ok', detail: r.affectedRows ? `"${mine.name}" and "${other.name}" unlinked` : 'They were not linked', next };
  }
  const r = await db.run('INSERT IGNORE INTO crm_record_links (workspace_id, project_id, record_a, record_b) VALUES (?,?,?,?)', [W, P, a, b]);
  return { outcome: 'ok', detail: r.affectedRows ? `"${mine.name}" linked to "${other.name}"` : `"${mine.name}" was already linked to "${other.name}"`, next };
}
// The records linked to one record (read helper for panels and tests).
export async function linkedRecords(db, scope, recordId) {
  return db.all(`SELECT r.id, r.name, r.type_id FROM crm_record_links l JOIN crm_object_records r ON r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.id=IF(l.record_a=?, l.record_b, l.record_a) AND r.archived_at IS NULL WHERE l.workspace_id=? AND l.project_id=? AND (l.record_a=? OR l.record_b=?) ORDER BY r.name`, [recordId, scope.workspaceId, scope.projectId, recordId, recordId]);
}
