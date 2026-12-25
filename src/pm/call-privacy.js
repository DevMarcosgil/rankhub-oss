import {callDigest} from './call-digest.js';

// Keep the project-wide one-use rule after removing the link to the CRM call.
// The opaque marker fits the existing 64-character session key.
function erasedKey(s,session){
  return 'erased-v1-'+Buffer.from(callDigest(s,'session',String(session)),'hex').toString('base64url');
}

export async function clearCallHistory(db,s,card){
  const args=[s.workspaceId,s.projectId,card.id,card.property_id];
  const scope='workspace_id=? AND project_id=? AND application_id=? AND property_id=?';
  const linked=await db.all(`SELECT id,session_key FROM pm_leasing_calls WHERE ${scope}
    AND session_key LIKE 'crm-%' ORDER BY id FOR UPDATE`,args);
  await db.run(`UPDATE pm_leasing_calls SET transcript_sealed=NULL,party_key=NULL,bridge_session_id=NULL,
    bridge_line_id=NULL,session_key=CONCAT('erased-',id) WHERE ${scope}`,args);
  for(const row of linked){
    await db.run(`UPDATE pm_leasing_calls SET session_key=? WHERE ${scope} AND id=?`,
      [erasedKey(s,row.session_key.slice(4)),...args,row.id]);
  }
}

// The locking lookup also checks live keys so that erasure racing a new
// attachment cannot release the old key between validation and insertion.
export async function sessionUsed(db,s,id,lock=false){
  return db.get(`SELECT id FROM pm_leasing_calls WHERE workspace_id=? AND project_id=?
    AND session_key IN (?,?) LIMIT 1`+(lock?' FOR UPDATE':''),
    [s.workspaceId,s.projectId,'crm-'+id,erasedKey(s,id)]);
}

export async function excludeErasedSessions(db,s,ids){
  if(!ids.length)return [];
  const keys=ids.map(id=>erasedKey(s,id));
  const rows=await db.all(`SELECT session_key FROM pm_leasing_calls WHERE workspace_id=? AND project_id=?
    AND session_key IN (?)`,[s.workspaceId,s.projectId,keys]);
  const used=new Set(rows.map(r=>r.session_key));
  return ids.filter((_,index)=>!used.has(keys[index]));
}
