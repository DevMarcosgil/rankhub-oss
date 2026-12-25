import { q,one } from '../db.js';
import { businessDay } from '../field/store.js';
import { propertyFilterSql } from './access.js';
import {rentalUnitSql} from './beds-access.js';
import { OPEN_REQUEST } from './requests.js';
import { moveTasks } from './lease-move-in.js';

export async function managedProperties(scope) {
  const vis=await propertyFilterSql(scope);
  return q(`SELECT p.id,p.name,p.kind,p.reserve_cents FROM pm_properties p WHERE p.workspace_id=?
    AND p.project_id=? AND p.archived_at IS NULL${vis.sql} ORDER BY p.name,p.id`,
  [scope.workspaceId,scope.projectId,...vis.args]);
}

// Aggregate each queue separately so a second owner or repair cannot duplicate a unit.
// Count unplaced requests for unrestricted staff, just as the maintenance list does.
export async function readOperations(scope,rights) {
  const {date}=businessDay();
  const vis=await propertyFilterSql(scope);
  const ids=[scope.workspaceId,scope.projectId,...vis.args];
  const base='p.workspace_id=? AND p.project_id=?'+vis.sql;
  const live=base+' AND p.archived_at IS NULL';
  const [buildings,units,repairs,approvals,leases]=await Promise.all([
    one(`SELECT COUNT(*) properties,
      MIN(CASE WHEN p.status IN ('managed','both') AND NOT EXISTS (
        SELECT 1 FROM pm_ownerships o WHERE o.property_id=p.id AND o.workspace_id=p.workspace_id AND o.project_id=p.project_id
          AND o.from_on<=? AND o.to_on IS NULL) THEN p.id END) missingOwner
      FROM pm_properties p WHERE ${live}`,[date,...ids]),
    one(`SELECT COUNT(*) units,COUNT(IF(u.status='vacant',1,NULL)) vacant,
        COUNT(IF(u.status='turn',1,NULL)) turns
      FROM pm_units u JOIN pm_properties p ON p.id=u.property_id AND p.workspace_id=u.workspace_id
        AND p.project_id=u.project_id WHERE ${live} AND ${rentalUnitSql}`,ids),
    one(`SELECT COUNT(*) repairs,COUNT(IF(r.priority='emergency',1,NULL)) emergency,
        COUNT(IF(r.property_id IS NULL,1,NULL)) unplaced
      FROM pm_requests r WHERE r.workspace_id=? AND r.project_id=?${vis.sql.replace('p.id','r.property_id')}
        AND r.status IN (?)`,[...ids,OPEN_REQUEST]),
    one(`SELECT COUNT(*) pending FROM pm_owner_approvals a JOIN pm_properties p ON p.id=a.property_id
      AND p.workspace_id=a.workspace_id AND p.project_id=a.project_id WHERE ${base} AND a.status='pending'`,ids),
    rights.leases ? one(`SELECT
        COUNT(IF(l.status='active' AND l.end_on<?,1,NULL)) expired,
        COUNT(IF(l.status='active' AND l.end_on BETWEEN ? AND DATE_ADD(?,INTERVAL 60 DAY),1,NULL)) renewals,
        COUNT(IF(l.status='notice',1,NULL)) notice,
        COUNT(IF(l.status IN ('active','draft') AND l.renewal_of_id=0 AND
          (SELECT COUNT(*) FROM pm_lease_move_in m WHERE m.workspace_id=l.workspace_id AND m.project_id=l.project_id
            AND m.lease_id=l.id AND m.task_key IN (?) AND m.task_state IN ('done','skip'))<?,1,NULL)) move_in
      FROM pm_leases l JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
      WHERE ${base} AND (l.status<>'active' OR NOT EXISTS (SELECT 1 FROM pm_leases r
        WHERE r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.renewal_of_id=l.id
          AND r.status='draft' AND r.activated_at IS NOT NULL))`,
    [date,date,date,moveTasks.map(t=>t[0]),moveTasks.length,...ids]) : {},
  ]);
  return {date,...buildings,...units,...repairs,...approvals,...leases};
}
