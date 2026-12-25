import {needsApproval} from './approvals.js';

// i is the invoice, o is its assignment. The outer write query also locks the
// order and property. Lock the decision rows in that transaction as well.
// syncApproval restores earlier consent to a decided approved row when a
// raised price comes back down. Its saved approved_cents is never a second grant.
export function ownerCoverageSql(lock=false){
  return `(SELECT MAX(oa.amount_cents) FROM pm_owner_approvals oa
    WHERE oa.workspace_id=i.workspace_id AND oa.project_id=i.project_id
      AND oa.property_id=i.property_id AND oa.work_order_id=o.work_order_id
      AND oa.status='approved' AND oa.decided_at IS NOT NULL${lock?' FOR UPDATE':''})`;
}

const cents=n=>(Number.isSafeInteger(n)||typeof n==='bigint')&&n>=0;

export function orderFindings(r){
  const findings=[];
  if(r.work_status!=='done')
    findings.push('Verify the repair in Field and mark the work order done after completion.');
  if(r.work_approval==='pending')
    findings.push('Owner approval is pending. Check the current price and record the owner’s answer in Owner approvals.');
  else if(r.work_approval==='declined')
    findings.push('The owner declined this work order. Return the invoice for changes and review the repair with the owner.');
  else if(!['none','approved'].includes(r.work_approval))
    findings.push('Check the work order and its owner approval status in Field before continuing.');

  if(!cents(r.amount_cents)||r.amount_cents<=0||
    (r.nte_cents!=null&&!cents(r.nte_cents))||
    (r.approval_limit_cents!=null&&!cents(r.approval_limit_cents))){
    findings.push('Check the invoice amount, work order price and property approval limit before continuing.');
    return findings;
  }
  if(r.nte_cents!=null&&r.amount_cents>r.nte_cents)
    findings.push('The invoice exceeds the work order limit. Return it to the vendor for a corrected amount.');
  if(needsApproval(r.approval_limit_cents,r.amount_cents)&&['none','approved'].includes(r.work_approval)&&
    (r.work_approval!=='approved'||r.nte_cents==null||!cents(r.owner_coverage)||r.owner_coverage<r.nte_cents)){
    findings.push('Owner approval must cover the full work order limit for this property. Check the order and price with the owner. If the invoice is incorrect, return it for changes.');
  }
  return findings;
}
