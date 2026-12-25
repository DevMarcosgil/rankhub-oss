// PM Facility Links (migration 895): the daily due-card reminder run.
// Wired exactly like the field photo-mirror sweep: this module registers the job handler on
// import (src/jobs/index.js), and src/worker.js scheduleJobs calls ensurePmFacilityReminderJobs()
// every scheduler tick; it enqueues ONE deduped run per UTC day and only while BOTH
// PM_FACILITY_LINKS=1 and PM_FACILITY_REMINDERS=1 (either flag off = nothing is queued, nothing
// sends). The run itself iterates every (workspace, project) scope that has due PM-property
// cards and calls sendDueReminders per scope with the real mail sender; sendDueReminders keeps
// its per-due-date idempotency (last_reminded_on), so no assignee is emailed twice for one due
// date. Reminder scope is PM properties only: dueReminderRows requires property_id<>0 and a
// live (non-archived) pm_properties row, so legacy facility rules (property_id 0, e.g.
// Beattyville) are never swept.
import { registerJob, enqueue } from '../jobs.js';
import { one, q } from '../db.js';
import { isPmFacilityLinksEnabled, isPmFacilityRemindersEnabled, sendDueReminders } from '../pm/facility-links.js';
import { sendMail } from '../integrations/mail.js';

export const PM_FACILITY_REMINDERS_JOB = 'pm/facility-reminders-daily';

export async function runPmFacilityReminders({ env = process.env, send } = {}) {
  if (!isPmFacilityLinksEnabled(env)) return { skipped: 'links_flag_off', sent: 0, scopes: [] };
  if (!isPmFacilityRemindersEnabled(env)) return { skipped: 'reminders_flag_off', sent: 0, scopes: [] };
  const scopes = await q(`SELECT DISTINCT workspace_id, project_id FROM field_maintenance_rules
    WHERE active=1 AND property_id<>0 AND next_due_on IS NOT NULL ORDER BY workspace_id, project_id`);
  let sent = 0;
  const perScope = [];
  for (const s of scopes) {
    const scope = { workspaceId: Number(s.workspace_id), projectId: Number(s.project_id) };
    const out = await sendDueReminders(scope, { send: send || ((m) => sendMail(m)), env });
    sent += Number(out.sent || 0);
    perScope.push({ workspace_id: scope.workspaceId, project_id: scope.projectId, sent: Number(out.sent || 0) });
  }
  return { sent, scopes: perScope };
}

// Called from the scheduler (src/worker.js scheduleJobs): one reminder job per UTC day.
export async function ensurePmFacilityReminderJobs(date = new Date().toISOString().slice(0, 10), env = process.env) {
  if (!isPmFacilityLinksEnabled(env) || !isPmFacilityRemindersEnabled(env)) return null;
  const key = `pm-reminders:${date}`;
  const done = await one('SELECT id FROM jobs WHERE type = ? AND workspace_id IS NULL AND JSON_EXTRACT(payload, "$.key") = ? LIMIT 1', [PM_FACILITY_REMINDERS_JOB, key]);
  if (done) return null;
  return enqueue(PM_FACILITY_REMINDERS_JOB, { key }, { dedupe: true });
}

registerJob(PM_FACILITY_REMINDERS_JOB, async () => ({ done: true, result: await runPmFacilityReminders() }));
