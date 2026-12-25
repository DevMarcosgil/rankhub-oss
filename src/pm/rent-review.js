import { tx, fail } from '../crm/store.js';
import { propertyFilterSql } from './access.js';
import { businessDay } from '../field/store.js';
import { reviewFilters, summarizeRent } from './rent-review-model.js';

// Limit the rows before touching parties or charges. The scope originates
// from the authenticated route and the selected project, never a form body.
export async function readRentReview(scope,input) {
  const today=businessDay().date;
  const filters=reviewFilters(input,today);
  const ids=[scope.workspaceId,scope.projectId];
  const vis=await propertyFilterSql(scope,'p.id');
  return tx(async db=>{
    const properties=await db.all(`SELECT p.id,p.name FROM pm_properties p
      WHERE p.workspace_id=? AND p.project_id=?${vis.sql} ORDER BY p.name,p.id`,[...ids,...vis.args]);
    const permitted=properties.map(p=>Number(p.id));
    if(filters.property && !permitted.includes(filters.property)) fail(404,'Property not found.');
    const wanted=filters.property?[filters.property]:permitted;
    const leases=wanted.length?await db.all(`SELECT l.id,p.id propertyId,p.name property,u.label unit,l.status,
        DATE_FORMAT(l.start_on,'%Y-%m-%d') AS start,DATE_FORMAT(l.end_on,'%Y-%m-%d') AS end,
        l.deposit_cents depositCents,l.due_day dueDay,
        COALESCE((SELECT s.rent_cents FROM pm_rent_steps s
          WHERE s.workspace_id=l.workspace_id AND s.project_id=l.project_id AND s.lease_id=l.id
            AND s.effective_on<=? ORDER BY s.effective_on DESC,s.id DESC LIMIT 1),l.rent_cents) AS rentCents
      FROM pm_leases l
      JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
      JOIN pm_units u ON u.id=l.unit_id AND u.property_id=p.id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
      WHERE l.workspace_id=? AND l.project_id=? AND p.id IN (?) AND l.status IN ('active','notice','ended')`,
    [today,...ids,wanted]):[];
    const leaseIds=leases.map(l=>l.id);
    const charges=[];
    const tenants=new Map();

    // Keep each list bounded for large portfolios. A party or second payment
    // must never duplicate an invoice. A document linked to more than one
    // posted charge is unsafe to attribute, including across property scopes.
    for(let i=0;i<leaseIds.length;i+=500){
      const batch=leaseIds.slice(i,i+500);
      const parties=await db.all(`SELECT a.lease_id leaseId,c.name FROM pm_lease_parties a
        JOIN crm_contacts c ON c.id=a.contact_id AND c.project_id=a.project_id AND c.workspace_id=a.workspace_id
        WHERE a.workspace_id=? AND a.project_id=? AND a.lease_id IN (?) AND a.role='tenant'
        ORDER BY a.lease_id,a.id`,[...ids,batch]);
      for(const party of parties){
        if(!tenants.has(party.leaseId)) tenants.set(party.leaseId,[]);
        tenants.get(party.leaseId).push(party.name);
      }
      const rows=await db.all(`SELECT ch.id,ch.lease_id leaseId,ch.status state,ch.kind,d.id docId,d.number,
          d.currency,d.status docStatus,DATE_FORMAT(d.due_date,'%Y-%m-%d') due,
          d.total_cents billed,d.paid_cents paid,COALESCE(d.credited_cents,0) credited,linked.usesOfInvoice,
          COALESCE(m.received,0) received,COALESCE(m.reversedAmount,0) reversed
        FROM pm_charges ch
        LEFT JOIN crm_documents d ON d.workspace_id=ch.workspace_id AND d.project_id=ch.project_id
          AND d.id=ch.document_id AND d.kind='invoice' AND ch.status='posted'
        LEFT JOIN (
          SELECT workspace_id,project_id,document_id,COUNT(*) usesOfInvoice FROM pm_charges
          WHERE workspace_id=? AND project_id=? AND status='posted' AND document_id>0
          GROUP BY workspace_id,project_id,document_id
        ) linked ON linked.document_id=d.id AND linked.workspace_id=d.workspace_id AND linked.project_id=d.project_id
        LEFT JOIN (
          SELECT workspace_id,project_id,document_id,
            SUM(GREATEST(amount_cents,0)) received,SUM(GREATEST(-amount_cents,0)) reversedAmount
          FROM crm_manual_payments WHERE workspace_id=? AND project_id=? AND received_on BETWEEN ? AND ?
            AND method<>'giftcard'
          GROUP BY workspace_id,project_id,document_id
        ) m ON m.workspace_id=d.workspace_id AND m.project_id=d.project_id AND m.document_id=d.id
        WHERE ch.workspace_id=? AND ch.project_id=? AND ch.lease_id IN (?) AND ch.status IN ('posted','draft')`,
      [...ids,...ids,filters.month+'-01',filters.through,...ids,batch]);
      for(const row of rows) charges.push({...row,references:row.usesOfInvoice});
    }
    for(const row of leases) row.tenants=(tenants.get(row.id)||[]).join(', ');
    return {...summarizeRent({leases,charges},filters,today),properties};
  });
}
