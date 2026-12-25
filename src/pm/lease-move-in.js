// Staff-only handoff. Store the status, party and deadline, never account or policy numbers.
import { q } from '../db.js';
import { activity, fail } from '../crm/store.js';
import { writeLog, dateOf, fmtDate } from '../field/store.js';

export const moveTasks = [
  ['utilities','Power, gas and water','resident','Confirm which services transfer and when they start.'],
  ['internet','Internet','resident','Confirm an installation date or mark this unnecessary.'],
  ['insurance','Renters insurance','resident','Check the lease terms and verify coverage if required.'],
  ['inspection','Condition report','manager','Review the move-in inspection and any repair notes.'],
  ['keys','Keys and access','manager','Record the handoff after confirming access works.'],
];
export const movePeople = {manager:'Manager',resident:'Resident',vendor:'Vendor'};
export const moveStates = {open:'Open',done:'Done',skip:'Not needed'};

const taskRows = (scope, ids) => q(`SELECT lease_id,task_key,task_state,responsible,due_on,revision FROM pm_lease_move_in
  WHERE workspace_id=? AND project_id=? AND lease_id IN (?)`, [scope.workspaceId,scope.projectId,ids]);

export async function readMoveIn(scope,lease,today) {
  if (Number(lease.renewal_of_id)) return null;
  return checklist(lease,await taskRows(scope,[lease.id]),today);
}

// One scoped query for the visible page. Unsaved tasks follow the lease start date, just as on the detail page.
export async function moveInWorklist(scope,leases,today) {
  if (!leases.length) return [];
  const byLease=new Map(leases.map(l=>[l.id,[]]));
  for (const row of await taskRows(scope,[...byLease.keys()])) byLease.get(Number(row.lease_id)).push(row);
  return leases.map(lease=>{
    const {rows,remaining,overdue}=checklist(lease,byLease.get(lease.id),today);
    const next=rows.filter(t=>t.state==='open' && t.due).map(t=>t.due).sort()[0] || null;
    return {...lease,move_in:{remaining,overdue,next_due:next}};
  }).filter(l=>l.move_in.remaining)
    .sort((a,b)=>(a.move_in.next_due || 'z').localeCompare(b.move_in.next_due || 'z'));
}

function checklist(lease,saved,today) {
  const editable=['draft','active'].includes(lease.status);
  if (!editable && !saved.length) return null;
  const rows=moveTasks.map(([key,label,person,hint])=>{
    const row=saved.find(r=>r.task_key===key);
    const state=row?.task_state || 'open';
    const due=row ? fmtDate(row.due_on) : fmtDate(lease.start_on);
    return {key,label,hint,state,due,responsible:row?.responsible || person,revision:Number(row?.revision || 0),
      overdue:!!(editable && state==='open' && due && due<today)};
  });
  const count=state=>rows.filter(r=>r.state===state).length;
  return {rows,editable,total:rows.length,done:count('done'),skipped:count('skip'),remaining:count('open'),
    overdue:rows.filter(r=>r.overdue).length};
}

// The caller holds the lease lock, including on the first insert.
export async function recordMoveIn(db,scope,lease,input) {
  if (!scope.userId) fail(403,'Sign in to update a move-in task.');
  if (Number(lease.renewal_of_id) || !['draft','active'].includes(lease.status))
    fail(409,'Move-in tasks are editable only on a draft or active first lease.');
  const {task,state,task_revision:revision} = input;
  const definition=moveTasks.find(row=>row[0]===task);
  if (!definition || typeof state!=='string' || !Object.hasOwn(moveStates,state))
    fail(400,'Choose a move-in task and its status.');
  if (!['string','number'].includes(typeof revision) || !/^(0|[1-9]\d{0,9})$/.test(String(revision)))
    fail(400,'Reload the task to get its current version.');
  const ids=[scope.workspaceId,scope.projectId,lease.id,task];
  const prior=await db.get(`SELECT responsible,due_on,revision FROM pm_lease_move_in
    WHERE workspace_id=? AND project_id=? AND lease_id=? AND task_key=? FOR UPDATE`,ids);
  if (Number(revision)!==Number(prior?.revision || 0)) fail(409,'This task changed. Check the latest details and try again.');
  const person=input.responsible===undefined ? (prior?.responsible || definition[2]) : input.responsible;
  if (typeof person!=='string' || !Object.hasOwn(movePeople,person)) fail(400,'Choose who is responsible.');
  if (input.due!==undefined && (typeof input.due!=='string' || (input.due && !/^[1-9]\d{3}-\d\d-\d\d$/.test(input.due))))
    fail(400,'Use a valid deadline or leave it blank.');
  const due=input.due===undefined ? fmtDate(prior ? prior.due_on : lease.start_on) : dateOf(input.due,'Deadline');
  const fields=[state,person,due,scope.userId];
  if (prior) {
    await db.run(`UPDATE pm_lease_move_in SET task_state=?,responsible=?,due_on=?,updated_by=?,revision=revision+1,updated_at=UTC_TIMESTAMP(3)
      WHERE workspace_id=? AND project_id=? AND lease_id=? AND task_key=?`,[...fields,...ids]);
  } else {
    await db.run(`INSERT INTO pm_lease_move_in
      (workspace_id,project_id,lease_id,task_key,task_state,responsible,due_on,updated_by,revision,updated_at)
      VALUES (?,?,?,?,?,?,?,?,1,UTC_TIMESTAMP(3))`,[...ids,...fields]);
  }
  const detail=definition[1]+' · '+moveStates[state]+' · '+movePeople[person]+(due?' · '+due:'');
  await writeLog(db,scope,null,'lease','Lease #'+lease.id+' move-in · '+detail);
  await activity(db,scope,'pm.lease.move_in',lease.id,detail);
  return {lease_id:Number(lease.id),task,state,responsible:person,due,revision:Number(revision)+1};
}
