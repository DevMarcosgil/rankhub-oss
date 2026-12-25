import {costProjection} from './listings-costs.js';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {toCsv} from '../util/csv.js';
import {config} from '../config.js';
import {q,one} from '../db.js';
import {activity,fail,txRetry,str} from '../crm/store.js';
import {consumeRateLimit} from '../security.js';
import {withApprovedChannel,withChannel} from './listings-partner-access.js';
import {hashToken,newHexToken} from '../util/token-hash.js';
import {seal,unseal} from '../vault.js';
import {validId} from './operations-access.js';
import {linkJoin,available} from './listings-availability.js';
import {hashOffer,inquiryHash,partnerOffer,partnerReferrals} from './listings-referrals.js';
import {latestResults,reconcile,recordDelivery,mountResults} from './listings-delivery.js';
import {catalogXml} from './listings-xml.js';
import {checkPublication,recentChecks,publicationState,evidenceReference,displayReference} from './listings-checks.js';

export const channelActions=new Set(['syndicate','refresh-partner','retire','revoke-partner','verify-receipt','removed','check-publication']);
const W=s=>[s.workspaceId,s.projectId];
const binding=(ids,hash)=>'partner-feed:'+ids.join(':')+':'+hash;
const secret=config.sessionSecret||randomBytes(32);
const digest=body=>createHash('sha256').update(body).digest('hex');
const stamp=(scope,channel,rows,partner=null)=>createHmac('sha256',secret).update(JSON.stringify([
  'rental-channel',...W(scope),scope.userId,channel,partner?.id,partner?.revision,rows.map(r=>[r.id,r.unit_id,r.property_id,r.allow_inquiry,hashOffer(r)]),
])).digest('hex');
const pathFor=token=>'/share/rental-feed/'+token+'/catalog';
const missing=()=>fail(404,'Partner feed unavailable.');
const changed=()=>fail(409,'The approved inventory or partner status changed. Reload the listings and review again.');
const partnerScope='workspace_id=? AND project_id=? AND id=?';
const itemScope='workspace_id=? AND project_id=? AND channel_id=?';
const accessible=partner=>partner.active_slot===0&&!!partner.unexpired&&partner.owner_active!==0;
const ownerActive=`EXISTS (SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id AND u.workspace_id=m.workspace_id
  WHERE m.workspace_id=c.workspace_id AND m.user_id=c.approved_by AND m.role='owner'
    AND u.role='owner' AND u.deactivated_at IS NULL) AS owner_active`;
const live=partner=>accessible(partner)&&partner.status==='live';
const isCurrent=(partner,item,row)=>!!(live(partner)&&!item.disabled&&row&&item.listing_id===row.id&&
  item.unit_id===row.unit_id&&item.property_id===row.property_id&&item.content_hash===hashOffer(row));
const candidates=(db,ids,channel)=>db.all(`SELECT f.id,f.unit_id,f.property_id,f.headline,f.description,
  f.approved_rent,${costProjection},f.expires_at,f.approved_city,f.approved_state,f.allow_inquiry,u.beds ${linkJoin} WHERE f.workspace_id=? AND f.project_id=?
  AND BINARY f.channel=BINARY ? AND ${available} ORDER BY f.id DESC FOR UPDATE`,[...ids,channel]);
const readItems=(db,ids,id)=>db.all(`SELECT * FROM pm_listing_items WHERE ${itemScope} ORDER BY id FOR UPDATE`,[...ids,id]);

export async function channelDashboard(scope,active){
  const ids=W(scope);
  const groups=new Map();
  for(const row of active){
    if(!groups.has(row.channel)) groups.set(row.channel,[]);
    groups.get(row.channel).push(row);
  }
  const channels=[...groups].map(([name,offers])=>({name,offers,stamp:stamp(scope,name,offers)}));
  const partners=await q(`SELECT c.*,c.expires_at>UTC_TIMESTAMP(3) AS unexpired,${ownerActive} FROM pm_listing_channels c
    WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.id DESC`,ids);
  if(!partners.length) return {channels,partners};
  const [items,fetches,removals,checks,referrals,reports]=await Promise.all([
    q(`SELECT i.id,i.channel_id,i.external_id,i.last_fetch_id,i.unit_id,i.property_id,i.listing_id,
      i.disabled,i.content_hash,f.headline,d.listing_id delivered_id,served.headline delivered_title,h.revision fetch_revision,h.fetched_at,h.payload_format
      FROM pm_listing_items i LEFT JOIN pm_listing_feeds f
      ON f.workspace_id=i.workspace_id AND f.project_id=i.project_id AND f.id=i.listing_id
      LEFT JOIN pm_listing_fetches h ON h.workspace_id=i.workspace_id AND h.project_id=i.project_id
        AND h.channel_id=i.channel_id AND h.id=i.last_fetch_id
      LEFT JOIN pm_listing_deliveries d ON d.workspace_id=i.workspace_id AND d.project_id=i.project_id
        AND d.channel_id=i.channel_id AND d.fetch_id=i.last_fetch_id AND d.item_id=i.id
      LEFT JOIN pm_listing_feeds served ON served.workspace_id=i.workspace_id AND served.project_id=i.project_id
        AND served.id=d.listing_id AND served.unit_id=i.unit_id AND served.property_id=i.property_id
      WHERE i.workspace_id=? AND i.project_id=? ORDER BY i.id`,ids),
    q(`SELECT h.id,h.channel_id,h.fetched_at,h.inventory_count,h.withdrawal_count,h.content_hash,h.payload_format,h.revision,
      h.verified_at,h.verified_by,h.frequency FROM (SELECT workspace_id,project_id,id,channel_id,fetched_at,inventory_count,withdrawal_count,payload_format,revision,
        content_hash,verified_at,verified_by,COUNT(*) OVER (PARTITION BY channel_id) frequency,
        ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY id DESC) rn
      FROM pm_listing_fetches WHERE workspace_id=? AND project_id=?) h
      WHERE h.workspace_id=? AND h.project_id=? AND h.rn<=5 ORDER BY h.id DESC`,[...ids,...ids]),
    q(`SELECT item_id,fetch_id,channel_id,evidence,recorded_at,recorded_by FROM pm_listing_removals
       WHERE workspace_id=? AND project_id=? ORDER BY id DESC`,ids),
    recentChecks(ids),partnerReferrals(ids),latestResults(ids),
  ]);
  const byListing=new Map(active.map(row=>[row.id,row]));
  for(const p of partners){
    p.path=accessible(p)?new URL(pathFor(unseal(p.token_sealed,binding(ids,p.token_hash))),new URL(config.appUrl).origin).href:null;
    const group=live(p)?channels.find(g=>g.name===p.channel):null;
    p.group=group?{...group,stamp:stamp(scope,group.name,group.offers,p)}:null;
    p.inventory=items.filter(i=>i.channel_id===p.id).map(i=>({...i,current:isCurrent(p,i,byListing.get(i.listing_id))}));
    for(const i of p.inventory) i.monitor=publicationState(p,i,byListing.get(i.listing_id),checks.get(i.id)||[]);
    p.removals=removals.filter(r=>r.channel_id===p.id).map(displayReference);
    p.pending=p.inventory.filter(i=>!i.current&&i.last_fetch_id&&
      !p.removals.some(r=>r.item_id===i.id&&r.fetch_id===i.last_fetch_id));
    reconcile(p,reports);
    p.fetches=fetches.filter(r=>r.channel_id===p.id);
    p.referrals=referrals.filter(r=>r.channel_id===p.id);
  }
  return {channels,partners};
}

export async function partnerHistory(scope,partnerId){
  if(!validId(partnerId)) missing();
  const args=[...W(scope),Number(partnerId)];
  const partner=await one(`SELECT id FROM pm_listing_channels WHERE ${partnerScope}`,args);
  if(!partner) missing();
  const rows=await q(`SELECT id,revision,payload_format,DATE_FORMAT(fetched_at,'%Y-%m-%d %H:%i:%s.%f') AS fetched_utc,
    inventory_count,withdrawal_count,content_hash,DATE_FORMAT(verified_at,'%Y-%m-%d %H:%i:%s.%f') AS verified_utc,verified_by
    FROM pm_listing_fetches WHERE ${itemScope} ORDER BY id DESC`,args);
  const keys=['id','revision','payload_format','fetched_utc','inventory_count','withdrawal_count','content_hash','verified_utc','verified_by'];
  return {csv:toCsv(keys.map(key=>({key})),rows),filename:'partner-fetches-'+partner.id+'.csv'};
}

function selectedHomes(input,rows){
  const chosen=Array.isArray(input)?input:[input];
  if(!chosen.length||!chosen.every(validId)||new Set(chosen.map(Number)).size!==chosen.length)
    fail(400,'Select at least one home. Each home can appear only once. To remove every home, retire the feed.');
  const available=new Map(rows.map(r=>[r.id,r]));
  return chosen.map(id=>available.get(Number(id))||changed());
}

async function saveInventory(db,ids,partner,rows){
  const id=partner.id;
  const old=await readItems(db,ids,id);
  const prior=new Map(old.map(i=>[i.unit_id,i]));
  await db.run(`UPDATE pm_listing_items SET disabled=1 WHERE ${itemScope}`,[...ids,id]);
  for(const row of rows){
    const item=prior.get(row.unit_id);
    const external=item?.external_id||newHexToken();
    const inquiry=inquiryHash(ids,partner,external,row);
    if(item){
      await db.run(`UPDATE pm_listing_items SET disabled=0,listing_id=?,content_hash=?,inquiry_hash=?
        WHERE ${itemScope} AND id=? AND property_id=? AND unit_id=?`,
      [row.id,hashOffer(row),inquiry,...ids,id,item.id,row.property_id,row.unit_id]);
    }else{
      await db.run(`INSERT INTO pm_listing_items
        (workspace_id,project_id,channel_id,property_id,unit_id,listing_id,external_id,content_hash,inquiry_hash)
        VALUES (?,?,?,?,?,?,?,?,?)`,[...ids,id,row.property_id,row.unit_id,row.id,external,hashOffer(row),inquiry]);
    }
  }
}

export async function updateChannel(s,input){
  const ids=W(s);
  if(input.action!=='verify-receipt'&&input.confirm!=='yes') fail(400,'Review and confirm this partner action.');
  return txRetry(async db=>{
    if(input.action==='syndicate'){
      const name=str(input.partner,{min:1,max:90,label:'Partner name'});
      const channel=str(input.channel,{min:1,max:60,label:'Channel'});
      if(!['7','14','30'].includes(input.duration)) fail(400,'Choose a partner access period.');
      const all=await candidates(db,ids,channel);
      if(!all.length||input.stamp!==stamp(s,channel,all)) changed();
      const rows=selectedHomes(input.listings,all);
      const token=newHexToken(),hash=hashToken(token);
      const area=input.areas==='yes'?1:0,inquiries=input.inquiries==='yes'?1:0;
      if((area&&!rows.some(r=>r.approved_city))||(inquiries&&!rows.some(r=>r.allow_inquiry))) changed();
      let created;
      try{
        created=await db.run(`INSERT INTO pm_listing_channels (workspace_id,project_id,channel,partner,
          approved_by,expires_at,token_hash,token_sealed,include_area,include_inquiries) VALUES (?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? DAY),?,?,?,?)`,
        [...ids,channel,name,s.userId,Number(input.duration),hash,JSON.stringify(seal(token,binding(ids,hash))),area,inquiries]);
      }catch(e){
        if(e.code==='ER_DUP_ENTRY') fail(409,'A feed exists for this partner. Refresh it or revoke its access first.');
        throw e;
      }
      await saveInventory(db,ids,{id:created.insertId,revision:1,include_area:area,include_inquiries:inquiries},rows);
      await activity(db,s,'pm.catalog.approved',created.insertId,rows.length+' listings · area '+area+' · inquiries '+inquiries);
      return;
    }
    if(!validId(input.partnerId)) missing();
    const id=Number(input.partnerId);
    const partner=await db.get(`SELECT c.*,c.expires_at>UTC_TIMESTAMP(3) AS unexpired,${ownerActive} FROM pm_listing_channels c
      WHERE ${partnerScope} FOR UPDATE`,[...ids,id]);
    if(!partner) missing();
    if(input.action==='verify-receipt'){
      const code=str(input.code,{min:1,max:32,label:'Partner receipt'}).toLowerCase();
      const result=await db.run(`UPDATE pm_listing_fetches SET verified_at=UTC_TIMESTAMP(3),verified_by=?
        WHERE ${itemScope} AND receipt_hash=? AND verified_at IS NULL`,[s.userId,...ids,id,hashToken(code)]);
      if(!result.affectedRows) fail(409,'No unverified fetch matched this receipt for this partner.');
      await activity(db,s,'pm.catalog.verified',id,'Receipt returned');
      return;
    }
    if(input.action==='removed'){
      const evidence=evidenceReference(input.evidence);
      if(!validId(input.item)||!validId(input.fetchId)) changed();
      const item=await db.get(`SELECT * FROM pm_listing_items WHERE ${itemScope} AND id=? FOR UPDATE`,[...ids,id,input.item]);
      if(!item||item.last_fetch_id!==Number(input.fetchId)) changed();
      const rows=await candidates(db,ids,partner.channel);
      if(isCurrent(partner,item,rows.find(r=>r.id===item.listing_id))) changed();
      // A later reversal of a vacancy or price change cannot reactivate a confirmed removal.
      await db.run(`UPDATE pm_listing_items SET disabled=1 WHERE ${itemScope} AND id=?`,[...ids,id,item.id]);
      try{
        await db.run(`INSERT INTO pm_listing_removals
          (workspace_id,project_id,channel_id,item_id,fetch_id,evidence,recorded_by) VALUES (?,?,?,?,?,?,?)`,
        [...ids,id,item.id,item.last_fetch_id,evidence,s.userId]);
      }catch(e){
        if(e.code==='ER_DUP_ENTRY') changed();
        throw e;
      }
      await activity(db,s,'pm.catalog.removed',id,'Removal evidence recorded for item #'+item.id);
      return;
    }
    if(!validId(input.revision)||Number(input.revision)!==partner.revision||partner.active_slot!==0) changed();
    if(input.action==='check-publication'){
      if(!live(partner)||!validId(input.item)) changed();
      const rows=await candidates(db,ids,partner.channel);
      const item=await db.get(`SELECT * FROM pm_listing_items WHERE ${itemScope} AND id=? FOR UPDATE`,[...ids,id,input.item]);
      const offer=rows.find(row=>row.id===item?.listing_id);
      if(!item||!isCurrent(partner,item,offer)) changed();
      return checkPublication(db,s,input,partner,item,offer);
    }else if(input.action==='refresh-partner'){
      if(!live(partner)) changed();
      const rows=await candidates(db,ids,partner.channel);
      if(!rows.length||input.stamp!==stamp(s,partner.channel,rows,partner)) changed();
      const chosen=selectedHomes(input.listings,rows);
      await saveInventory(db,ids,{...partner,revision:partner.revision+1},chosen);
      await db.run(`UPDATE pm_listing_channels SET revision=revision+1,approved_by=?,approved_at=UTC_TIMESTAMP(3)
        WHERE ${partnerScope}`,[s.userId,...ids,id]);
    }else if(input.action==='retire'){
      if(!live(partner)) changed();
      await db.run(`UPDATE pm_listing_channels SET status='retiring',retired_at=UTC_TIMESTAMP(3),
        revision=revision+1 WHERE ${partnerScope}`,[...ids,id]);
    }else if(input.action==='revoke-partner'){
      await db.run(`UPDATE pm_listing_channels SET status='revoked',revoked_at=UTC_TIMESTAMP(3),active_slot=id,
        revision=revision+1,token_sealed='' WHERE ${partnerScope}`,[...ids,id]);
    }else fail(400,'Choose a partner action.');
    await activity(db,s,'pm.catalog.'+input.action,id,'Partner feed updated');
  });
}

async function composeCatalog(db,ids,p,format){
  const rows=live(p)?await candidates(db,ids,p.channel):[];
  const offers=new Map(rows.map(row=>[row.id,row]));
  const items=await readItems(db,ids,p.id);
  const listings=[],withdrawn=[],offered=[],stale=[];
  for(const item of items){
    const row=offers.get(item.listing_id);
    if(isCurrent(p,item,row)){
      listings.push(partnerOffer(ids,p,item,row));
      offered.push(item.id);
    }else{
      if(item.last_fetch_id) withdrawn.push(item.external_id);
      if(!item.disabled) stale.push(item.id);
    }
  }
  const catalog={version:1,mode:'replace',expires_at:new Date(p.expires_at).toISOString(),listings,withdrawn};
  const body=format==='xml'?catalogXml(catalog):JSON.stringify(catalog);
  return {body,items,offered,stale,count:listings.length,removed:withdrawn.length};
}

export async function previewCatalog(s,{partnerId,format}){
  if(!validId(partnerId))missing();
  if(format!=='json'&&format!=='xml')fail(400,'Choose JSON or XML.');
  return withApprovedChannel(W(s),Number(partnerId),null,async(db,ids,p)=>{
    const {body}=await composeCatalog(db,ids,p,format);
    return {preview:body,format,filename:'preview-'+p.id+'-'+p.revision+'.'+format};
  });
}

async function serveCatalog(token,format){
  return withChannel(token,async(db,ids,p)=>{
    const {body,items,offered,stale,count,removed}=await composeCatalog(db,ids,p,format);
    const checksum=digest(body);
    const receipt=newHexToken();
    const result=await db.run(`INSERT INTO pm_listing_fetches
      (workspace_id,project_id,channel_id,revision,inventory_count,withdrawal_count,content_hash,receipt_hash,payload_format)
      VALUES (?,?,?,?,?,?,?,?,?)`,[...ids,p.id,p.revision,count,removed,checksum,hashToken(receipt),format]);
    await recordDelivery(db,ids,p.id,result.insertId,items,offered);
    if(offered.length) await db.run(`UPDATE pm_listing_items SET last_fetch_id=?
      WHERE ${itemScope} AND id IN (?)`,[result.insertId,...ids,p.id,offered]);
    if(stale.length) await db.run(`UPDATE pm_listing_items SET disabled=1
      WHERE ${itemScope} AND id IN (?)`,[...ids,p.id,stale]);
    return {body,checksum,receipt};
  });
}

export function mountCatalog(app){
  mountResults(app,withChannel);
  app.get('/share/rental-feed/:token/catalog',{exposeHeadRoute:false},async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer')
      .header('X-Robots-Tag','noindex, nofollow').header('X-Frame-Options','DENY');
    if(!await consumeRateLimit('rental-catalog:'+req.ip,{limit:240,seconds:900}))
      return reply.header('Retry-After','900').code(429).send({error:'Rate limited'});
    try{
      const format=req.query.format??'json';
      if(format!=='json'&&format!=='xml') return reply.code(400).send({error:'Choose json or xml.'});
      const {body,checksum,receipt}=await serveCatalog(req.params.token,format);
      return reply.header('ETag','"'+checksum+'"').header('X-RankHub-Receipt',receipt)
        .header('X-Content-Type-Options','nosniff')
        .type('application/'+format+'; charset=utf-8').send(body);
    }catch(e){
      if(e.crm&&e.statusCode===404) return reply.code(404).send({error:'Partner feed unavailable.'});
      throw e;
    }
  });
}
