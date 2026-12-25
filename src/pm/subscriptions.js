import {one} from '../db.js';
import {appsFor} from '../entitlements.js';

// No activity details, person information, property address or share tokens enter the queue.
export const eventTypes={
  'pm.approval.followup':'Owner approval follow-up scheduled',
  'pm.association.reminder':'Association reminder scheduled','pm.association.prepared':'Association review prepared',
  'pm.request.created':'Repair request received','pm.request.triaged':'Repair reviewed',
  'pm.request.closed':'Repair closed','pm.request.work_order':'Work order created',
  'pm.lease.activated':'Lease activated','pm.lease.renewed':'Lease renewed',
  'pm.lease.ended':'Lease ended','pm.task.created':'Task created','pm.task.completed':'Task completed',
  'pm.distribution.bank-match':'Owner payment matched','pm.distribution.bank-unmatch':'Owner payment match removed',
  'pm.distribution.bank-close':'Owner payment review closed','pm.distribution.bank-reopen':'Owner payment review reopened',
  'pm.moves.handover':'Possession recorded','pm.moves.disposition':'Deposit review saved','pm.moves.remittance':'Deposit payment recorded',
  'pm.site.published':'Rental website published','pm.site.refreshed':'Rental website updated','pm.site.revoked':'Rental website closed',
  'pm.catalog.checked':'Partner publication checked',
  'pm.catalog.approved':'Partner catalog approved','pm.catalog.verified':'Partner receipt confirmed',
  'pm.catalog.removed':'Withdrawal evidence recorded','pm.catalog.retire':'Partner catalog retired',
  'pm.catalog.refresh-partner':'Partner catalog refreshed','pm.catalog.revoke-partner':'Partner catalog revoked',
  'pm.bank.received':'Bank activity received','pm.vendor.payment.verified':'Vendor payment verified',
  'pm.ledger.assigned':'Journal classification saved',
  'pm.task.reopened':'Task reopened','pm.task.claimed':'Task claimed','pm.task.released':'Task released',
  'pm.form.publish':'Local form published','pm.form.retire':'Local form retired',
  'pm.turnover.rescheduled':'Turnover target date changed',
  'pm.task.rescheduled':'Task rescheduled','pm.visit.saved':'Field visit recorded',
  'pm.feed.approved':'Listing approved','pm.feed.withdrawn':'Listing withdrawn',
  'pm.moves.service':'Move appointment updated','pm.moves.response':'Resident schedule response','pm.moves.reply':'Staff schedule response',
  'pm.lease.file.share':'Resident document shared','pm.lease.file.withdraw':'Resident document withdrawn',
  'pm.lease.notice':'Move-out notice recorded','pm.lease.move_in':'Move-in checklist changed',
  'pm.vendor.captured':'Invoice captured','pm.vendor.submitted':'Vendor invoice received',
  'pm.request.reopened':'Repair reopened','pm.lease.signed':'Lease signature recorded',
  'pm.inspection.scheduled':'Inspection scheduled','pm.inspection.rescheduled':'Inspection date changed',
  'pm.equipment.plan':'Equipment plan changed',
  'pm.inspection.done':'Inspection completed','pm.application.updated':'Application updated'
};

export const propertyBody=(id,event,project,record)=>JSON.stringify({
  event_id:Number(id),event,project_id:Number(project),entity_id:Number(record)
});

export async function queuePropertyEvent(db,s,event,entity,eventId){
  if(!Object.hasOwn(eventTypes,event)||!Number(entity)||!Number(eventId)) return;
  // Insert alongside the activity in the caller transaction. Rollback drops both.
  const body=propertyBody(eventId,event,s.projectId,entity);
  await db.run(`INSERT INTO jobs (workspace_id,type,payload,run_after)
    SELECT a.workspace_id,'crm_webhook_deliver',
      JSON_OBJECT('pmSubscription',a.id,'endpointId',a.endpoint_id,'projectId',a.project_id,
        'key',CONCAT('property:',a.id,':',?), 'deliveryKey',CONCAT('property:',a.id,':',?),
        'body',?,'attempt',1,'event',a.event_name), NOW()
    FROM pm_event_subscriptions a JOIN crm_webhook_endpoints e ON e.workspace_id=a.workspace_id
      AND e.project_id=a.project_id AND e.id=a.endpoint_id AND e.active=1 AND e.url LIKE 'https://%' AND a.endpoint_hash=SHA2(e.url,256)
    WHERE a.workspace_id=? AND a.project_id=? AND a.event_name=? AND a.active_slot=0`,
    [eventId,eventId,body,s.workspaceId,s.projectId,event]);
}

export async function propertyDeliveryAllowed(workspace,endpoint,payload){
  if(!Object.hasOwn(eventTypes,payload.event)||endpoint.project_id!==Number(payload.projectId)||
    !endpoint.url.startsWith('https://')||!Number.isSafeInteger(Number(payload.pmSubscription))) return false;
  const parts=String(payload.deliveryKey||'').split(':');
  const eventId=Number(parts[2]);
  if(!Number.isSafeInteger(eventId)||eventId<1||payload.deliveryKey!=='property:'+Number(payload.pmSubscription)+':'+eventId) return false;
  const access=await one(`SELECT a.id,c.entity_id FROM pm_event_subscriptions a
    JOIN crm_activity c ON c.workspace_id=a.workspace_id AND c.project_id=a.project_id AND c.action=a.event_name AND c.id=?
    JOIN users u ON u.id=a.approved_by AND u.workspace_id=a.workspace_id AND u.role='owner' AND u.deactivated_at IS NULL
    JOIN workspace_members m ON m.workspace_id=a.workspace_id AND m.user_id=a.approved_by AND m.role='owner'
    JOIN projects p ON p.workspace_id=a.workspace_id AND p.id=a.project_id
    JOIN workspaces w ON w.id=a.workspace_id AND w.delete_requested_at IS NULL
    WHERE a.workspace_id=? AND a.project_id=? AND a.id=? AND a.active_slot=0 AND a.endpoint_id=?
      AND a.event_name=? AND a.endpoint_hash=SHA2(?,256)`,
    [eventId,workspace,endpoint.project_id,payload.pmSubscription,endpoint.id,payload.event,endpoint.url]);
  if(!access?.entity_id||payload.body!==propertyBody(eventId,payload.event,endpoint.project_id,access.entity_id)) return false;
  const apps=await appsFor(workspace);
  return apps.has('pm')&&apps.has('crm');
}
