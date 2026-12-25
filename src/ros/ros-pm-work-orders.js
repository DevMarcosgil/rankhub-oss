import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { propertyFilterSql } from '../pm/access.js';
import { draftMaintenanceOrder, OPEN_REQUEST, tradeLabel } from '../pm/requests.js';
import { OPEN_STATUSES,WO_STATUS_LABELS,woVisibility } from '../field/work-orders.js';
import { validateWorkOrderQuickPayload } from './ros-pm-properties-engine.js';

// Use the maintenance ledger directly. A job may have many work orders, and
// most jobs have none. Do not send addresses of unrelated jobs, tenant details,
// access instructions, crew contacts, portal links or QR tokens to the UI.
export async function propertyWork(scope) {
  const vis=await propertyFilterSql(scope,'p.id');
  const args=[scope.workspaceId,scope.projectId,...vis.args];
  const jobs=await woVisibility(scope);
  const jobIds=jobs.jobs || [];
  const orders = jobs.all ? '' :
    ` AND (wo.crew_id IN (?) OR wo.job_id IN (?))`;
  const accessArgs=jobs.all ? [] : [jobs.crews.length ? jobs.crews : [0],jobIds.length ? jobIds : [0]];
  const where=`p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL${vis.sql}`;
  const [properties,units,open,waiting]=await Promise.all([
    q(`SELECT p.id,p.project_id,p.name,p.address_line1,p.city,p.state,p.postal,p.status,
      EXISTS(SELECT 1 FROM pm_ownerships o
        JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id AND c.project_id=o.project_id
        WHERE o.property_id=p.id AND o.workspace_id=p.workspace_id AND o.project_id=p.project_id
          AND o.to_on IS NULL AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL) has_owner,
      EXISTS(SELECT 1 FROM field_jobs j WHERE j.property_id=p.id AND j.workspace_id=p.workspace_id AND j.project_id=p.project_id
        AND j.unit_id IS NULL AND j.type='Maintenance' AND j.archived_at IS NULL AND j.deleted_at IS NULL AND j.merged_into_id IS NULL) has_job
      FROM pm_properties p WHERE ${where} ORDER BY p.name,p.id`,args),
    q(`SELECT u.id,u.project_id,u.property_id,u.label,u.status FROM pm_units u
      JOIN pm_properties p ON p.id=u.property_id AND p.workspace_id=u.workspace_id AND p.project_id=u.project_id
      WHERE ${where} ORDER BY u.label,u.id`,args),
    q(`SELECT wo.id,wo.project_id,wo.job_id,wo.status,wo.title,wo.priority,wo.approval,wo.sla_due_at,
      (wo.sla_due_at < UTC_TIMESTAMP()) AS overdue,wo.scheduled_start,j.property_id,
      u.id unit_id,u.label unit_label,r.id request_id
      FROM field_work_orders wo
      JOIN field_jobs j ON j.id=wo.job_id AND j.workspace_id=wo.workspace_id AND j.project_id=wo.project_id
      JOIN pm_properties p ON p.id=j.property_id AND p.workspace_id=j.workspace_id AND p.project_id=j.project_id
      LEFT JOIN pm_units u ON u.id=COALESCE(wo.unit_id,j.unit_id) AND u.property_id=p.id
        AND u.workspace_id=p.workspace_id AND u.project_id=p.project_id
      LEFT JOIN pm_requests r ON r.work_order_id=wo.id AND r.job_id=j.id AND r.property_id=p.id
        AND r.workspace_id=p.workspace_id AND r.project_id=p.project_id
      WHERE ${where} AND j.deleted_at IS NULL AND j.archived_at IS NULL AND j.merged_into_id IS NULL
        AND wo.status IN (?)${orders}
      ORDER BY CASE wo.priority WHEN 'emergency' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END,
        wo.sla_due_at IS NULL,wo.sla_due_at,wo.created_at,wo.id`,[...args,OPEN_STATUSES,...accessArgs]),
    // Only summarize requests still waiting for an order. Their descriptions
    // and access notes stay on the separately authorized request detail page.
    jobs.all ? q(`SELECT r.id,r.project_id,r.property_id,r.category,r.priority,r.created_at,
      u.id unit_id,u.label unit_label,
      CASE r.priority WHEN 'emergency' THEN s.target_emergency_hours
        WHEN 'urgent' THEN s.target_urgent_hours ELSE s.target_routine_hours END AS target_hours
      FROM pm_requests r
      JOIN pm_properties p ON p.id=r.property_id AND p.workspace_id=r.workspace_id AND p.project_id=r.project_id
      LEFT JOIN pm_units u ON u.id=r.unit_id AND u.property_id=p.id AND u.workspace_id=p.workspace_id AND u.project_id=p.project_id
      LEFT JOIN pm_settings s ON s.workspace_id=p.workspace_id AND s.project_id=p.project_id
      WHERE ${where} AND r.work_order_id IS NULL AND r.status IN (?)
      ORDER BY CASE r.priority WHEN 'emergency' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END, r.created_at,r.id`,[...args,OPEN_REQUEST]) : [],
  ]);
  const now=Date.now();
  const attached=new Set(open.map(row=>Number(row.request_id)));
  return {
    waitingRequests:waiting.filter(row=>!attached.has(Number(row.id))).map(row=>{
      const due=row.target_hours==null ? null : new Date(row.created_at.getTime()+Number(row.target_hours)*3600000);
      return {
        id:Number(row.id),project_id:Number(row.project_id),property_id:Number(row.property_id),
        unit_id:row.unit_id ? Number(row.unit_id) : null,unit_label:row.unit_label || '',
        priority:row.priority,category_label:tradeLabel(row.category),created_at:row.created_at.toISOString(),
        response_due:due?.toISOString() ?? null,overdue:due!==null && now>due.getTime(),
      };
    }),
    properties:properties.map(p=>({
      id:Number(p.id),project_id:Number(p.project_id),name:p.name,status:p.status,
      address:[p.address_line1,p.city,p.state,p.postal].filter(Boolean).join(', '),
      setup_required:!(Number(p.has_owner)||Number(p.has_job)),
    })),
    units:units.map(u=>({...u,id:Number(u.id),property_id:Number(u.property_id),project_id:Number(u.project_id)})),
    openWorkOrders:open.map(row=>({
      id:Number(row.id),project_id:Number(row.project_id),job_id:Number(row.job_id),property_id:Number(row.property_id),
      unit_id:row.unit_id ? Number(row.unit_id) : null,unit_label:row.unit_label || '',
      request_id:row.request_id ? Number(row.request_id) : null,
      stage:row.status,status_label:WO_STATUS_LABELS[row.status],title:row.title,priority:row.priority,approval:row.approval,
      response_due:row.sla_due_at?.toISOString() ?? null,overdue:!!Number(row.overdue),
      scheduled_start:row.scheduled_start?.toISOString() ?? null,
    })),
  };
}

export async function createPropertyDraft(scope,payload) {
  const check=validateWorkOrderQuickPayload({...payload,project:scope.projectId});
  if (!check.valid) fail(400,check.error);
  return draftMaintenanceOrder(scope,check.payload);
}
