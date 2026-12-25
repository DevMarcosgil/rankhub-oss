// Owner report packets grant no document access. They group existing shared
// materials and a single approved owner's figures, never the staff worksheet.
import {createHash} from 'node:crypto';
import {q,one} from '../db.js';
import {appsFor} from '../entitlements.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {permissionsFor} from '../field/team.js';
import {rosContext} from '../ui/roles.js';
import {toCsv} from '../util/csv.js';
import {pmRights,validId} from './operations-access.js';
import {canReviewRent} from './rent-review-routes.js';
import {dollars} from './rent-review-model.js';
import {applyEvents} from './distributions-model.js';
import {ownerDocuments} from './portal.js';
import {addDays} from './leases.js';
import {folderParts,packetOptions,packetPattern} from './packets-options.js';

export const sections={monthly:'Monthly statements',quarterly:'Quarterly reviews',annual:'Year-end records'};
export const canShare=({financial,rights,grants})=>financial && rights.admin && rights.saveStatement &&
  !grants.has('properties.assigned_only');
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reader={all:q,get:one};
const ids=s=>[s.workspaceId,s.projectId];

// Both the employee releasing figures and the employee who created the link
// must still have access. A role change or deactivation takes effect at read.
function issuers(scope){
  const cache=new Map();
  return async userId=>{
    if(!userId) return null;
    if(cache.has(userId)) return cache.get(userId);
    const user=await one('SELECT id,role FROM users WHERE workspace_id=? AND id=? AND deactivated_at IS NULL',[scope.workspaceId,userId]);
    if(!user) return null;
    const auth={user,workspace:{id:scope.workspaceId}};
    const grants=await permissionsFor({...scope,userId});
    const seat=await rosContext(auth,{optionalAssignment:true});
    const rights=pmRights({auth},grants,seat);
    const financial=rights.statements && canReviewRent(grants,seat);
    const allowed=canShare({financial,rights,grants})?rights:null;
    cache.set(userId,allowed);
    return allowed;
  };
}

async function source(db,scope,id,lock){
  const row=await db.get(`SELECT d.id distribution,d.property_id,d.period_start,d.period_end,d.allocation_json,
    p.name,p.mgmt_document_id FROM pm_owner_distributions d
    JOIN pm_properties p ON p.workspace_id=d.workspace_id AND p.project_id=d.project_id AND p.id=d.property_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.statement_id=? AND p.archived_at IS NULL${lock}`,[...ids(scope),id]);
  if(!row) return null;
  const events=await db.all(`SELECT id,kind,ownership_id owner,amount_cents amount,reversal_of AS 'reverse'
    FROM pm_distribution_events WHERE workspace_id=? AND project_id=? AND property_id=? AND statement_id=? ORDER BY id${lock}`,
    [...ids(scope),row.property_id,id]);
  const result=applyEvents(JSON.parse(row.allocation_json),events);
  return {id:Number(id),property:{id:row.property_id,name:row.name,mgmt_document_id:row.mgmt_document_id},
    start:fmtDate(row.period_start),end:fmtDate(row.period_end),owners:result.owners};
}

// The public DTO is constructed field by field. No competing owners, raw
// payment references, staff notes, tenant identities, costs or account ids.
function figures(source,ownership,options){
  const owner=source.owners.find(o=>o.id===ownership);
  if(!owner) return null;
  const amounts=[['Allocation',owner.share],['Payments recorded',owner.paid+owner.drawn]];
  if(options.payments) amounts.push(['Paid on the statement',owner.paid],['Paid later',owner.drawn]);
  if(options.contributions) amounts.push(['Contributions',owner.contribution]);
  amounts.push(['Remaining allocation',owner.remaining]);
  return {property:source.property.name,start:source.start,end:source.end,amounts};
}

async function files(link,property,today){
  const documents=await ownerDocuments(link,[property]);
  if(!documents?.length) return [];
  const rows=await q(`SELECT id,name,sha256 FROM field_documents WHERE workspace_id=? AND project_id=? AND id IN (?)
    AND archived_at IS NULL AND (expires_on IS NULL OR expires_on>=?) AND access<>'owner' ORDER BY id`,
    [link.workspace_id,link.project_id,documents.map(d=>d.id),today]);
  return rows.map(d=>({id:d.id,name:d.name,hash:digest([d.id,d.name,d.sha256])}));
}
function status(packet,today,recipient,source){
  if(packet.revoked_at) return 'Revoked';
  if(fmtDate(packet.expires_on)<=today) return 'Expired';
  if(!recipient || recipient.link!==packet.portal_link_id || recipient.contact!==packet.contact_id ||
      packet.source_digest!==digest(figures(source,packet.ownership_id,packetOptions(packet)))) return 'Paused';
  return fmtDate(packet.release_on)>today?'Scheduled':'Available';
}
function scheduleDate(value){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value)) fail(400,'Choose release and expiration dates.');
  return dateOf(value);
}

async function nextApproved(db,scope,property,end){
  return db.get(`SELECT statement_id FROM pm_owner_distributions WHERE workspace_id=? AND project_id=? AND property_id=?
    AND period_start>? ORDER BY period_start,id LIMIT 1`,[...ids(scope),property,end]);
}

// Prefill is a GET-only convenience. The user must review new figures and
// submit a fresh form. Rotated portals, revoked releases and stale figures
// cannot provide defaults, even when the contact has another active share.
async function usePattern(db,scope,data,recipients,from,issuer,today){
  const missing=()=>fail(404,'No eligible previous report for this owner and period.');
  if(!validId(from)) missing();
  const prior=await db.get(`SELECT p.*,d.period_end FROM pm_owner_packets p
    JOIN pm_owner_distributions d ON d.workspace_id=p.workspace_id AND d.project_id=p.project_id
      AND d.property_id=p.property_id AND d.statement_id=p.statement_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.property_id=? AND p.id=? AND p.revoked_at IS NULL AND d.period_end<?`,
    [...ids(scope),data.property.id,from,data.start]);
  if(!prior || !await issuer(prior.created_by)) missing();
  const recipient=recipients.find(r=>r.id===prior.ownership_id && r.link===prior.portal_link_id && r.contact===prior.contact_id);
  if(!recipient || (await nextApproved(db,scope,data.property.id,fmtDate(prior.period_end)))?.statement_id!==data.id) missing();
  const old=await source(db,scope,prior.statement_id,'');
  const holder=old?.owners.find(o=>o.id===recipient.id && o.bp===recipient.bp);
  if(!holder || prior.source_digest!==digest(figures(old,recipient.id,packetOptions(prior)))) missing();
  recipient.pattern=packetPattern(prior,data,today);
}

export async function schedulePacket(scope,input,post,rights){
  if(!validId(input.statement)) fail(404,'Approved distribution not found.');
  const today=businessDay().date;
  const issuer=issuers(scope);
  const lock=post?' FOR UPDATE':'';
  return txRetry(async db=>{
    const data=await source(db,scope,input.statement,lock);
    if(!data) fail(404,'Approved distribution not found.');
    const {property}=data;
    const owners=await db.all(`SELECT o.id,o.contact_id contact,o.pct_bp bp,c.name,l.id link,l.created_by maker
      FROM pm_ownerships o JOIN crm_contacts c ON c.workspace_id=o.workspace_id AND c.project_id=o.project_id AND c.id=o.contact_id
      LEFT JOIN pm_portal_links l ON l.workspace_id=o.workspace_id AND l.project_id=o.project_id AND l.contact_id=o.contact_id
        AND l.kind='owner' AND l.revoked_at IS NULL
      WHERE o.workspace_id=? AND o.project_id=? AND o.property_id=? AND o.to_on IS NULL AND o.from_on<=?
      AND c.archived_at IS NULL AND c.deleted_at IS NULL ORDER BY o.id,l.id DESC${lock}`,[...ids(scope),property.id,data.start]);
    const recipients=[];
    for(const owner of owners){
      const approved=data.owners.find(o=>o.id===owner.id && o.bp===owner.bp);
      if(!approved || recipients.some(r=>r.id===owner.id)) continue;
      const maker=await issuer(owner.maker);
      if(!maker) owner.link=null;
      recipients.push({...owner,showDocs:!!maker?.documents,preview:figures(data,owner.id,{payments:true,contributions:true})});
    }
    const filesForStaff=rights.documents?await files({workspace_id:scope.workspaceId,project_id:scope.projectId,created_by:scope.userId},property,today):[];
    const reportIds=[...ids(scope),property.id,data.id];
    const records=await db.all(`SELECT id,ownership_id,contact_id,portal_link_id,section_name,with_detail,documents_json,source_digest,release_on,
      expires_on,created_by,revoked_at,first_opened_at FROM pm_owner_packets
      WHERE workspace_id=? AND project_id=? AND property_id=? AND statement_id=? ORDER BY id DESC${lock}`,reportIds);
    for(const packet of records){
      const recipient=recipients.find(r=>r.id===packet.ownership_id);
      packet.folders=packetOptions(packet).folders;
      packet.name=recipient?.name||'Former or unavailable owner';
      packet.release=fmtDate(packet.release_on);
      packet.expiry=fmtDate(packet.expires_on);
      packet.opened=fmtDate(packet.first_opened_at);
      packet.state=status(packet,today,(await issuer(packet.created_by))?recipient:null,data);
    }
    const stamp=digest([reportIds,today,scope.userId,recipients,filesForStaff,records.map(p=>[p.id,p.state])]);
    if(!post){
      if(input.from!==undefined) await usePattern(db,scope,data,recipients,input.from,issuer,today);
      const next=records.length?await nextApproved(db,scope,property.id,data.end):null;
      return {data,recipients,filesForStaff,records,stamp,today,expiry:addDays(today,30),next:next?.statement_id};
    }
    if(input.stamp!==stamp) fail(409,'The release, contact, ownership or figures changed. Check the latest preview.');
    if(input.confirm!=='1') fail(400,'Check the release details before continuing.');
    if(input.action==='revoke'){
      const row=records.find(p=>String(p.id)===input.packet);
      if(!row || row.revoked_at) fail(409,'Select a current packet.');
      await db.run(`UPDATE pm_owner_packets SET revoked_at=NOW(3),revoked_by=? WHERE workspace_id=? AND project_id=?
        AND property_id=? AND statement_id=? AND id=? AND revoked_at IS NULL`,[scope.userId,...reportIds,row.id]);
      await activity(db,scope,'pm.packet.revoke',row.id,'Owner report access revoked');
      return;
    }
    if(input.action!=='schedule'||typeof input.section!=='string'||!Object.hasOwn(sections,input.section))
      fail(400,'Choose a report folder.');
    const recipient=recipients.find(r=>String(r.id)===input.owner && r.link);
    if(!recipient) fail(404,'Choose a current owner with an eligible portal.');
    const release=scheduleDate(input.release),expiry=scheduleDate(input.expiry);
    if(release<today || expiry<=release || expiry>addDays(today,365)) fail(400,'Start today or later and expire after release, within one year of today.');
    if(records.some(p=>p.ownership_id===recipient.id && p.portal_link_id===recipient.link && !p.revoked_at && p.release<expiry && release<p.expiry))
      fail(409,'This owner already has a packet for that period. Revoke it before replacing it.');
    const docs=[];
    for(const key of Object.keys(input).filter(k=>k.startsWith('doc_'))){
      const file=filesForStaff.find(f=>'doc_'+f.id===key);
      if(!recipient.showDocs || !file || input[key]!=='1' || docs.length>=20) fail(400,'Choose up to 20 documents already shared for this property.');
      docs.push(file.hash);
    }
    const detail=input.detail==='1';
    const options={version:2,folders:folderParts(input.folder),payments:detail||input.payments==='1',
      contributions:detail||input.contributions==='1',documents:docs};
    const saved=await db.run(`INSERT INTO pm_owner_packets
      (workspace_id,project_id,property_id,statement_id,ownership_id,contact_id,portal_link_id,section_name,
        with_detail,source_digest,documents_json,release_on,expires_on,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [...reportIds,recipient.id,recipient.contact,recipient.link,input.section,options.payments && options.contributions?1:0,
        digest(figures(data,recipient.id,options)),JSON.stringify(options),release,expiry,scope.userId]);
    await activity(db,scope,'pm.packet.schedule',saved.insertId,'Owner report scheduled in portal');
  });
}

export async function releasedPackets(link,id){
  if(!link || (id!==undefined && !validId(id))) return null;
  const scope={workspaceId:link.workspace_id,projectId:link.project_id};
  const today=businessDay().date;
  if(!(await appsFor(scope.workspaceId)).has('pm')) return null;
  const issuer=issuers(scope);
  const rows=await q(`SELECT p.id,p.statement_id,p.property_id,p.ownership_id,p.created_by,p.with_detail,p.source_digest,p.documents_json,
    p.section_name,p.release_on,p.expires_on,o.pct_bp,l.created_by maker
    FROM pm_owner_packets p JOIN pm_ownerships o ON o.id=p.ownership_id AND o.property_id=p.property_id AND o.contact_id=p.contact_id
      AND o.workspace_id=p.workspace_id AND o.project_id=p.project_id AND o.to_on IS NULL
    JOIN pm_owner_distributions d ON d.workspace_id=p.workspace_id AND d.project_id=p.project_id AND d.statement_id=p.statement_id
      AND d.property_id=p.property_id AND o.from_on<=d.period_start
    JOIN pm_portal_links l ON l.id=p.portal_link_id AND l.contact_id=p.contact_id AND l.workspace_id=p.workspace_id
      AND l.project_id=p.project_id AND l.kind='owner' AND l.revoked_at IS NULL
    WHERE p.workspace_id=? AND p.project_id=? AND p.contact_id=? AND p.portal_link_id=? AND p.revoked_at IS NULL
      AND p.release_on<=? AND p.expires_on>?${id===undefined?'':' AND p.id=?'} ORDER BY p.release_on DESC,p.id DESC`,
    [...ids(scope),link.contact_id,link.id,today,today,...(id===undefined?[]:[Number(id)])]);
  const visible=[];
  for(const p of rows){
    const grant=await issuer(p.created_by);
    if(!grant || !await issuer(p.maker)) continue;
    const data=await source(reader,scope,p.statement_id,'');
    if(!data || data.property.id!==p.property_id || !data.owners.some(o=>o.id===p.ownership_id && o.bp===p.pct_bp)) continue;
    const options=packetOptions(p);
    const values=figures(data,p.ownership_id,options);
    if(digest(values)!==p.source_digest) continue;
    const entry={id:p.id,propertyKey:p.property_id,section:p.section_name,folders:options.folders,folder:sections[p.section_name],property:values.property,start:values.start,end:values.end,
      release:fmtDate(p.release_on),expiry:fmtDate(p.expires_on)};
    if(id===undefined){visible.push(entry);continue;}
    const hashes=new Set(options.documents);
    const docs=grant.documents && hashes.size?(await files(link,data.property,today)).filter(d=>hashes.has(d.hash)).map(({id,name})=>({id,name})):[];
    await q(`UPDATE pm_owner_packets SET first_opened_at=COALESCE(first_opened_at,NOW(3))
      WHERE workspace_id=? AND project_id=? AND id=? AND contact_id=? AND portal_link_id=? AND revoked_at IS NULL`,
      [...ids(scope),p.id,link.contact_id,link.id]);
    return {...entry,amounts:values.amounts,docs};
  }
  return id===undefined?visible:null;
}

export function ownerPacketCsv(packet){
  return toCsv(['Property','From','Through','Item','USD'].map((label,key)=>({key,label})),
    packet.amounts.map(([label,value])=>[packet.property,packet.start,packet.end,label,dollars(value)]));
}
