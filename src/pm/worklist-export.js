import {q} from '../db.js';
import {fail} from '../crm/store.js';
import {toCsv} from '../util/csv.js';
import {businessDay} from '../field/store.js';
import {propertyWorklist,updatePropertyWorklist} from '../api/pm-worklist.js';
import {validId} from './operations-access.js';

const catalog={
  approvals:['Owner approval follow-ups','Request updated'],
  documents:['Lease folder reviews','Next review or task'],
  community:['Association preparation','Case date'],
  applications:['Rental applications','Follow-up date'],
  leases:['Leases','Move-out or end date'],
  'move-in':['Move-in services','Lease start'],
  repairs:['Repair requests','Received'],
  inspections:['Inspections','Visit date'],
  turnovers:['Turnovers','Target ready date'],
  equipment:['Equipment','Next service'],
  visits:['Field visits','Visit date'],
  listings:['Rental listings','Approval expires'],
  events:['Business events','Event date'],
};
const columns=['queue','id','property_id','unit_id','status','date','revision','detail','record_id',
  'task','task_state','task_revision','responsible','due','followup_task_id','followup_completed'];
function csvRows(queue,items){
  return items.flatMap(r=>{
    const row={queue,id:r.id,property_id:r.property,unit_id:r.unit,status:r.status,date:r.date,revision:r.revision,
      detail:r.detail,record_id:r.record,
      ...(r.task?{followup_task_id:r.task,task_revision:r.task_revision,due:r.due,followup_completed:r.completed?'yes':'no'}:{})};
    return r.checklist?r.checklist.map(t=>({...row,task:t.key,task_state:t.state,task_revision:t.revision,
      responsible:t.responsible,due:t.due})):row;
  });
}
async function download(s,filters){
  const queue=filters.queue,rows=[];
  let count=0,after;
  do{
    const page=await propertyWorklist(s,{...filters,after});
    count+=page.items.length;
    if(count>5000)fail(409,'More than 5,000 records match. Filter by property or use API pagination for larger exports.');
    rows.push(...csvRows(queue,page.items));
    after=page.after;
  }while(after);
  return {csv:toCsv(columns.map(key=>({key})),rows),filename:'property-'+queue+'.csv'};
}

function available({rights,seat,grants}){
  const fullJobs=rights.jobs&&!grants.has('jobs.assigned_only')&&grants.has('leases.view')&&
    (!seat||(seat.access?.jobs==='full'&&seat.role?.jobScope==='all'));
  if(!fullJobs)return null;
  const types={...catalog};
  const money=rights.statements&&(!seat||seat.access?.money==='full');
  if(!money)delete types.approvals;
  if(!money||!rights.saveStatement||!rights.edit)delete types.community;
  if(!rights.documents||!grants.has('documents.edit')||!rights.editLeases||!rights.edit)delete types.documents;
  return types;
}

export function reviewLinks(ctx){
  if(!ctx.tools.has('integrations')||!ctx.rights.edit)return [];
  const types=available(ctx);
  return ['approvals','documents','community'].filter(k=>types?.[k]).map(k=>[k,types[k][0]]);
}

const planning={'approval-followup':'approvals','document-review':'documents',
  'association-reminder':'community','association-prepared':'community'};
export async function saveReview(ctx){
  const {scope,input,base}=ctx;
  const {plan,id,revision,property,confirm,after,building}=input;
  const keys=['_csrf','action','project','plan','id','revision','property','confirm','after','building'];
  if(plan==='document-review')keys.push('snapshot');
  if(plan!=='association-prepared')keys.push('due');
  if(typeof plan!=='string'||!Object.hasOwn(planning,plan)||confirm!=='yes'||![property,id,revision].every(validId)||
    (building!==undefined&&building!==''&&building!==property)||(after!==undefined&&after!==''&&!validId(after))||
    Object.keys(input).some(k=>!keys.includes(k)))
    fail(400,'Review the record and confirm just one action.');
  const queue=planning[plan];
  if(!ctx.rights.edit||!available(ctx)?.[queue])fail(403,'You need access to the original record.');
  await updatePropertyWorklist(scope,{action:plan,property:Number(property),id:Number(id),revision:Number(revision),confirm:true,
    ...(plan==='document-review'?{snapshot:input.snapshot}:{}),...(plan==='association-prepared'?{}:{due:input.due})});
  return {redirect:base+'&queue='+queue+(building?'&building='+building:'')+(after?'&after='+after:'')+'#review-'+id};
}

export async function worklistExport(ctx){
  const {scope,base,input}=ctx;
  const types=available(ctx);
  const {queue,building,after}=input;
  const downloadRequested=input.download==='queue';
  if(!types){
    if(queue!==undefined||downloadRequested)fail(403,'Full job and lease access is required for property exports.');
    return null;
  }
  if(queue===undefined&&!downloadRequested&&building===undefined&&after===undefined)return {types};
  if(typeof queue==='string'&&Object.hasOwn(catalog,queue)&&!Object.hasOwn(types,queue))
    fail(403,'You need access to the original records.');
  if(typeof queue!=='string'||!Object.hasOwn(types,queue)||(building!==undefined&&building!==''&&!validId(building))||
    (after!==undefined&&!validId(after))||(building&&queue==='events')||(after&&downloadRequested))
    fail(400,'Choose one queue and optional property. Business events cover all properties.');
  const filters=building?{queue,property:Number(building)}:{queue};
  if(downloadRequested)return download(scope,filters);
  const result=await propertyWorklist(scope,{...filters,after});
  const link=base+'&queue='+queue+(building?'&building='+building:'');
  return {types,queue,building:Number(building)||null,items:result.items,after,today:businessDay().date,edit:ctx.rights.edit,
    next:result.after?link+'&after='+result.after+'#work-export':null,first:after?link+'#work-export':null,
    download:link+'&download=queue'};
}
export const exportBuildings=s=>q(`SELECT id,name FROM pm_properties WHERE workspace_id=? AND project_id=?
  AND archived_at IS NULL ORDER BY name,id`,[s.workspaceId,s.projectId]);
