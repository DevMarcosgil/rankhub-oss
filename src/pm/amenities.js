// Exclusive, fixed-length sessions in business time. Booking, blackout and event writes
// share the amenity lock. No customer identity or receipt reference leaves a staff view.
import {one} from '../db.js';
import {str, txRetry, fail, activity} from '../crm/store.js';
import {businessTime, centsOf, dateOf, fmtDate} from '../field/store.js';
import {appsFor} from '../entitlements.js';
import {hashToken} from '../util/token-hash.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';
import {addDays,LIVE_LEASE} from './leases.js';

const key=s=>[s.workspaceId,s.projectId];
const durations=[30,60,90,120,180,240];
const rules={daily:'Every day',weekdays:'Weekdays',weekends:'Weekends'};
const labels={create:'Space added to the resident calendar.',edit:'Booking rules updated.',pause:'New bookings paused. Existing reservations stay in place.',
  resume:'Bookings reopened.',reserve:'Your reservation is on the calendar.',event:'Event published to residents.',block:'Time blocked.',
  cancel:'Calendar entry canceled. The time is available again.',hold:'Receipt recorded.',refund:'Return recorded.'};
const id=n=>{if(!validId(n)) fail(400,'Choose a valid record.');return Number(n);};
function number(n,label,min,max){
  if(!validId(n)||Number(n)<min||Number(n)>max) fail(400,label+' must be between '+min+' and '+max+'.');
  return Number(n);
}
function clock(v){
  if(typeof v!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) fail(400,'Choose a time.');
  return Number(v.slice(0,2))*60+Number(v.slice(-2));
}
const pad=n=>String(n).padStart(2,'0');
const hhmm=m=>pad(Math.floor(m/60))+':'+pad(m%60);
const range=(a,b)=>hhmm(a)+'–'+hhmm(b);
const lastDay=l=>[l.end_on,l.move_out_on].map(fmtDate).filter(Boolean).sort()[0]||'9999-12-31';
const active=(l,today,day)=>!!l&&LIVE_LEASE.includes(l.status)&&fmtDate(l.start_on)<=today&&lastDay(l)>=day;
const future=(day,minute,now)=>day+' '+hhmm(minute)>now;
const dayOpen=(a,day)=>{
  const weekend=[0,6].includes(new Date(day+'T12:00:00Z').getUTCDay());
  return a.day_rule==='daily'||(weekend?'weekends':'weekdays')===a.day_rule;
};
const notFound=()=>fail(404,'Calendar not available.');
const changed=()=>fail(409,'This entry has changed. Check the calendar and try again.');

export async function hasResidentCalendar(link){
  const row=await one(`SELECT 1 AS present FROM pm_leases l JOIN pm_amenities a
    ON a.property_id=l.property_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.id=? LIMIT 1`,[link.workspace_id,link.project_id,link.lease_id]);
  return !!row&&(await appsFor(link.workspace_id)).has('pm');
}

// Verify a current portal relationship a second time under the same locks as link rotation.
// The posted form never selects the household, workspace or property for a resident.
async function residentLease(db,scope,link,today,lock){
  const l=await db.get(`SELECT id,property_id,status,start_on,end_on,move_out_on FROM pm_leases
    WHERE workspace_id=? AND project_id=? AND id=?`+lock,[...key(scope),link.lease_id]);
  if(!active(l,today,today)) notFound();
  const token=await db.get(`SELECT id FROM pm_portal_links WHERE workspace_id=? AND project_id=? AND id=?
    AND kind='tenant' AND lease_id=? AND token_hash=? AND revoked_at IS NULL`+lock,[...key(scope),link.id,l.id,hashToken(link.token)]);
  if(!token) notFound();
  return l;
}

function readRules(input,canManageDeposit){
  const name=str(input.name,{label:'Name',min:1,max:100});
  const opens=clock(input.opens),closes=clock(input.closes),minutes=number(input.minutes,'Session duration',30,240);
  if(!durations.includes(minutes)||opens<240||closes<=opens||(closes-opens)%minutes!==0)
    fail(400,'Open at 04:00 or later. Choose closing hours that fit a whole number of sessions.');
  if(typeof input.days!=='string'||!Object.hasOwn(rules,input.days)) fail(400,'Choose the days the space is open.');
  const capacity=number(input.capacity,'Capacity',1,999),daily=number(input.daily,'Daily limit',1,12),
    window=number(input.window,'Booking window',1,90);
  const deposit=centsOf(str(input.deposit,{max:20,label:'Deposit'}),'Deposit')??0;
  if(deposit&&!canManageDeposit) fail(403,'Money editing permission is required to set a deposit.');
  return [name,opens,closes,minutes,input.days,capacity,daily,window,deposit];
}

async function saveRules(db,ctx,a,input){
  const {scope,canManageDeposit,now}=ctx;
  if(a){
    if(a.deposit_cents&&!canManageDeposit) fail(403,'Money editing permission is required for this space.');
    const booked=await db.get(`SELECT id FROM pm_amenity_bookings WHERE workspace_id=? AND project_id=? AND amenity_id=?
      AND slot_key=0 AND (service_date>? OR (service_date=? AND ends>?)) LIMIT 1 FOR UPDATE`,
      [...key(scope),a.id,now.slice(0,10),now.slice(0,10),clock(now.slice(-5))]);
    if(booked) fail(409,'Keep the existing hours until booked sessions and events finish, or cancel them first.');
  }
  const values=readRules(input,canManageDeposit);
  try{
    if(a){
      await db.run(`UPDATE pm_amenities SET name=?,opens=?,closes=?,minutes=?,day_rule=?,capacity=?,daily_limit=?,window_days=?,deposit_cents=?
        WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?`,[...values,...key(scope),a.property_id,a.id]);
      return a.id;
    }
    const r=await db.run(`INSERT INTO pm_amenities (workspace_id,project_id,property_id,name,opens,closes,minutes,day_rule,capacity,
      daily_limit,window_days,deposit_cents,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,[...key(scope),id(input.property),...values,scope.userId]);
    return r.insertId;
  }catch(e){
    if(e.code==='ER_DUP_ENTRY') fail(409,'This property already has a space with that name.');
    throw e;
  }
}

async function reserve(db,ctx,a,input){
  const {scope,lease,now,today}=ctx;
  const day=dateOf(input.day),start=clock(input.start),end=start+a.minutes;
  if(a.paused) fail(409,'Bookings are paused for this space.');
  if(!day||!future(day,start,now)||day>addDays(today,a.window_days)||!dayOpen(a,day)||
      start<a.opens||end>a.closes||(start-a.opens)%a.minutes!==0)
    fail(400,'Choose a future session within the posted hours and booking window.');
  const common=[...key(scope),a.id,day];
  const conflict=await db.get(`SELECT id FROM pm_amenity_bookings WHERE workspace_id=? AND project_id=? AND amenity_id=?
    AND service_date=? AND slot_key=0 AND starts<? AND ends>? LIMIT 1 FOR UPDATE`,[...common,end,start]);
  if(conflict) fail(409,'Someone has already reserved this time. Choose another session.');
  let tenant=null,guests=null,title=null,deposit=0;
  if(input.action==='reserve'){
    const household=lease||await db.get(`SELECT id,status,start_on,end_on,move_out_on FROM pm_leases
      WHERE workspace_id=? AND project_id=? AND property_id=? AND id=? FOR UPDATE`,[...key(scope),a.property_id,id(input.lease)]);
    if(!household) notFound();
    if(!active(household,today,day)) fail(409,'The lease must be current and cover the reservation date.');
    tenant=household.id;
    guests=number(input.guests,'Party size',1,a.capacity);
    const sameDay=await db.all(`SELECT id FROM pm_amenity_bookings WHERE workspace_id=? AND project_id=? AND amenity_id=?
      AND service_date=? AND slot_key=0 AND lease_id=? FOR UPDATE`,[...common,tenant]);
    if(sameDay.length>=a.daily_limit) fail(409,'This household has reached its daily limit for this space.');
    deposit=Number(a.deposit_cents);
    if(deposit&&!ctx.canSeeDeposit) fail(403,'Money access is required to reserve this space for a resident.');
    if(String(input.deposit)!==String(deposit)) fail(409,'Check the deposit amount before reserving.');
  }else if(input.action==='event') title=str(input.title,{min:1,max:96,label:'Public event name'});
  await db.run(`INSERT INTO pm_amenity_bookings (workspace_id,project_id,property_id,amenity_id,service_date,starts,ends,kind,event_title,
    lease_id,party_size,created_by,deposit_cents,deposit_state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [...key(scope),a.property_id,a.id,day,start,end,input.action,title,tenant,guests,scope.userId,deposit,deposit?'due':'none']);
  return {day,detail:day+' '+range(start,end)};
}

async function changeBooking(db,ctx,a,input){
  const {scope,lease,now,canManageDeposit}=ctx;
  const args=[...key(scope),a.property_id,a.id,id(input.booking)];
  const row=await db.get(`SELECT * FROM pm_amenity_bookings WHERE workspace_id=? AND project_id=? AND property_id=?
    AND amenity_id=? AND id=? FOR UPDATE`,args);
  if(!row||(lease&&row.lease_id!==lease.id)) notFound();
  const day=fmtDate(row.service_date);
  if(input.action==='cancel'){
    if(row.slot_key||!future(day,row.starts,now)) fail(409,'Only upcoming reservations can be canceled.');
    await db.run(`UPDATE pm_amenity_bookings SET slot_key=id,canceled_by=?,canceled_at=NOW(3),
      deposit_state=IF(deposit_state='due','void',deposit_state)
      WHERE workspace_id=? AND project_id=? AND property_id=? AND amenity_id=? AND id=?`,[scope.userId,...args]);
  }else{
    if(!canManageDeposit) fail(403,'Money editing permission is required.');
    const ref=str(input.reference,{label:'Receipt or return reference',min:1,max:80});
    if(input.action==='hold'){
      if(row.slot_key||row.deposit_state!=='due') changed();
      await db.run(`UPDATE pm_amenity_bookings SET deposit_state='held',receipt_ref=?,received_at=NOW(3),received_by=?
        WHERE workspace_id=? AND project_id=? AND property_id=? AND amenity_id=? AND id=?`,[ref,scope.userId,...args]);
    }else{
      if(row.deposit_state!=='held') changed();
      await db.run(`UPDATE pm_amenity_bookings SET deposit_state='returned',refund_ref=?,returned_at=NOW(3),returned_by=?
        WHERE workspace_id=? AND project_id=? AND property_id=? AND amenity_id=? AND id=?`,[ref,scope.userId,...args]);
    }
  }
  return {day,detail:'entry '+row.id+' on '+day};
}

async function mutate(db,ctx,input,vis){
  const {scope,lease}=ctx;
  const action=input.action;
  if(typeof action!=='string'||!Object.hasOwn(labels,action)) fail(400,'Choose a calendar action.');
  if(lease){
    if(!['reserve','cancel'].includes(action)) fail(403,'Residents can reserve or cancel their own time only.');
    if(['lease','property','project','project_id','workspace_id'].some(k=>input[k]!==undefined)) fail(400,'Use your own resident calendar.');
  }
  let amenity,day,detail;
  if(action==='create'){
    const p=await db.get(`SELECT p.id FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=? AND p.id=?
      AND p.archived_at IS NULL`+vis.sql+' FOR UPDATE',[...key(scope),id(input.property),...vis.args]);
    if(!p) notFound();
    amenity=await saveRules(db,ctx,null,input);
  }else{
    const a=await db.get(`SELECT a.* FROM pm_amenities a JOIN pm_properties p
      ON p.id=a.property_id AND p.workspace_id=a.workspace_id AND p.project_id=a.project_id AND p.archived_at IS NULL
      WHERE a.workspace_id=? AND a.project_id=? AND a.id=?`+vis.sql+' FOR UPDATE',[...key(scope),id(input.amenity),...vis.args]);
    if(!a) notFound();
    amenity=a.id;
    if(action==='edit') await saveRules(db,ctx,a,input);
    else if(['pause','resume'].includes(action)){
      const pause=action==='pause'?1:0;
      if(Number(a.paused)===pause) changed();
      await db.run('UPDATE pm_amenities SET paused=? WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?',
        [pause,...key(scope),a.property_id,a.id]);
    }else if(['reserve','event','block'].includes(action)) ({day,detail}=await reserve(db,ctx,a,input));
    else ({day,detail}=await changeBooking(db,ctx,a,input));
  }
  await activity(db,scope,'pm.amenity.'+action,amenity,(lease?'Resident':'Staff')+' · space '+amenity+(detail?' · '+detail:''));
  const params=new URLSearchParams({amenity:String(amenity),saved:action});
  if(day&&day>=ctx.today) params.set('day',day);
  return {redirect:ctx.base+(lease?'?':'&')+params};
}


async function calendar(db,ctx,input,vis){
  const {scope,lease,today,now,canSeeDeposit,canManageDeposit}=ctx;
  const properties=lease?[]:await db.all(`SELECT p.id,p.name FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=?
    AND p.archived_at IS NULL`+vis.sql+' ORDER BY p.name,p.id',[...key(scope),...vis.args]);
  const spaces=await db.all(`SELECT a.*,p.name property FROM pm_amenities a JOIN pm_properties p
    ON p.id=a.property_id AND p.workspace_id=a.workspace_id AND p.project_id=a.project_id AND p.archived_at IS NULL
    WHERE a.workspace_id=? AND a.project_id=?`+vis.sql+' ORDER BY a.paused,p.name,a.name,a.id',[...key(scope),...vis.args]);
  const a=input.amenity===undefined?spaces[0]:spaces.find(s=>s.id===id(input.amenity));
  if(input.amenity!==undefined&&!a) notFound();
  const data={resident:!!lease,properties,spaces:spaces.map(s=>({id:s.id,name:s.name,property:s.property,paused:s.paused})),
    selected:null,today,rules,durations,canManageDeposit,canSeeDeposit,hhmm,range,
    saved:typeof input.saved==='string'&&Object.hasOwn(labels,input.saved)?labels[input.saved]:null};
  if(!a) return data;
  const end=addDays(today,a.window_days),day=dateOf(input.day)||today;
  if(day<today||day>end) fail(400,'Choose a day within this space’s booking window.');
  const leases=lease?[]:await db.all(`SELECT l.id,u.label FROM pm_leases l JOIN pm_units u
    ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.property_id=? AND l.status IN (?) AND l.start_on<=?
    AND (l.end_on IS NULL OR l.end_on>=?) AND (l.move_out_on IS NULL OR l.move_out_on>=?) ORDER BY u.label,l.id`,
    [...key(scope),a.property_id,LIVE_LEASE,today,day,day]);
  const taken=await db.all(`SELECT starts,ends,kind,event_title,lease_id FROM pm_amenity_bookings WHERE workspace_id=? AND project_id=?
    AND property_id=? AND amenity_id=? AND service_date=? AND slot_key=0`,[...key(scope),a.property_id,a.id,day]);
  const full=lease&&taken.filter(r=>r.lease_id===lease.id).length>=a.daily_limit;
  const closed=!dayOpen(a,day);
  const slots=[];
  if(!closed){
    for(let start=a.opens;start<a.closes;start+=a.minutes){
      const entry=taken.find(r=>r.starts===start);
      const label=entry?(entry.kind==='event'?entry.event_title:entry.kind==='block'?'Closed':lease&&entry.lease_id===lease.id?'Reserved by you':'Reserved'):
        !future(day,start,now)?'Past':a.paused?'Paused':'Available';
      slots.push({start:hhmm(start),time:range(start,start+a.minutes),label,available:!entry&&future(day,start,now)&&!a.paused});
    }
  }
  const open=slots.filter(slot=>slot.available);
  const eligible=lease?active(lease,today,day):leases.length>0;
  const events=await db.all(`SELECT b.service_date,b.starts,b.ends,b.event_title,a.name FROM pm_amenity_bookings b JOIN pm_amenities a
    ON a.id=b.amenity_id AND a.workspace_id=b.workspace_id AND a.project_id=b.project_id AND a.property_id=b.property_id
    WHERE b.workspace_id=? AND b.project_id=? AND b.property_id=? AND b.kind='event' AND b.slot_key=0
    AND b.service_date>=? ORDER BY b.service_date,b.starts,b.id LIMIT 30`,[...key(scope),a.property_id,today]);
  // No other lease's identifiers, sizes or deposit details on the resident calendar.
  const entries=await db.all(`SELECT b.id,b.service_date,b.kind,b.starts,b.ends,b.event_title,b.lease_id,b.party_size,b.canceled_at,
    b.deposit_state,b.deposit_cents,b.receipt_ref,b.refund_ref,l.status,l.start_on,l.end_on,l.move_out_on,u.label
    FROM pm_amenity_bookings b LEFT JOIN pm_leases l ON l.id=b.lease_id AND l.workspace_id=b.workspace_id AND l.project_id=b.project_id
      AND l.property_id=b.property_id LEFT JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id
      AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    WHERE b.workspace_id=? AND b.project_id=? AND b.property_id=? AND b.amenity_id=?
      AND (b.service_date>=? OR b.deposit_state IN ('held','due'))`+(lease?' AND b.lease_id=?':'')+
    ' ORDER BY b.service_date,b.starts,b.id',[...key(scope),a.property_id,a.id,addDays(today,-30),...(lease?[lease.id]:[])]);
  const bookings=entries.map(r=>{
    const date=fmtDate(r.service_date),upcoming=future(date,r.starts,now);
    return {id:r.id,date,time:range(r.starts,r.ends),kind:r.kind,title:r.event_title,
      household:r.lease_id&&!lease?(r.label||'Unit')+' · lease #'+r.lease_id:null,
      review:!lease&&!!r.lease_id&&!r.canceled_at&&upcoming&&!active(r,today,date),
      size:r.party_size,canceled:!!r.canceled_at,canCancel:!r.canceled_at&&upcoming,
      deposit:canSeeDeposit&&Number(r.deposit_cents)?{amount:Number(r.deposit_cents),state:r.deposit_state,
        receipt:!lease?r.receipt_ref:null,refund:!lease?r.refund_ref:null}:null};
  });
  const selected={...a,requiresDeposit:Number(a.deposit_cents)>0,deposit_cents:canSeeDeposit?Number(a.deposit_cents):null};
  return {...data,selected,day,end,prev:day>today?addDays(day,-1):null,next:day<end?addDays(day,1):null,leases,
    slots,open,full,closed,eligible,events:events.map(r=>({name:r.name,title:r.event_title,date:fmtDate(r.service_date),time:range(r.starts,r.ends)})),
    upcoming:bookings.filter(b=>!b.canceled&&b.canCancel),history:bookings.filter(b=>b.canceled||!b.canCancel).reverse()};
}

export async function amenityWorkspace({scope,rights,financial,link,input,post,base}){
  if(link){
    scope={workspaceId:link.workspace_id,projectId:link.project_id,userId:null};
    if(!(await appsFor(scope.workspaceId)).has('pm')) notFound();
  }else if(!scope?.userId||!rights?.editLeases) fail(403,'Editing leases is required.');
  const visibility=link?null:await propertyFilterSql(scope,'p.id');
  return txRetry(async db=>{
    const now=businessTime(new Date()),today=now.slice(0,10);
    const lease=link?await residentLease(db,scope,link,today,post?' FOR UPDATE':''):null;
    const vis=lease?{sql:' AND p.id=?',args:[lease.property_id]}:visibility;
    const ctx={scope,lease,base,now,today,canSeeDeposit:!!lease||!!financial,canManageDeposit:!lease&&financial&&rights.saveStatement};
    return post?mutate(db,ctx,input,vis):calendar(db,ctx,input,vis);
  });
}
