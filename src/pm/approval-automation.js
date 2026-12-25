// The API gateway checks scopes, PM entitlement and job visibility. A
// follow-up is a staff calendar task only. It never writes an approval,
// changes the work order, contacts a recipient or reads the decision note.
import {one,q} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay} from '../field/store.js';
import {requirePerm} from '../field/team.js';
import {W,orgDate} from './organizer.js';
import {visibleBuilding} from './operations-access.js';

const positive=n=>Number.isSafeInteger(n)&&n>0;
const conflict=()=>fail(409,'The request or follow-up changed. Refresh the worklist first.');
async function owner(s,db=null){
  const sql=`SELECT p.id FROM projects p
    JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
    JOIN users u ON u.workspace_id=p.workspace_id AND u.id=? AND u.role='owner' AND u.deactivated_at IS NULL
    JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=u.id AND m.role='owner'
    WHERE p.workspace_id=? AND p.id=?`;
  const args=[s.userId,...W(s)];
  if(!positive(s.userId)||!await (db?db.get(sql+' FOR UPDATE',args):one(sql,args)))
    fail(403,'Direct owner access required.');
}

// The stable key uses a reserved prefix outside the browser/API task UUID
// namespace. A new request for the same work order gets a different key.
const pending=` FROM pm_owner_approvals a
  JOIN pm_properties p ON p.workspace_id=a.workspace_id AND p.project_id=a.project_id
    AND p.id=a.property_id AND p.archived_at IS NULL AND p.status<>'inactive'
  JOIN field_work_orders w ON w.workspace_id=a.workspace_id AND w.project_id=a.project_id AND w.id=a.work_order_id
    AND w.status='draft' AND w.approval='pending' AND w.nte_cents=a.amount_cents
  JOIN pm_requests r ON r.workspace_id=a.workspace_id AND r.project_id=a.project_id AND r.work_order_id=w.id
    AND r.property_id=a.property_id AND r.unit_id=w.unit_id AND r.status='waiting_owner'
  JOIN pm_ownerships o ON o.workspace_id=a.workspace_id AND o.project_id=a.project_id AND o.property_id=a.property_id
    AND o.contact_id=a.owner_contact_id AND o.to_on IS NULL AND o.from_on<=?
  JOIN crm_contacts c ON c.workspace_id=a.workspace_id AND c.project_id=a.project_id
    AND c.id=a.owner_contact_id AND c.deleted_at IS NULL
  LEFT JOIN pm_task_requests k ON k.workspace_id=a.workspace_id AND k.project_id=a.project_id
    AND k.request_uuid=CONCAT('pa:',a.id,':',a.revision)
  LEFT JOIN pm_calendar_tasks t ON t.workspace_id=a.workspace_id AND t.project_id=a.project_id
    AND t.property_id=a.property_id AND t.id=k.task_id
  WHERE a.workspace_id=? AND a.project_id=? AND a.status='pending'`;
const columns=`SELECT a.id,a.property_id property,a.status,DATE_FORMAT(a.updated_at,'%Y-%m-%d') date,a.revision,
  t.id task,DATE_FORMAT(t.due_on,'%Y-%m-%d') due,t.revision task_revision,(t.completed_at IS NOT NULL) completed`;

export async function approvalQueue(s,{property,after}={}){
  if((property!==undefined&&!positive(property))||(after!==undefined&&!positive(after)))
    fail(400,'Choose a valid property and cursor.');
  await owner(s);
  if(property)await visibleBuilding(s,property);
  const rows=await q(columns+pending+' AND a.id>?'+(property?' AND a.property_id=?':'')+' ORDER BY a.id LIMIT 51',
    [businessDay().date,...W(s),after||0,...(property?[property]:[])]);
  return rows.map(row=>({...row,completed:!!row.completed}));
}

export async function planApprovalFollowup(s,input){
  const keys=['action','property','id','revision','due','confirm'];
  if(!input||input.action!=='approval-followup'||input.confirm!==true||
    Object.keys(input).length!==keys.length||keys.some(k=>!Object.hasOwn(input,k))||
    ![input.id,input.property,input.revision].every(positive)||
    typeof input.due!=='string'||!/^\d{4}-\d\d-\d\d$/.test(input.due))
    fail(400,'Provide a pending approval, property, current revision, due date and explicit confirmation.');
  const {id,property,revision}=input;
  const due=orgDate(input.due,'Due date');
  const today=businessDay().date;
  if(due<today)fail(400,'Choose today or a future date.');
  await requirePerm(s,'properties.edit','Planning a follow-up');
  return txRetry(async db=>{
    await owner(s,db);
    const ids=W(s);
    // Follow the decision service lock order. Re-read the live ownership,
    // request, work order and task under lock before writing anything.
    const ref=await db.get('SELECT work_order_id FROM pm_owner_approvals WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?',
      [...ids,property,id]);
    if(!ref)fail(404,'Approval not found.');
    const work=await db.get('SELECT id FROM field_work_orders WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE',
      [...ids,ref.work_order_id]);
    if(!work)conflict();
    const row=await db.get(columns+',k.task_id linked,t.created_by'+pending+
      ' AND a.id=? AND a.property_id=? AND a.work_order_id=? FOR UPDATE',[today,...ids,id,property,work.id]);
    if(!row||row.revision!==revision)conflict();
    let task=row.task;
    if(row.linked){
      if(!task||row.task_revision!==1||row.completed||row.created_by!==s.userId||row.due!==due)conflict();
    }else{
      // The public organizer creation helper owns a separate transaction.
      // Keep its task, request key and audit writes inside these same locks.
      const title='Check pending owner approval #'+id+' (revision '+revision+')';
      const out=await db.run(`INSERT INTO pm_calendar_tasks (workspace_id,project_id,property_id,title,due_on,created_by)
        VALUES (?,?,?,?,?,?)`,[...ids,property,title,due,s.userId]);
      task=out.insertId;
      await db.run('INSERT INTO pm_task_requests (workspace_id,project_id,request_uuid,task_id) VALUES (?,?,?,?)',
        [...ids,'pa:'+id+':'+revision,task]);
      await activity(db,s,'pm.task.created',task,due);
      await activity(db,s,'pm.approval.followup',id,due);
    }
    return {saved:true,id,revision,task,task_revision:1};
  });
}
