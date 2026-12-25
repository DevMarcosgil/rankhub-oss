import {q,one} from '../db.js';
import {fail} from '../crm/store.js';
import {readOperations} from '../pm/operations.js';
import {createConfirmedTask,organizerAction} from '../pm/organizer.js';
import {validId} from '../pm/operations-access.js';

// Direct owners only. The API deliberately excludes applicant payloads, evidence,
// share URLs, tenant financial details and unreviewed provider output.
export async function propertyOperations(scope,input){
  if(Object.keys(input).some(k=>k!=='after')||(input.after!==undefined&&!validId(input.after)))
    fail(400,'Use the task cursor from the previous response.');
  const ids=[scope.workspaceId,scope.projectId];
  const [stats,queue,summary]=await Promise.all([
    readOperations(scope,{leases:true}),
    q(`SELECT t.id,t.property_id property,t.title,DATE_FORMAT(t.due_on,'%Y-%m-%d') due,
      t.revision,IF(t.claimed_by IS NULL,0,1) claimed FROM pm_calendar_tasks t
      JOIN pm_properties p ON p.workspace_id=t.workspace_id AND p.project_id=t.project_id AND p.id=t.property_id
      WHERE t.workspace_id=? AND t.project_id=? AND t.completed_at IS NULL AND t.id>?
        AND p.archived_at IS NULL ORDER BY t.id LIMIT 51`,[...ids,Number(input.after||0)]),
    one(`SELECT COUNT(*) inquiries,COUNT(IF(a.stage='submitted',1,NULL)) submitted
      FROM pm_applications a JOIN pm_properties p ON p.workspace_id=a.workspace_id AND p.project_id=a.project_id AND p.id=a.property_id
      WHERE a.workspace_id=? AND a.project_id=? AND a.stage NOT IN ('closed','drafted') AND p.archived_at IS NULL`,ids),
  ]);
  const {date,missingOwner,...metrics}=stats;
  return {date,metrics:{...metrics,...summary},tasks:queue.slice(0,50).map(t=>({...t,claimed:!!t.claimed})),
    after:queue.length>50?queue[49].id:null};
}
export async function updatePropertyTask(scope,input){
  if(input.action==='create'){
    const required=['action','property','confirm','request_id','title','due'];
    if(Object.keys(input).length!==required.length||required.some(k=>!Object.hasOwn(input,k))||input.confirm!==true||
      !Number.isSafeInteger(input.property)||input.property<=0||typeof input.title!=='string'||!input.title.trim()||input.title.length>150||
      typeof input.due!=='string'||!/^\d{4}-\d\d-\d\d$/.test(input.due)||typeof input.request_id!=='string'||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.request_id))
      fail(400,'Provide a property, task title, due date, lowercase request UUID and confirmation.');
    return createConfirmedTask(scope,input);
  }
  const keys=['action','property','task','revision','confirm'];
  if(input.action==='change-date') keys.push('due');
  if(Object.keys(input).length!==keys.length||keys.some(k=>!Object.hasOwn(input,k))||input.confirm!==true||
    !['claim','release','complete','reopen','change-date'].includes(input.action)||
    ![input.property,input.task,input.revision].every(v=>Number.isSafeInteger(v)&&v>0)||
    (input.action==='change-date'&&(typeof input.due!=='string'||!/^\d{4}-\d\d-\d\d$/.test(input.due))))
    fail(400,'Specify a property, task, current revision and confirmed task action.');
  await organizerAction(scope,input,{edit:true},false);
  return {saved:true,task:input.task,revision:input.revision+1};
}
