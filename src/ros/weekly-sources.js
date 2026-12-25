import { fromBusinessTime } from '../field/store.js';
import { compute, offset } from './weekly-metrics.js';

// All SQL fragments come from the literal column names below. Use Eastern
// midnights for timestamps, stored business dates for DATE columns. This also
// works across DST without relying on MySQL's optional time zone tables.
function buckets(starts, today, timestamp) {
  const since = timestamp ? day => fromBusinessTime(day,'00:00') : day => day;
  const boundaries = starts.map(since);
  const slot = column => 'CASE ' + starts.map((_,i) => 'WHEN '+column+' >= ? THEN '+i).join(' ') + ' ELSE '+starts.length+' END';
  return { slot, boundaries, limit:timestamp ? new Date() : offset(today,1) };
}

const realContact = 'c.is_sample=0 AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.merged_into_id IS NULL';
const contactJoin = alias => `LEFT JOIN crm_contacts c ON c.workspace_id=${alias}.workspace_id AND c.project_id=${alias}.project_id AND c.id=${alias}.contact_id`;
const nonSample = 'COALESCE(c.is_sample,0)=0';
const scoped = alias => alias+'.workspace_id=? AND '+alias+'.project_id=?';

export async function sourceWeeks(db, scope, ranges, today) {
  const ids = [scope.workspaceId, scope.projectId];
  const starts = ranges.map(r=>r.start);
  const clock = buckets(starts,today,true);
  const dates = buckets(starts,today,false);
  const clockArgs = [...clock.boundaries,...ids,clock.limit];
  const dateArgs = [...dates.boundaries,...ids,dates.limit];
  const raw = ranges.map(()=>({}));

  // A historical bucket outside the window establishes that this source
  // was already in use. Do not infer zero before the first recorded event.
  function record(source, groups, defaults) {
    const oldest = Math.max(-1,...groups.map(row => Number(row.week_slot)));
    const numeric = new Map(groups.map(({ week_slot,...rest }) => [
      Number(week_slot), Object.fromEntries(Object.entries(rest).map(([key,n]) => [key,Number(n)])),
    ]));
    for (const [index,data] of raw.entries()) {
      if (index<=oldest) data[source] = numeric.get(index) || defaults;
    }
  }

  record('contacts', await db.all(`SELECT ${clock.slot('c.created_at')} week_slot, COUNT(*) count
    FROM crm_contacts c WHERE ${scoped('c')} AND c.created_at<? AND ${realContact}
    GROUP BY week_slot`,clockArgs), { count:0 });

  record('deals', await db.all(`SELECT ${clock.slot('o.closed_at')} week_slot,
      SUM(o.status='won') won, SUM(o.status='lost') lost, SUM(o.closed_at_source='backfill') assumed,
      SUM(o.status='won' AND COALESCE(o.amount_cents,0)<=0) unpriced,
      SUM(CASE WHEN o.status='won' THEN o.amount_cents ELSE 0 END) amount
    FROM crm_opportunities o ${contactJoin('o')}
    WHERE ${scoped('o')} AND o.closed_at<? AND o.status IN ('won','lost')
      AND o.archived_at IS NULL AND o.is_sample=0 AND ${nonSample} GROUP BY week_slot`,
  clockArgs), { won:0,lost:0,amount:0 });

  record('jobs',await db.all(`SELECT ${dates.slot('j.date_completed')} week_slot, COUNT(*) completed,
      SUM(CASE WHEN j.date_contract<=j.date_completed THEN 1 ELSE 0 END) paired,
      SUM(DATEDIFF(j.date_completed,j.date_contract)) cycle,
      SUM(CASE WHEN j.price_cents>0 AND k.cost IS NOT NULL THEN 1 ELSE 0 END) priced,
      SUM(j.price_cents) price,SUM(k.cost) cost
    FROM field_jobs j ${contactJoin('j')}
    LEFT JOIN (SELECT workspace_id,project_id,job_id,
      SUM(COALESCE(materials_cents,0)+COALESCE(sub_labor_cents,0)+COALESCE(employee_labor_cents,0)) cost
      FROM field_costs WHERE workspace_id=? AND project_id=?
      AND (materials_cents IS NOT NULL OR sub_labor_cents IS NOT NULL OR employee_labor_cents IS NOT NULL)
      GROUP BY workspace_id,project_id,job_id) k
    ON k.workspace_id=j.workspace_id AND k.project_id=j.project_id AND k.job_id=j.id
    WHERE ${scoped('j')} AND j.date_completed<? AND j.status<>'Canceled'
      AND j.deleted_at IS NULL AND j.archived_at IS NULL AND ${nonSample} GROUP BY week_slot`,
  [...dates.boundaries,...ids,...ids,dates.limit]), { completed:0 });

  record('time',await db.all(`SELECT week_slot, SUM(worked) minutes, SUM(GREATEST(worked-2400,0)) extra
    FROM (SELECT ${clock.slot('e.started_at')} week_slot,e.worker_id,SUM(e.minutes) worked
      FROM field_time_entries e JOIN field_jobs j ON j.workspace_id=e.workspace_id AND j.project_id=e.project_id AND j.id=e.job_id
      JOIN field_workers w ON w.workspace_id=e.workspace_id AND w.project_id=e.project_id AND w.id=e.worker_id
      ${contactJoin('j')}
      WHERE ${scoped('e')} AND e.started_at>=? AND e.started_at<? AND e.ended_at IS NOT NULL AND e.minutes>0
      AND j.archived_at IS NULL AND j.deleted_at IS NULL AND ${nonSample}
      GROUP BY week_slot,e.worker_id) t GROUP BY week_slot`,
  [...clock.boundaries,...ids,clock.boundaries.at(-1),clock.limit]), null);

  record('tasks',await db.all(`SELECT ${clock.slot('t.completed_at')} week_slot, COUNT(*) count
    FROM crm_tasks t ${contactJoin('t')}
    WHERE ${scoped('t')} AND t.completed_at<? AND t.skipped_at IS NULL AND t.is_sample=0 AND ${nonSample}
    GROUP BY week_slot`,clockArgs), { count:0 });

  record('reviews',await db.all(`SELECT ${dates.slot('r.reviewed_at')} week_slot, COUNT(*) count, SUM(r.rating=5) stars
    FROM crm_reviews r ${contactJoin('r')}
    WHERE ${scoped('r')} AND r.reviewed_at<? AND r.rating BETWEEN 1 AND 5 AND r.spam_status<>'spam' AND ${nonSample}
    GROUP BY week_slot`,dateArgs), { count:0,stars:0 });

  return raw.map(compute);
}
