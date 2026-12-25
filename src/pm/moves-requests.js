import {q,one} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {appsFor} from '../entitlements.js';
import {hashToken} from '../util/token-hash.js';
import {addDays,lockLease} from './leases.js';
import {moveTasks} from './lease-move-in.js';
import {validId} from './operations-access.js';

export const serviceTypes=moveTasks.filter(([k])=>['utilities','internet','insurance','keys'].includes(k));
export const responseStates={requested:'Time requested',offered:'Office proposed a time',accepted:'Household accepted',
  declined:'Household declined',withdrawn:'Request withdrawn',unavailable:'Office unavailable',confirmed:'Office confirmed',
  done:'Completed',canceled:'Office canceled'};
const active=['requested','offered','accepted','confirmed'];
const validService=key=>serviceTypes.some(([k])=>k===key);
const gone=()=>fail(404,'This service is unavailable.');
const stale=()=>fail(409,'The request changed. Reload the service before responding.');
const clock=value=>typeof value==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const ids=s=>[s.workspaceId,s.projectId];
const now=()=>businessDay().date;
function checkDate(value,latest){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value)||value<now()||value>latest)
    fail(400,'Choose a date in the available service window.');
  return dateOf(value);
}
const lastDay=l=>[addDays(now(),90),fmtDate(l.end_on),fmtDate(l.move_out_on)].filter(Boolean).sort()[0];
const eligible=l=>l&&l.status==='active'&&!Number(l.renewal_of_id)&&fmtDate(l.start_on)<=now()&&lastDay(l)>=now();

// A portal session is bound to the specific link row as well as the lease.
// Recheck and lock both inside the same transaction that records the response.
async function resident(db,link,write){
  const scope={workspaceId:link.workspace_id,projectId:link.project_id};
  const tail=write?' FOR UPDATE':'';
  const l=await db.get(`SELECT l.id,l.property_id,l.start_on,l.status,l.renewal_of_id,l.end_on,l.move_out_on,p.name
    FROM pm_leases l JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=p.id
    WHERE l.workspace_id=? AND l.project_id=? AND l.id=? AND p.archived_at IS NULL AND p.status<>'inactive'
      AND u.status<>'offline'`+tail,[...ids(scope),link.lease_id]);
  if(!eligible(l))gone();
  const portal=await db.get(`SELECT id FROM pm_portal_links WHERE workspace_id=? AND project_id=? AND lease_id=?
    AND id=? AND kind='tenant' AND revoked_at IS NULL AND token_hash=?`+tail,
    [...ids(scope),l.id,link.id,hashToken(link.token)]);
  if(!portal)gone();
  return {scope,l,where:[...ids(scope),l.property_id,l.id,portal.id]};
}
export async function hasMoveServices(link){
  const l=await one(`SELECT l.start_on,l.status,l.renewal_of_id,l.end_on,l.move_out_on
    FROM pm_leases l JOIN pm_properties p ON p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.id=l.property_id
    JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.id=? AND p.archived_at IS NULL AND p.status<>'inactive'
    AND u.status<>'offline'`,[link.workspace_id,link.project_id,link.lease_id]);
  return !!eligible(l);
}
function checkInput(input){
  if(Object.keys(input).some(k=>!['action','date','time','service','revision','_csrf'].includes(k))||
    !['request','accept','decline','withdraw'].includes(input.action)||!validService(input.service)||
    typeof input.revision!=='string'||!/^(0|[1-9]\d{0,9})$/.test(input.revision))
    fail(400,'Choose a listed service and action.');
}
export async function residentMoves(link,input,post){
  if(!(await appsFor(link.workspace_id)).has('pm'))gone();
  if(post)checkInput(input);
  return txRetry(async db=>{
    const {l,scope,where}=await resident(db,link,post);
    const latest=lastDay(l);
    const entries=await db.all(`SELECT service,state,requested_on,requested_time,proposed_on,proposed_time,revision
      FROM pm_move_requests WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=? AND portal_id=?
      ORDER BY service`+(post?' FOR UPDATE':''),where);
    const tasks=await db.all(`SELECT task_key,task_state FROM pm_lease_move_in WHERE workspace_id=? AND project_id=? AND lease_id=?`+
      (post?' FOR UPDATE':''),[...ids(scope),l.id]);
    const services=serviceTypes.map(([key,label])=>{
      const r=entries.find(row=>row.service===key);
      const task=tasks.find(t=>t.task_key===key);
      return {key,label,revision:r?.revision||0,state:r?.state,requested:fmtDate(r?.requested_on),time:r?.requested_time,
        offered:fmtDate(r?.proposed_on),offeredTime:r?.proposed_time,closed:!!task&&task.task_state!=='open'};
    });
    if(!post)return {property:l.name,services,latest,today:now()};
    const {action,service}=input;
    const row=services.find(r=>r.key===service);
    if(row.closed||Number(input.revision)!==Number(row.revision))stale();
    let state;
    if(action==='request'){
      if(['confirmed','accepted','done'].includes(row.state))stale();
      const when=checkDate(input.date,latest);
      if(!clock(input.time))fail(400,'Use a valid local time.');
      state='requested';
      if(!row.revision){
        await db.run(`INSERT INTO pm_move_requests
          (workspace_id,project_id,property_id,lease_id,portal_id,service,requested_on,requested_time,state,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,NOW(3))`,[...where,service,when,input.time,state]);
      }else{
        await db.run(`UPDATE pm_move_requests SET requested_on=?,requested_time=?,proposed_on=NULL,proposed_time=NULL,
          state=?,revision=revision+1,updated_by=NULL,updated_at=NOW(3)
          WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=? AND portal_id=? AND service=?`,
          [when,input.time,state,...where,service]);
      }
    }else{
      if(action==='withdraw'){
        if(!['requested','accepted'].includes(row.state))stale();
        state='withdrawn';
      }else{
        if(row.state!=='offered')stale();
        if(action==='accept')checkDate(row.offered,latest);
        state=action==='accept'?'accepted':'declined';
      }
      await db.run(`UPDATE pm_move_requests SET state=?,revision=revision+1,updated_by=NULL,updated_at=NOW(3)
        WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=? AND portal_id=? AND service=?`,
        [state,...where,service]);
    }
    await activity(db,scope,'pm.moves.response',l.id,service+' '+state);
    return {service};
  });
}

export async function staffRequests(s,property){
  const today=now();
  return q(`SELECT r.id,r.lease_id,r.service,r.state,r.requested_on,r.requested_time,r.proposed_on,r.proposed_time,r.revision,u.label
    FROM pm_move_requests r JOIN pm_portal_links k ON k.workspace_id=r.workspace_id AND k.project_id=r.project_id
      AND k.id=r.portal_id AND k.lease_id=r.lease_id AND k.kind='tenant' AND k.revoked_at IS NULL
    JOIN pm_leases l ON l.workspace_id=r.workspace_id AND l.project_id=r.project_id AND l.id=r.lease_id AND l.property_id=r.property_id
    JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.property_id=? AND l.status='active' AND l.renewal_of_id=0 AND l.start_on<=?
      AND (l.end_on IS NULL OR l.end_on>=?) AND (l.move_out_on IS NULL OR l.move_out_on>=?)
    ORDER BY r.updated_at DESC,r.id DESC`,[...ids(s),property.id,today,today,today]);
}

// The lease is already locked by the staff appointment transaction. Only the
// proposed date and time are shared. Provider and reference remain private.
export async function syncResponse(db,s,l,input){
  const where=[...ids(s),l.property_id,l.id,input.service];
  const r=await db.get(`SELECT r.id,r.revision,r.state,r.proposed_on,r.proposed_time FROM pm_move_requests r
    JOIN pm_portal_links k ON k.workspace_id=r.workspace_id AND k.project_id=r.project_id AND k.id=r.portal_id
      AND k.lease_id=r.lease_id AND k.kind='tenant' AND k.revoked_at IS NULL
    WHERE r.workspace_id=? AND r.project_id=? AND r.property_id=? AND r.lease_id=? AND r.service=? FOR UPDATE`,where);
  if(!r||!eligible(l)){
    if(input.requestId||input.action==='unavailable')stale();
    return;
  }
  if(!validId(input.requestId)||!validId(input.responseRevision)||Number(input.requestId)!==Number(r.id)||
      Number(input.responseRevision)!==Number(r.revision))stale();
  let state;
  if(input.action==='unavailable'){
    if(r.state!=='requested')stale();
    state='unavailable';
  }else if(!active.includes(r.state)){
    return;
  }else if(input.state==='planned'){
    checkDate(input.date,lastDay(l));
    state='offered';
  }else if(input.state==='canceled'){
    state='canceled';
  }else{
    if(fmtDate(r.proposed_on)!==input.date||r.proposed_time!==input.time)
      fail(409,'Offer the new time to the household before confirming it.');
    if(input.state==='confirmed'){
      if(!['accepted','confirmed'].includes(r.state))fail(409,'The household must accept the proposed time first.');
      if(r.state!=='confirmed')checkDate(input.date,lastDay(l));
      state='confirmed';
    }else{
      if(r.state!=='confirmed')fail(409,'Confirm the accepted time before completing the service.');
      state='done';
    }
  }
  const proposal=state==='offered';
  await db.run(`UPDATE pm_move_requests SET state=?,proposed_on=?,proposed_time=?,updated_by=?,updated_at=NOW(3),revision=revision+1
    WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=? AND service=? AND id=?`,
    [state,proposal?input.date:fmtDate(r.proposed_on),proposal?input.time:r.proposed_time,s.userId,...where,r.id]);
  await activity(db,s,'pm.moves.reply',l.id,input.service+' '+state);
}
export async function declineRequest(s,property,input){
  if(!validId(input.lease)||!validService(input.service))gone();
  return txRetry(async db=>{
    const l=await lockLease(db,s,input.lease);
    if(Number(l.property_id)!==Number(property.id))gone();
    await syncResponse(db,s,l,input);
    return '&lease='+l.id+'&saved=1';
  });
}
