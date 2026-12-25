import {q} from '../db.js';
import {priorDepositReview} from './lease-deposits.js';
import {appsFor} from '../entitlements.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay,centsOf,dateOf,fmtDate} from '../field/store.js';
import {validId,visibleBuilding} from './operations-access.js';
import {scheduleInspection} from './inspections.js';
import {cents,digest} from './trust-model.js';
import {toCsv} from '../util/csv.js';
import {dollars} from './rent-review-model.js';

export const keys={returned:'Physical keys returned',disabled:'Digital access disabled',rekeyed:'Locks changed',none:'No keys issued'};
const today=()=>businessDay().date;
const missing=()=>fail(404,'Move-out record not found.');
const changed=()=>fail(409,'These records changed. Check the current move-out details before continuing.');
function day(v){
  if(typeof v!=='string'||!/^\d{4}-\d\d-\d\d$/.test(v)||v<'1900-01-01')fail(400,'Enter a valid date.');
  return dateOf(v);
}
function reference(value){
  if(typeof value!=='string'||!value.trim()||value.length>120||/[\x00-\x1f]/.test(value))
    fail(400,'Enter an evidence reference of up to 120 characters.');
  return value.trim().replace(/\s+/g,' ');
}
function amount(value){
  if(typeof value!=='string'||!value.trim())fail(400,'Enter an amount, including zero if applicable.');
  return centsOf(value);
}

export async function exitQueue(s,property){
  return q(`SELECT l.id,u.label,h.review_due,h.id handoff,h.key_status,h.possession_on,d.id disposition,
     r.id receipt,i.revision actual_revision,h.inspection_revision,
     (JSON_VALUE(d.snapshot_json,'$.overpaid')>0) overpaid,
     (d.id IS NOT NULL AND (
       JSON_LENGTH(d.snapshot_json,'$.deductions')<>(SELECT COUNT(*) FROM pm_deposit_deductions dd
         WHERE dd.workspace_id=l.workspace_id AND dd.project_id=l.project_id AND dd.turnover_id=t.id)
       OR EXISTS(SELECT 1 FROM pm_deposit_deductions dd WHERE dd.workspace_id=l.workspace_id AND dd.project_id=l.project_id
         AND dd.turnover_id=t.id AND NOT JSON_CONTAINS(d.snapshot_json,JSON_OBJECT('id',dd.id),'$.deductions'))
     )) deductions_changed
    FROM pm_leases l JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
      AND u.property_id=l.property_id
    JOIN pm_turnovers t ON t.workspace_id=l.workspace_id AND t.project_id=l.project_id AND t.unit_id=l.unit_id AND t.lease_id=l.id
    LEFT JOIN pm_move_handoffs h ON h.workspace_id=l.workspace_id AND h.project_id=l.project_id AND h.lease_id=l.id
      AND h.property_id=l.property_id AND h.id=(SELECT MAX(x.id) FROM pm_move_handoffs x WHERE x.workspace_id=l.workspace_id
        AND x.project_id=l.project_id AND x.property_id=l.property_id AND x.lease_id=l.id)
    LEFT JOIN pm_inspections i ON i.workspace_id=l.workspace_id AND i.project_id=l.project_id AND i.property_id=l.property_id
      AND i.lease_id=l.id AND i.id=h.inspection_id AND i.unit_id=l.unit_id AND i.kind='move_out' AND i.status IN ('done','signed')
    LEFT JOIN pm_move_dispositions d ON d.workspace_id=l.workspace_id AND d.project_id=l.project_id AND d.lease_id=l.id
      AND d.property_id=l.property_id AND d.handoff_id=h.id AND d.id=(SELECT MAX(y.id) FROM pm_move_dispositions y
        WHERE y.workspace_id=l.workspace_id AND y.project_id=l.project_id AND y.property_id=l.property_id AND y.lease_id=l.id)
    LEFT JOIN pm_move_remittances r ON r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.property_id=l.property_id
      AND r.lease_id=l.id AND r.disposition_id=d.id
    WHERE l.workspace_id=? AND l.project_id=? AND l.property_id=? AND l.status='ended' AND l.move_out_on IS NOT NULL
    ORDER BY deductions_changed DESC,r.id IS NOT NULL,h.review_due,l.id DESC`,[s.workspaceId,s.projectId,property.id]);
}

async function records(db,args,lock,moneyAccess,trustAccess){
  const lease=await db.get(`SELECT l.id,l.renewal_of_id,l.unit_id,l.start_on,l.move_out_on,l.revision,l.status,l.deposit_cents,u.label
    FROM pm_leases l JOIN pm_units u ON u.workspace_id=l.workspace_id AND u.project_id=l.project_id
      AND u.property_id=l.property_id AND u.id=l.unit_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.property_id=? AND l.id=? AND l.status IN ('notice','ended')`+lock,args);
  if(!lease||!lease.move_out_on)missing();
  const turns=await db.all(`SELECT id,move_out_on,status FROM pm_turnovers WHERE workspace_id=? AND project_id=?
    AND lease_id=? AND unit_id=? ORDER BY id DESC`+lock,[args[0],args[1],lease.id,lease.unit_id]);
  const turn=turns.find(t=>fmtDate(t.move_out_on)===fmtDate(lease.move_out_on));
  if(!turn||turns.length!==1)fail(409,'Check the linked turnover, lease and move-out date before recording handover.');
  const inspections=await db.all(`SELECT id,revision,performed_on,status FROM pm_inspections WHERE workspace_id=? AND project_id=?
    AND property_id=? AND lease_id=? AND unit_id=? AND kind='move_out' ORDER BY performed_on DESC,id DESC`+lock,[...args,lease.unit_id]);
  const completed=inspections.filter(i=>['done','signed'].includes(i.status)&&fmtDate(i.performed_on)<=today()&&fmtDate(i.performed_on)>=fmtDate(lease.start_on));
  const handoffs=await db.all(`SELECT id,turnover_id,inspection_id,inspection_revision,possession_on,key_status,proof,review_due,created_by
    FROM pm_move_handoffs WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=? ORDER BY id DESC`+lock,args);
  const handoff=handoffs[0]||null;
  const ready=!!handoff&&turn.id===handoff.turnover_id&&completed.some(i=>i.id===handoff.inspection_id&&i.revision===handoff.inspection_revision);
  const stamp=digest([args,lease.id,lease.revision,turn.id,turn.move_out_on,inspections,handoff]);
  const info={lease:{id:lease.id,unit:lease.label,unitId:lease.unit_id,move:fmtDate(lease.move_out_on),status:lease.status},
    turn,inspections,completed,handoffs,handoff,ready,stamp};
  if(!moneyAccess)return info;
  if(await priorDepositReview(db,args,lease,lock))return {...info,restricted:true,priorHeld:trustAccess};
  const deductions=await db.all(`SELECT id,text,amount_cents,photo_id,inspection_item_id FROM pm_deposit_deductions
    WHERE workspace_id=? AND project_id=? AND turnover_id=? ORDER BY id`+lock,[args[0],args[1],turn.id]);
  const total=deductions.reduce((n,r)=>cents(n+cents(r.amount_cents)),0);
  const entries=await db.all(`SELECT a.id,a.bank_account_id,a.line_id,a.amount_cents,a.reversal_of FROM pm_trust_allocations a
    JOIN pm_lease_parties x ON x.workspace_id=a.workspace_id AND x.project_id=a.project_id AND a.beneficiary=CONCAT('security-',x.id)
    WHERE a.workspace_id=? AND a.project_id=? AND a.property_id=? AND x.lease_id=? AND x.role='tenant'
    ORDER BY a.id`+lock,args);
  // Staff without the trust account role can complete physical handovers but
  // cannot inspect amounts or infer them by trying different receipt totals.
  if(entries.length&&!trustAccess)return {...info,restricted:true};
  const reversed=new Set(entries.map(e=>e.reversal_of));
  const live=entries.filter(e=>!Number(e.reversal_of)&&!reversed.has(e.id)&&Number(e.amount_cents));
  const deposits=live.filter(e=>Number(e.amount_cents)>0),releases=live.filter(e=>Number(e.amount_cents)<0);
  const received=deposits.reduce((v,e)=>cents(v+cents(e.amount_cents)),0);
  const released=releases.reduce((v,e)=>cents(v-cents(e.amount_cents)),0);
  const source={handoff:handoff?.id||null,contract:cents(lease.deposit_cents),deductions,total,deposits};
  const history=await db.all(`SELECT d.id,d.handoff_id,d.source_hash,d.snapshot_json,d.created_by,d.created_at,
    r.id receipt_id,r.evidence_ref,r.delivery_ref,r.amount_cents,r.paid_on,r.created_by recorded_by
    FROM pm_move_dispositions d LEFT JOIN pm_move_remittances r ON r.workspace_id=d.workspace_id
      AND r.project_id=d.project_id AND r.property_id=d.property_id AND r.lease_id=d.lease_id AND r.disposition_id=d.id
    WHERE d.workspace_id=? AND d.project_id=? AND d.property_id=? AND d.lease_id=? ORDER BY d.id DESC`+lock,args);
  const current=history[0]||null;
  const frozen=current?JSON.parse(current.snapshot_json):null;
  // A replacement review never cancels money already recorded on an older one.
  // Recompute from immutable receipts, including when reading earlier snapshot formats.
  const earlier=history.slice(1).reduce((sum,row)=>cents(sum+cents(row.amount_cents??0)),0);
  const recorded=cents(earlier+cents(current?.amount_cents??0));
  const balance=frozen?refundBalance(frozen.received,total,recorded):null;
  const stale=!!current&&(!ready||current.source_hash!==digest(source)||
    earlier!==(frozen.earlier??0)||
    (current.receipt_id&&live.length&&received!==released));
  return {...info,source,history,current,stale,frozen,received,released,releases,earlier,recorded,balance,hasTrust:live.length>0,
    financeStamp:digest([stamp,source,entries,current?.id,current?.receipt_id])};
}

async function handover(db,args,s,m,input){
  if(input.stamp!==m.stamp)changed();
  const i=m.completed.find(row=>String(row.id)===input.inspection);
  if(!i)fail(409,'Choose a completed move-out inspection linked to this lease.');
  const possession=day(input.possession),due=day(input.due);
  if(possession>today()||possession<m.lease.move||due<possession)
    fail(400,'Use the date possession was actually returned on or after move-out. The review deadline must be on or after that date.');
  if(typeof input.keys!=='string'||!Object.hasOwn(keys,input.keys))fail(400,'Verify how the property was secured.');
  const proof=reference(input.proof);
  await db.run(`INSERT INTO pm_move_handoffs (workspace_id,project_id,property_id,lease_id,turnover_id,
    inspection_id,inspection_revision,possession_on,key_status,proof,review_due,created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,[...args,m.turn.id,i.id,i.revision,possession,input.keys,proof,due,s.userId]);
  // Also invalidate any in-flight lease closure which still carries the prior revision.
  await db.run('UPDATE pm_leases SET revision=revision+1 WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?',args);
}

function refundBalance(received,total,paid){
  const afterDeductions=Math.max(0,cents(received)-total);
  return {refund:Math.max(0,afterDeductions-paid),overpaid:Math.max(0,paid-afterDeductions)};
}

async function disposition(db,args,s,m,input){
  const received=amount(input.received),ledger=reference(input.ledger);
  if(m.hasTrust&&m.received!==received)fail(409,'The receipt total differs from recorded security deposit allocations. Check trust records first.');
  if(m.current&&!m.stale&&m.current.receipt_id)fail(409,'Settlement evidence has already been recorded.');
  const {refund,overpaid}=refundBalance(received,m.source.total,m.recorded);
  const held=Math.min(received,m.source.total);
  const excess=Math.max(0,m.source.total-received);
  const snapshot={...m.source,received,ledger,refund,held,excess,earlier:m.recorded,overpaid};
  await db.run(`INSERT INTO pm_move_dispositions (workspace_id,project_id,property_id,lease_id,handoff_id,
    source_hash,snapshot_json,created_by) VALUES (?,?,?,?,?,?,?,?)`,[...args,m.handoff.id,digest(m.source),JSON.stringify(snapshot),s.userId]);
}

async function remittance(db,args,s,m,input){
  if(m.lease.status!=='ended'||!m.current||m.stale||m.current.receipt_id)changed();
  if(m.balance.overpaid)fail(409,'Earlier payments exceed this refund. Resolve the discrepancy before recording another settlement.');
  if(m.hasTrust&&m.received!==m.released)fail(409,'Security deposit funds remain allocated. Check releases in the trust account first.');
  const paid=day(input.paid),actual=amount(input.amount);
  if(paid<fmtDate(m.handoff.possession_on)||paid>today()||actual!==m.balance.refund)
    fail(400,'Check the refund amount and evidence date against the disposition and actual handover.');
  const proof=reference(input.reference),delivery=reference(input.statement);
  if(proof.toLowerCase()===delivery.toLowerCase())fail(400,'Verify the delivery record independently of the settlement record.');
  try{
    await db.run(`INSERT INTO pm_move_remittances (workspace_id,project_id,property_id,lease_id,disposition_id,
      amount_cents,paid_on,evidence_ref,delivery_ref,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [...args,m.current.id,actual,paid,proof,delivery,s.userId]);
  }catch(e){
    if(e.code==='ER_DUP_ENTRY')fail(409,'This reference is already recorded. Verify the records before continuing.');
    throw e;
  }
}

function download(property,m){
  if(!m.current||m.stale)changed();
  const plan=m.frozen,c=m.current;
  const cols=['Property','Unit','Lease','Turnover','Inspection','Possession','Keys','Review due','Item','Amount USD','Evidence'];
  const fixed=[property.name,m.lease.unit,m.lease.id,m.turn.id,m.handoff.inspection_id,fmtDate(m.handoff.possession_on),
    keys[m.handoff.key_status],fmtDate(m.handoff.review_due)];
  const rows=[['Deposit received',dollars(plan.received),plan.ledger],
    ...plan.deductions.map(d=>[d.text,dollars(d.amount_cents),'Deduction #'+d.id]),
    ['Retained',dollars(plan.held),''],['Earlier refunds',dollars(m.earlier),''],
    ['Refund in this review',dollars(plan.refund),''],['Excess to review',dollars(plan.excess),'']];
  for(const row of m.history.slice(1))if(row.receipt_id)
    rows.push(['Earlier receipt '+fmtDate(row.paid_on),dollars(row.amount_cents),row.evidence_ref]);
  if(c.receipt_id)rows.push(['External evidence '+fmtDate(c.paid_on),dollars(c.amount_cents),c.evidence_ref],['Statement delivery','',c.delivery_ref]);
  rows.push(['Remaining refund',dollars(m.balance.refund),''],['Overpayment to review',dollars(m.balance.overpaid),'']);
  return {filename:'move-out-'+m.lease.id+'.csv',csv:toCsv(cols.map((label,key)=>({label,key})),rows.map(r=>[...fixed,...r]))};
}

export async function handoverPage({scope:s,input,post,base,financial,rights,req,grants}){
  const property=await visibleBuilding(s,input.property);
  const id=post?input.lease:input.exit;
  if(!validId(id))missing();
  const args=[...idsOf(s),property.id,Number(id)];
  const moneyAccess=financial&&rights.saveStatement;
  const trustAccess=moneyAccess&&rights.admin&&grants.has('books.view')&&grants.has('books.close')&&
    !grants.has('properties.assigned_only')&&req.apps.has('books')&&(await appsFor(s.workspaceId,{plan:req.auth.workspace.plan})).has('books');
  if(!moneyAccess&&(input.format==='csv'||['disposition','remittance'].includes(input.action)))fail(403,'Lease and financial editing access is required.');
  const root=base+'&property='+property.id;
  const data=await txRetry(async db=>{
    const m=await records(db,args,post?' FOR UPDATE':'',moneyAccess,trustAccess);
    if(m.restricted&&(input.format==='csv'||['disposition','remittance'].includes(input.action)))
      fail(403,'Ask a trust account administrator to review the deposit.');
    if(!post)return m;
    if(input.action==='walkthrough'){
      if(!rights.edit)fail(403,'Property editing access is required.');
      if(m.inspections.some(i=>i.status==='scheduled'))fail(409,'Open the scheduled move-out inspection.');
      return {walkthrough:true,unit:m.lease.unitId};
    }
    if(input.confirm!=='1')fail(400,'Verify the supporting records before continuing.');
    if(input.action==='handover')await handover(db,args,s,m,input);
    else{
      if(!m.ready||input.stamp!==m.financeStamp)changed();
      if(input.action==='disposition')await disposition(db,args,s,m,input);
      else if(input.action==='remittance')await remittance(db,args,s,m,input);
      else fail(400,'Choose a move-out action.');
    }
    await activity(db,s,'pm.moves.'+input.action,m.lease.id,'Turnover #'+m.turn.id);
    return {redirect:root+'&exit='+m.lease.id+'&saved=1'};
  });
  if(data.walkthrough){
    const i=await scheduleInspection(s,{unit_id:data.unit,lease_id:id,kind:'move_out',performed_on:day(input.day)});
    return {redirect:'/pm/inspection?project='+s.projectId+'&id='+i.id};
  }
  if(post)return data;
  if(input.format==='csv')return download(property,data);
  return {property,root,exitInfo:data,moneyAccess:moneyAccess&&!data.restricted,keys,saved:input.saved==='1'};
}
const idsOf=s=>[s.workspaceId,s.projectId];
