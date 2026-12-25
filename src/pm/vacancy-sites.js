// Public vacancy directories have their own credentials. Neither a single-listing
// credential nor a partner import credential can be used in this module.
import {createHmac,timingSafeEqual} from 'node:crypto';
import {q,one} from '../db.js';
import {config} from '../config.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {can} from '../security.js';
import {appsFor} from '../entitlements.js';
import {permissionsFor} from '../field/team.js';
import {rosContext} from '../ui/roles.js';
import {canReviewRent} from './rent-review-routes.js';
import {pmRights,validId} from './operations-access.js';
import {hashToken,newHexToken} from '../util/token-hash.js';
import {seal,unseal} from '../vault.js';
import {linkJoin,available,publicData,unsafeRentalText} from './listings-availability.js';
import {costProjection,disclosedCosts} from './listings-costs.js';
import {hashOffer} from './listings-referrals.js';

export const siteActions=new Set(['publish-site','refresh-site','rotate-site','revoke-site']);
const reader={get:one,all:q};
const ids=s=>[s.workspaceId,s.projectId];
const binding=(key,hash)=>'pm-vacancy-site:'+key.join(':')+':'+hash;
const sign=values=>createHmac('sha256',config.sessionSecret).update(JSON.stringify(values)).digest('hex');
const terms=r=>hashToken(JSON.stringify([r.id,r.unit_id,r.property_id,r.allow_inquiry,hashOffer(r)]));
const changed=()=>fail(409,'The directory or vacancies changed. Review the latest listings before saving.');
const denied=()=>fail(403,'Publishing a vacancy directory requires owner access.');
const missing=()=>fail(404,'Vacancy directory unavailable.');
const same=(a,b)=>typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const clean=(value,min,max)=>{
  if(typeof value!=='string'||value.trim().length<min||value.length>max||unsafeRentalText(value))
    fail(400,'Review your directory fields and remove private links or codes.');
  return value.trim();
};
const inquiryKey=(key,site,row)=>'h'+sign(['pm-home-inquiry-v1',...key,site.id,site.revision,site.approved_by,
  site.include_area,site.include_descriptions,site.include_inquiries,terms(row)]);
const siteScope='workspace_id=? AND project_id=? AND id=?';
const live='active_slot=0 AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3)';

export async function publisher(db,key,userId,hold=''){
  if(!validId(userId))return false;
  const user=await db.get(`SELECT u.id,u.role FROM users u JOIN workspace_members m
    ON m.workspace_id=u.workspace_id AND m.user_id=u.id AND m.role='owner'
    JOIN workspaces w ON w.id=u.workspace_id AND w.delete_requested_at IS NULL
    JOIN projects p ON p.workspace_id=u.workspace_id WHERE u.workspace_id=? AND p.id=? AND u.id=?
    AND u.role='owner' AND u.deactivated_at IS NULL`+hold,[...key,userId]);
  if(!user)return false;
  // appsFor also accounts for the workspace's plan and any administrative restrictions.
  // Lock billing rows on public reads so a cancellation cannot race the final check.
  const apps=await db.all(`SELECT app,status,ends_at<=UTC_TIMESTAMP(3) expired FROM workspace_apps WHERE workspace_id=?`+hold,[key[0]]);
  const pm=apps.find(a=>a.app==='pm');
  if(pm&&(pm.status!=='active'||pm.expired))return false;
  const auth={user,workspace:{id:key[0]}};
  const grants=await permissionsFor({workspaceId:key[0],projectId:key[1],userId},db);
  const seat=await rosContext(auth,{optionalAssignment:true});
  const rights=pmRights({auth},grants,seat);
  return can(auth,'publish')&&rights.editLeases&&rights.edit&&rights.statements&&canReviewRent(grants,seat)&&
    !grants.has('properties.assigned_only');
}

const offers=(db,key,channel=null,selection=null,hold='')=>db.all(`SELECT f.id,f.channel,f.unit_id,f.property_id,
  f.approved_by,f.headline,f.description,f.approved_rent,${costProjection},f.approved_city,f.approved_state,f.allow_inquiry,
  f.expires_at,u.beds,u.label,p.name property ${linkJoin} WHERE f.workspace_id=? AND f.project_id=?
  AND ${available}`+(channel===null?'':' AND BINARY f.channel=BINARY ?')+(selection?' AND f.id IN (?)':'')+
  ' ORDER BY f.id DESC'+hold,[...key,...(channel===null?[]:[channel]),...(selection?[selection]:[])]);
const stamp=(s,channel,rows,site)=>sign(['pm-site-approval-v1',...ids(s),s.userId,channel,site?.id,site?.revision,rows.map(terms)]);
const allowed=(item,row)=>row&&!item.disabled_at&&item.offer_hash===terms(row)&&item.unit_id===row.unit_id&&item.property_id===row.property_id;

export async function vacancyDashboard(s,active){
  const key=ids(s);
  if(!(await appsFor(s.workspaceId)).has('pm')||!await publisher(reader,key,s.userId))denied();
  const rows=[...(active??await offers(reader,key))].sort((a,b)=>b.id-a.id);
  const indexed=new Map(rows.map(r=>[r.id,r])),groups=new Map();
  for(const row of rows){
    if(!groups.has(row.channel))groups.set(row.channel,[]);
    groups.get(row.channel).push(row);
  }
  function group(name,site){
    const chosen=groups.get(name);
    if(!chosen)return null;
    return {name,stamp:stamp(s,name,chosen,site),offers:chosen.map(r=>({
      id:r.id,channel:r.channel,headline:r.headline,description:r.description,approved_rent:r.approved_rent,...disclosedCosts(r),
      approved_city:r.approved_city,approved_state:r.approved_state,allow_inquiry:r.allow_inquiry,beds:r.beds,
      expires_at:r.expires_at,property:r.property,label:r.label,
    }))};
  }
  const siteGroups=[...groups.keys()].map(name=>group(name));
  const all=await q(`SELECT *,(${live}) AS is_live FROM pm_vacancy_sites
    WHERE workspace_id=? AND project_id=? ORDER BY id DESC`,key);
  if(!all.length)return {siteGroups,sites:[]};
  const items=await q(`SELECT i.* FROM pm_vacancy_items i JOIN pm_vacancy_sites s ON s.workspace_id=i.workspace_id
    AND s.project_id=i.project_id AND s.id=i.site_id AND s.revision=i.revision
    WHERE i.workspace_id=? AND i.project_id=? ORDER BY i.id`,key);
  const cards=await q(`SELECT r.site_id,r.application_id,r.revision,r.created_at FROM pm_vacancy_referrals r
    JOIN pm_applications a ON a.workspace_id=r.workspace_id AND a.project_id=r.project_id AND a.id=r.application_id AND a.redacted_at IS NULL
    WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.application_id DESC`,key);
  const sites=[];
  const owners=new Map([[s.userId,true]]);
  for(const {token_sealed,token_hash,is_live,...site} of all){
    if(!owners.has(site.approved_by))owners.set(site.approved_by,await publisher(reader,key,site.approved_by));
    const enabled=is_live&&owners.get(site.approved_by);
    const inventory=items.filter(i=>i.site_id===site.id&&i.revision===site.revision);
    const blocked=unsafeRentalText(site.title)||unsafeRentalText(site.intro);
    sites.push({...site,blocked:!!(enabled&&blocked),path:enabled&&!blocked?'/share/rental-feed/'+unseal(token_sealed,binding(key,token_hash))+'/homes':null,
      selected:inventory.map(i=>i.listing_id),liveCount:enabled&&!blocked?inventory.filter(i=>allowed(i,indexed.get(i.listing_id))).length:0,
      group:enabled?group(site.channel,site):null,referrals:cards.filter(r=>r.site_id===site.id)});
  }
  return {siteGroups,sites};
}

function selectedRows(input,rows){
  const chosen=Array.isArray(input)?input:[input];
  if(!chosen.length||chosen.length>100||!chosen.every(validId)||new Set(chosen.map(Number)).size!==chosen.length)
    fail(400,'Choose between 1 and 100 distinct listings.');
  const indexed=new Map(rows.map(r=>[r.id,r]));
  return chosen.map(id=>indexed.get(Number(id))||changed());
}

// A rotated link inherits the original publisher, permissions and deadline. Only copy
// still-valid selections, never another listing on the same unit or channel.
async function rotateSite(db,s,key,prior){
  if(!prior.is_live||unsafeRentalText(prior.title)||unsafeRentalText(prior.intro)||
    !await publisher(db,key,prior.approved_by,' FOR UPDATE'))changed();
  const selected=await db.all(`SELECT * FROM pm_vacancy_items WHERE workspace_id=? AND project_id=?
    AND site_id=? AND revision=? AND disabled_at IS NULL ORDER BY id FOR UPDATE`,[...key,prior.id,prior.revision]);
  const offersNow=selected.length?await offers(db,key,prior.channel,selected.map(i=>i.listing_id),' FOR UPDATE'):[];
  const eligible=new Map(offersNow.map(r=>[r.id,r]));
  const token='s'+newHexToken(),hash=hashToken(token),next={...prior,revision:prior.revision+1};
  const updated=await db.run(`UPDATE pm_vacancy_sites SET token_hash=?,token_sealed=?,revision=revision+1
    WHERE ${siteScope} AND ${live} AND revision=?`,[hash,JSON.stringify(seal(token,binding(key,hash))),...key,prior.id,prior.revision]);
  if(!updated.affectedRows)changed();
  const items=[];
  for(const item of selected){
    const row=eligible.get(item.listing_id);
    if(!allowed(item,row))continue;
    const keep=prior.include_inquiries&&row.allow_inquiry&&same(hashToken(inquiryKey(key,prior,row)),item.inquiry_hash);
    items.push([...key,next.id,next.revision,row.property_id,row.unit_id,row.id,item.offer_hash,keep?hashToken(inquiryKey(key,next,row)):'']);
  }
  if(items.length)await db.run(`INSERT INTO pm_vacancy_items
    (workspace_id,project_id,site_id,revision,property_id,unit_id,listing_id,offer_hash,inquiry_hash) VALUES ?`,[items]);
  await activity(db,s,'pm.site.rotated',next.id,'Version '+next.revision+' · '+items.length+' homes');
  return {id:next.id,revision:next.revision};
}

export async function updateSite(s,input){
  const key=ids(s);
  if(input.confirm!=='yes'||!siteActions.has(input.action))fail(400,'Review and confirm this directory action.');
  if(!(await appsFor(s.workspaceId)).has('pm'))denied();
  return txRetry(async db=>{
    if(!await publisher(db,key,s.userId,' FOR UPDATE'))denied();
    let prior;
    if(input.action!=='publish-site'){
      if(!validId(input.siteId))missing();
      prior=await db.get(`SELECT *,(${live}) AS is_live FROM pm_vacancy_sites WHERE ${siteScope} FOR UPDATE`,[...key,input.siteId]);
      if(!prior)missing();
      if(!validId(input.revision)||Number(input.revision)!==prior.revision||prior.active_slot!==0)changed();
      if(input.action==='rotate-site')return rotateSite(db,s,key,prior);
      if(input.action==='revoke-site'){
        await db.run(`UPDATE pm_vacancy_sites SET active_slot=id,revoked_at=UTC_TIMESTAMP(3),revoked_by=?,
          token_sealed='',revision=revision+1 WHERE ${siteScope}`,[s.userId,...key,prior.id]);
        await activity(db,s,'pm.site.revoked',prior.id,'Vacancy directory revoked');
        return {id:prior.id,revision:prior.revision+1};
      }
      if(!prior.is_live||input.channel!==prior.channel)changed();
    }else if(!['string','number'].includes(typeof input.duration)||!['7','14','30'].includes(String(input.duration))){
      fail(400,'Choose 7, 14 or 30 days.');
    }
    const channel=clean(input.channel,1,60),title=clean(input.title,3,90),intro=clean(input.intro,3,500);
    const rows=await offers(db,key,channel,null,' FOR UPDATE');
    if(!rows.length||!same(stamp(s,channel,rows,prior),input.stamp))changed();
    const selected=selectedRows(input.listings,rows);
    const area=input.areas==='yes'?1:0,inquiries=input.inquiries==='yes'?1:0,descriptions=input.descriptions==='yes'?1:0;
    const values=[title,intro,area,inquiries,descriptions,s.userId];
    const revision=prior?prior.revision+1:1;
    let id=prior?.id;
    try{
      await db.run(`UPDATE pm_vacancy_sites SET active_slot=id,token_sealed=''
        WHERE workspace_id=? AND project_id=? AND channel=? AND title=? AND active_slot=0 AND expires_at<=UTC_TIMESTAMP(3)`,[...key,channel,title]);
      if(prior){
        const result=await db.run(`UPDATE pm_vacancy_sites SET title=?,intro=?,include_area=?,include_inquiries=?,include_descriptions=?,
          approved_by=?,approved_at=UTC_TIMESTAMP(3),revision=revision+1 WHERE ${siteScope} AND ${live}`,[...values,...key,id]);
        if(!result.affectedRows)changed();
      }else{
        const token='s'+newHexToken(),hash=hashToken(token);
        const result=await db.run(`INSERT INTO pm_vacancy_sites
          (workspace_id,project_id,channel,title,intro,include_area,include_inquiries,include_descriptions,
          approved_by,expires_at,token_hash,token_sealed) VALUES (?,?,?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? DAY),?,?)`,
        [...key,channel,...values,Number(input.duration),hash,JSON.stringify(seal(token,binding(key,hash)))]);
        id=result.insertId;
      }
    }catch(e){
      if(e.errno===1062)fail(409,'A directory with that title already exists on this channel. Refresh it or choose another title.');
      throw e;
    }
    const site={id,revision,approved_by:s.userId,include_area:area,include_inquiries:inquiries,include_descriptions:descriptions};
    const items=selected.map(r=>[...key,id,revision,r.property_id,r.unit_id,r.id,terms(r),
      inquiries&&r.allow_inquiry?hashToken(inquiryKey(key,site,r)):'']);
    await db.run(`INSERT INTO pm_vacancy_items
      (workspace_id,project_id,site_id,revision,property_id,unit_id,listing_id,offer_hash,inquiry_hash) VALUES ?`,[items]);
    await activity(db,s,prior?'pm.site.refreshed':'pm.site.published',id,
      'Version '+revision+' · '+items.length+' homes · areas '+area+' · inquiries '+inquiries+' · descriptions '+descriptions);
    return {id,revision};
  });
}

function visibleOffer(site,row){
  const visible={...row};
  if(!site.include_area){visible.approved_city='';visible.approved_state='';}
  if(!site.include_descriptions)visible.description='';
  return visible;
}

// Public credentials resolve the tenant, never a caller-supplied tenant or site ID.
// Directory, inquiry GET and inquiry submission all use this same locked read.
async function loadSite(db,key,siteId,hash,inquiry,prior){
  const site=await db.get(`SELECT id,title,intro,revision,channel,approved_by,expires_at,include_area,include_inquiries,
      include_descriptions FROM pm_vacancy_sites WHERE ${siteScope} AND ${live}`+
    (inquiry?' AND include_inquiries=1':' AND token_hash=?')+' FOR UPDATE',[...key,siteId,...(inquiry?[]:[hash])]);
  if(!site||unsafeRentalText(site.title)||unsafeRentalText(site.intro)||!await publisher(db,key,site.approved_by,' FOR UPDATE'))return null;
  if(prior&&(prior.revision!==site.revision||prior.site_id!==site.id))return null;
  const items=await db.all(`SELECT id,listing_id,unit_id,property_id,offer_hash,inquiry_hash FROM pm_vacancy_items
    WHERE workspace_id=? AND project_id=? AND site_id=? AND revision=? AND disabled_at IS NULL`+
    (inquiry?' AND inquiry_hash=?':'')+' ORDER BY id FOR UPDATE',[...key,site.id,site.revision,...(inquiry?[hash]:[])]);
  const rows=items.length?await offers(db,key,site.channel,items.map(i=>i.listing_id),' FOR UPDATE'):[];
  const indexed=new Map(rows.map(r=>[r.id,r]));
  const listings=[],stale=[];
  for(const item of items){
    const row=indexed.get(item.listing_id);
    if(!allowed(item,row)){stale.push(item.id);continue;}
    const keyForPage=site.include_inquiries&&row.allow_inquiry?inquiryKey(key,site,row):null;
    const permitted=keyForPage&&same(hashToken(keyForPage),item.inquiry_hash);
    const visible=visibleOffer(site,row);
    if(inquiry){
      if(!permitted||!same(keyForPage,inquiry)||(prior&&(prior.id!==row.id||prior.item_id!==item.id)))return null;
      return {workspace_id:key[0],project_id:key[1],site_id:site.id,site_title:site.title,revision:site.revision,
        item_id:item.id,id:row.id,property_id:row.property_id,unit_id:row.unit_id,approved_by:row.approved_by,
        headline:visible.headline,description:visible.description,approved_rent:row.approved_rent,...disclosedCosts(row),expires_at:row.expires_at,
        allow_inquiry:1,beds:row.beds,approved_city:visible.approved_city,approved_state:visible.approved_state,
        include_area:site.include_area,include_descriptions:site.include_descriptions};
    }
    const card=publicData(visible);
    if(permitted)card.inquiry_url='/share/rental-feed/'+keyForPage+'?view=listing';
    listings.push(card);
  }
  if(stale.length)await db.run(`UPDATE pm_vacancy_items SET disabled_at=UTC_TIMESTAMP(3)
    WHERE workspace_id=? AND project_id=? AND site_id=? AND revision=? AND id IN (?)`,[...key,site.id,site.revision,stale]);
  return inquiry?null:{title:site.title,intro:site.intro,expires_at:site.expires_at.toISOString(),listings};
}

export async function publicVacancySite(token){
  if(typeof token!=='string'||!/^s[a-f0-9]{32}$/.test(token))return null;
  const hash=hashToken(token);
  const found=await one(`SELECT s.workspace_id,s.project_id,s.id FROM pm_vacancy_sites s
    JOIN projects p ON p.workspace_id=s.workspace_id AND p.id=s.project_id
    JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
    WHERE s.workspace_id=w.id AND s.project_id=p.id AND s.token_hash=? AND s.active_slot=0
      AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(3)`,[hash]);
  if(!found||!(await appsFor(found.workspace_id)).has('pm'))return null;
  return txRetry(db=>loadSite(db,[found.workspace_id,found.project_id],found.id,hash));
}

export async function vacancyInquiry(token,db=null,prior=null){
  if(typeof token!=='string'||!/^h[a-f0-9]{64}$/.test(token))return null;
  const hash=hashToken(token);
  if(db){
    if(!prior||!(await appsFor(prior.workspace_id)).has('pm'))return null;
    return loadSite(db,[prior.workspace_id,prior.project_id],prior.site_id,hash,token,prior);
  }
  const found=await one(`SELECT i.workspace_id,i.project_id,i.site_id FROM pm_vacancy_items i
    JOIN pm_vacancy_sites s ON s.workspace_id=i.workspace_id AND s.project_id=i.project_id
      AND s.id=i.site_id AND s.revision=i.revision
    JOIN projects p ON p.workspace_id=s.workspace_id AND p.id=s.project_id
    JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
    WHERE i.workspace_id=s.workspace_id AND i.project_id=s.project_id AND i.inquiry_hash=? AND i.disabled_at IS NULL
      AND s.active_slot=0 AND s.revoked_at IS NULL AND s.include_inquiries=1 AND s.expires_at>UTC_TIMESTAMP(3) LIMIT 1`,[hash]);
  if(!found||!(await appsFor(found.workspace_id)).has('pm'))return null;
  return txRetry(tx=>loadSite(tx,[found.workspace_id,found.project_id],found.site_id,hash,token));
}

export async function recordVacancyReferral(db,row,card){
  const result=await db.run(`INSERT INTO pm_vacancy_referrals (workspace_id,project_id,application_id,site_id,site_title,revision,listing_id)
    SELECT a.workspace_id,a.project_id,a.id,s.id,s.title,s.revision,i.listing_id FROM pm_applications a
    JOIN pm_vacancy_items i ON i.workspace_id=a.workspace_id AND i.project_id=a.project_id AND i.property_id=a.property_id
      AND i.unit_id=a.unit_id AND i.disabled_at IS NULL AND i.inquiry_hash<>''
    JOIN pm_vacancy_sites s ON s.workspace_id=i.workspace_id AND s.project_id=i.project_id AND s.id=i.site_id
      AND s.revision=i.revision AND s.include_inquiries=1 AND s.active_slot=0 AND s.expires_at>UTC_TIMESTAMP(3)
    WHERE a.workspace_id=? AND a.project_id=? AND a.id=? AND a.source_key='listing' AND a.redacted_at IS NULL
      AND i.id=? AND i.listing_id=? AND s.id=? AND s.revision=?`,
  [row.workspace_id,row.project_id,card,row.item_id,row.id,row.site_id,row.revision]);
  if(!result.affectedRows)missing();
}
