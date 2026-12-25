import {fail} from '../crm/store.js';
import {fmtDate,businessDay} from '../field/store.js';

export const renewalAccess=({rights,financial})=>rights.editLeases&&rights.saveStatement&&financial;

export const renewalPolicySql=`SELECT id,term_months,default_bp,cap_bp,notice_days,spacing_days,reason
  FROM pm_renewal_policies WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1`;

export function validateIncrease(policy,{previous,proposed,start,anchor,notice}){
  if(!policy || BigInt(proposed)<=BigInt(previous)) return;
  const delta=BigInt(proposed)-BigInt(previous);
  if(delta*10000n>BigInt(previous)*BigInt(policy.cap_bp)) fail(409,'The increase exceeds this business’s cap.');
  const days=(a,b)=>(Date.parse(b)-Date.parse(a))/86400000;
  if(days(notice,start)<Number(policy.notice_days)) fail(409,'The start leaves too little notice under this policy.');
  if(days(anchor,start)<Number(policy.spacing_days)) fail(409,'The change is too close to the prior rent change or lease start.');
}

export async function previousRate(db,s,id,on){
  const args=[s.workspaceId,s.projectId,id];
  const lease=await db.get(`SELECT start_on,rent_cents FROM pm_leases WHERE workspace_id=? AND project_id=?
    AND id=? FOR UPDATE`,args);
  if(!lease) fail(404,'Lease not found.');
  const prior=await db.get(`SELECT effective_on,rent_cents FROM pm_rent_steps WHERE workspace_id=?
    AND project_id=? AND lease_id=? AND effective_on<? ORDER BY effective_on DESC LIMIT 1 FOR UPDATE`,[...args,on]);
  return {previous:Number(prior?.rent_cents??lease.rent_cents),anchor:fmtDate(prior?.effective_on??lease.start_on)};
}

// The caller holds the lease lock. Earlier edits can change the effective amount
// and interval underlying a later approved step or a pending renewal.
async function protectLaterTerms(db,s,id,day){
  const args=[s.workspaceId,s.projectId,id];
  const next=await db.get(`SELECT id FROM pm_rent_steps WHERE workspace_id=? AND project_id=? AND lease_id=?
    AND (? IS NULL OR effective_on>?) ORDER BY effective_on LIMIT 1 FOR UPDATE`,[...args,day,day]);
  if(next) fail(409,'Review and remove later rent steps first. This edit would change their starting terms.');
  const offer=await db.get(`SELECT id FROM pm_leases WHERE workspace_id=? AND project_id=? AND renewal_of_id=?
    AND status='draft' LIMIT 1 FOR UPDATE`,args);
  if(offer) fail(409,'Review and withdraw renewal #'+offer.id+' before changing the rent it is based on.');
}

export async function guardRateEdit(db,s,lease,removed=null){
  const policy=await db.get(renewalPolicySql+' FOR UPDATE',[s.workspaceId,s.projectId]);
  if(!policy) return;
  const day=fmtDate(removed?.effective_on);
  await protectLaterTerms(db,s,lease.id,day);
  if(removed && lease.status!=='draft' && day<=businessDay().date){
    const prior=await previousRate(db,s,lease.id,day);
    if(BigInt(prior.previous)>BigInt(removed.rent_cents))
      fail(409,'Removing this discount would raise rent. Prepare a new increase in the renewal desk.');
  }
}

// Enforce the same configured limits through the standard lease page and API.
// A request payload cannot opt itself into the reviewed path.
export async function guardLeasePricing(db,s,id,start,proposed,{step=false,reviewedOn=null,draft=null}={}){
  const policy=await db.get(renewalPolicySql+' FOR UPDATE',[s.workspaceId,s.projectId]);
  if(!policy) return;
  const rate=await previousRate(db,s,id,start);
  if(step && !reviewedOn && BigInt(proposed)>BigInt(rate.previous))
    fail(409,'Use the renewal desk to document notice before applying a rent increase.');
  if(step) await protectLaterTerms(db,s,id,start);
  // Edits to any draft fields reset the internal preparation clock. These
  // database dates never attest that an offer was delivered to a household.
  const prepared=draft?.updated_at && draft.created_at &&
    businessDay(new Date(Math.max(draft.updated_at.getTime(),draft.created_at.getTime()))).date;
  validateIncrease(policy,{...rate,proposed,start,notice:reviewedOn||prepared||businessDay().date});
}
