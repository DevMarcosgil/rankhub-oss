// GHL parity lane B (D-A2-136), migration 446: the arrival window and visit statuses of a job's appointments (its visits), behind
// CRM_FIELD_VISITS (default off). The project keeps one arrival window and its own list of statuses; the Job page Schedule tab shows
// "Arrives between ..." under each visit and lets anyone who can edit the job set the visit's status. Each status change is written
// to the job's Job Log; a status marked "alert" tells the person assigned to the visit and the managers in the app. A status marked
// "tell" also messages the job's customer (Batch R2, only while CRM_VISIT_CUSTOMER_TELL is on), through the standard draft + deliver
// gates; the outcome is written to the Job Log either way. Every query is scoped by workspace and project, and a visit is reached only through a job this login may see.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { config } from '../config.js';
import { writeLog } from './store.js';
import { requireJobAccess } from './job-access.js';
import * as team from './team.js';
import { notify, managers } from '../crm/notifications.js';
import { openConversation, saveDraft, normalizeAddress } from '../crm/messaging.js';
import { deliver } from '../crm/email-out.js';
import { deliverText } from '../crm/phone/messages.js';
import * as V from './visit-rules.js';
import * as w32 from '../crm/calendar-w32.js';

export const visitsOn = () => config.crm?.fieldVisits === true;
export const tellOn = () => config.crm?.visitCustomerTell === true;

export async function getSettings(scope, db = { get: one }) {
  const r = await db.get('SELECT arrival_window_minutes, statuses FROM field_visit_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return r ? { arrival_window_minutes: Number(r.arrival_window_minutes || 0), statuses: V.parseStatuses(r.statuses) } : { ...V.DEFAULTS, statuses: [...V.DEFAULT_STATUSES] };
}
export async function saveSettings(scope, input = {}) {
  if (!(await team.can(scope, 'admin'))) fail(403, 'Only the owner or a role with the admin permission changes the visit settings.');
  const cur = await getSettings(scope);
  const minutes = input.arrival_window_minutes !== undefined ? V.cleanWindow(input.arrival_window_minutes) : cur.arrival_window_minutes;
  const statuses = input.statuses !== undefined ? V.cleanStatuses(input.statuses) : cur.statuses;
  return tx(async (db) => {
    await db.run('INSERT INTO field_visit_settings (project_id, workspace_id, arrival_window_minutes, statuses, updated_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE arrival_window_minutes=VALUES(arrival_window_minutes), statuses=VALUES(statuses), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)',
      [scope.projectId, scope.workspaceId, minutes, JSON.stringify(statuses), scope.userId ?? null]);
    await activity(db, scope, 'field.visit_settings.saved', null, `arrival window ${minutes} min, ${statuses.length} statuses`);
    return { arrival_window_minutes: minutes, statuses };
  });
}

// The Schedule tab's visits with their arrival window text and status. `visits` come from schedule.appointmentsForJob (already
// limited to a job this login may see), so only their ids are looked up here.
export async function decorate(scope, visits) {
  const s = await getSettings(scope);
  const ids = visits.map((v) => Number(v.id)).filter(Boolean);
  if (!ids.length) return visits;
  const ph = ids.map(() => '?').join(',');
  const times = await q(`SELECT a.id, a.start_ms, k.timezone, st.status_key FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id
    LEFT JOIN field_visit_status st ON st.appointment_id=a.id AND st.workspace_id=a.workspace_id AND st.project_id=a.project_id WHERE a.workspace_id=? AND a.project_id=? AND a.id IN (${ph})`, [scope.workspaceId, scope.projectId, ...ids]);
  const by = new Map(times.map((r) => [Number(r.id), r]));
  return visits.map((v) => {
    const r = by.get(Number(v.id));
    return { ...v, arrival: r ? V.arrivalText(Number(r.start_ms), s.arrival_window_minutes, r.timezone) : '', visit_status: r?.status_key || '', visit_status_label: V.labelFor(s.statuses, r?.status_key) };
  });
}

// Set a visit's status. The visit must be an appointment on a job of this project that this login may see, and the role needs jobs.edit.
// Like every appointment action on the Calendars page, a calendar hidden from this person, or one where they see only their own
// appointments, answers 404 for an appointment that is not theirs. isAdmin is the session's admin right (owner or admin).
export async function setVisitStatus(scope, input = {}, { isAdmin = false } = {}) {
  if (!(await team.can(scope, 'jobs.edit'))) fail(403, 'Your role cannot edit jobs (jobs.edit).');
  const s = await getSettings(scope);
  const key = String(input.status || '').trim();
  const status = s.statuses.find((x) => x.key === key);
  if (!status) fail(400, 'Choose one of the visit statuses');
  const a = await one('SELECT id, job_id, title, assigned_user_id, calendar_id FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.appointment_id, 'Visit'), scope.workspaceId, scope.projectId]);
  if (!a || a.job_id == null) fail(404, 'Visit not found');
  await requireJobAccess(scope, a.job_id, 'Visit not found');
  try { await w32.appointmentAccess(scope, a.id, isAdmin); } catch (e) { if (e.crm && e.statusCode === 404) fail(404, 'Visit not found'); throw e; }
  const out = await tx(async (db) => {
    const prev = await db.get('SELECT status_key FROM field_visit_status WHERE appointment_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [a.id, scope.workspaceId, scope.projectId]);
    if (prev?.status_key === status.key) return { appointment_id: Number(a.id), status: status.key, unchanged: true };
    await db.run('INSERT INTO field_visit_status (appointment_id, workspace_id, project_id, status_key, changed_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE status_key=VALUES(status_key), changed_by=VALUES(changed_by), changed_at=CURRENT_TIMESTAMP(3)',
      [a.id, scope.workspaceId, scope.projectId, status.key, scope.userId ?? null]);
    await writeLog(db, scope, a.job_id, 'schedule', `Visit "${a.title || `appointment #${a.id}`}" (appointment #${a.id}) is now ${status.label}`);
    await activity(db, scope, 'field.visit.status', a.id, status.label);
    if (status.notify) {
      const job = await db.get('SELECT job_code FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [a.job_id, scope.workspaceId, scope.projectId]);
      const who = [...new Set([a.assigned_user_id, ...(await managers(scope.workspaceId, db))].map(Number).filter((id) => id > 0 && id !== Number(scope.userId)))];
      await notify(scope, who, { kind: 'job_status', title: `${job?.job_code || 'Job'}: visit ${status.label}`, body: a.title || '', url: `/field/job?project=${scope.projectId}&job=${a.job_id}&tab=schedule` }, { db });
    }
    return { appointment_id: Number(a.id), status: status.key };
  });
  // Batch R2 D-A2-136: a "tell" status messages the job's customer after the change is saved, through the same draft + deliver
  // gates as every customer message. The outcome joins the Job Log either way; a blocked send never undoes the status change.
  if (status.tell && tellOn() && !out.unchanged) {
    const customer_told = await tellCustomer(scope, a, status, s).catch((e) => `not sent: ${String(e?.message || 'failed').slice(0, 120)}`);
    return { ...out, customer_told };
  }
  return out;
}
// The customer message for a "tell" status: the new status and, when the project sets one, the arrival window. Text when the
// customer has a mobile number, email otherwise. Returns a short outcome string.
async function tellCustomer(scope, a, status, settings) {
  const job = await one('SELECT id, job_code, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [a.job_id, scope.workspaceId, scope.projectId]);
  const contact = job?.contact_id ? await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [job.contact_id, scope.workspaceId, scope.projectId]) : null;
  let outcome;
  if (!contact) outcome = 'no customer on the job';
  else {
    const t = await one('SELECT a.start_ms, k.timezone FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id WHERE a.id=? AND a.workspace_id=? AND a.project_id=?', [a.id, scope.workspaceId, scope.projectId]);
    const arrival = t ? V.arrivalText(Number(t.start_ms), settings.arrival_window_minutes, t.timezone) : '';
    const body = `Your visit${job.job_code ? ` (${job.job_code})` : ''} is now: ${status.label}.${arrival ? ` ${arrival}.` : ''}`;
    const channel = contact.phone ? 'sms' : contact.email ? 'email' : null;
    if (!channel) outcome = 'the customer has no phone or email on file';
    else if (!normalizeAddress(channel, channel === 'email' ? contact.email : contact.phone)) outcome = 'the customer has no reachable address';
    else {
      const conv = await openConversation(scope, { contact_id: contact.id, channel });
      const draft = await saveDraft(scope, { conversation_id: conv.id, subject: channel === 'email' ? `Your visit: ${status.label}` : '', body, source_type: 'visit', source_name: String(job.job_code || 'Visit').slice(0, 120) });
      const sent = channel === 'email' ? await deliver(scope.workspaceId, Number(draft.id), { projectId: scope.projectId }) : await deliverText(scope, Number(draft.id));
      outcome = sent.sent ? `sent by ${channel === 'sms' ? 'text' : 'email'}` : `not sent: ${sent.reason || sent.status || 'blocked'}`;
    }
  }
  await tx(async (db) => { await writeLog(db, scope, a.job_id, 'schedule', `Customer message for visit status "${status.label}": ${outcome}`); });
  return outcome;
}
