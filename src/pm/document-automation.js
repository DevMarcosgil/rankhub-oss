// Read the folder policy used by the resident portal. Only one internal
// organizer task may be scheduled for the exact version the owner reviewed.
import {createHmac} from 'node:crypto';
import {one,q} from '../db.js';
import {config} from '../config.js';
import {appsFor} from '../entitlements.js';
import {fail,activity,txRetry} from '../crm/store.js';
import {businessDay,fmtDate} from '../field/store.js';
import {permissionsFor} from '../field/team.js';
import {validId} from './operations-access.js';
import {W,orgDate} from './organizer.js';
import {addDays,lockLease,LIVE_LEASE} from './leases.js';
import {eligibleTenantDocuments} from './tenant-portal.js';
import {authorizedIssuer,currentRules,digest,fingerprint,inTerm,ruleState} from './lease-folder-access.js';

const read={all:q,get:one};
const gone=()=>fail(404,'Active lease not found.');
const stale=()=>fail(409,'The document review changed. Reload the worklist before scheduling.');
const priority=['paused','expired','expiring','scheduled','shared','standard','withdrawn','empty'];
const taskName=lease=>'Review documents and folder access for lease #'+lease.id;
const lock=' FOR UPDATE';

async function requireOwner(s,db=read,hold=''){
  if(!validId(s.userId))fail(403,'Direct owner access is required.');
  const owner=await db.get(`SELECT u.id FROM users u
    JOIN workspace_members m ON m.workspace_id=u.workspace_id AND m.user_id=u.id AND m.role='owner'
    JOIN workspaces w ON w.id=m.workspace_id AND w.delete_requested_at IS NULL
    JOIN projects p ON p.workspace_id=w.id
    WHERE u.workspace_id=? AND p.id=? AND u.id=? AND u.role='owner' AND u.deactivated_at IS NULL`+hold,
  [...W(s),s.userId]);
  if(!owner||!(await appsFor(s.workspaceId)).has('pm')) fail(403,'Owner access to property management is required.');
  const grants=await permissionsFor(s,db);
  if(!['properties.edit','leases.edit','documents.view','documents.edit'].every(key=>grants.has(key)))
    fail(403,'Property, lease and document editing access is required.');
}

// Folder labels, file names, IDs, digests, portal links and people stay internal.
// A version changes when eligibility, terms, the portal or a folder decision changes.
// An unchanged version survives midnight, and task completion never edits lease data.
async function inspect(db,s,lease,today,hold='',issuerCache=new Map()){
  const link=await db.get(`SELECT id,created_by FROM pm_portal_links WHERE workspace_id=? AND project_id=? AND lease_id=?
    AND kind='tenant' AND revoked_at IS NULL ORDER BY id DESC LIMIT 1`+hold,[...W(s),lease.id]);
  const candidate=await eligibleTenantDocuments({workspace_id:s.workspaceId,project_id:s.projectId,created_by:s.userId},lease,db,hold);
  if(!candidate) fail(403,'Document review access is required.');
  const files=new Map(candidate.filter(d=>!d.excluded).map(d=>[d.id,d]));
  const {current}=await currentRules(db,s,lease,hold);
  const authorized=async(userId,edit)=>{
    const key=[lease.property_id,userId,edit].join('/');
    if(!issuerCache.has(key)) issuerCache.set(key,await authorizedIssuer({...s,userId},lease.property_id,edit));
    return issuerCache.get(key);
  };
  const deadline=addDays(today,30);
  const statuses=new Set(),versions=[];
  let next=null;
  const consider=date=>{if(date&&(!next||date<next))next=date;};
  const ids=new Set([...files.keys(),...current.keys()]);
  for(const id of ids){
    const doc=files.get(id),rule=current.get(id);
    // Match leaseFolders: a previously shared but now ineligible item is paused.
    if(!doc&&rule?.action_name!=='share') continue;
    let state=ruleState(rule,doc,link?.id,today).toLowerCase();
    if(rule?.action_name==='share'&&(!link||!inTerm(lease,today)||!await authorized(link.created_by,false)||
      !await authorized(rule.created_by,true))) state='paused';
    if(!rule) state='standard';
    const fileEnd=fmtDate(doc?.expires_on);
    const expiry=rule?.action_name==='share'?fmtDate(rule.expires_on):null;
    const release=state==='scheduled'?fmtDate(rule.release_on):null;
    if(state!=='withdrawn'&&state!=='paused'){
      if(fileEnd&&fileEnd<today) state='expired';
      else if(state!=='expired'&&((fileEnd&&fileEnd<=deadline)||(expiry&&expiry<=deadline))) state='expiring';
      if(state!=='expired'){consider(fileEnd);consider(expiry);consider(release);}
    }
    statuses.add(state);
    versions.push([id,doc?fingerprint(doc):null,rule?.id,rule?.action_name,rule?.portal_link_id,expiry,release,state]);
  }
  const status=priority.find(key=>statuses.has(key))||'empty';
  if(status==='expired'||status==='paused')next=today;
  const version=digest(['folder-review-v1',...W(s),lease.id,lease.property_id,lease.unit_id,lease.status,lease.revision,
    lease.document_id,link?.id,versions]);
  // This reserved prefix cannot collide with a caller-supplied UUID. Preserve
  // deduplication through session-key rotation without exposing the internal key.
  const request='doc:'+version.slice(0,32);
  const snapshot=createHmac('sha256',config.sessionSecret).update(version).digest('hex');
  const prior=await db.get(`SELECT t.id,t.property_id,t.revision,t.completed_at,t.due_on
    FROM pm_task_requests r JOIN pm_calendar_tasks t ON r.workspace_id=t.workspace_id AND r.project_id=t.project_id AND t.id=r.task_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.request_uuid=?`+hold,[...W(s),request]);
  if(prior&&prior.property_id!==lease.property_id) stale();
  const detail=!prior?'unscheduled':prior.completed_at?'review-complete':'review-scheduled';
  const item={id:lease.id,property:lease.property_id,unit:lease.unit_id,status,date:prior?fmtDate(prior.due_on):next,
    revision:lease.revision,detail,snapshot};
  return {item,request,prior};
}

export async function documentQueue(s,input={}){
  const {after,property}=input;
  if(Object.keys(input).some(key=>!['property','after'].includes(key))||
    (after!==undefined&&!validId(after))||(property!==undefined&&!validId(property))) fail(400,'Choose a valid property and cursor.');
  await requireOwner(s);
  const today=businessDay().date;
  const leases=await q(`SELECT l.id,l.property_id,l.unit_id,l.revision,l.document_id,l.status,l.start_on,l.end_on,l.move_out_on,l.ended_at
    FROM pm_leases l JOIN pm_properties p ON p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.id=l.property_id
    JOIN pm_units u ON u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=p.id AND u.id=l.unit_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.id>? AND p.archived_at IS NULL AND l.status IN (?)
    ${property?' AND p.id=?':''} ORDER BY l.id LIMIT 51`,[...W(s),Number(after||0),LIVE_LEASE,...(property?[property]:[])]);
  const items=[],issuers=new Map();
  for(const lease of leases) items.push((await inspect(read,s,lease,today,'',issuers)).item);
  return items;
}

export async function scheduleDocumentReview(s,input){
  const fields=['action','id','property','revision','snapshot','due','confirm'];
  if(!input||Object.keys(input).length!==fields.length||fields.some(key=>!Object.hasOwn(input,key))||
    input.action!=='document-review'||input.confirm!==true||![input.id,input.property,input.revision].every(n=>Number.isSafeInteger(n)&&n>0)||
    typeof input.snapshot!=='string'||!/^[a-f0-9]{64}$/.test(input.snapshot)||
    typeof input.due!=='string'||!/^\d{4}-\d\d-\d\d$/.test(input.due)) fail(400,'Confirm the current lease and document review date.');
  const due=orgDate(input.due,'Review date');
  return txRetry(async db=>{
    await requireOwner(s,db,lock);
    const today=businessDay().date;
    if(due<today)fail(400,'Choose today or a future date.');
    const lease=await lockLease(db,s,input.id);
    if(lease.property_id!==input.property||!LIVE_LEASE.includes(lease.status)||
      !await db.get('SELECT id FROM pm_properties WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL FOR UPDATE',
        [...W(s),input.property])) gone();
    if(input.revision!==lease.revision) stale();
    const {item,request,prior}=await inspect(db,s,lease,today,lock);
    if(item.snapshot!==input.snapshot) stale();
    const result={saved:true,id:lease.id,revision:lease.revision};
    if(prior){
      if(prior.revision!==1||prior.completed_at||fmtDate(prior.due_on)!==due) stale();
      return {...result,task:prior.id};
    }
    // createConfirmedTask opens its own transaction. Keep the organizer insert,
    // replay key and the same pm.task.created activity inside the file locks.
    const {insertId}=await db.run(`INSERT INTO pm_calendar_tasks
      (workspace_id,project_id,property_id,title,due_on,created_by) VALUES (?,?,?,?,?,?)`,
    [...W(s),lease.property_id,taskName(lease),due,s.userId]);
    await db.run('INSERT INTO pm_task_requests (workspace_id,project_id,request_uuid,task_id) VALUES (?,?,?,?)',
      [...W(s),request,insertId]);
    await activity(db,s,'pm.task.created',insertId,due);
    return {...result,task:insertId};
  });
}
