import { one, q } from '../db.js';
import { fail } from '../crm/store.js';
import { businessDay, fromBusinessTime } from './store.js';
import { daysInStatus } from './boards.js';
import { productionFilters, productionSummary } from './production-review-model.js';
import { laborPlans } from './production-review-estimates.js';
export { productionCsv } from './production-review-model.js';

// Count candidate estimates before joining lines. This includes drafts and
// independent estimate families. Only one locked leaf can contribute labor.
async function estimatePlans(ids,jobIds) {
  if (!jobIds.length) return new Map();
  const lines = await q(`SELECT p.job_id jobId,p.id estimateId,p.candidates,p.isLocked,
      p.planHours,p.wasteMode,i.id itemId,i.data,i.totals lineTotals,a.quantities
    FROM (
      SELECT e.id,e.workspace_id,e.project_id,e.job_id,
        COUNT(*) OVER (PARTITION BY e.workspace_id,e.project_id,e.job_id) candidates,
        (e.status='locked' AND e.locked_at IS NOT NULL) isLocked,
        JSON_UNQUOTE(JSON_EXTRACT(e.totals,'$.hours')) planHours,
        JSON_UNQUOTE(JSON_EXTRACT(e.layout,'$.waste_mode')) wasteMode
      FROM field_estimates e
      WHERE e.workspace_id=? AND e.project_id=? AND e.job_id IN (?) AND e.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM field_estimates child
          WHERE child.workspace_id=e.workspace_id AND child.project_id=e.project_id AND child.job_id=e.job_id
            AND child.parent_estimate_id=e.id AND child.deleted_at IS NULL)
    ) p
    LEFT JOIN field_estimate_items i ON i.workspace_id=p.workspace_id AND i.project_id=p.project_id
      AND i.estimate_id=p.id AND p.candidates=1 AND p.isLocked=1 AND i.kind='item'
    LEFT JOIN field_estimate_areas a ON a.workspace_id=p.workspace_id AND a.project_id=p.project_id
      AND a.estimate_id=p.id AND a.id=i.area_id`,[...ids,jobIds]);
  return laborPlans(lines.map(line=>({...line,locked:line.isLocked})));
}

// Both the browser and the API check plan, direct-owner session/key and seat
// privileges. Verify the actual subject and project again for this full report.
export async function productionReview(scope, input = {}) {
  const filters = productionFilters(input);
  const {workspaceId, projectId, userId} = scope || {};
  if (!workspaceId || !userId || !projectId || scope.forceCrmOwn ||
      ['assigned','own'].includes(scope.jobScope)) fail(403,'Full owner access required.');
  const subject = await one(`SELECT u.role FROM users u JOIN projects p ON p.workspace_id=u.workspace_id
    WHERE u.workspace_id=? AND p.id=? AND u.id=?`,[workspaceId,projectId,userId]);
  if (!subject) fail(404,'Business not found.');
  if (subject.role!=='owner') fail(403,'Full owner access required.');

  const now = new Date();
  const asOf = businessDay(now).date;
  const ids = [workspaceId,projectId];
  // Pre-aggregate each one-to-many table separately, so two tasks cannot
  // double a time entry. A linked stage rule overrides the inline blocking
  // flag on its task. Standalone stage rules have no task ID.
  const jobs = await q(`SELECT j.id, j.job_code code, j.status stage, j.status_changed_at,
      j.crew, j.sales_rep rep, j.lead_source leadSource, j.type, s.kind, s.journey_step step,
      DATE_FORMAT(j.date_contract,'%Y-%m-%d') contract, DATE_FORMAT(j.date_build_start,'%Y-%m-%d') buildStart,
      DATE_FORMAT(j.date_build_end,'%Y-%m-%d') buildEnd, DATE_FORMAT(j.date_completed,'%Y-%m-%d') finished,
      e.minutes, t.openTasks, t.lateTasks, COALESCE(t.blockers,0)+COALESCE(b.blockers,0) blockers
    FROM field_jobs j
    LEFT JOIN crm_contacts c ON c.workspace_id=j.workspace_id AND c.project_id=j.project_id AND c.id=j.contact_id
    LEFT JOIN field_statuses s ON s.workspace_id=j.workspace_id AND s.project_id=j.project_id AND s.id=(
      SELECT fs.id FROM field_statuses fs
      JOIN field_workflows w ON w.workspace_id=fs.workspace_id AND w.project_id=fs.project_id AND w.id=fs.workflow_id
      WHERE fs.workspace_id=j.workspace_id AND fs.project_id=j.project_id AND fs.label=j.status
        AND (fs.workflow_id=j.workflow_id OR (j.workflow_id IS NULL AND w.is_default=1))
        AND fs.archived_at IS NULL AND w.archived_at IS NULL ORDER BY fs.sort,fs.id LIMIT 1)
    LEFT JOIN (
      SELECT workspace_id,project_id,job_id,SUM(minutes) minutes FROM field_time_entries
      WHERE workspace_id=? AND project_id=? AND ended_at IS NOT NULL AND minutes>0
      GROUP BY workspace_id,project_id,job_id
    ) e ON e.workspace_id=j.workspace_id AND e.project_id=j.project_id AND e.job_id=j.id
    LEFT JOIN (
      SELECT a.workspace_id,a.project_id,a.job_id,COUNT(*) openTasks,
        SUM(CASE WHEN a.due_at<? THEN 1 ELSE 0 END) lateTasks,
        SUM(CASE WHEN r.id IS NULL THEN a.is_blocking
          WHEN r.is_blocking=1 AND r.status='open' AND r.completed_at IS NULL THEN 1 ELSE 0 END) blockers
      FROM crm_tasks a
      LEFT JOIN field_blocking_tasks r ON r.workspace_id=a.workspace_id AND r.project_id=a.project_id
        AND r.field_job_id=a.job_id AND r.task_id=a.id
      WHERE a.workspace_id=? AND a.project_id=? AND a.job_id IS NOT NULL AND a.completed_at IS NULL
        AND a.parent_task_id IS NULL AND a.is_sample=0
      GROUP BY a.workspace_id,a.project_id,a.job_id
    ) t ON t.workspace_id=j.workspace_id AND t.project_id=j.project_id AND t.job_id=j.id
    LEFT JOIN (
      SELECT workspace_id,project_id,field_job_id,COUNT(*) blockers FROM field_blocking_tasks
      WHERE workspace_id=? AND project_id=? AND task_id IS NULL AND is_blocking=1 AND status='open' AND completed_at IS NULL
      GROUP BY workspace_id,project_id,field_job_id
    ) b ON b.workspace_id=j.workspace_id AND b.project_id=j.project_id AND b.field_job_id=j.id
    WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL AND j.deleted_at IS NULL
      AND j.merged_into_id IS NULL AND COALESCE(c.is_sample,0)=0`,
  [...ids,fromBusinessTime(asOf,'00:00'),...ids,...ids,...ids]);
  const estimates = await estimatePlans(ids,jobs.map(job=>job.id));
  return productionSummary(jobs.map(job=>({
    ...job, stageDays:daysInStatus(job.status_changed_at,now), source:job.leadSource,
    start:job.buildStart, end:job.buildEnd, estimate:estimates.get(Number(job.id)),
  })),filters,asOf);
}
