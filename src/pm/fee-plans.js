import {createHash} from 'node:crypto';
import {q} from '../db.js';
import {fail,txRetry,str,activity} from '../crm/store.js';
import {centsOf,businessDay,dateOf,fmtDate} from '../field/store.js';
import {validId} from './operations-access.js';
import {propertyFilterSql,requirePropertyAccess} from './access.js';
import {addDays,nextPeriod,dueOnFor} from './leases.js';

export const feeKeys=s=>[s.workspaceId,s.projectId];
export function feeId(value,name){
  if(!validId(value)) fail(400,'Choose a valid '+name+'.');
  return Number(value);
}
export function feeAmount(value){
  const amount=centsOf(str(value,{max:20,label:'Amount'}),'Amount');
  if(!amount) fail(400,'Enter an amount above zero.');
  return amount;
}
export function feeReason(input){
  return str(input.reason,{min:1,max:300,label:'Reason'});
}
export function confirmFee(input){
  if(input.confirm!=='1') fail(400,'Check the confirmation after reviewing the details.');
}
export async function lockFeeProperty(db,s,id){
  await requirePropertyAccess(s,id);
  const row=await db.get(`SELECT id FROM pm_properties WHERE workspace_id=? AND project_id=?
    AND id=? AND archived_at IS NULL FOR UPDATE`,[...feeKeys(s),id]);
  if(!row) fail(404,'Property not found.');
}

export function feeDates({first,unit,count,every},today){
  if(typeof first!=='string'||!/^\d{4}-\d\d-\d\d$/.test(first)||dateOf(first,'First date')<today||first>addDays(today,366))
    fail(400,'Choose a start date in the next year, including today.');
  const n=feeId(count,'number of payments'),step=feeId(every,'interval');
  if(!['months','days'].includes(unit) || n>60 || step>(unit==='months'?12:365))
    fail(400,'Choose 1 to 60 dates, spaced by 1 to 12 months or 1 to 365 days.');
  const anchor=Number(first.slice(-2)),dates=[];
  let period=first.slice(0,7);
  for(let i=0;i<n;i++){
    if(unit==='months' && i) for(let j=0;j<step;j++) period=nextPeriod(period);
    dates.push(unit==='months'?dueOnFor(period,anchor):addDays(first,i*step));
  }
  return dates;
}
const recipient=`(SELECT x.contact_id FROM pm_lease_parties x JOIN crm_contacts c
  ON c.id=x.contact_id AND c.workspace_id=x.workspace_id AND c.project_id=x.project_id
  WHERE x.workspace_id=l.workspace_id AND x.project_id=l.project_id AND x.lease_id=l.id
    AND x.role='tenant' ORDER BY x.id LIMIT 1)`;
const leaseSql=`SELECT l.id,l.status,l.start_on,l.end_on,l.move_out_on,l.revision,u.label,${recipient} tenant
  FROM pm_leases l JOIN pm_units u ON u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    AND u.property_id=l.property_id AND u.id=l.unit_id
  WHERE l.workspace_id=? AND l.project_id=? AND l.property_id=? AND l.status IN ('active','notice')`;
const inTerm=(row,due)=>row.tenant && fmtDate(row.start_on)<=due && (!row.end_on || fmtDate(row.end_on)>=due) &&
  (!row.move_out_on || fmtDate(row.move_out_on)>=due);
function feeTerms(input,today){
  const dates=feeDates(input,today);
  const ids=(Array.isArray(input.leases)?input.leases:[input.leases]).map(v=>feeId(v,'lease')).sort((a,b)=>a-b);
  if(!ids.length||ids.length>100||new Set(ids).size!==ids.length||ids.length*dates.length>1200)
    fail(400,'Select up to 100 different leases and 1,200 total charges.');
  const label=str(input.label,{min:1,max:96,label:'Fee name'}).replace(/\s+/g,' ');
  if(!['fee','utility'].includes(input.kind)) fail(400,'Choose a fee or a utility.');
  return {ids,dates,label,amount:feeAmount(input.amount),kind:input.kind,unit:input.unit,every:Number(input.every)};
}

export async function planFees(s,input,{today=businessDay().date}={}){
  const property=feeId(input.property,'property');
  const save=input.action==='schedule';
  if(save) confirmFee(input);
  const terms=feeTerms(input,today);
  const {ids,dates,label,amount,kind,unit,every}=terms;
  const args=[...feeKeys(s),property];
  return txRetry(async db=>{
    await lockFeeProperty(db,s,property);
    const leases=await db.all(leaseSql+' AND l.id IN (?) ORDER BY l.id FOR UPDATE',[...args,ids]);
    if(leases.length!==ids.length) fail(404,'Active lease not found on this property.');
    if(leases.some(row=>!inTerm(row,dates[0]) || !inTerm(row,dates.at(-1))))
      fail(409,'Every date must fall within each selected lease and its move-out date. Check the primary resident too.');
    const duplicate=await db.get(`SELECT id FROM pm_fee_dates WHERE workspace_id=? AND project_id=? AND property_id=?
      AND lease_id IN (?) AND kind=? AND fee_label=? AND due_on IN (?) AND active_slot=1 LIMIT 1 FOR UPDATE`,[...args,ids,kind,label,dates]);
    if(duplicate) fail(409,'This named charge is already scheduled for one or more of these dates.');
    const stamp=createHash('sha256').update(JSON.stringify([args,s.userId,today,terms,leases])).digest('hex');
    if(!save) return {...terms,leases,stamp,total:amount*ids.length*dates.length};
    if(input.stamp!==stamp) fail(409,'The leases or terms changed. Preview the schedule again.');
    const plan=await db.run(`INSERT INTO pm_fee_plans (workspace_id,project_id,property_id,kind,fee_label,amount_cents,
      interval_unit,interval_count,first_on,occurrences,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [...args,kind,label,amount,unit,every,dates[0],dates.length,s.userId]);
    const rows=leases.flatMap(l=>dates.map(date=>[...args,plan.insertId,l.id,l.tenant,kind,label,date]));
    try{
      await db.run(`INSERT INTO pm_fee_dates (workspace_id,project_id,property_id,plan_id,lease_id,tenant_id,kind,fee_label,due_on)
        VALUES ?`,[rows]);
    }catch(e){
      if(e.code==='ER_DUP_ENTRY') fail(409,'A matching charge was already scheduled.');
      throw e;
    }
    await activity(db,s,'pm.fees.scheduled',plan.insertId,'Review drafts for '+rows.length+' scheduled charges.');
    if(dates[0]===today) await draftDue(db,s,property,plan.insertId,today);
    return {id:Number(plan.insertId)};
  });
}

// Always hold the lease lock while allocating seq, just like manual fees.
// A changed household, shortened term or closed agreement skips the occurrence.
// The recorded charge id prevents regeneration even after a manual void.
async function draftDue(db,s,property,planId,today){
  const args=[...feeKeys(s),property,planId];
  const plan=await db.get(`SELECT amount_cents FROM pm_fee_plans WHERE workspace_id=? AND project_id=?
    AND property_id=? AND id=? FOR UPDATE`,args);
  if(!plan) fail(404,'Fee schedule not found.');
  const due=await db.all(`SELECT id,lease_id,tenant_id,kind,due_on,fee_label FROM pm_fee_dates
    WHERE workspace_id=? AND project_id=? AND property_id=? AND plan_id=? AND state='scheduled' AND due_on<=?
    ORDER BY lease_id,due_on FOR UPDATE`,[...args,today]);
  if(!due.length) return 0;
  const leases=await db.all(leaseSql+' AND l.id IN (?) ORDER BY l.id FOR UPDATE',
    [...args.slice(0,3),[...new Set(due.map(row=>row.lease_id))]]);
  const index=new Map(leases.map(row=>[row.id,row]));
  let made=0;
  for(const item of due){
    const lease=index.get(item.lease_id);
    const date=fmtDate(item.due_on),period=date.slice(0,7);
    let charge=0;
    if(lease && inTerm(lease,date) && Number(lease.tenant)===Number(item.tenant_id)){
      const seq=await db.get(`SELECT COALESCE(MAX(seq),0) n FROM pm_charges WHERE workspace_id=? AND project_id=?
        AND lease_id=? AND kind=? AND period=? FOR UPDATE`,[...feeKeys(s),lease.id,item.kind,period]);
      charge=(await db.run(`INSERT INTO pm_charges (workspace_id,project_id,lease_id,kind,period,seq,due_on,
        amount_cents,status,memo,created_by) VALUES (?,?,?,?,?,?,?,?,'draft',?,?)`,
        [...feeKeys(s),lease.id,item.kind,period,Number(seq.n)+1,date,plan.amount_cents,item.fee_label,s.userId??null])).insertId;
      made++;
    }
    await db.run(`UPDATE pm_fee_dates SET state=?,charge_id=?,changed_at=NOW(3) WHERE workspace_id=? AND project_id=?
      AND property_id=? AND plan_id=? AND id=?`,[charge?'drafted':'skipped',charge,...args,item.id]);
  }
  await activity(db,s,'pm.fees.generated',planId,made+' drafts, '+(due.length-made)+' skipped after a lease change.');
  return made;
}
export async function generateFees(s,{today=businessDay().date,property=null}={}){
  const vis=await propertyFilterSql(s,'p.id');
  const plans=await q(`SELECT DISTINCT d.property_id,d.plan_id FROM pm_fee_dates d JOIN pm_properties p
    ON p.workspace_id=d.workspace_id AND p.project_id=d.project_id AND p.id=d.property_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.due_on<=? AND d.state='scheduled'
      AND p.archived_at IS NULL AND (? IS NULL OR p.id=?)${vis.sql} ORDER BY d.plan_id`,
    [...feeKeys(s),today,property,property,...vis.args]);
  let count=0;
  for(const plan of plans) count+=await txRetry(async db=>{
    await lockFeeProperty(db,s,plan.property_id);
    return draftDue(db,s,plan.property_id,plan.plan_id,today);
  });
  return count;
}
export async function reviseFees(s,input){
  confirmFee(input);
  const property=feeId(input.property,'property'),id=feeId(input.plan,'schedule');
  const reason=feeReason(input),cancel=input.action==='cancel';
  const amount=cancel?0:feeAmount(input.amount);
  return txRetry(async db=>{
    await lockFeeProperty(db,s,property);
    const args=[...feeKeys(s),property,id];
    const plan=await db.get(`SELECT revision,amount_cents FROM pm_fee_plans WHERE workspace_id=? AND project_id=?
      AND property_id=? AND id=? FOR UPDATE`,args);
    if(!plan) fail(404,'Schedule not found.');
    if(Number(plan.revision)!==feeId(input.revision,'version')) fail(409,'Schedule changed. Refresh and review it again.');
    const upcoming=await db.get(`SELECT id FROM pm_fee_dates WHERE workspace_id=? AND project_id=? AND property_id=?
      AND plan_id=? AND state='scheduled' LIMIT 1 FOR UPDATE`,args);
    if(!upcoming) fail(409,'No remaining dates on this schedule.');
    if(cancel){
      await db.run(`UPDATE pm_fee_dates SET state='canceled',active_slot=id+1,changed_at=NOW(3)
        WHERE workspace_id=? AND project_id=? AND property_id=? AND plan_id=? AND state='scheduled'`,args);
    }
    await db.run(`UPDATE pm_fee_plans SET amount_cents=?,revision=revision+1
      WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?`,[cancel?plan.amount_cents:amount,...args]);
    await db.run(`INSERT INTO pm_fee_changes (workspace_id,project_id,property_id,plan_id,action,old_cents,next_cents,reason,changed_by)
      VALUES (?,?,?,?,?,?,?,?,?)`,[...args,input.action,plan.amount_cents,amount,reason,s.userId]);
    await activity(db,s,'pm.fees.'+input.action,id,'Remaining schedule changed. Drafts and invoices retained.');
  });
}

export async function feeOverview(s,property){
  const args=[...feeKeys(s),property];
  const [leases,plans,dates,changes]=await Promise.all([
    q(leaseSql+' ORDER BY u.label,l.id',args),
    q(`SELECT id,fee_label,kind,amount_cents,revision,interval_unit,interval_count FROM pm_fee_plans
      WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id DESC`,args),
    q(`SELECT f.id,f.plan_id,f.due_on,f.state,f.charge_id,f.lease_id,c.amount_cents,c.status
      FROM pm_fee_dates f LEFT JOIN pm_charges c ON c.workspace_id=f.workspace_id AND c.project_id=f.project_id
        AND c.lease_id=f.lease_id AND c.id=f.charge_id
      WHERE f.workspace_id=? AND f.project_id=? AND f.property_id=? ORDER BY f.due_on,f.lease_id`,args),
    q(`SELECT plan_id,action,old_cents,next_cents,reason,changed_by,changed_at FROM pm_fee_changes
      WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id DESC`,args)
  ]);
  const index=new Map(plans.map(plan=>[plan.id,Object.assign(plan,{dates:[],changes:[],remaining:0})]));
  for(const row of dates){
    const plan=index.get(row.plan_id);
    if(!plan) continue;
    plan.dates.push(row);
    if(row.state==='scheduled') plan.remaining++;
  }
  for(const row of changes) index.get(row.plan_id)?.changes.push(row);
  return {leases,plans};
}
