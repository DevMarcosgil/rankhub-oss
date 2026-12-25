import {fail} from '../crm/store.js';
import {W,record} from './applications.js';
import {validId} from './operations-access.js';
import {callDigest} from './call-digest.js';
import {sessionEvidence} from './callback-session.js';

export const destination=(s,guest)=>guest.phone?callDigest(s,'number',guest.phone):null;
const current='workspace_id=? AND project_id=? AND property_id=? AND application_id=?';
const open="direction='bridge' AND reviewed_at IS NULL";
const params=(s,guest)=>[...W(s),guest.card.property_id,guest.card.id];
const changed=()=>fail(409,'The request or CRM status changed. Check the latest call result before continuing.');

// A preference contains only a keyed number and the time of its last withdrawal.
// Restoring one card does not restore consent on another card with that number.
export async function preference(db,s,guest,lock=false){
  const key=destination(s,guest);
  if(!key)return null;
  const ids=[...W(s),key];
  if(lock)await db.run(`INSERT INTO pm_call_preferences (workspace_id,project_id,party_key) VALUES (?,?,?)
    ON DUPLICATE KEY UPDATE party_key=VALUES(party_key)`,ids);
  const row=await db.get(`SELECT withdrawn_at FROM pm_call_preferences
    WHERE workspace_id=? AND project_id=? AND party_key=?`+(lock?' FOR UPDATE':''),ids);
  return row?.withdrawn_at||null;
}
export async function suppress(db,s,guest){
  const key=destination(s,guest);
  if(key)await db.run(`INSERT INTO pm_call_preferences (workspace_id,project_id,party_key,withdrawn_at)
    VALUES (?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE withdrawn_at=UTC_TIMESTAMP(3)`,[...W(s),key]);
  await db.run(`UPDATE pm_leasing_calls SET transcript_sealed=NULL WHERE workspace_id=? AND project_id=?
    AND (application_id=? OR party_key=?)`,[...W(s),guest.card.id,key]);
}

// A prior task on a sibling card cannot authorize a second attempt, even
// after someone dismisses the first request. Obtain a fresh permission first.
export async function held(db,s,guest,latestId=null,lock=false){
  const row=await db.get(`SELECT id FROM pm_leasing_calls WHERE workspace_id=? AND project_id=?
    AND (application_id=? OR party_key=?) AND direction='bridge' AND (reviewed_at IS NULL OR id>?)
    LIMIT 1`+(lock?' FOR UPDATE':''),[...W(s),guest.card.id,destination(s,guest),latestId]);
  return !!row;
}

export const decisions={
  'not-placed':'No call was placed',
  'no-answer':'No live conversation',
  spoke:'Staff confirmed a conversation',
  stop:'Closed without another attempt',
};

async function checkAttempt(db,s,guest,contact,attempt,lock){
  const evidence=await sessionEvidence(db,s,{
    sessionId:attempt.bridge_session_id,contactId:contact.id,phone:guest.phone,lineId:attempt.bridge_line_id,
    staffId:attempt.created_by,createdAt:attempt.created_at,
  },lock);
  const state=evidence?.state||'unmatched';
  const choices=attempt.outcome==='blocked'?['not-placed','stop']:
    evidence?.ended?(state==='completed'?['no-answer','spoke','stop']:['no-answer','stop']):
    evidence?['stop']:['not-placed','no-answer','spoke','stop'];
  return {id:attempt.id,created:attempt.created_at,outcome:attempt.outcome,state,
    session:evidence?.id,label:evidence?.label,choices,active:!!(evidence&&!evidence.ended)};
}

const attempts=`SELECT id,created_at,created_by,bridge_session_id,bridge_line_id,outcome
  FROM pm_leasing_calls WHERE `+current+' AND '+open;

export async function pendingRequests(db,s,guest,contact){
  const rows=await db.all(attempts+' ORDER BY id LIMIT 10',params(s,guest));
  const reports=[];
  for(const item of rows)reports.push(await checkAttempt(db,s,guest,contact,item,false));
  return reports;
}

export async function resolveRequest(db,s,guest,contact,input){
  if(input.confirm!=='1'||!validId(input.attempt)||typeof input.resolution!=='string'||!Object.hasOwn(decisions,input.resolution))
    fail(400,'Verify the CRM activity and choose a result before closing this request.');
  const args=[...params(s,guest),input.attempt];
  const attempt=await db.get(attempts+' AND id=? FOR UPDATE',args);
  if(!attempt)fail(404,'Open callback request not found.');
  const report=await checkAttempt(db,s,guest,contact,attempt,true);
  if(input.expected!==report.outcome||input.state!==report.state||!report.choices.includes(input.resolution))changed();
  const result=await db.run(`UPDATE pm_leasing_calls SET reviewed_at=UTC_TIMESTAMP(3),reviewed_by=?,bridge_result=?
    WHERE workspace_id=? AND project_id=? AND property_id=? AND application_id=? AND `+open+' AND id=?',[s.userId,input.resolution,...args]);
  if(result.affectedRows!==1)changed();
  await db.run(`UPDATE pm_applications SET revision=revision+1
    WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?`,params(s,guest));
  await record(db,s,guest.card.id,'Callback request #'+attempt.id+' · '+decisions[input.resolution]);
  return guest.card.id;
}
