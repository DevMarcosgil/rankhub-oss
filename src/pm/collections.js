import {createHash,createHmac,randomBytes} from 'node:crypto';
import {q} from '../db.js';
import {config} from '../config.js';
import {fail,activity,str,txRetry} from '../crm/store.js';
import {can} from '../security.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {hashToken} from '../util/token-hash.js';
import {pmRights,validId} from './operations-access.js';
import {permissionsFor} from '../field/team.js';
import {rosContext} from '../ui/roles.js';
import {canReviewRent} from './rent-review-routes.js';
import {propertyFilterSql} from './access.js';
import {addDays,LIVE_LEASE} from './leases.js';
import {invoiceSource,scheduleRows,track} from './installments.js';
import {readRentReview} from './rent-review.js';

export const eventKinds={sequence:'Scheduled portal reminders',reminder:'Rent reminder',deferral:'Proposed later date',plan:'Proposed installments',pause:'Staff pause'};
export const eventStates={scheduled:'Scheduled',stopped:'Stopped',pending:'Awaiting response',acknowledged:'Acknowledged',declined:'Declined',
  withdrawn:'Withdrawn',posted:'Posted',paused:'Paused',resumed:'Resumed'};
export const acknowledgement='I am the tenant billed for this rent. I reviewed these proposed dates and amounts. My typed name records my response only. It does not change my lease, invoice deadlines, fees or legal rights.';
const reminder='Please review your rent invoices in the resident portal. Contact the office about any question, payment already made or need for assistance. This is a courtesy reminder.';
const invitation='The office has a proposed rent schedule for review. The billed tenant can review it under Rent message preferences with a separate private code. Please contact the office for help. Current lease and invoice dates still apply.';
const key=config.sessionSecret||randomBytes(32);
const digest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const sign=data=>createHmac('sha256',key).update(JSON.stringify(data)).digest('hex');
const W=s=>[s.workspaceId,s.projectId];
const scopeSql='workspace_id=? AND project_id=? AND property_id=? AND lease_id=?';
const fieldNames=`id,created_at,created_by,posted_on,kind,state,oldest_doc,hold_until,respond_by,responded_at,
  respondent_id,signed_name,signed_hash,offer_json,snapshot_hash,cleared_at,cleared_by`;
const active=(r,day)=>r.state==='pending'||(['paused','acknowledged'].includes(r.state)&&fmtDate(r.hold_until)>=day);
const stale=()=>fail(409,'The schedule, household, consent or balance changed. Review the current details before continuing.');
const unavailable=()=>fail(409,'This proposal or code is unavailable. Please contact the office.');
const gone=()=>fail(404,'Current resident portal not found.');
const liveSql=`l.status IN (?) AND l.start_on<=? AND (l.end_on IS NULL OR l.end_on>=?)
  AND (l.move_out_on IS NULL OR l.move_out_on>=?) AND p.archived_at IS NULL`;
const current=day=>[LIVE_LEASE,day,day,day];
const dayDiff=(a,b)=>(Date.parse(a)-Date.parse(b))/86400000;
function untilDate(v,day){
  if(typeof v!=='string'||!v||dateOf(v,'Target date')<=day||dateOf(v)>addDays(day,90))
    fail(400,'Choose a date from tomorrow through the next 90 days.');
  return dateOf(v);
}
function reminderStep(history,oldest,day){
  if(!oldest) return null;
  // Count a scheduled window once when it starts, even if nobody visits the portal.
  // A cancellation prevents later windows from consuming the remaining allowance.
  const sent=history.filter(r=>r.kind==='reminder');
  for(const row of history.filter(r=>r.kind==='sequence')){
    const last=row.cleared_at?businessDay(row.cleared_at).date:day;
    for(const date of JSON.parse(row.offer_json).dates){
      if(date<=day&&date<=last) sent.push({oldest_doc:row.oldest_doc,posted_on:date});
    }
  }
  sent.sort((a,b)=>fmtDate(b.posted_on).localeCompare(fmtDate(a.posted_on)));
  const count=sent.filter(r=>r.oldest_doc===oldest.docId).length;
  if(count>=3) return null;
  const threshold=addDays(oldest.due,[1,8,15][count]);
  const due=sent.length?[threshold,addDays(fmtDate(sent[0].posted_on),7)].sort().pop():threshold;
  return {due,dueNow:due<=day,step:count+1};
}

async function queue(s){
  const {rows,today}=await readRentReview(s,{view:'late',kind:'rent'});
  const vis=await propertyFilterSql(s,'p.id');
  const list=await q(`SELECT l.id,p.name AS property,u.label AS unit,k.id AS link_id,
      IF(c.opted_in=1 AND r.enabled=1 AND c.revision=r.channel_revision,1,0) AS subscribed
    FROM pm_leases l JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    LEFT JOIN pm_portal_links k ON k.lease_id=l.id AND k.kind='tenant' AND k.workspace_id=l.workspace_id
      AND k.project_id=l.project_id AND k.revoked_at IS NULL
    LEFT JOIN pm_resident_channels c ON c.workspace_id=l.workspace_id AND c.project_id=l.project_id
      AND c.property_id=l.property_id AND c.lease_id=l.id AND c.link_id=k.id
    LEFT JOIN pm_collection_consents r ON r.workspace_id=l.workspace_id AND r.project_id=l.project_id
      AND r.property_id=l.property_id AND r.lease_id=l.id AND r.link_id=k.id
    WHERE l.workspace_id=? AND l.project_id=? AND ${liveSql}${vis.sql}`,[...W(s),...current(today),...vis.args]);
  const invoiceByLease=new Map(rows.map(row=>[row.id,row]));
  const ids=list.map(row=>row.id);
  const events=ids.length?await q(`SELECT lease_id,kind,state,hold_until,posted_on FROM pm_collection_events
    WHERE workspace_id=? AND project_id=? AND lease_id IN (?) ORDER BY id DESC`,[...W(s),ids]):[];
  const latest=new Map();
  for(const row of events) if(!latest.has(row.lease_id)) latest.set(row.lease_id,row);
  const items=[];
  for(const row of list){
    const bill=invoiceByLease.get(row.id);
    const prior=latest.get(row.id);
    if(!bill&&!prior) continue;
    const paused=prior&&active(prior,today);
    const note=paused?eventStates[prior.state]:prior?.state==='scheduled'&&fmtDate(prior.hold_until)>=today?'Review scheduled reminders':!bill?'No overdue rent':!row.subscribed?'No consent':
      prior?.kind==='reminder'&&dayDiff(today,fmtDate(prior.posted_on))<7?'Waiting period':'Review balance';
    items.push({...row,note,overdue:bill?.overdue||0,oldest:bill?.oldest||0});
  }
  return {today,items:items.sort((a,b)=>b.oldest-a.oldest||b.overdue-a.overdue||a.id-b.id)};
}

// Lease, portal and both consent revisions are checked in the transaction that publishes or receives the response.
async function context(db,s,id,today,vis,lock,link=null){
  const lease=await db.get(`SELECT l.id,l.property_id AS propertyId,l.unit_id,l.status,l.revision,l.rent_cents AS rentCents,
      l.deposit_cents AS depositCents,l.end_on,l.move_out_on,p.name AS property,u.label AS unit
    FROM pm_leases l JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=p.id
    WHERE l.workspace_id=? AND l.project_id=? AND l.id=? AND ${liveSql}${vis.sql}${lock}`,
    [...W(s),id,...current(today),...vis.args]);
  if(!lease) return gone();
  const portal=await db.get(`SELECT id,token_hash FROM pm_portal_links WHERE workspace_id=? AND project_id=? AND lease_id=?
    AND kind='tenant' AND revoked_at IS NULL ORDER BY id DESC LIMIT 1${lock}`,[...W(s),id]);
  if(link&&(!portal||link.id!==portal.id||portal.token_hash!==hashToken(link.token))) return gone();
  const ids=[...W(s),lease.propertyId,id];
  const recipient=[...ids,portal?.id||0];
  const inbox=await db.get(`SELECT revision,opted_in FROM pm_resident_channels
    WHERE ${scopeSql} AND link_id=?${lock}`,recipient);
  const consent=await db.get(`SELECT enabled,channel_revision,revision FROM pm_collection_consents
    WHERE ${scopeSql} AND link_id=?${lock}`,recipient);
  const opted=!!inbox?.opted_in;
  const subscribed=opted&&!!consent?.enabled&&inbox.revision===consent.channel_revision;
  return {lease,ids,recipient,opted,subscribed,channel:inbox?.revision,consent:consent?.revision,linkId:portal?.id};
}

async function financialSnapshot(db,ctx,today,lock){
  const {lease,ids,recipient,channel,consent}=ctx;
  const latestPlan=await db.get(`SELECT id,active_slot,opened_on,opening_json FROM pm_installment_plans
    WHERE ${scopeSql} ORDER BY id DESC LIMIT 1${lock}`,ids);
  const plan=latestPlan?.active_slot===1?latestPlan:null;
  const {total,covered,current:invoices,excluded}=await invoiceSource(db,ids.slice(0,2),lease,today,lock);
  const tenant=await db.get(`SELECT c.id,c.name FROM pm_lease_parties m
    JOIN crm_contacts c ON c.id=m.contact_id AND c.workspace_id=m.workspace_id AND c.project_id=m.project_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.lease_id=? AND m.role='tenant'
      AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL ORDER BY m.id LIMIT 1${lock}`,
    [ids[0],ids[1],lease.id]);
  const eligible=!!tenant&&total>0&&!excluded&&covered.every(row=>row.contact===tenant.id);
  let targets=[];
  if(plan){
    const opening=JSON.parse(plan.opening_json);
    const progress=track({opening,opened:fmtDate(plan.opened_on)},invoices,today);
    if(!progress.review&&opening.total-progress.matched===total&&
        covered.every(row=>opening.covered.some(c=>c.docId===row.docId&&c.id===row.id)))
      targets=scheduleRows(opening.schedule,progress,today).filter(row=>row.left>0).map(row=>({due:row.due,amount:row.left}));
  }
  const oldest=covered.slice().sort((a,b)=>a.due.localeCompare(b.due)||a.id-b.id)[0];
  const snapshot=digest([recipient,channel,consent,lease,tenant,covered,excluded,plan?.id,targets]);
  return {total,excluded,eligible,tenant,hasPlan:!!plan,latestPlan:latestPlan?.id||0,targets,snapshot,oldest};
}

function proposal(m,body,day){
  if(!m.subscribed||!m.eligible||m.hold||m.series) fail(409,'Check the current tenant, consent, invoices and pause status before posting.');
  const kind=body.kind;
  if(kind==='sequence'){
    if(m.hasPlan||!m.next) fail(409,'Check the installment plan or reminder limit first.');
    const start=day>m.next.due?day:m.next.due;
    const end=[fmtDate(m.lease.end_on),fmtDate(m.lease.move_out_on)].filter(Boolean).sort()[0];
    const dates=Array.from({length:4-m.next.step},(_,i)=>addDays(start,i*7)).filter(date=>!end||date<=end);
    if(!dates.length) fail(409,'The next reminder falls after move-out.');
    const until=[addDays(dates.at(-1),2),end].filter(Boolean).sort()[0];
    return {kind,body:reminder,dates,until,total:m.total,latestPlan:m.latestPlan};
  }
  if(kind==='reminder'){
    if(m.hasPlan||!m.next?.dueNow) fail(409,'This reminder is on hold or outside the review schedule.');
    return {kind,body:reminder,step:m.next.step};
  }
  let schedule;
  if(kind==='deferral'){
    if(m.hasPlan) fail(409,'An installment schedule is already open. Review it before proposing a later date.');
    schedule=[{due:untilDate(body.until,day),amount:m.total}];
  }else if(kind==='plan'){
    if(!m.hasPlan||!m.targets.length||m.targets[0].due<=day) fail(409,'Review the current installment plan and its future targets first.');
    schedule=m.targets;
  }else fail(400,'Choose a proposal type.');
  const until=schedule.at(-1).due;
  const leaseEnd=[fmtDate(m.lease.move_out_on),fmtDate(m.lease.end_on)].filter(Boolean).sort()[0];
  if(leaseEnd&&until>leaseEnd) fail(409,'The proposed dates extend past this household’s lease or move-out.');
  return {kind,body:invitation,schedule,until,respondBy:[addDays(day,7),addDays(schedule[0].due,-1)].sort()[0],
    total:m.total,acknowledgement};
}

export async function staffCollections(ctx){
  const {input,post,base,scope:s,req}=ctx;
  const publish=can(req.auth,'publish');
  if(!post&&input.lease===undefined) return {lease:null,...await queue(s)};
  if(!validId(input.lease)||post&&req.query.lease!==undefined&&String(req.query.lease)!==String(input.lease))
    fail(400,'Choose a single lease.');
  const id=Number(input.lease);
  const vis=await propertyFilterSql(s,'p.id');
  const detail=base+'&lease='+id;
  const lock=post?' FOR UPDATE':'';
  return txRetry(async db=>{
    const today=businessDay().date;
    const channel=await context(db,s,id,today,vis,lock);
    const history=await db.all(`SELECT ${fieldNames} FROM pm_collection_events
      WHERE ${scopeSql} ORDER BY id DESC${lock}`,channel.ids);
    const hold=history.find(row=>active(row,today));
    const financial=await financialSnapshot(db,channel,today,lock);
    const next=reminderStep(history,financial.oldest,today);
    const series=history.find(r=>r.state==='scheduled'&&fmtDate(r.hold_until)>=today);
    const seriesCurrent=series&&channel.subscribed&&financial.eligible&&!financial.hasPlan&&series.snapshot_hash===financial.snapshot
      &&JSON.parse(series.offer_json).latestPlan===financial.latestPlan;
    const model={...channel,...financial,series,seriesCurrent,today,detail,publish,history,hold,next,preview:null,privateCode:null};
    if(!post) return model;
    const {action}=input;
    if(action==='stop-series'||(series&&action==='pause')){
      if(!series||action==='stop-series'&&(!validId(input.event)||Number(input.event)!==series.id)) stale();
      await db.run(`UPDATE pm_collection_events SET state='stopped',cleared_at=NOW(3),cleared_by=?
        WHERE ${scopeSql} AND id=? AND state='scheduled'`,[s.userId,...channel.ids,series.id]);
      await activity(db,s,'pm.collections.stopped',id,'Schedule #'+series.id);
      if(action==='stop-series') return {redirect:detail};
    }
    if(action==='pause'){
      if(hold) fail(409,'There is already a pause or proposal to review.');
      const date=untilDate(input.until,today);
      await db.run(`INSERT INTO pm_collection_events (workspace_id,project_id,property_id,lease_id,created_by,
        posted_on,kind,state,hold_until) VALUES (?,?,?,?,?,?,'pause','paused',?)`,[...channel.ids,s.userId,today,date]);
      await activity(db,s,'pm.collections.paused',id,date);
      return {redirect:detail};
    }
    if(action==='resume'||action==='withdraw'){
      if(!hold||!validId(input.event)||hold.id!==Number(input.event)||hold.state!==(action==='resume'?'paused':'pending')) stale();
      const state=action==='resume'?'resumed':'withdrawn';
      await db.run(`UPDATE pm_collection_events SET state=?,code_hash=NULL,cleared_at=NOW(3),cleared_by=?
        WHERE ${scopeSql} AND id=?`,[state,s.userId,...channel.ids,hold.id]);
      await activity(db,s,'pm.collections.'+state,id,'Event #'+hold.id);
      return {redirect:detail};
    }
    if(action!=='preview'&&action!=='publish') fail(400,'Choose a review action.');
    if(!publish) fail(403,'Publishing permission is required to post to a resident inbox.');
    const terms=proposal(model,input,today);
    const expires=action==='publish'?Number(input.expires):Date.now()+600000;
    const stamp=sign(['collection-preview-v1',s.userId,today,financial.snapshot,history[0]?.id||0,terms,expires]);
    if(action==='preview') return {...model,preview:{...terms,stamp,expires}};
    if(input.confirm!=='1') fail(400,'Review the household and confirm this post.');
    if(!Number.isSafeInteger(expires)||expires<Date.now()||input.stamp!==stamp) stale();
    if(terms.kind==='sequence'){
      await db.run(`INSERT INTO pm_collection_events (workspace_id,project_id,property_id,lease_id,link_id,channel_revision,
        consent_revision,created_by,posted_on,kind,state,oldest_doc,hold_until,offer_json,snapshot_hash)
        VALUES (?,?,?,?,?,?,?,?,?,'sequence','scheduled',?,?,?,?)`,[...channel.recipient,channel.channel,channel.consent,
        s.userId,today,financial.oldest.docId,terms.until,JSON.stringify(terms),financial.snapshot]);
      await activity(db,s,'pm.collections.scheduled',id,'Portal reminder dates reviewed');
      return {redirect:detail};
    }
    const message=await db.run(`INSERT INTO pm_resident_messages (workspace_id,project_id,property_id,lease_id,
      link_id,channel_revision,sender,request_key,body,created_by) VALUES (?,?,?,?,?,?,'office',?,?,?)`,
      [...channel.recipient,channel.channel,stamp,terms.body,s.userId]);
    const code=terms.schedule?randomBytes(10).toString('hex'):null;
    await db.run(`INSERT INTO pm_collection_events (workspace_id,project_id,property_id,lease_id,link_id,channel_revision,
      consent_revision,created_by,posted_on,kind,state,oldest_doc,hold_until,respond_by,message_id,offer_json,snapshot_hash,code_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[...channel.recipient,channel.channel,channel.consent,s.userId,today,
        terms.kind,code?'pending':'posted',financial.oldest.docId,terms.until||null,terms.respondBy||null,message.insertId,
        code?JSON.stringify(terms):null,financial.snapshot,code?hashToken(code):null]);
    await activity(db,s,'pm.collections.'+terms.kind,id,'Portal post reviewed');
    if(code) return {...model,privateCode:code};
    return {redirect:detail};
  });
}

export async function residentCollections(link,input,post){
  const s={workspaceId:link.workspace_id,projectId:link.project_id,userId:null};
  const id=link.lease_id;
  return txRetry(async db=>{
    const today=businessDay().date;
    const lock=post?' FOR UPDATE':'';
    const m=await context(db,s,id,today,{sql:'',args:[]},lock,link);
    const view={opted:m.opted,subscribed:m.subscribed,terms:null,decision:null};
    if(!post) return view;
    if(['project','project_id','workspace_id','lease','property','link_id','event'].some(key=>input[key]!==undefined))
      fail(400,'Use your own portal link.');
    const {action}=input;
    if(action==='allow'||action==='stop'){
      if(!m.opted) fail(409,'Enable household inbox messages first.');
      const enabled=action==='allow'?1:0;
      await db.run(`INSERT INTO pm_collection_consents
        (workspace_id,project_id,property_id,lease_id,link_id,channel_revision,enabled) VALUES (?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE channel_revision=?,enabled=?,revision=revision+1,changed_at=NOW(3)`,
      [...m.recipient,m.channel,enabled,m.channel,enabled]);
      await activity(db,s,'pm.collections.'+action,id,'Portal preference changed');
      return {saved:true};
    }
    if(!m.subscribed||!['read','acknowledge','decline'].includes(action)) unavailable();
    const code=str(input.code,{label:'Private code',max:80}).toLowerCase().replace(/[- ]/g,'');
    if(!/^[a-f0-9]{20}$/.test(code)) unavailable();
    const event=await db.get(`SELECT id,snapshot_hash,offer_json FROM pm_collection_events
      WHERE ${scopeSql} AND link_id=? AND channel_revision=? AND consent_revision=? AND state='pending'
        AND code_hash=? AND respond_by>=? FOR UPDATE`,[...m.recipient,m.channel,m.consent,hashToken(code),today]);
    if(!event) unavailable();
    const balance=await financialSnapshot(db,m,today,lock);
    if(!balance.eligible||balance.snapshot!==event.snapshot_hash) unavailable();
    const terms=JSON.parse(event.offer_json);
    if(action==='read') return {...view,code,terms};
    const name=str(input.name,{min:1,max:160,label:'Your name'});
    const normalized=text=>text.normalize('NFC').replace(/\s+/g,' ').trim().toLowerCase();
    if(input.confirm!=='1'||normalized(name)!==normalized(balance.tenant.name))
      fail(400,'Check your full name against the lease and confirm your response.');
    const decision=action==='acknowledge'?'acknowledged':'declined';
    const signed=sign(['rent-response-v1',m.recipient,event.id,balance.snapshot,terms,decision,name,today]);
    await db.run(`UPDATE pm_collection_events SET state=?,respondent_id=?,signed_name=?,signed_hash=?,
      responded_at=NOW(3),code_hash=NULL WHERE ${scopeSql} AND id=? AND state='pending'`,
    [decision,balance.tenant.id,name,signed,...m.ids,event.id]);
    await activity(db,s,'pm.collections.'+decision,id,'Proposal #'+event.id);
    return {...view,decision,terms};
  });
}

// The only output is the generic text the manager approved. No message, balance or
// private code is persisted on a household read. The caller checks PM entitlement.
// Resolve role policies before opening the inbox transaction to avoid pool recursion.
export async function scheduledReader(link){
  const ids=[link.workspace_id,link.project_id,link.lease_id];
  const today=businessDay().date;
  const [event]=await q(`SELECT e.id,e.created_by,e.property_id,u.role
    FROM pm_collection_events e JOIN users u ON u.workspace_id=e.workspace_id AND u.id=e.created_by
    WHERE e.workspace_id=? AND e.project_id=? AND e.lease_id=? AND e.link_id=? AND e.state='scheduled'
      AND e.kind='sequence' AND e.hold_until>=? AND u.deactivated_at IS NULL ORDER BY e.id DESC LIMIT 1`,
  [...ids,link.id,today]);
  if(!event) return null;
  const auth={kind:'session',user:{id:event.created_by,role:event.role},workspace:{id:link.workspace_id}};
  if(!can(auth,'publish')) return null;
  const scope={workspaceId:link.workspace_id,projectId:link.project_id,userId:event.created_by};
  const [grants,seat,vis]=await Promise.all([permissionsFor(scope),rosContext(auth,{optionalAssignment:true}),
    propertyFilterSql(scope,'p.id')]);
  const rights=pmRights({auth},grants,seat);
  if(!canReviewRent(grants,seat)||!rights.saveStatement||!rights.editLeases) return null;
  return async db=>{
    const m=await context(db,scope,link.lease_id,today,vis,'',link);
    if(!m.subscribed||m.lease.propertyId!==event.property_id) return null;
    const row=await db.get(`SELECT id,kind,state,hold_until,offer_json,snapshot_hash,created_by FROM pm_collection_events
      WHERE ${scopeSql} ORDER BY id DESC LIMIT 1`,m.ids);
    if(!row||row.id!==event.id||row.created_by!==event.created_by||row.kind!=='sequence'||
      row.state!=='scheduled'||fmtDate(row.hold_until)<today) return null;
    const terms=JSON.parse(row.offer_json);
    if(terms.body!==reminder||!terms.dates.some(date=>date<=today&&today<=addDays(date,2))) return null;
    const balance=await financialSnapshot(db,m,today,'');
    if(!balance.eligible||balance.total!==terms.total||balance.hasPlan||balance.latestPlan!==terms.latestPlan||
      row.snapshot_hash!==balance.snapshot) return null;
    return reminder;
  };
}
