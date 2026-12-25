import {q,one} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {can,consumeRateLimit} from '../security.js';
import {appsFor} from '../entitlements.js';
import {hashToken,newHexToken} from '../util/token-hash.js';
import {seal,unseal} from '../vault.js';
import {createCard,identity} from './applications.js';
import {businessDay,businessTime} from '../field/store.js';
import {validId} from './operations-access.js';
import {mountWorkspace} from './workspace.js';
import {vacant} from './leasing-desk.js';
import {linkJoin,available,publicData,broadArea,unsafeRentalText} from './listings-availability.js';
import {approvedCosts,costColumns,costProjection,costKeys,disclosedCosts} from './listings-costs.js';
import {referralOffer,recordReferral} from './listings-referrals.js';
import {channelActions,channelDashboard,partnerHistory,previewCatalog,updateChannel,mountCatalog} from './listings-syndication.js';
import {siteActions,updateSite,vacancyDashboard,vacancyInquiry,recordVacancyReferral} from './vacancy-sites.js';
import {mountVacancyPages} from './vacancy-pages.js';
import {resultHistory} from './listings-delivery.js';
import {checkHistory} from './listings-checks.js';
import {toCsv} from '../util/csv.js';

const must=(input,max)=>{
  if(typeof input!=='string'||!input.trim()||input.length>max) fail(400,'Enter the channel, headline and public description within the limits shown.');
  return input.trim();
};
const binding=(ids,hash)=>'rental-feed:'+ids.join(':')+':'+hash;
async function approve(ids,user,input){
  if(!validId(input.unit)||!validId(input.revision)||!validId(input.price)||input.confirm!=='yes'||
    !['7','14','30'].includes(input.duration)) fail(400,'Review the selected listing, price and duration before approving.');
  const costs=approvedCosts(input);
  const label=must(input.headline,120),description=must(input.description,1200),channel=must(input.channel,60);
  if(unsafeRentalText(label)||unsafeRentalText(description))
    fail(400,'Remove private links, codes and control characters from the public headline and description.');
  const token=newHexToken(),hash=hashToken(token);
  return txRetry(async db=>{
    const unit=await db.get(`SELECT u.property_id,p.city,p.state FROM pm_units u JOIN pm_properties p ON p.workspace_id=u.workspace_id
      AND p.project_id=u.project_id AND p.id=u.property_id WHERE u.workspace_id=? AND u.project_id=? AND u.id=?
      AND u.revision=? AND u.market_rent_cents=? AND `+vacant+' FOR UPDATE',[...ids,input.unit,input.revision,input.price]);
    if(!unit) fail(409,'This unit or price changed. Check its availability before approving.');
    const area=input.area==='yes'?broadArea(unit):null;
    if(input.area==='yes'&&(!area||input.city!==area.city||input.state!==area.state))
      fail(409,'The city or state changed. Review the location before approving it.');
    if(input.confirm_costs!=='yes'){
      const prior=await db.get(`SELECT ${costProjection} FROM pm_listing_feeds f WHERE f.workspace_id=? AND f.project_id=?
        AND f.unit_id=? AND f.channel=? AND f.active_slot=0 FOR UPDATE`,[...ids,input.unit,channel]);
      if(prior&&costColumns.some(k=>prior[k]!=null))
        fail(409,'This listing already shows costs. Enter the current amounts or confirm that you intend to leave all costs undisclosed.');
    }
    await db.run(`UPDATE pm_listing_feeds SET active_slot=id,revoked_at=UTC_TIMESTAMP(3),revoked_by=?
      WHERE workspace_id=? AND project_id=? AND unit_id=? AND channel=? AND active_slot=0`,[user,...ids,input.unit,channel]);
    const created=await db.run(`INSERT INTO pm_listing_feeds
      (workspace_id,project_id,property_id,unit_id,unit_revision,channel,headline,description,approved_rent,
       approved_by,expires_at,token_hash,token_sealed,allow_inquiry,approved_city,approved_state,${costColumns.join(',')})
       VALUES (?,?,?,?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? DAY),?,?,?,?,?,?,?,?,?)`,
      [...ids,unit.property_id,input.unit,input.revision,channel,label,description,input.price,user,
        Number(input.duration),hash,JSON.stringify(seal(token,binding(ids,hash))),input.page==='yes'?1:0,area?.city||'',area?.state||'',...costs]);
    await activity(db,{workspaceId:ids[0],projectId:ids[1],userId:user},'pm.feed.approved',created.insertId,
      'Channel approved · area '+(area?'on':'off')+' · inquiries '+(input.page==='yes'?'on':'off')+' · cost disclosures '+costs.filter(n=>n!==null).length);
  });
}

// The unit and approved listing are already locked. A retry must match the
// original public source, not just a guest card manually tagged "listing".
// Direct links have their listing ID in the anonymous consent event. The two
// referral types also store an immutable record of the exact approved version.
async function recentInquiry(db,row,email,origin){
  const source=row.site_id
    ? {table:'pm_vacancy_referrals',where:'r.site_id=? AND r.revision=? AND r.listing_id=?',
      args:[row.site_id,row.revision,row.id]}
    : row.channel_id
      ? {table:'pm_listing_referrals',where:'r.channel_id=? AND r.revision=? AND r.item_id=? AND r.listing_id=?',
        args:[row.channel_id,row.revision,row.item_id,row.id]}
      : {table:'pm_application_history',where:'r.user_id IS NULL AND r.action_label LIKE ?',args:[origin+' · follow up %']};
  return db.get(`SELECT a.id FROM pm_applications a JOIN pm_applicants c
    ON c.workspace_id=a.workspace_id AND c.project_id=a.project_id AND c.application_id=a.id AND c.position_no=1
    JOIN ${source.table} r ON r.workspace_id=a.workspace_id AND r.project_id=a.project_id AND r.application_id=a.id
    WHERE a.workspace_id=? AND a.project_id=? AND a.property_id=? AND a.unit_id=? AND BINARY c.email=BINARY ?
      AND a.source_key='listing' AND a.stage NOT IN ('closed','drafted') AND a.redacted_at IS NULL
      AND a.created_at>=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 DAY) AND ${source.where} LIMIT 1 FOR UPDATE`,
  [row.workspace_id,row.project_id,row.property_id,row.unit_id,email,...source.args]);
}

export function mountListings(app){
  mountCatalog(app);
  mountVacancyPages(app);
  mountWorkspace(app,{slug:'listings',title:'Rental listing feeds',
    access:({req,grants,rights,financial})=>req.auth.user.role==='owner'&&can(req.auth,'publish')&&financial&&
      rights.editLeases&&rights.edit&&!grants.has('properties.assigned_only'),
    async run({scope,base,input,post}){
      const ids=[scope.workspaceId,scope.projectId];
      if(post){
        if(siteActions.has(input.action)){
          const saved=await updateSite(scope,input);
          return {redirect:base+'#rental-site-'+saved.id};
        }
        if(channelActions.has(input.action)){
          await updateChannel(scope,input);
          if(input.action==='check-publication') return {redirect:base+'#publication-'+input.item};
          return {redirect:base+'#partners'};
        }
        if(input.action==='publish') await approve(ids,scope.userId,input);
        else if(input.action==='withdraw'&&validId(input.listing)){
          await txRetry(async db=>{
            const result=await db.run(`UPDATE pm_listing_feeds SET active_slot=id,revoked_at=UTC_TIMESTAMP(3),revoked_by=?
            WHERE workspace_id=? AND project_id=? AND id=? AND active_slot=0`,[scope.userId,...ids,input.listing]);
            if(!result.affectedRows) fail(404,'Active listing not found.');
            await activity(db,scope,'pm.feed.withdrawn',Number(input.listing),'Channel withdrawn');
          });
        }else fail(400,'Choose a listing action.');
        return {redirect:base+'#feeds'};
      }
      if(input.download==='preview') return previewCatalog(scope,input);
      if(input.download==='partner-history') return partnerHistory(scope,input.partnerId);
      if(input.download==='partner-results') return resultHistory(scope,input.partnerId);
      if(input.download==='checks') return checkHistory(scope,input.partnerId);
      const records=await q(`SELECT f.id,f.unit_id,f.property_id,f.allow_inquiry,f.headline,f.description,f.approved_rent,${costProjection},f.channel,f.token_hash,f.token_sealed,
        f.expires_at,f.approved_city,f.approved_state,u.label,u.beds,p.name property,(`+available+') current_offer '+linkJoin+
        ' WHERE f.workspace_id=? AND f.project_id=? AND f.active_slot=0 ORDER BY f.id DESC',ids);
      for(const row of records)Object.assign(row,disclosedCosts(row));
      const active=records.filter(row=>row.current_offer);
      if(input.download==='csv'){
        const keys=['headline','description','rent_cents','currency','period','bedrooms','expires_at'];
        if(active.some(row=>row.approved_city)) keys.push('city','state');
        if(active.some(row=>costColumns.some(k=>row[k]!=null)))keys.push(...costKeys);
        return {csv:toCsv(keys.map(key=>({key})),active.map(publicData)),filename:'available-rentals.csv'};
      }
      const units=await q(`SELECT u.id,u.label,u.revision,u.market_rent_cents,u.beds,p.name property,p.city,p.state
        FROM pm_units u JOIN pm_properties p ON p.id=u.property_id AND p.workspace_id=u.workspace_id AND p.project_id=u.project_id
        WHERE p.workspace_id=? AND p.project_id=? AND u.market_rent_cents>0 AND `+vacant+' ORDER BY p.name,u.label',ids);
      const feeds=records.map(row=>({...row,link:row.current_offer?'/share/rental-feed/'+unseal(row.token_sealed,binding(ids,row.token_hash)):null}));
      const [partners,directories]=await Promise.all([channelDashboard(scope,active),vacancyDashboard(scope,active)]);
      return {feeds,units,broadArea,businessTime,live:active.length,...partners,...directories};
    }
  });
  async function listing(req,reply){
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer').header('X-Robots-Tag','noindex, nofollow');

    reply.header('X-Frame-Options','DENY');
    const post=req.method==='POST';
    const page=req.query.view==='listing';
    if(!await consumeRateLimit('pm-listing:'+req.method+':'+req.ip,{limit:post?18:300,seconds:900})){
      reply.header('Retry-After','900').code(429);
      if(!page)return reply.send({error:'Rate limited'});
      return reply.view('pm/vacancy-unavailable.ejs',{title:post?'Your inquiry was not sent':'Please wait before opening this rental',
        base:null,limited:true});
    }
    const missing=()=>page?reply.code(404).view('pm/rental-page.ejs',{title:'Rental unavailable',customerDoc:true,embed:true,offer:null},
      {layout:'layout-public.ejs'}):reply.code(404).send({error:'Unavailable'});
    if(post&&!page) return missing();
    const token=req.params.token;
    const referral=page&&/^i[a-f0-9]{64}$/.test(token);
    const directory=page&&/^h[a-f0-9]{64}$/.test(token);
    if(!directory&&!referral&&!/^[a-f0-9]{32}$/.test(token)) return missing();
    const hash=hashToken(token);
    const row=directory?await vacancyInquiry(token):referral?await referralOffer({get:one},token):await one(`SELECT f.workspace_id,f.project_id,f.id,f.headline,f.description,f.allow_inquiry,
      f.approved_rent,${costProjection},f.expires_at,f.approved_city,f.approved_state,u.beds `+linkJoin+' WHERE f.token_hash=? AND '+available,[hash]);
    if(!row||(page&&!row.allow_inquiry)||!(await appsFor(row.workspace_id)).has('pm')) return missing();
    const offer=publicData(row);
    if((directory||referral)&&!row.include_area){delete offer.city;delete offer.state;}
    if(!page) return reply.send(offer);
    const locals={title:'Available rental',customerDoc:true,embed:true,offer,problem:null,saved:false};
    if(post){
      try{
        const input=req.body||{};
        if(input.consent!=='yes') fail(400,'Confirm that the leasing office can reply to this inquiry by email.');
        const person=identity(input);
        await txRetry(async db=>{
          // Recheck the exact approved terms while holding the unit and feed lock.
          const current=directory?await vacancyInquiry(token,db,row):referral?await referralOffer(db,token,row):await db.get('SELECT f.workspace_id,f.project_id,f.id,f.property_id,f.unit_id,f.approved_by '+linkJoin+
            ' WHERE f.workspace_id=? AND f.project_id=? AND f.id=? AND f.token_hash=? AND f.allow_inquiry=1 AND '+available+' FOR UPDATE',
            [row.workspace_id,row.project_id,row.id,hash]);
          if(!current) fail(404,'Listing unavailable.');
          const source=directory?'Rental website #'+current.site_id:referral?'Partner feed #'+current.channel_id:'Public listing #'+row.id;
          const publicOrigin=source+' · permission to reply by email';
          // Same response for retries. Never reveal an existing person's status or update their information.
          if(!await recentInquiry(db,current,person.email,publicOrigin)){
            const card=await createCard(db,{workspaceId:row.workspace_id,projectId:row.project_id,userId:current.approved_by},
              {...person,unit:current.unit_id,source:'listing',due:businessDay().date},{publicOrigin});
            if(directory)await recordVacancyReferral(db,current,card.id);
            if(referral) await recordReferral(db,current,card.id);
          }
        });
        locals.saved=true;
      }catch(e){
        if(!e.crm) throw e;
        if(e.statusCode===404) return missing();
        reply.code(e.statusCode);
        locals.problem=e.message;
      }
    }
    return reply.view('pm/rental-page.ejs',locals,{layout:'layout-public.ejs'});
  }
  app.get('/share/rental-feed/:token',listing);
  app.post('/share/rental-feed/:token',{bodyLimit:8192,config:{rawMultipart:true}},listing);
}
