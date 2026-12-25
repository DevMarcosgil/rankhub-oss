import {fail} from '../crm/store.js';

// Keep the beneficiary on file even when a receipt and release net to zero.
// Reversing a release later must not strand funds under a deleted party ID.
// The caller already holds the lease and tenant locks used by trust writers.
export async function requireRemovableTenant(db,scope,propertyId,partyId){
  const entries=await db.all(`SELECT id,reversal_of FROM pm_trust_allocations
    WHERE workspace_id=? AND project_id=? AND property_id=? AND beneficiary IN (?,?)
      AND amount_cents<>0 ORDER BY id FOR UPDATE`,
    [scope.workspaceId,scope.projectId,propertyId,'security-'+partyId,'holding-'+partyId]);
  const reversed=new Set(entries.map(row=>String(row.reversal_of)));
  if(entries.some(row=>!Number(row.reversal_of)&&!reversed.has(String(row.id))))
    fail(409,'Keep this tenant on file for the deposit history. Ask a trust administrator to review any corrections.');
}

// Each renewal creates new party IDs. Never assume an earlier deposit moved to
// the current household or let a credit for one beneficiary offset another.
// Return only a review flag, including for missing or inconsistent links.
export async function priorDepositReview(db,args,lease,lock){
  const [workspace,project,property,id]=args;
  const scope=[workspace,project,property];
  const seen=new Set([String(id)]);
  let prior=lease.renewal_of_id;
  while(String(prior)!=='0'){
    if(!prior||seen.has(String(prior)))return true;
    seen.add(String(prior));
    const row=await db.get(`SELECT renewal_of_id FROM pm_leases WHERE workspace_id=? AND project_id=?
      AND property_id=? AND unit_id=? AND id=? AND status='ended'`+lock,[...scope,lease.unit_id,prior]);
    if(!row)return true;
    prior=row.renewal_of_id;
  }
  seen.delete(String(id));
  if(!seen.size)return false;
  const entries=await db.all(`SELECT a.bank_account_id,a.beneficiary,a.amount_cents FROM pm_lease_parties x
    JOIN pm_trust_allocations a ON a.workspace_id=x.workspace_id AND a.project_id=x.project_id
      AND a.beneficiary IN (CONCAT('security-',x.id),CONCAT('holding-',x.id))
    WHERE a.workspace_id=? AND a.project_id=? AND a.property_id=? AND x.lease_id IN (?)
      AND x.role='tenant' AND a.amount_cents<>0 ORDER BY a.id`+lock,[...scope,[...seen]]);
  const balances=new Map();
  for(const row of entries){
    const key=row.bank_account_id+'/'+row.beneficiary;
    // Reversals are exact opposite entries in the same account and fund.
    balances.set(key,(balances.get(key)??0n)+BigInt(row.amount_cents));
  }
  return [...balances.values()].some(balance=>balance!==0n);
}
