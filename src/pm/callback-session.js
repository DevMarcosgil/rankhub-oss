import {validId} from './operations-access.js';

const live={ringing:'CRM reports ringing','in-progress':'CRM reports a call in progress'};
const terminal={
  completed:'CRM reports the call ended. Confirm the outcome with staff.',
  'no-answer':'CRM reports no answer',
  busy:'CRM reports a busy line',
  failed:'CRM reports a failed call',
  canceled:'CRM reports a canceled call',
  voicemail:'CRM reports voicemail',
};

// Use the original requester's ID, even when another manager reviews the
// attempt. Both timestamps are UTC DATETIME(3). Never round an older call up.
export async function sessionEvidence(db,s,{sessionId,contactId,phone,lineId,staffId,createdAt},lock=false){
  if(![s.workspaceId,s.projectId,sessionId,contactId,lineId,staffId].every(validId)||
    typeof phone!=='string'||!/^\+[1-9]\d{7,14}$/.test(phone)||
    !(createdAt instanceof Date)||!Number.isFinite(createdAt.getTime()))return null;
  const row=await db.get(`SELECT id,status,is_voicemail,ended_at IS NOT NULL has_end,
      ended_at BETWEEN started_at AND UTC_TIMESTAMP(3) valid_end
    FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND id=?
      AND contact_id=? AND number_id=? AND requested_by=?
      AND BINARY direction='outbound' AND BINARY peer=BINARY ?
      AND started_at BETWEEN ? AND UTC_TIMESTAMP(3)`+(lock?' FOR UPDATE':''),
  [s.workspaceId,s.projectId,sessionId,contactId,lineId,staffId,phone,createdAt]);
  if(!row)return null;
  // A terminal webhook describes the call leg. It cannot establish whether
  // anyone spoke with the guest or obtained permission for another callback.
  if(row.valid_end&&Object.hasOwn(terminal,row.status)){
    const state=row.is_voicemail?'voicemail':row.status;
    return {id:row.id,state,label:terminal[state],ended:true};
  }
  if(!row.has_end&&!row.is_voicemail&&Object.hasOwn(live,row.status))
    return {id:row.id,state:row.status,label:live[row.status],ended:false};
  return {id:row.id,state:'unknown',label:'Check CRM for the call outcome',ended:false};
}
