import {createHash} from 'node:crypto';
import {one,q} from '../db.js';
import {activity,fail,str,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';
import {addDays,dueOnFor,nextPeriod,addRentStepIn,offerRenewalIn,lockLease} from './leases.js';
import {dollars} from './rent-review-model.js';
import {renewalPolicySql,validateIncrease,previousRate} from './renewal-desk-policy.js';

const keys=s=>[s.workspaceId,s.projectId];
const bpText=value=>dollars(Number(value));
function confirm(input){
  if(input.confirm!=='1') fail(400,'Review and confirm this change.');
}
function integer(value,min,max,label){
  if(!/^\d{1,4}$/.test(String(value)) || Number(value)<min || Number(value)>max)
    fail(400,label+' must be between '+min+' and '+max+'.');
  return Number(value);
}
function basisPoints(value){
  if(typeof value!=='string'||!/^\d{1,3}(\.\d{1,2})?$/.test(value)) fail(400,'Enter a percentage with up to two decimal places.');
  const [whole,fraction='']=value.split('.');
  const result=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  if(result>10000) fail(400,'Enter a percentage from 0 to 100.');
  return result;
}
function validDate(value,label){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value)||value<'1900-01-01')
    fail(400,'Enter a valid '+label+'.');
  return dateOf(value,label);
}
export function termEnd(start,months){
  let period=start.slice(0,7);
  for(let i=0;i<months;i++) period=nextPeriod(period);
  const day=Number(start.slice(-2));
  const anniversary=dueOnFor(period,day);
  return Number(anniversary.slice(-2))===day?addDays(anniversary,-1):anniversary;
}
export async function setRenewalPolicy(s,input){
  confirm(input);
  const increase=basisPoints(input.increase),cap=basisPoints(input.cap);
  if(increase>cap) fail(400,'The default increase must fit within the cap.');
  const months=integer(input.months,1,60,'Term');
  const notice=integer(input.notice,0,730,'Notice days'),spacing=integer(input.spacing,0,730,'Days between changes');
  const reason=str(input.reason,{min:1,max:300,label:'Policy reason'});
  return txRetry(async db=>{
    const result=await db.run(`INSERT INTO pm_renewal_policies (workspace_id,project_id,term_months,default_bp,
      cap_bp,notice_days,spacing_days,reason,created_by) VALUES (?,?,?,?,?,?,?,?,?)`,
      [...keys(s),months,increase,cap,notice,spacing,reason,s.userId]);
    await activity(db,s,'pm.renewals.policy',result.insertId,'Renewal and rent increase policy updated.');
  });
}
const leaseSelect=`SELECT l.id,l.revision,l.property_id,l.status,l.start_on,l.end_on,p.name property,u.label unit,
    (SELECT r.id FROM pm_leases r WHERE r.workspace_id=l.workspace_id AND r.project_id=l.project_id
      AND r.renewal_of_id=l.id AND r.status='draft' LIMIT 1) renewal,
    (SELECT a.id FROM pm_renewal_actions a WHERE a.workspace_id=l.workspace_id AND a.project_id=l.project_id
      AND a.lease_id=l.id AND a.state='prepared' LIMIT 1) proposal
  FROM pm_leases l JOIN pm_properties p ON p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    AND p.id=l.property_id JOIN pm_units u ON u.workspace_id=l.workspace_id AND u.project_id=l.project_id
      AND u.id=l.unit_id AND u.property_id=p.id
  WHERE l.workspace_id=? AND l.project_id=? AND p.archived_at IS NULL`;
export async function renewalDesk(s){
  const vis=await propertyFilterSql(s,'p.id');
  const args=[...keys(s),...vis.args];
  const [policy,leases,records]=await Promise.all([
    one(renewalPolicySql,keys(s)),
    q(leaseSelect+vis.sql+" AND l.status='active' ORDER BY l.end_on IS NULL,l.end_on,l.id",args),
    q(`SELECT a.*,p.name property,u.label unit,r.status renewal_status,r.activated_at renewal_activated,r.start_on renewal_start,
        v.notice_days,v.spacing_days,v.cap_bp,rs.id current_step
      FROM pm_renewal_actions a JOIN pm_properties p ON p.workspace_id=a.workspace_id
        AND p.project_id=a.project_id AND p.id=a.property_id
      JOIN pm_leases l ON l.workspace_id=a.workspace_id AND l.project_id=a.project_id AND l.id=a.lease_id AND l.property_id=p.id
      JOIN pm_units u ON u.workspace_id=a.workspace_id AND u.project_id=a.project_id AND u.id=l.unit_id AND u.property_id=p.id
      JOIN pm_renewal_policies v ON v.workspace_id=a.workspace_id AND v.project_id=a.project_id AND v.id=a.policy_id
      LEFT JOIN pm_leases r ON r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.renewal_of_id=l.id
        AND r.id=a.result_id AND a.action_type='renewal'
      LEFT JOIN pm_rent_steps rs ON rs.workspace_id=l.workspace_id AND rs.project_id=l.project_id
        AND rs.lease_id=l.id AND rs.id=a.result_id AND a.action_type='step'
      WHERE a.workspace_id=? AND a.project_id=? AND p.archived_at IS NULL${vis.sql}
      ORDER BY a.state='prepared' DESC,a.id DESC`,args)
  ]);
  return {policy,leases,records,fmtDate,bpText,addDays,today:businessDay().date};
}
async function calculate(db,s,lease,policy,options){
  const {renewal,months,bp,day,today}=options;
  if(lease.status!=='active' || lease.renewal || lease.proposal)
    fail(409,'Lease #'+lease.id+' changed, has a renewal or has a proposal awaiting review.');
  const end=fmtDate(lease.end_on);
  if(renewal && (!end || end<today || end>'9993-12-31'))
    fail(409,'Check the end date for lease #'+lease.id+'. A renewal needs a current fixed term.');
  const start=renewal?addDays(end,1):day;
  if(start<=today || start<=fmtDate(lease.start_on) || (!renewal && end && start>end))
    fail(409,'Choose a future date inside lease #'+lease.id+'.');
  const steps=await db.get(`SELECT id FROM pm_rent_steps WHERE workspace_id=? AND project_id=? AND lease_id=?
    AND effective_on>=? LIMIT 1 FOR UPDATE`,[...keys(s),lease.id,start]);
  if(steps) fail(409,'Review the existing future rent step on lease #'+lease.id+' first.');
  const base=await previousRate(db,s,lease.id,start);
  const proposed=Number(BigInt(base.previous)*BigInt(10000+bp)/10000n);
  if(proposed>100000000000 || (!renewal && proposed<=base.previous))
    fail(400,'Choose an increase that changes rent by at least one cent within the lease amount limit.');
  validateIncrease(policy,{...base,proposed,start,notice:today});
  return {id:Number(lease.id),propertyId:Number(lease.property_id),revision:Number(lease.revision),
    property:lease.property,unit:lease.unit,previous:base.previous,proposed,start,
    end:renewal?termEnd(start,months):null,deadline:addDays(start,-Number(policy.notice_days))};
}
export async function prepareRenewals(s,input){
  const today=businessDay().date;
  const renewal=input.mode==='renewal',save=input.action==='save';
  if(!renewal && input.mode!=='step') fail(400,'Choose renewal offers or rent increases.');
  if(save) confirm(input);
  const ids=(Array.isArray(input.leases)?input.leases:[input.leases]);
  if(!ids.length||ids.length>100||!ids.every(validId)||new Set(ids.map(Number)).size!==ids.length)
    fail(400,'Choose between 1 and 100 different leases.');
  const bp=basisPoints(input.increase),months=integer(input.months,1,60,'Term');
  const day=renewal?null:validDate(input.effective,'increase date');
  const vis=await propertyFilterSql(s,'p.id');
  return txRetry(async db=>{
    const policy=await db.get(renewalPolicySql+' FOR UPDATE',keys(s));
    if(!policy) fail(409,'Set the renewal policy before preparing terms.');
    if(bp>Number(policy.cap_bp)) fail(409,'This change exceeds the current cap.');
    const leases=await db.all(leaseSelect+' AND l.id IN (?)'+vis.sql+' ORDER BY l.id FOR UPDATE',
      [...keys(s),ids.map(Number),...vis.args]);
    if(leases.length!==ids.length) fail(404,'Lease not found.');
    const rows=[];
    for(const lease of leases) rows.push(await calculate(db,s,lease,policy,{renewal,months,bp,day,today}));
    const stamp=createHash('sha256').update(JSON.stringify([keys(s),s.userId,today,policy.id,input.mode,bp,months,day,rows])).digest('hex');
    if(!save) return {rows,stamp,mode:input.mode,increase:bpText(bp),months,effective:day||'',policyId:policy.id};
    if(stamp!==input.stamp) fail(409,'The terms, policy or leases changed. Prepare a new preview.');
    for(const row of rows){
      const offer=renewal?await offerRenewalIn(db,s,{lease_id:row.id,revision:row.revision,start_on:row.start,
        end_on:row.end,rent:dollars(row.proposed)}):null;
      const result=await db.run(`INSERT INTO pm_renewal_actions (workspace_id,project_id,property_id,lease_id,lease_revision,
        policy_id,action_type,state,start_on,end_on,previous_cents,proposed_cents,result_id,created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[...keys(s),row.propertyId,row.id,row.revision,policy.id,input.mode,
        renewal?'drafted':'prepared',row.start,row.end,row.previous,row.proposed,offer?.id||0,s.userId]);
      await activity(db,s,'pm.renewals.prepared',result.insertId,'Prepared '+input.mode+' for lease #'+row.id);
    }
  });
}
export async function reviewIncrease(s,input){
  confirm(input);
  if(!validId(input.item)) fail(400,'Choose a proposal.');
  const vis=await propertyFilterSql(s,'a.property_id');
  const today=businessDay().date;
  const withdraw=input.action==='withdraw';
  const reference=str(input.reference,{min:1,max:300,label:withdraw?'Withdrawal reason':'Notice record'});
  const served=withdraw?null:validDate(input.served,'notice date');
  if(served && served>today) fail(400,'The notice date cannot be in the future.');
  return txRetry(async db=>{
    const policy=await db.get(renewalPolicySql+' FOR UPDATE',keys(s));
    const item=await db.get(`SELECT a.* FROM pm_renewal_actions a JOIN pm_properties p ON p.workspace_id=a.workspace_id
      AND p.project_id=a.project_id AND p.id=a.property_id AND p.archived_at IS NULL
      WHERE a.workspace_id=? AND a.project_id=? AND a.id=? AND a.action_type='step'${vis.sql} FOR UPDATE`,
      [...keys(s),input.item,...vis.args]);
    if(!item) fail(404,'Rent proposal not found.');
    if(item.state!=='prepared') fail(409,'This proposal has already been reviewed.');
    let resultId=0;
    if(!withdraw){
      const start=fmtDate(item.start_on);
      const lease=await lockLease(db,s,item.lease_id);
      if(!policy || policy.id!==item.policy_id || lease.status!=='active' || lease.revision!==item.lease_revision ||
          lease.property_id!==item.property_id || start<=today)
        fail(409,'The policy, lease or start date changed. Withdraw and preview again.');
      const offer=await db.get(`SELECT id FROM pm_leases WHERE workspace_id=? AND project_id=? AND renewal_of_id=?
        AND status='draft' LIMIT 1 FOR UPDATE`,[...keys(s),lease.id]);
      if(offer) fail(409,'Review the outstanding renewal before scheduling an increase.');
      const rate=await previousRate(db,s,lease.id,start);
      if(rate.previous!==Number(item.previous_cents)) fail(409,'The rent changed. Preview a new proposal.');
      validateIncrease(policy,{...rate,proposed:item.proposed_cents,start,notice:served});
      const step=await addRentStepIn(db,s,{lease_id:lease.id,effective_on:start,rent:dollars(item.proposed_cents)},{reviewedOn:served});
      resultId=step.id;
    }
    const state=withdraw?'withdrawn':'applied';
    await db.run(`UPDATE pm_renewal_actions SET state=?,result_id=?,noticed_on=?,evidence_ref=?,reviewed_by=?,reviewed_at=NOW(3)
      WHERE workspace_id=? AND project_id=? AND id=?`,[state,resultId,served,reference,s.userId,...keys(s),item.id]);
    await activity(db,s,'pm.renewals.'+state,item.id,'Rent proposal '+state+' for lease #'+item.lease_id);
  });
}
