// Owner automation gets typed states, dates and IDs only. The browser is the
// place for financial amounts, names, uploaded evidence and sensitive decisions.
import {one,q} from '../db.js';
import {fail,txRetry} from '../crm/store.js';
import {businessDay,fmtDate} from '../field/store.js';
import {requirePerm} from '../field/team.js';
import {woVisibility} from '../field/work-orders.js';
import {PRIORITIES,triageRequest} from '../pm/requests.js';
import {planInspection} from '../pm/inspections.js';
import {equipmentChange} from '../pm/equipment.js';
import {validId} from '../pm/operations-access.js';
import {updateApplication} from '../pm/applications.js';
import {updateTurnover} from '../pm/turnovers.js';
import {lockLease} from '../pm/leases.js';
import {recordMoveIn,moveTasks,moveStates,movePeople} from '../pm/lease-move-in.js';
import {eventTypes} from '../pm/subscriptions.js';

import {approvalQueue,planApprovalFollowup} from '../pm/approval-automation.js';
import {documentQueue,scheduleDocumentReview} from '../pm/document-automation.js';
import {communityQueue,updateCommunity} from '../pm/community-automation.js';

const reviews={approvals:approvalQueue,documents:documentQueue,community:communityQueue};
const ids=s=>[s.workspaceId,s.projectId];
const sources={
  applications:['pm_applications','r.stage','r.follow_up_on','r.revision',"r.stage NOT IN ('closed','drafted')",'r.next_step'],
  leases:['pm_leases','r.status','COALESCE(r.move_out_on,r.end_on)','r.revision',"r.status IN ('draft','active','notice')"],
  'move-in':['pm_leases','r.status','r.start_on','r.revision',"r.status IN ('draft','active') AND r.renewal_of_id=0"],
  repairs:['pm_requests','r.status','r.created_at','r.revision',"r.status IN ('new','triaged','scheduled','waiting_owner')",'r.priority'],
  inspections:['pm_inspections','r.status','r.performed_on','r.revision','1=1','r.kind'],
  equipment:['pm_equipment',"IF(r.work_order_id IS NULL,'planned','work-order')",'r.next_due','r.revision',
    "r.retired_at IS NULL AND p.status<>'inactive'"],
  turnovers:['pm_turnovers','r.status','r.target_ready_on','r.revision',"r.status IN ('notice','vacant','make_ready','ready') AND p.status<>'inactive'"],
  visits:['pm_field_notes','r.visit_kind','r.observed_on','NULL','1=1'],
  listings:['pm_listing_feeds',"CASE WHEN r.revoked_at IS NOT NULL THEN 'withdrawn' WHEN r.expires_at<=UTC_TIMESTAMP() THEN 'expired' ELSE 'approved' END",
    'r.expires_at','NULL','1=1'],
};
// Mirror the screens' job editing and work-order visibility checks. The
// worklist route already requires full property, lease and job access.
async function requirePlanning(s){
  await requirePerm(s,'properties.edit','Planning field work');
  await requirePerm(s,'jobs.edit','Planning field work');
  if(!(await woVisibility(s)).all)fail(403,'Planning needs access to all work orders.');
}
async function building(s,property){
  const result=await one('SELECT id FROM pm_properties WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL',
    [...ids(s),property]);
  if(!result)fail(404,'Property not found.');
}

async function loadTasks(s,rows){
  if(!rows.length)return;
  const saved=await q(`SELECT lease_id,task_key,task_state,responsible,revision,due_on FROM pm_lease_move_in
    WHERE workspace_id=? AND project_id=? AND lease_id IN (?)`,[...ids(s),rows.map(r=>r.id)]);
  for(const row of rows){
    row.checklist=moveTasks.map(([key,,defaultPerson])=>{
      const task=saved.find(t=>t.lease_id===row.id&&t.task_key===key);
      return {key,state:task?.task_state||'open',due:task?fmtDate(task.due_on):row.date,
        responsible:task?.responsible||defaultPerson,revision:task?.revision||0};
    });
  }
}

export async function propertyWorklist(s,input){
  const {queue,property,after}=input;
  if(typeof queue!=='string'||(!Object.hasOwn(sources,queue)&&!Object.hasOwn(reviews,queue)&&queue!=='events')||
    Object.keys(input).some(k=>!['queue','property','after'].includes(k))||
    (property!==undefined&&(!validId(property)||queue==='events'))||(after!==undefined&&!validId(after)))
    fail(400,'Choose a work queue and valid optional cursor. Events span the project.');
  if(queue==='equipment')await requirePlanning(s);
  if(property)await building(s,property);
  let rows;
  if(Object.hasOwn(reviews,queue)){
    rows=await reviews[queue](s,{property:property?Number(property):undefined,after:after?Number(after):undefined});
  }else if(queue==='events'){
    rows=await q(`SELECT id,action status,DATE_FORMAT(created_at,'%Y-%m-%d') date,entity_id record
      FROM crm_activity WHERE workspace_id=? AND project_id=? AND id>? AND action IN (?) AND entity_id>0
      ORDER BY id LIMIT 51`,[...ids(s),Number(after||0),Object.keys(eventTypes)]);
  }else{
    const [table,status,date,revision,where,detail='NULL']=sources[queue];
    // SELECT expressions and table names come solely from the fixed registry.
    const via=queue==='turnovers';
    const pid=via?'u.property_id':'r.property_id';
    const sql=`SELECT r.id,`+pid+` property,r.unit_id unit,`+status+` status,DATE_FORMAT(`+date+
      `,'%Y-%m-%d') date,`+revision+' revision,'+detail+' detail FROM '+table+' r '+
      (via?'JOIN pm_units u ON u.workspace_id=r.workspace_id AND u.project_id=r.project_id AND u.id=r.unit_id ':'')+
      'JOIN pm_properties p ON p.workspace_id=r.workspace_id AND p.project_id=r.project_id AND p.id='+pid+
      ' WHERE r.workspace_id=? AND r.project_id=? AND r.id>? AND p.archived_at IS NULL AND '+where+
      (property?' AND p.id=?':'')+' ORDER BY r.id LIMIT 51';
    rows=await q(sql,[...ids(s),Number(after||0),...(property?[property]:[])]);
    if(queue==='move-in')await loadTasks(s,rows);
  }
  return {queue,items:rows.slice(0,50),after:rows.length>50?rows[49].id:null};
}

const day=d=>typeof d==='string'&&/^\d{4}-\d\d-\d\d$/.test(d);
const number=n=>Number.isSafeInteger(n)&&n>0;
const required={
  'approval-followup':['due'],'document-review':['due','snapshot'],'association-reminder':['due'],'association-prepared':[],
  'repair-priority':['priority'],'inspection-date':['due'],'inspection-followup':['due'],'equipment-due':['due'],
  follow:['step','due'],toured:['date'],'turnover-target':['due'],'move-in':['task','state','task_revision','responsible'],
};
const reject=()=>fail(400,'Provide a complete confirmed worklist action with the current revision.');
export async function updatePropertyWorklist(s,input){
  const {action,id,revision,property,confirm}=input;
  if(![id,revision,property].every(number)||confirm!==true||typeof action!=='string'||!Object.hasOwn(required,action))reject();
  const fields=['action','id','revision','property','confirm',...required[action]];
  if(fields.length!==Object.keys(input).length||fields.some(k=>!Object.hasOwn(input,k)))reject();
  if(action==='approval-followup')return planApprovalFollowup(s,input);
  if(action==='document-review')return scheduleDocumentReview(s,input);
  if(action==='association-reminder'||action==='association-prepared')return updateCommunity(s,input);
  if(action==='repair-priority'){
    if(!PRIORITIES.includes(input.priority))reject();
    await requirePlanning(s);
    const result=await triageRequest(s,{request_id:id,revision,priority:input.priority},{expectedProperty:property});
    return {saved:true,id,revision:result.revision};
  }
  if(action==='inspection-date'||action==='inspection-followup'||action==='equipment-due'){
    if(!day(input.due)||input.due<businessDay().date)fail(400,'Choose today or a future date.');
    await requirePlanning(s);
    if(action==='equipment-due'){
      await equipmentChange(s,new Set(),{property,asset:id,revision,action:'reschedule',due:input.due},false);
      return {saved:true,id,revision:revision+1};
    }
    const result=await planInspection(s,{id,revision,property,due:input.due,followup:action==='inspection-followup'});
    return {saved:true,id:result.id,revision:result.revision};
  }
  if(action==='turnover-target'){
    if(!day(input.due))reject();
    const result=await updateTurnover(s,{turnover_id:id,revision,target_ready_on:input.due},{expectedProperty:property});
    return {saved:true,id,revision:result.revision};
  }
  await building(s,property);
  if(action==='move-in'){
    const {task,state,task_revision,responsible}=input;
    if(!Number.isSafeInteger(task_revision)||task_revision<0||!moveTasks.some(row=>row[0]===task)||
      typeof state!=='string'||!Object.hasOwn(moveStates,state)||typeof responsible!=='string'||!Object.hasOwn(movePeople,responsible))reject();
    return txRetry(async db=>{
      const lease=await lockLease(db,s,id);
      if(lease.property_id!==property||!await db.get('SELECT id FROM pm_properties WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL FOR UPDATE',
        [...ids(s),property]))fail(404,'Lease not found.');
      if(lease.revision!==revision)fail(409,'Reload the lease before updating a task.');
      const result=await recordMoveIn(db,s,lease,{task,state,task_revision,responsible});
      return {saved:true,id,revision,task_revision:result.revision};
    });
  }
  if(action==='follow'&&(!day(input.due)||!['contact','tour','documents','review','terms'].includes(input.step)))reject();
  if(action==='toured'&&(!day(input.date)||input.date>businessDay().date))reject();
  const record=await one('SELECT id FROM pm_applications WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?',
    [...ids(s),property,id]);
  if(!record)fail(404,'Guest card not found.');
  await updateApplication({scope:s,rights:{},input:{action,card:id,revision,step:input.step,due:input.due,tour_on:input.date}});
  return {saved:true,id,revision:revision+1};
}
