// Staff preparation only. The signed-in association desk retains the hearing,
// voting, financial and closing controls. Nothing from a case is copied into
// the shared calendar except the numeric reference.
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay,writeLog} from '../field/store.js';
import {permissionsFor} from '../field/team.js';
import {areaDecision} from '../crm/pay-perm-w61.js';
import {associations} from './association.js';
import {validId} from './operations-access.js';
import {orgDate,W} from './organizer.js';

const reminder='Review reminder scheduled',prepared='Review materials prepared';
const live="p.kind='association' AND p.archived_at IS NULL AND p.status<>'inactive'";
const eligible="c.kind IN ('architecture','motion') AND c.status='review' AND c.amount_cents IS NULL";
const missing=()=>fail(404,'Association review not found.');
const stale=()=>fail(409,'Refresh the association review before changing its preparation.');

// The gateway checks the key scope, entitlement, direct session and ROS seat.
// Owner keys deliberately do not acquire the admin permission. Recheck both
// owner records and the underlying property permissions for this service.
async function owner(db,s,lock){
  const row=await db.get(`SELECT u.id FROM users u JOIN workspace_members m
    ON m.user_id=u.id AND m.workspace_id=u.workspace_id
    JOIN workspaces w ON w.id=m.workspace_id AND w.delete_requested_at IS NULL
    WHERE u.workspace_id=? AND u.id=? AND u.deactivated_at IS NULL AND u.role='owner' AND m.role='owner'`+
    (lock?' LOCK IN SHARE MODE':''),[s.workspaceId,s.userId]);
  const grants=await permissionsFor(s,db);
  if(!row||!['properties.view','properties.edit','leases.view','money.view','money.edit'].every(k=>grants.has(k))||
     ['properties.assigned_only','crm.assigned_only','jobs.assigned_only'].some(k=>grants.has(k))||
     areaDecision(grants,'transactions')===false)fail(403,'Full owner access to associations is required.');
}

export async function communityQueue(s,{property,after}={}){
  if((property!==undefined&&!validId(property))||(after!==undefined&&!validId(after)))
    fail(400,'Choose a valid property and cursor.');
  const rows=await txRetry(async db=>{
    await owner(db,s,false);
    // Each human action appends an event too. The latest event is the revision,
    // while preparation is a separate milestone independent of the vote. Limit
    // the case page before joining the timeline to avoid scanning every vote.
    const page=await db.all(`SELECT c.id,c.property_id property,c.kind detail,DATE_FORMAT(c.due_on,'%Y-%m-%d') date,
      MAX(e.id) revision, CASE WHEN MAX(e.event_name=?) THEN 'prepared'
        WHEN MAX(e.event_name=?) THEN 'scheduled' ELSE 'pending' END status
      FROM (SELECT c.workspace_id,c.project_id,c.property_id,c.id,c.kind,c.due_on
        FROM pm_association_cases c JOIN pm_properties p
          ON p.workspace_id=c.workspace_id AND p.project_id=c.project_id AND p.id=c.property_id
        WHERE c.workspace_id=? AND c.project_id=? AND c.id>? AND ${live} AND ${eligible}`+
        (property?' AND c.property_id=?':'')+` ORDER BY c.id LIMIT 51) c
      JOIN pm_association_events e ON e.workspace_id=c.workspace_id AND e.project_id=c.project_id
        AND e.property_id=c.property_id AND e.case_id=c.id
      GROUP BY c.id,c.property_id,c.kind,c.due_on ORDER BY c.id`,
      [prepared,reminder,...W(s),Number(after||0),...(property?[Number(property)]:[])]);
    const cases=page.filter(row=>row.status!=='pending');
    if(!cases.length)return page;
    const tasks=await db.all(`SELECT k.request_uuid ref,t.property_id,t.id task,t.revision task_revision,
      DATE_FORMAT(t.due_on,'%Y-%m-%d') due,t.completed_at IS NOT NULL completed
      FROM pm_task_requests k JOIN pm_calendar_tasks t
      ON t.workspace_id=k.workspace_id AND t.project_id=k.project_id AND t.id=k.task_id
      WHERE k.workspace_id=? AND k.project_id=? AND k.request_uuid IN (?)`,
      [...W(s),cases.map(row=>'board:'+row.id)]);
    for(const row of cases){
      const task=tasks.find(t=>t.ref==='board:'+row.id&&t.property_id===row.property);
      if(task)Object.assign(row,{task:task.task,task_revision:task.task_revision,due:task.due,completed:!!task.completed});
    }
    return page;
  });
  if(property&&!rows.length&&!(await associations(s)).some(p=>p.id===Number(property)))missing();
  return rows;
}

export async function updateCommunity(s,input){
  const {action,id,property,revision,confirm,due}=input||{};
  const schedule=action==='association-reminder';
  const fields=['action','id','property','revision','confirm',...(schedule?['due']:[])];
  if((!schedule&&action!=='association-prepared')||confirm!==true||![id,property,revision].every(n=>Number.isSafeInteger(n)&&n>0)||
     fields.length!==Object.keys(input).length||fields.some(k=>!Object.hasOwn(input,k)))
    fail(400,'Confirm a preparation action with the current review and revision.');
  if(schedule&&(typeof due!=='string'||orgDate(due)!==due||due<businessDay().date))
    fail(400,'Choose today or a future calendar date.');
  return txRetry(async db=>{
    await owner(db,s,true);
    const keys=[...W(s),property];
    // Same property-first lock order as updateAssociation, including when a
    // reviewer closes or withdraws the case in the other shell.
    const building=await db.get(`SELECT p.id FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=?
      AND p.id=? AND ${live} FOR UPDATE`,keys);
    if(!building)missing();
    const key=[...keys,id];
    const item=await db.get(`SELECT c.id FROM pm_association_cases c WHERE c.workspace_id=? AND c.project_id=?
      AND c.property_id=? AND c.id=? AND ${eligible} FOR UPDATE`,key);
    if(!item)missing();
    const events=await db.all(`SELECT id,event_name FROM pm_association_events
      WHERE workspace_id=? AND project_id=? AND property_id=? AND case_id=? ORDER BY id FOR UPDATE`,key);
    if(events.at(-1)?.id!==revision||events.some(e=>e.event_name===prepared||(schedule&&e.event_name===reminder)))stale();

    // Keep the task and event in one transaction. The marker prevents a replay
    // from creating a second task even after a vote or calendar reschedule.
    let task;
    if(schedule){
      const out=await db.run(`INSERT INTO pm_calendar_tasks (workspace_id,project_id,property_id,title,due_on,created_by)
        VALUES (?,?,?,?,?,?)`,[...keys,'Prepare materials for association review #'+id,due,s.userId]);
      task=out.insertId;
      await db.run('INSERT INTO pm_task_requests (workspace_id,project_id,request_uuid,task_id) VALUES (?,?,?,?)',
        [...W(s),'board:'+id,task]);
      await activity(db,s,'pm.task.created',task,due);
    }
    const note=schedule?'Internal calendar task #'+task+' scheduled for '+due+'.':
      'Materials ready for review. The panel still decides the outcome.';
    const event=await db.run(`INSERT INTO pm_association_events
      (workspace_id,project_id,property_id,case_id,actor_id,event_name,note,created_at)
      VALUES (?,?,?,?,?,?,?,NOW(3))`,[...key,s.userId,schedule?reminder:prepared,note]);
    await writeLog(db,s,null,'property','Association review preparation updated.');
    await activity(db,s,schedule?'pm.association.reminder':'pm.association.prepared',property,'Association review preparation updated.');
    return {saved:true,id,revision:event.insertId,...(schedule?{task}:{})};
  });
}
