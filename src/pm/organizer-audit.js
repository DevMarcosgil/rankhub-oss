import {q} from '../db.js';
import {businessTime,fromBusinessTime} from '../field/store.js';
import {addDays} from './leases.js';
import {W} from './organizer.js';

const eventLabels={
  'pm.vendor.withdraw':'Vendor order withdrawn',
  'pm.moves.service':'Move service updated','pm.visit.saved':'Field visit saved',
  'pm.lease.rent_step_added':'Rent step added','pm.lease.rent_step_removed':'Rent step removed',
  'pm.lease.move_in':'Move-in checklist updated','pm.value.saved':'Custom field saved',
  'pm.site.published':'Rental website published','pm.site.refreshed':'Rental website updated','pm.site.revoked':'Rental website closed',
  'pm.value.cleared':'Custom field cleared','pm.application.updated':'Guest card updated',
  'pm.charge.posted':'Charge posted','pm.charge.voided':'Charge voided',
};
function eventName(action){
  if(Object.hasOwn(eventLabels,action)) return eventLabels[action];
  const name=action.slice(3).replace(/[._]+/g,' ');
  return name.charAt(0).toUpperCase()+name.slice(1);
}

// An entity ID identifies a property only within its own event family. Never match a number or
// name in a free-text log message. Raw notes and financial details stay on their source pages.
export async function orgAudit(s,properties,{from,to,actor,page,unlinked=false}){
  const names=new Map(properties.map(p=>[p.id,p.name]));
  if(!names.size&&!unlinked) return {rows:[],more:false};
  const after=fromBusinessTime(from,'00:00');
  const before=fromBusinessTime(addDays(to,1),'00:00');
  const args=[...W(s),after,before,...(actor?[actor]:[]),...(unlinked?[]:[[...names.keys()]]),(page-1)*60];
  const rows=await q(`SELECT log.*,usr.name AS actor_name FROM (
    SELECT a.id,a.workspace_id,a.project_id,a.actor_id,a.action,a.entity_id,a.created_at,
      CASE
        WHEN a.action LIKE 'pm.property.%' OR a.action LIKE 'pm.association.%'
          OR a.action IN ('pm.seller_card.created','pm.seller_card.revoked','pm.offer_sheet.saved') THEN a.entity_id
        WHEN a.action LIKE 'pm.unit.%' OR a.action LIKE 'pm.beds.%' THEN u.property_id
        WHEN a.action LIKE 'pm.lease.file.%' THEN
          (SELECT src.property_id FROM pm_lease_document_rules src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action LIKE 'pm.lease.%' OR a.action LIKE 'pm.collections.%'
          OR a.action IN ('pm.inbox.subscribe','pm.inbox.unsubscribe','pm.inbox.reply','pm.inbox.survey','pm.tenant_portal.created','pm.tenant_portal.revoked','pm.tenant_portal.renewal_sign','pm.moves.service','pm.moves.response','pm.moves.reply','pm.moves.handover','pm.moves.disposition','pm.moves.remittance') THEN l.property_id
        WHEN a.action LIKE 'pm.task.%' THEN t.property_id
        WHEN a.action LIKE 'pm.value.%' THEN v.property_id
        WHEN a.action LIKE 'pm.charge.%' THEN cl.property_id
        WHEN a.action LIKE 'pm.application.%' THEN ap.property_id
        WHEN a.action LIKE 'pm.amenity.%' THEN am.property_id
        WHEN a.action='pm.repair.media' OR a.action LIKE 'pm.request.%' THEN r.property_id
        WHEN a.action LIKE 'pm.owner.%' THEN o.property_id
        WHEN a.action LIKE 'pm.person.%' THEN x.property_id
        WHEN a.action LIKE 'pm.recovery.%' THEN b.property_id
        WHEN a.action LIKE 'pm.turnover.%' THEN tu.property_id
        WHEN a.action LIKE 'pm.inspection.%' OR a.action='pm.tenant_portal.inspection' THEN i.property_id
        WHEN a.action IN ('pm.approval.approved','pm.approval.declined','pm.approval.followup') THEN d.property_id
        WHEN a.action LIKE 'pm.feed.%' THEN
          (SELECT src.property_id FROM pm_listing_feeds src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action='pm.visit.saved' THEN
          (SELECT src.property_id FROM pm_field_notes src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action LIKE 'pm.equipment.%' THEN
          (SELECT src.property_id FROM pm_equipment src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action LIKE 'pm.packet.%' THEN
          (SELECT src.property_id FROM pm_owner_packets src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action='pm.distribution.approve' THEN
          (SELECT src.property_id FROM pm_owner_distributions src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action LIKE 'pm.distribution.bank-%' THEN
          (SELECT src.property_id FROM pm_distribution_checks src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action LIKE 'pm.distribution.%' THEN
          (SELECT src.property_id FROM pm_distribution_events src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action='pm.fee.contract' THEN
          (SELECT src.property_id FROM pm_fee_contracts src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action='pm.fees.policy' THEN
          (SELECT src.property_id FROM pm_fee_policies src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action IN ('pm.fees.scheduled','pm.fees.generated','pm.fees.reprice','pm.fees.cancel') THEN
          (SELECT src.property_id FROM pm_fee_plans src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action IN ('pm.fees.requested','pm.fees.approved','pm.fees.denied','pm.fees.withdrawn') THEN
          (SELECT src.property_id FROM pm_fee_waivers src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action LIKE 'pm.renewals.%' AND a.action<>'pm.renewals.policy' THEN
          (SELECT src.property_id FROM pm_renewal_actions src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action IN ('pm.vendor.submitted','pm.vendor.captured','pm.vendor.approve','pm.vendor.return','pm.vendor.post') THEN
          (SELECT src.property_id FROM pm_vendor_invoices src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action IN ('pm.vendor.issue','pm.vendor.assign','pm.vendor.revoke','pm.vendor.withdraw') THEN
          (SELECT src.property_id FROM pm_vendor_links src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action='pm.forecast.saved' THEN
          (SELECT src.property_id FROM pm_forecast_cases src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action IN ('pm.forecast.listing','pm.forecast.retireListing') THEN
          (SELECT src.property_id FROM pm_forecast_listings src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action IN ('pm.forecast.spend','pm.forecast.retireSpend') THEN
          (SELECT src.property_id FROM pm_forecast_spend src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action LIKE 'pm.offer.%' THEN
          (SELECT src.property_id FROM rf_offers src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action LIKE 'pm.showing.%' AND a.action<>'pm.showing.feedback' THEN
          (SELECT src.property_id FROM rf_showings src WHERE src.id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
        WHEN a.action='pm.showing.feedback' THEN
          (SELECT sh.property_id FROM rf_showing_feedback fb JOIN rf_showings sh ON sh.id=fb.showing_id
           AND sh.workspace_id=fb.workspace_id AND sh.project_id=fb.project_id
           WHERE fb.id=a.entity_id AND fb.workspace_id=a.workspace_id AND fb.project_id=a.project_id)
        WHEN a.action='pm.approval.requested' OR a.action LIKE 'pm.work_order.%' THEN
          (SELECT IF(COUNT(DISTINCT src.property_id)=1,MAX(src.property_id),NULL) FROM pm_requests src
           WHERE src.work_order_id=a.entity_id AND src.workspace_id=a.workspace_id AND src.project_id=a.project_id)
      END AS property_id
    FROM crm_activity a
    LEFT JOIN pm_units u ON u.id=a.entity_id AND u.workspace_id=a.workspace_id AND u.project_id=a.project_id
    LEFT JOIN pm_leases l ON l.id=a.entity_id AND l.workspace_id=a.workspace_id AND l.project_id=a.project_id
    LEFT JOIN pm_calendar_tasks t ON t.id=a.entity_id AND t.workspace_id=a.workspace_id AND t.project_id=a.project_id
    LEFT JOIN pm_custom_values v ON v.id=a.entity_id AND v.workspace_id=a.workspace_id AND v.project_id=a.project_id
    LEFT JOIN pm_charges c ON c.id=a.entity_id AND c.workspace_id=a.workspace_id AND c.project_id=a.project_id
    LEFT JOIN pm_leases cl ON cl.id=c.lease_id AND cl.workspace_id=a.workspace_id AND cl.project_id=a.project_id
    LEFT JOIN pm_applications ap ON ap.id=a.entity_id AND ap.workspace_id=a.workspace_id AND ap.project_id=a.project_id
    LEFT JOIN pm_amenities am ON am.id=a.entity_id AND am.workspace_id=a.workspace_id AND am.project_id=a.project_id
    LEFT JOIN pm_requests r ON r.id=a.entity_id AND r.workspace_id=a.workspace_id AND r.project_id=a.project_id
    LEFT JOIN pm_ownerships o ON o.id=a.entity_id AND o.workspace_id=a.workspace_id AND o.project_id=a.project_id
    LEFT JOIN pm_contact_roles x ON x.id=a.entity_id AND x.workspace_id=a.workspace_id AND x.project_id=a.project_id
    LEFT JOIN pm_recovery_batches b ON b.id=a.entity_id AND b.workspace_id=a.workspace_id AND b.project_id=a.project_id
    LEFT JOIN pm_turnovers tr ON tr.id=a.entity_id AND tr.workspace_id=a.workspace_id AND tr.project_id=a.project_id
    LEFT JOIN pm_units tu ON tu.id=tr.unit_id AND tu.workspace_id=a.workspace_id AND tu.project_id=a.project_id
    LEFT JOIN pm_inspections i ON i.id=a.entity_id AND i.workspace_id=a.workspace_id AND i.project_id=a.project_id
    LEFT JOIN pm_owner_approvals d ON d.id=a.entity_id AND d.workspace_id=a.workspace_id AND d.project_id=a.project_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.action LIKE 'pm.%' AND a.created_at>=? AND a.created_at<?
      ${actor?' AND a.actor_id=?':''}
    ) log LEFT JOIN users usr ON usr.id=log.actor_id AND usr.workspace_id=log.workspace_id
    WHERE ${unlinked?'log.property_id IS NULL':'log.property_id IN (?)'} ORDER BY log.created_at DESC,log.id DESC LIMIT 61 OFFSET ?`,args);
  return {more:rows.length>60,rows:rows.slice(0,60).map(row=>({
    ...row,label:eventName(row.action),building:unlinked?'No linked property':names.get(row.property_id),time:businessTime(row.created_at),
    actor:row.actor_id?(row.actor_name||'Staff')+' #'+row.actor_id:'Public, automated or unknown',
  }))};
}
