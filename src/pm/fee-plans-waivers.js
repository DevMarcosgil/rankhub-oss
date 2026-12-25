import {q} from '../db.js';
import {fail,txRetry,str,activity} from '../crm/store.js';
import {businessDay} from '../field/store.js';
import {feeKeys,feeId,feeAmount,feeReason,confirmFee,lockFeeProperty} from './fee-plans.js';

// A pending waiver holds the draft even on legacy lease, API and MCP writes.
// This SQL is part of the conditional update, closing the gap after chargeRow().
export const feeUnheld=`NOT EXISTS (SELECT 1 FROM pm_fee_waivers w
  WHERE w.workspace_id=pm_charges.workspace_id AND w.project_id=pm_charges.project_id
    AND w.charge_id=pm_charges.id AND w.state='pending')`;
export async function requireFreeFee(db,s,charge){
  if(charge.kind!=='late') return;
  const row=await db.get(`SELECT id FROM pm_fee_waivers WHERE workspace_id=? AND project_id=?
    AND charge_id=? AND state='pending' LIMIT 1 FOR UPDATE`,[...feeKeys(s),charge.id]);
  if(row) fail(409,'Resolve the pending waiver in Recurring fees first.');
}
const currentPolicy=`SELECT id,max_cents,annual_limit,terms FROM pm_fee_policies WHERE workspace_id=?
  AND project_id=? AND property_id=? ORDER BY id DESC LIMIT 1`;
async function checkPolicy(db,args,policy,charge,today){
  if(!policy) fail(409,'Ask an administrator to set the property waiver policy first.');
  if(Number(charge.amount_cents)>Number(policy.max_cents)) fail(409,'This draft exceeds the policy maximum.');
  const year=today.slice(0,4);
  const approved=await db.get(`SELECT COUNT(*) n FROM pm_fee_waivers
    WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=? AND state='approved'
      AND decided_on BETWEEN ? AND ? FOR UPDATE`,[...args,charge.lease_id,year+'-01-01',year+'-12-31']);
  if(Number(approved.n)>=Number(policy.annual_limit)) fail(409,'This lease reached its calendar-year waiver limit.');
}
async function lockLateFee(db,args,id,revision){
  const charge=await db.get(`SELECT c.* FROM pm_charges c JOIN pm_leases l
      ON c.workspace_id=l.workspace_id AND c.project_id=l.project_id AND l.id=c.lease_id
    WHERE c.workspace_id=? AND c.project_id=? AND l.property_id=? AND c.id=? AND c.kind='late' FOR UPDATE`,[...args,id]);
  if(!charge) fail(404,'Late fee not found.');
  if(charge.status!=='draft' || charge.posting_at || Number(charge.document_id) || Number(charge.amount_cents)<=0 ||
      Number(charge.revision)!==Number(revision))
    fail(409,'Only an unchanged late fee draft without an invoice can be waived.');
  return charge;
}
export async function reviewWaiver(s,input,admin){
  confirmFee(input);
  const property=feeId(input.property,'property'),args=[...feeKeys(s),property];
  const today=businessDay().date;
  return txRetry(async db=>{
    // Serializing by property protects both policy changes and annual limits.
    await lockFeeProperty(db,s,property);
    const policy=await db.get(currentPolicy+' FOR UPDATE',args);
    if(input.action==='policy'){
      if(!admin) fail(403,'Only a property administrator can set waiver limits.');
      const limit=feeId(input.limit,'calendar-year limit');
      if(limit>12) fail(400,'Choose a limit from 1 to 12 per calendar year.');
      const terms=str(input.terms,{min:1,max:500,label:'Policy'});
      const result=await db.run(`INSERT INTO pm_fee_policies (workspace_id,project_id,property_id,max_cents,annual_limit,terms,created_by)
        VALUES (?,?,?,?,?,?,?)`,[...args,feeAmount(input.max_amount),limit,terms,s.userId]);
      await activity(db,s,'pm.fees.policy',result.insertId,'Late fee policy updated for property #'+property);
      return;
    }
    const reason=feeReason(input);
    if(input.action==='request'){
      const charge=await lockLateFee(db,args,feeId(input.charge,'charge'),feeId(input.revision,'revision'));
      await requireFreeFee(db,s,charge);
      await checkPolicy(db,args,policy,charge,today);
      const result=await db.run(`INSERT INTO pm_fee_waivers (workspace_id,project_id,property_id,policy_id,charge_id,
        lease_id,charge_revision,amount_cents,reason,requested_by) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [...args,policy.id,charge.id,charge.lease_id,charge.revision,charge.amount_cents,reason,s.userId]);
      await activity(db,s,'pm.fees.requested',result.insertId,'Waiver requested for draft #'+charge.id);
      return;
    }
    const id=feeId(input.waiver,'waiver');
    const pending=await db.get(`SELECT * FROM pm_fee_waivers WHERE workspace_id=? AND project_id=?
      AND property_id=? AND id=? FOR UPDATE`,[...args,id]);
    if(!pending) fail(404,'Waiver not found.');
    if(pending.state!=='pending') fail(409,'This waiver is already resolved.');
    const own=Number(pending.requested_by)===Number(s.userId);
    const state={approve:'approved',deny:'denied',withdraw:'withdrawn'}[input.action];
    if(!['approved','denied','withdrawn'].includes(state)) fail(400,'Choose a waiver action.');
    if(state==='withdrawn'?!own:own) fail(403,'A different authorized reviewer must approve or deny. Only the requester can withdraw.');
    if(state==='approved'){
      if(policy?.id!==pending.policy_id) fail(409,'Policy changed. Close this request and resubmit under the current policy.');
      const charge=await lockLateFee(db,args,pending.charge_id,pending.charge_revision);
      if(Number(charge.lease_id)!==Number(pending.lease_id) || Number(charge.amount_cents)!==Number(pending.amount_cents))
        fail(409,'This draft changed. Review the request again.');
      await checkPolicy(db,args,policy,charge,today);
      // Keep seq=0 occupied after waiver so the daily late-fee pass cannot recreate it.
      const written=await db.run(`UPDATE pm_charges SET status='void',revision=revision+1
        WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=? AND kind='late' AND status='draft'
          AND revision=? AND document_id=0 AND posting_at IS NULL`,
        [...feeKeys(s),charge.lease_id,charge.id,charge.revision]);
      if(written.affectedRows!==1) fail(409,'The charge changed. Refresh and review it again.');
    }
    await db.run(`UPDATE pm_fee_waivers SET state=?,active_slot=id+1,decision_note=?,decided_by=?,decided_at=NOW(3),decided_on=?
      WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?`,[state,reason,s.userId,today,...args,id]);
    await activity(db,s,'pm.fees.'+state,id,'Waiver '+state+' for draft #'+pending.charge_id);
  });
}
export async function waiverOverview(s,property){
  const args=[...feeKeys(s),property];
  const [current,fees,waivers]=await Promise.all([
    q(currentPolicy,args),
    q(`SELECT c.id,c.lease_id,c.period,c.amount_cents,c.revision FROM pm_charges c JOIN pm_leases l
      ON c.workspace_id=l.workspace_id AND c.project_id=l.project_id AND l.id=c.lease_id
      WHERE c.workspace_id=? AND c.project_id=? AND l.property_id=? AND c.kind='late'
        AND c.status='draft' AND c.posting_at IS NULL AND c.document_id=0
        AND NOT EXISTS (SELECT 1 FROM pm_fee_waivers w WHERE w.workspace_id=c.workspace_id
          AND w.project_id=c.project_id AND w.charge_id=c.id AND w.state='pending') ORDER BY c.due_on,c.id`,args),
    q(`SELECT w.*,p.terms,p.max_cents,p.annual_limit FROM pm_fee_waivers w JOIN pm_fee_policies p
        ON p.workspace_id=w.workspace_id AND p.project_id=w.project_id AND p.property_id=w.property_id AND p.id=w.policy_id
      WHERE w.workspace_id=? AND w.project_id=? AND w.property_id=? ORDER BY w.state='pending' DESC,w.id DESC`,args)
  ]);
  return {policy:current[0]||null,fees,waivers};
}
