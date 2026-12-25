import {createHash} from 'node:crypto';
import {one,q} from '../db.js';
import {appsFor} from '../entitlements.js';
import {permissionsFor} from '../field/team.js';
import {businessDay,fmtDate} from '../field/store.js';
import {rosContext} from '../ui/roles.js';
import {pmRights} from './operations-access.js';
import {canSeeProperty} from './access.js';

export const folderAccess=({rights,grants})=>rights.editLeases && rights.documents && grants.has('documents.edit') &&
  !grants.has('jobs.assigned_only') && !grants.has('crm.assigned_only');
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const fingerprint=d=>digest([d.id,d.name,d.size_bytes,d.sha256,d.doc_type,d.job_id,fmtDate(d.expires_on)]);
export function inTerm(lease,today){
  return fmtDate(lease.start_on)<=today && [lease.end_on,lease.move_out_on,lease.ended_at].every(v=>!v||fmtDate(v)>=today);
}

export async function authorizedIssuer(scope,propertyId,edit){
  const user=await one('SELECT id,role FROM users WHERE workspace_id=? AND id=? AND deactivated_at IS NULL',
    [scope.workspaceId,scope.userId]);
  if(!user || !await canSeeProperty(scope,propertyId)) return false;
  const auth={user,workspace:{id:scope.workspaceId}};
  const grants=await permissionsFor(scope);
  const seat=await rosContext(auth,{optionalAssignment:true});
  const rights=pmRights({auth},grants,seat);
  return edit?folderAccess({rights,grants}):rights.documents && rights.editLeases &&
    !grants.has('jobs.assigned_only') && !grants.has('crm.assigned_only');
}

export async function currentRules(db,scope,lease,lock=''){
  const rows=await db.all(`SELECT id,document_id,portal_link_id,action_name,folder_path,file_digest,release_on,expires_on,
    created_by,created_at FROM pm_lease_document_rules WHERE workspace_id=? AND project_id=? AND lease_id=? AND property_id=?
    ORDER BY id${lock}`,[scope.workspaceId,scope.projectId,lease.id,lease.property_id]);
  return {current:new Map(rows.map(r=>[r.document_id,r])),rows};
}

export function ruleState(rule,doc,linkId,today){
  if(!rule) return 'Standard portal';
  if(rule.action_name!=='share') return 'Withdrawn';
  if(!doc || doc.excluded || rule.portal_link_id!==linkId || rule.file_digest!==fingerprint(doc)) return 'Paused';
  if(fmtDate(rule.expires_on)<=today || (doc.expires_on && fmtDate(doc.expires_on)<today)) return 'Expired';
  return fmtDate(rule.release_on)>today?'Scheduled':'Shared';
}

// Called after tenantDocuments has checked the exact lease, customer access,
// upload dates and exclusions. A folder can remove access but never add it.
export async function applyFolderRules(link,lease,eligible){
  if(!eligible?.length) return eligible;
  const scope={workspaceId:link.workspace_id,projectId:link.project_id};
  const {current}=await currentRules({all:q},scope,lease);
  if(!current.size) return eligible;
  const today=businessDay().date;
  const live=inTerm(lease,today) && (await appsFor(scope.workspaceId)).has('pm') &&
    await authorizedIssuer({...scope,userId:link.created_by},lease.property_id,false);
  const authorized=new Map(),out=[];
  for(const doc of eligible){
    const rule=current.get(doc.id);
    if(!rule){out.push(doc); continue;}
    if(!live || ruleState(rule,doc,link.id,today)!=='Shared') continue;
    if(!authorized.has(rule.created_by)) authorized.set(rule.created_by,
      await authorizedIssuer({...scope,userId:rule.created_by},lease.property_id,true));
    if(authorized.get(rule.created_by)) out.push({...doc,folders:rule.folder_path.split(' / ')});
  }
  return out;
}
