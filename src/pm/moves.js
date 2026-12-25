import {createHash} from 'node:crypto';
import {q,one} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {validId,visibleBuilding} from './operations-access.js';
import {propertyFilterSql} from './access.js';
import {lockLease,giveNotice,endLease} from './leases.js';
import {recordMoveIn,readMoveIn,moveTasks} from './lease-move-in.js';
import {serviceTypes as services,syncResponse,staffRequests,declineRequest} from './moves-requests.js';
import {exitQueue} from './moves-handover.js';
import {toCsv} from '../util/csv.js';

const ids=s=>[s.workspaceId,s.projectId];
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const today=()=>businessDay().date;
export const bookingStates={planned:'In progress',confirmed:'Confirmed',done:'Completed',canceled:'Canceled'};
export const actions={notice:'Record notices',close:'Close leases'};
const notFound=()=>fail(404,'Move record not found.');
function day(v){
  if(typeof v!=='string'||!/^\d{4}-\d\d-\d\d$/.test(v)||v<'1900-01-01')fail(400,'Check the service or move-out date.');
  return dateOf(v);
}
function text(v,max){
  if(typeof v!=='string'||v.length>max||/[\x00-\x1f]/.test(v))fail(400,'Check the provider and reference.');
  return v.trim();
}
export async function properties(s){
  const vis=await propertyFilterSql(s,'p.id');
  return q(`SELECT p.id,p.name FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=?
    AND p.archived_at IS NULL`+vis.sql+' ORDER BY p.name,p.id',[...ids(s),...vis.args]);
}
async function saveAppointment(s,property,input){
  if(!validId(input.lease))notFound();
  const service=input.service;
  if(!services.some(([key])=>service===key)||!Object.hasOwn(bookingStates,input.state)||typeof input.state!=='string')
    fail(400,'Choose a service and appointment status.');
  const provider=text(input.provider,100),reference=text(input.reference??'',80);
  const date=day(input.date);
  if(!provider)fail(400,'Add the service provider.');
  if(input.state==='done'&&date>today())fail(400,'A future appointment cannot be marked complete.');
  if(typeof input.time!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time))fail(400,'Use a valid local time.');
  if(typeof input.revision!=='string'||! /^(0|[1-9]\d{0,9})$/.test(input.revision))fail(400,'Reload this appointment.');
  return txRetry(async db=>{
    const l=await lockLease(db,s,input.lease);
    if(Number(l.property_id)!==Number(property.id))notFound();
    const where=[...ids(s),property.id,l.id,service];
    const prior=await db.get(`SELECT revision FROM pm_move_appointments WHERE workspace_id=? AND project_id=?
      AND property_id=? AND lease_id=? AND service=? FOR UPDATE`,where);
    if(Number(input.revision)!==Number(prior?.revision||0))fail(409,'This appointment changed. Reload the service details.');
    if(!prior&&input.state==='canceled')fail(400,'There is no appointment to cancel.');
    await syncResponse(db,s,l,input);
    await recordMoveIn(db,s,l,{task:service,task_revision:input.taskRevision,state:input.state==='done'?'done':'open',
      responsible:input.person,due:input.state==='canceled'?fmtDate(l.start_on):date});
    const values=[provider,reference,date,input.time,input.state,s.userId];
    if(prior){
      await db.run(`UPDATE pm_move_appointments SET provider=?,reference=?,booked_on=?,local_time=?,state=?,updated_by=?,
        updated_at=NOW(3),revision=revision+1 WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=? AND service=?`,
        [...values,...where]);
    }else{
      await db.run(`INSERT INTO pm_move_appointments
        (workspace_id,project_id,property_id,lease_id,service,provider,reference,booked_on,local_time,state,updated_by,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,NOW(3))`,[...where,...values]);
    }
    await activity(db,s,'pm.moves.service',l.id,service+' '+input.state);
    return '&lease='+l.id+'&saved=1';
  });
}

async function appointments(s,property){
  return q(`SELECT m.lease_id,m.service,m.provider,m.reference,m.booked_on,m.local_time,m.state,m.revision,u.label,
    c.task_state,c.responsible,c.due_on FROM pm_move_appointments m
    JOIN pm_leases l ON l.id=m.lease_id AND l.workspace_id=m.workspace_id AND l.project_id=m.project_id AND l.property_id=m.property_id
    JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=l.property_id
    LEFT JOIN pm_lease_move_in c ON c.workspace_id=m.workspace_id AND c.project_id=m.project_id AND c.lease_id=m.lease_id AND c.task_key=m.service
    WHERE m.workspace_id=? AND m.project_id=? AND m.property_id=? AND l.status IN ('draft','active')
    ORDER BY m.booked_on,m.local_time,m.id`,[...ids(s),property.id]);
}

async function queue(s,property){
  const rows=await q(`SELECT l.id,l.revision,l.status,l.start_on,l.end_on,l.move_out_on,l.renewal_of_id,u.label,
    (SELECT COUNT(*) FROM pm_leases n WHERE n.workspace_id=l.workspace_id AND n.project_id=l.project_id
      AND n.unit_id=l.unit_id AND n.renewal_of_id=l.id AND n.status='draft') renewals,
    (SELECT COUNT(*) FROM pm_inspections i WHERE i.workspace_id=l.workspace_id AND i.project_id=l.project_id
      AND i.property_id=l.property_id AND i.unit_id=l.unit_id AND i.lease_id=l.id AND i.kind='move_out'
      AND i.status IN ('done','signed')) inspections,
    (SELECT COUNT(*) FROM pm_lease_move_in m WHERE m.workspace_id=l.workspace_id AND m.project_id=l.project_id
      AND m.lease_id=l.id AND m.task_state IN ('done','skip')) finished,
    h.id handoff,h.inspection_id proofInspection,h.inspection_revision proofRevision,x.revision currentRevision,h.review_due,
    t.id turn,t.status turnStatus,t.revision turnRevision,t.move_out_on turnDay,t.lease_id turnLease
    FROM pm_leases l JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id
      AND u.project_id=l.project_id AND u.property_id=l.property_id
    LEFT JOIN pm_turnovers t ON t.workspace_id=l.workspace_id AND t.project_id=l.project_id AND t.unit_id=l.unit_id
      AND t.status IN ('notice','vacant','make_ready','ready')
    LEFT JOIN pm_move_handoffs h ON h.workspace_id=l.workspace_id AND h.project_id=l.project_id AND h.property_id=l.property_id
      AND h.turnover_id=t.id AND h.lease_id=l.id AND h.id=(SELECT MAX(latest.id) FROM pm_move_handoffs latest
        WHERE latest.workspace_id=l.workspace_id AND latest.project_id=l.project_id AND latest.property_id=l.property_id AND latest.lease_id=l.id)
    LEFT JOIN pm_inspections x ON x.workspace_id=l.workspace_id AND x.project_id=l.project_id AND x.unit_id=l.unit_id
      AND x.property_id=l.property_id AND x.lease_id=l.id AND x.kind='move_out' AND x.id=h.inspection_id AND x.status IN ('done','signed')
    WHERE l.workspace_id=? AND l.project_id=? AND l.property_id=? AND l.status IN ('draft','active','notice')
    ORDER BY COALESCE(l.move_out_on,l.end_on,l.start_on),u.label,l.id`,[...ids(s),property.id]);
  return rows.map(r=>{
    const move=fmtDate(r.move_out_on);
    const reason=Number(r.renewals)?'Review the renewal first':
      r.turnLease&&Number(r.turnLease)!==Number(r.id)?'Turnover belongs to another lease':
      r.status==='notice'&&(!move||move>today())?'Move-out date has not arrived':
      r.status==='notice'&&(!r.turn||!r.turnLease||fmtDate(r.turnDay)!==move)?'Check the linked turnover':
      r.status==='notice'&&!r.handoff?'Complete the handover first':
      r.status==='notice'&&r.proofRevision!==r.currentRevision?'Recheck the handover inspection':'';
    return {id:Number(r.id),unit:r.label,start:fmtDate(r.start_on),end:fmtDate(r.end_on),move,status:r.status,
      revision:r.revision,turn:r.turn,turnDay:fmtDate(r.turnDay),turnStatus:r.turnStatus,turnRevision:r.turnRevision,
      handoff:r.handoff,proof:r.proofInspection,due:fmtDate(r.review_due),inspected:!!Number(r.inspections),remaining:moveTasks.length-Number(r.finished),first:!Number(r.renewal_of_id),reason};
  });
}
function select(kind,rows,picks){
  if(!Object.hasOwn(actions,kind)||typeof kind!=='string')fail(400,'Choose a move-out action.');
  if(!picks.length||picks.length>25)fail(400,'Select one to 25 eligible leases at a time.');
  return picks.map(p=>{
    const matches=rows.filter(r=>r.id===p.id);
    if(matches.length!==1)notFound();
    const r=matches[0];
    if(r.reason||r.status!==(kind==='close'?'notice':'active'))fail(409,'Check lease #'+r.id+' before continuing.');
    const when=kind==='close'?r.move:day(p.when);
    if(when<r.start)fail(400,'Choose a move-out date on or after the lease starts.');
    if(r.turn&&r.turnDay!==when)fail(409,'Check the open turnover date on lease #'+r.id+'.');
    return {id:r.id,unit:r.unit,when,revision:r.revision,turn:r.turn,turnRevision:r.turnRevision,inspected:r.inspected,
      ...(kind==='close'?{handoff:r.handoff,inspection:r.proof,due:r.due}:{})};
  });
}
async function preview(s,property,input){
  const fields=Object.keys(input).filter(key=>key.startsWith('pick_'));
  const picks=fields.map(key=>{
    const id=key.slice(5);
    if(!validId(id)||input[key]!=='1')notFound();
    return {id:Number(id),when:input['date_'+id]};
  });
  const plan=select(input.kind,await queue(s,property),picks);
  const r=await q(`INSERT INTO pm_move_batches(workspace_id,project_id,property_id,kind,plan_json,created_by)
    VALUES (?,?,?,?,?,?)`,[...ids(s),property.id,input.kind,JSON.stringify(plan),s.userId]);
  return '&batch='+r.insertId;
}
async function review(s,property,input){
  if(!validId(input.batch))notFound();
  const row=await one(`SELECT id,kind,state,plan_json,results_json,created_by,created_at,decided_by,decided_at
    FROM pm_move_batches WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?`,
    [...ids(s),property.id,Number(input.batch)]);
  if(!row)notFound();
  const plan=JSON.parse(row.plan_json);
  return {...row,plan,stamp:digest([row.id,row.kind,plan]),results:row.results_json?JSON.parse(row.results_json):[]};
}

// Validate the whole review before touching a lease. Then let each existing
// transition own its transaction. Keep explicit outcomes for partial success.
async function commit(s,property,input){
  const batch=await review(s,property,input);
  const closing=batch.kind==='close',discard=input.action==='discard';
  if(input.confirm!=='1'||(closing&&!discard&&input.handoff!=='1'))fail(400,'Confirm the checks before proceeding.');
  if(batch.state!=='review'||input.stamp!==batch.stamp)fail(409,'This review changed or already ran.');
  if(!discard){
    const plan=select(batch.kind,await queue(s,property),batch.plan);
    if(digest(plan)!==digest(batch.plan))fail(409,'A lease, inspection or turnover changed. Review a fresh selection.');
  }
  const where=[...ids(s),property.id,batch.id];
  const claim=await q(`UPDATE pm_move_batches SET state=?,decided_by=?,decided_at=NOW(3)
    WHERE workspace_id=? AND project_id=? AND property_id=? AND id=? AND state='review'`,
    [discard?'discarded':'running',s.userId,...where]);
  if(!claim.affectedRows)fail(409,'This review has already run.');
  if(!discard){
    const results=[];
    for(const row of batch.plan){
      try{
        const args={lease_id:row.id,revision:row.revision,move_out_on:row.when};
        const result=closing?await endLease(s,args):await giveNotice(s,args);
        results.push({id:row.id,ok:true,turn:result.turnover_id||row.turn});
      }catch(e){
        results.push({id:row.id,ok:false,reason:e.crm&&[400,409].includes(e.statusCode)?e.message:'Check lease access and turnover setup.'});
      }
      const done=results.length===batch.plan.length;
      const state=!done?'running':results.every(r=>r.ok)?'finished':'attention';
      await q(`UPDATE pm_move_batches SET state=?,results_json=? WHERE workspace_id=? AND project_id=?
        AND property_id=? AND id=? AND state='running'`,[state,JSON.stringify(results),...where]);
    }
  }
  return '&batch='+batch.id;
}

export async function moves(s,input,post){
  if(input.property===undefined&&!post)return {properties:await properties(s)};
  const property=await visibleBuilding(s,input.property);
  if(post){
    let suffix;
    if(input.action==='appointment')suffix=await saveAppointment(s,property,input);
    else if(input.action==='unavailable')suffix=await declineRequest(s,property,input);
    else if(input.action==='preview')suffix=await preview(s,property,input);
    else if(['commit','discard'].includes(input.action))suffix=await commit(s,property,input);
    else fail(400,'Choose a move action.');
    return {suffix,property};
  }
  if(input.batch!==undefined)return {property,batch:await review(s,property,input)};
  const bookings=await appointments(s,property);
  if(input.format==='csv'){
    const keys=['Property','Unit','Lease','Service','Provider','Date','Local time','Appointment','Checklist','Responsible'];
    return {filename:'move-services.csv',csv:toCsv(keys.map((label,key)=>({label,key})),
      bookings.map(b=>[property.name,b.label,b.lease_id,b.service,b.provider,fmtDate(b.booked_on),b.local_time,
        bookingStates[b.state],b.task_state,b.responsible]))};
  }
  const rows=await queue(s,property);
  const requests=await staffRequests(s,property);
  if(input.lease!==undefined){
    const entry=rows.find(r=>r.id===Number(input.lease));
    if(!validId(input.lease)||!entry?.first||!['active','draft'].includes(entry.status))notFound();
    const checklist=await readMoveIn(s,{id:entry.id,start_on:entry.start,status:entry.status},today());
    const tasks=services.map(([key,label])=>({key,label,task:checklist.rows.find(r=>r.key===key),
      request:requests.find(r=>Number(r.lease_id)===entry.id&&r.service===key),
      booking:bookings.find(b=>Number(b.lease_id)===entry.id&&b.service===key)}));
    return {property,entry,tasks,saved:input.saved==='1'};
  }
  const history=await q(`SELECT id,kind,created_at,state FROM pm_move_batches WHERE workspace_id=?
    AND project_id=? AND property_id=? ORDER BY id DESC LIMIT 50`,[...ids(s),property.id]);
  return {property,bookings,rows,history,requests,exits:await exitQueue(s,property)};
}
