// src/field/schedule.js — Field quick wins (2026-10-07, B): put a job on a CRM calendar from the job page. The booking
// goes through src/crm/calendar.js bookAppointment (opening hours, buffers, double-booking lock and the replay key all
// apply) with the job's customer, the job, the assignee and a length. The first appointment fills Build Start Date
// when it is blank (guarded in SQL, so a date set meanwhile is never overwritten). Nothing is sent to the customer.
import { q, one } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import * as calendar from '../crm/calendar.js';
import { requireJobAccess } from './job-access.js';
import { writeLog, BUSINESS_TZ } from './store.js';
import { queueSync } from './sync-outbox.js';
import { notTrashed } from './schema-probe.js';

export const DURATIONS = [60, 120, 240, 480, 600];
export function titleFor(job) {
  return [job?.job_code, job?.customer_name, job?.type].map((v) => String(v ?? '').trim()).filter(Boolean).join(' · ').slice(0, 160);
}
export async function scheduleJob(scope, input = {}) {
  const job = await one(`SELECT j.id, j.job_code, j.type, j.contact_id, j.date_build_start, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.id=? AND j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${await notTrashed('j')}`, [idOf(input.job_id, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  if (!job.contact_id) fail(400, 'This job has no customer yet. Add the customer on Overview first.');
  const cal = await calendar.readCalendar(scope, input.calendar_id);
  const startAt = calendar.localToIso(String(input.date || ''), String(input.time || ''), cal.timezone);
  const appt = await calendar.bookAppointment(scope, {
    calendar_id: cal.id, contact_id: job.contact_id, job_id: job.id, assigned_user_id: input.assigned_user_id ?? '', duration_minutes: input.duration_minutes ?? '',
    start_at: startAt, title: String(input.title || '').trim() || titleFor(job), notes: input.notes || '', request_key: input.request_key,
  });
  const day = calendar.localDate(Date.parse(appt.start_at), BUSINESS_TZ);
  const marker = `appointment #${appt.id}`;
  const filled = await tx(async (db) => {
    const r = await db.run('UPDATE field_jobs SET date_build_start=?, revision=revision+1 WHERE id=? AND workspace_id=? AND date_build_start IS NULL', [day, job.id, scope.workspaceId]);
    if (r.affectedRows) await queueSync(db, scope, 'job', job.id, { source: 'app' });
    // A replay of the same request key returns the same appointment; its log line is written once.
    if (!await db.get("SELECT id FROM field_log WHERE job_id=? AND workspace_id=? AND kind='schedule' AND said LIKE ? LIMIT 1", [job.id, scope.workspaceId, `%${marker}%`])) {
      await writeLog(db, scope, job.id, 'schedule', `Scheduled ${appt.title} (${marker}) for ${calendar.localLabel(appt.start_at, cal.timezone)} on ${cal.name}${r.affectedRows ? `; Build Start Date set to ${day}` : ''}`);
    }
    return r.affectedRows > 0;
  });
  return { ...appt, build_start_filled: filled, build_start: filled ? day : null };
}
// Upcoming (and up to a day past) appointments on the job, soonest first.
export async function appointmentsForJob(scope, jobId, { now = Date.now() } = {}) {
  const id = idOf(jobId, 'Job');
  await requireJobAccess(scope, id);
  const rows = await q(`SELECT a.*, k.name AS calendar_name, k.timezone, u.name AS assignee_name FROM crm_appointments a
    JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id LEFT JOIN users u ON u.id=a.assigned_user_id AND u.workspace_id=a.workspace_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.job_id=? AND a.status<>'cancelled' AND a.end_ms>=? ORDER BY a.start_ms LIMIT 50`, [scope.workspaceId, scope.projectId, id, now - 86400000]);
  return rows.map((a) => ({ ...calendar.safeAppointment(a), calendar_name: a.calendar_name, assignee_name: a.assignee_name || '',
    when: calendar.localLabel(new Date(Number(a.start_ms)).toISOString(), a.timezone), minutes: Math.round((Number(a.end_ms) - Number(a.start_ms)) / 60000) }));
}
