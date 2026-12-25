// Follow-up reminders run on RankHub's durable job queue (src/jobs.js), not a second engine.
// A dated follow-up enqueues one `crm_followup_due` job (deduped per task). When it comes due the
// worker marks the task reminded and writes an activity row. It never sends a message: outbound
// SMS/webhook delivery is behind CRM_TWILIO_ENABLED / CRM_SVIX_ENABLED, off by default, and no
// sender exists in this module.
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { config } from '../config.js';
import { notify } from './notifications.js';
import { getQuoteFollowupPolicy, runQuoteFollowupSweep } from '../field/quote-followup-policy.js';

export const FOLLOWUP_JOB = 'crm_followup_due';

export function messagingStatus() {
  const c = config.crm || {};
  return {
    sms: c.twilioEnabled ? 'enabled_but_not_ported' : 'disabled',
    webhooks: c.svixEnabled ? 'enabled_but_not_ported' : 'disabled',
  };
}

const toMysql = d => new Date(d).toISOString().slice(0, 19).replace('T', ' ');

export async function scheduleFollowup({ workspaceId, taskId, dueAt }) {
  if (!dueAt) return null;
  const runAfter = toMysql(dueAt);
  const id = await enqueue(FOLLOWUP_JOB, { key: `crm-task:${taskId}`, taskId }, { workspaceId, runAfter, dedupe: true });
  // A queued job for this task may carry an older due time; move it to the new one.
  await q('UPDATE jobs SET run_after=? WHERE id=? AND state="queued"', [runAfter, id]);
  return id;
}

export async function runFollowup(job) {
  const task = await one('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=?', [Number(job.payload.taskId), job.workspace_id]);
  // 105: a task may carry its own reminder time; without one the due time is the reminder.
  const at = task?.reminder_at || task?.due_at;
  if (!task || task.completed_at || task.reminded_at || !at) return { done: true, result: { skipped: true } };
  if (new Date(at).getTime() > Date.now() + 1000) return { done: false, next: toMysql(at) };
  const r = await q('UPDATE crm_tasks SET reminded_at=NOW() WHERE id=? AND workspace_id=? AND reminded_at IS NULL AND completed_at IS NULL', [task.id, task.workspace_id]);
  if (r.affectedRows) {
    await (await import('./workflow-w41.js')).emitTaskReminder(task); // W4.1 GHL-430: the Task Reminder trigger (never throws)
    await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,"task.due",?,?)',
      [task.workspace_id, task.project_id, task.id, `Follow-up due: ${task.title} (no message sent)`.slice(0, 500)]);
    // jn107; field quick wins (C): the assignee, or whoever created the task when nobody is assigned. A job task links
    // to the job's Tasks tab and carries its note. In-app always; email only by that user's preference and SMTP.
    const who = task.assignee_id || task.created_by;
    const url = task.job_id ? `/field/job?project=${task.project_id}&job=${task.job_id}&tab=tasks` : `/crm/tasks?project=${task.project_id}`;
    if (who) await notify({ workspaceId: task.workspace_id, projectId: task.project_id }, [who], { kind: 'task_due', title: `Task due: ${task.title}`, body: task.description ? String(task.description).slice(0, 300) : '', url });
    // 105: a task on a job also shows up as an in-app notice on the Jobs side (field_notices, migration 097).
    if (task.job_id) {
      await q('INSERT INTO field_notices (workspace_id, project_id, job_id, kind, text, href) VALUES (?,?,?,?,?,?)',
        [task.workspace_id, task.project_id, task.job_id, 'task_due', `Task due: ${task.title}`.slice(0, 500), `/field/job?project=${task.project_id}&job=${task.job_id}&tab=tasks`]).catch(() => {});
    }
  }
  return { done: true, result: { reminded: !!r.affectedRows, delivery: messagingStatus() } };
}

registerJob(FOLLOWUP_JOB, runFollowup);

const QUOTE_JOB = 'field_quote_followups';
const PAGE_SIZE = 100;

export async function ensureQuoteFollowupJobs() {
  const projects = await q(`SELECT f.workspace_id, f.project_id FROM field_quote_followup_policies f
    JOIN projects p ON p.id=f.project_id AND p.workspace_id=f.workspace_id WHERE f.enabled=1`);
  for (const project of projects) {
    await enqueue(QUOTE_JOB, { key: String(project.project_id), projectId: project.project_id },
      { workspaceId: project.workspace_id, dedupe: true });
  }
}

export async function runScheduledQuoteFollowups(job, now = new Date()) {
  const scope = { workspaceId: job.workspace_id, projectId: job.payload.projectId };
  if (!(await getQuoteFollowupPolicy(scope)).enabled) return { done: true, result: { disabled: true } };
  // Only the candidate IDs are paged. The sweep reads eligibility under each quote's lock.
  const quotes = await q(`SELECT p.id FROM field_proposals p
    WHERE p.workspace_id=? AND p.project_id=? AND p.id>? AND p.status<>'draft' AND p.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM field_quote_followup_log l
        WHERE l.workspace_id=p.workspace_id AND l.project_id=p.project_id AND l.proposal_id=p.id AND l.step_number=0)
    ORDER BY p.id LIMIT ?`, [scope.workspaceId, scope.projectId, Number(job.payload.afterId) || 0, PAGE_SIZE]);
  const { queued, suppressed, skipped } = await runQuoteFollowupSweep(scope, { quotes, now });
  const fullPage = quotes.length === PAGE_SIZE;
  return { done: false, next: fullPage ? now : new Date(now.getTime() + 3600000),
    payload: { ...job.payload, afterId: fullPage ? quotes.at(-1).id : 0 }, result: { queued, suppressed, skipped } };
}

registerJob(QUOTE_JOB, job => runScheduledQuoteFollowups(job));
