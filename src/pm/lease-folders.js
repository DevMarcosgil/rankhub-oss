import {q} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';
import {addDays} from './leases.js';
import {folderParts} from './packets-options.js';
import {eligibleTenantDocuments} from './tenant-portal.js';
import {authorizedIssuer,currentRules,digest,fingerprint,inTerm,ruleState} from './lease-folder-access.js';

const leaseSql=`SELECT l.id,l.property_id,l.unit_id,l.document_id,l.start_on,l.end_on,l.move_out_on,l.ended_at,
    p.name,u.label FROM pm_leases l
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=p.id
    WHERE l.workspace_id=? AND l.project_id=? AND l.status IN ('active','notice') AND p.archived_at IS NULL`;

export async function folderQueue(scope){
  const vis=await propertyFilterSql(scope,'p.id');
  return q(leaseSql+vis.sql+' ORDER BY p.name,u.label,l.id',[scope.workspaceId,scope.projectId,...vis.args]);
}
function date(value){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value)) fail(400,'Enter release and expiration dates.');
  return dateOf(value);
}

export async function leaseFolders(scope,input,post){
  if(!validId(input.lease)) fail(404,'Lease not found.');
  const vis=await propertyFilterSql(scope,'p.id');
  const today=businessDay().date,lock=post?' FOR UPDATE':'';
  const ids=[scope.workspaceId,scope.projectId];
  return txRetry(async db=>{
    const lease=await db.get(leaseSql+' AND l.id=?'+vis.sql+lock,[...ids,input.lease,...vis.args]);
    if(!lease) fail(404,'Lease not found.');
    const link=await db.get(`SELECT id,created_by FROM pm_portal_links WHERE workspace_id=? AND project_id=? AND lease_id=?
      AND kind='tenant' AND revoked_at IS NULL ORDER BY id DESC LIMIT 1${lock}`,[...ids,lease.id]);
    const allowed=!!link && inTerm(lease,today) && await authorizedIssuer({...scope,userId:link.created_by},lease.property_id,false);
    const candidates=await eligibleTenantDocuments({workspace_id:scope.workspaceId,project_id:scope.projectId,created_by:scope.userId},lease,db,lock);
    const eligible=(candidates||[]).filter(d=>!d.excluded);
    const {current,rows}=await currentRules(db,scope,lease,lock);
    const groups=new Set(),issuers=new Map(),documents=[];
    for(const doc of eligible){
      const rule=current.get(doc.id);
      let state=ruleState(rule,doc,link?.id,today);
      if(rule?.action_name==='share'){
        if(!issuers.has(rule.created_by)) issuers.set(rule.created_by,
          await authorizedIssuer({...scope,userId:rule.created_by},lease.property_id,true));
        if(!allowed || !issuers.get(rule.created_by)) state='Paused';
      }
      documents.push({id:doc.id,name:doc.name,hash:fingerprint(doc),expires:fmtDate(doc.expires_on),
        state,folder:rule?.folder_path||'',release:fmtDate(rule?.release_on),expiry:fmtDate(rule?.expires_on)});
    }
    for(const r of current.values()){
      if(r.action_name!=='share') continue;
      groups.add(r.folder_path.split(' / ')[0]);
      groups.add(r.folder_path);
      if(!documents.some(d=>d.id===r.document_id)) documents.push({id:r.document_id,state:'Paused',
        name:null,folder:r.folder_path,hash:r.file_digest,expires:null});
    }
    const stamp=digest([ids,scope.userId,lease.id,link?.id,today,allowed,documents,rows.at(-1)?.id]);
    if(!post) return {lease,allowed,today,expiry:addDays(today,30),stamp,documents,groups:[...groups].sort(),
      activity:rows.reverse().slice(0,50).map(r=>({file:r.document_id,action:r.action_name,user:r.created_by,date:fmtDate(r.created_at)}))};
    if(input.stamp!==stamp) fail(409,'The lease, portal or documents changed. Recheck the current file first.');
    if(input.confirm!=='1') fail(400,'Confirm the lease and document before saving.');
    if(!['share','withdraw','withdraw-folder'].includes(input.action)) fail(400,'Choose a sharing action.');
    const share=input.action==='share',bulk=input.action==='withdraw-folder';
    const folder=share||bulk?folderParts(input.folder).join(' / '):'';
    if((share||bulk) && !folder) fail(400,'Enter at least one folder name.');
    const chosen=documents.filter(d=>bulk?groups.has(folder) && d.state!=='Withdrawn' &&
      (d.folder===folder || d.folder.startsWith(folder+' / ')):String(d.id)===input.document);
    if(!chosen.length || (share&&!chosen[0].name)) fail(404,'Document or folder not found.');
    const release=share?date(input.release):today;
    const expiry=share?date(input.expiry):today;
    if(share){
      if(!allowed) fail(409,'Check the current lease dates and resident portal link.');
      if(release<today || expiry<=release || expiry>addDays(today,365)) fail(400,'Release today or later and expire after release within one year.');
      if(chosen[0].expires && chosen[0].expires<release) fail(409,'That document expires before the release date.');
    }
    for(const doc of chosen){
      if(!share && doc.state==='Withdrawn') fail(409,'That document is already withdrawn.');
      const prior=current.get(doc.id);
      const result=await db.run(`INSERT INTO pm_lease_document_rules
        (workspace_id,project_id,property_id,lease_id,document_id,previous_id,portal_link_id,action_name,folder_path,
          file_digest,release_on,expires_on,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [...ids,lease.property_id,lease.id,doc.id,prior?.id||0,link?.id||0,share?'share':'withdraw',
          share?folder:doc.folder,doc.hash,release,expiry,scope.userId]);
      await activity(db,scope,share?'pm.lease.file.share':'pm.lease.file.withdraw',result.insertId,'Resident document visibility changed');
    }
  });
}
