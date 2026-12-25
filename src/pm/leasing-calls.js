import {randomUUID} from 'node:crypto';
import {destination,preference,suppress,held,pendingRequests,resolveRequest,decisions} from './callback-review.js';
import {sessionEvidence} from './callback-session.js';
import {q} from '../db.js';
import {placeCall,status} from '../crm/phone/index.js';
import {fail,tx,txRetry} from '../crm/store.js';
import {businessDay,businessTime,dateOf,fmtDate} from '../field/store.js';
import {seal,unseal} from '../vault.js';
import {W,binding,record,terminal} from './applications.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';
import {excludeErasedSessions,sessionUsed} from './call-privacy.js';

export const outcomes={answered:'Spoke with guest',missed:'Missed',voicemail:'Voicemail',tour:'Tour requested',followup:'Follow-up requested',wrong:'Wrong number'};
export const permissions={unknown:'Permission unverified',allowed:'Permission verified',declined:'Do not call'};
const directions=['inbound','outbound'];
const today=()=>businessDay().date;
const keyFor=(s,id,key)=>'pm-leasing-call:'+W(s).join(':')+':'+id+':'+key;
const missing=()=>fail(404,'Guest card not found.');
function day(value){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value))fail(400,'Choose a date.');
  return dateOf(value);
}
function normalize(v){
  const digits=String(v||'').replace(/\D/g,'');
  return digits.length===10?'+1'+digits:/^\+/.test(v)&&digits.length>=8&&digits.length<=15?'+'+digits:
    /^1\d{10}$/.test(digits)?'+'+digits:null;
}

// A date on the guest card on its own is not proof of an authorized callback.
const verifiedTask=` AND a.next_step='call' AND a.follow_up_on IS NOT NULL AND EXISTS (
  SELECT 1 FROM pm_leasing_calls h WHERE h.workspace_id=a.workspace_id AND h.project_id=a.project_id
    AND h.property_id=a.property_id AND h.application_id=a.id AND h.callback_on=a.follow_up_on
    AND h.party_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pm_call_preferences d
      WHERE d.workspace_id=h.workspace_id AND d.project_id=h.project_id AND d.party_key=h.party_key AND d.withdrawn_at>=h.created_at)
    AND NOT EXISTS (SELECT 1 FROM pm_leasing_calls b WHERE b.workspace_id=h.workspace_id AND b.project_id=h.project_id
      AND (b.party_key=h.party_key OR b.application_id=h.application_id) AND b.direction='bridge' AND (b.reviewed_at IS NULL OR b.id>h.id))
    AND h.permission='allowed' AND h.duration_sec>0 AND h.outcome IN ('answered','tour','followup')
    AND NOT EXISTS (SELECT 1 FROM pm_leasing_calls n WHERE n.workspace_id=h.workspace_id AND n.project_id=h.project_id
      AND n.property_id=h.property_id AND n.application_id=h.application_id AND n.id>h.id))`;
const needsReview=`EXISTS (SELECT 1 FROM pm_leasing_calls b WHERE b.workspace_id=a.workspace_id AND b.project_id=a.project_id
  AND b.application_id=a.id AND b.property_id=a.property_id AND b.direction='bridge' AND b.reviewed_at IS NULL)`;
export async function callQueue(s,input,admin=false){
  const vis=await propertyFilterSql(s,'p.id');
  if(input.list==='review'&&!admin)fail(403,'Only CRM managers can review callback results.');
  const filter=['callbacks','history','review'].includes(input.list)?input.list:'open';
  const page=input.page??'1';
  if(!validId(page)||Number(page)>100000)fail(400,'Choose a page.');
  const condition=filter==='review'?' AND '+needsReview:filter==='history'?" AND a.stage IN ('closed','drafted')":
    " AND a.stage NOT IN ('closed','drafted')"+(filter==='callbacks'?verifiedTask:'');
  const rows=await q(`SELECT a.id,p.name,u.label,a.stage,a.next_step,a.follow_up_on,${needsReview} review_needed,
      (SELECT COUNT(*) FROM pm_leasing_calls h WHERE h.workspace_id=a.workspace_id AND h.project_id=a.project_id
        AND h.property_id=a.property_id AND h.application_id=a.id AND h.direction IN ('inbound','outbound')) n
    FROM pm_applications a JOIN pm_properties p ON p.id=a.property_id AND p.workspace_id=a.workspace_id AND p.project_id=a.project_id
    JOIN pm_units u ON u.id=a.unit_id AND u.property_id=a.property_id AND u.workspace_id=a.workspace_id AND u.project_id=a.project_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.redacted_at IS NULL AND p.archived_at IS NULL`+vis.sql+condition+
    " ORDER BY IF(a.next_step='call',0,1),a.follow_up_on,a.id DESC LIMIT 41 OFFSET ?",[...W(s),...vis.args,(Number(page)-1)*40]);
  return {filter,page:Number(page),rows:rows.slice(0,40),more:rows.length>40};
}

async function cardOf(db,s,id,vis,lock){
  if(!validId(id))missing();
  const card=await db.get(`SELECT a.id,a.revision,a.stage,a.created_on,a.created_at,a.follow_up_on,a.next_step,a.property_id,
    p.name,u.label,c.id person,c.email,c.answers_sealed FROM pm_applications a
    JOIN pm_properties p ON p.workspace_id=a.workspace_id AND p.project_id=a.project_id AND p.id=a.property_id
    JOIN pm_units u ON u.workspace_id=a.workspace_id AND u.project_id=a.project_id AND u.property_id=a.property_id AND u.id=a.unit_id
    JOIN pm_applicants c ON c.workspace_id=a.workspace_id AND c.project_id=a.project_id AND c.application_id=a.id AND c.position_no=1
    WHERE a.workspace_id=? AND a.project_id=? AND a.id=? AND a.redacted_at IS NULL AND p.archived_at IS NULL`+vis.sql+(lock?' FOR UPDATE':''),
    [...W(s),Number(id),...vis.args]);
  if(!card)missing();
  const {email,answers_sealed,person,...visible}=card;
  const phone=answers_sealed?normalize(unseal(answers_sealed,binding(s,person)).phone):null;
  return {card:{...visible,closed:terminal(card),masked:phone?'••• ••• '+phone.slice(-4):null},email,phone};
}

// Do not infer permission from application consent or from a matching phone.
// For a callback require a single active CRM contact matching both identifiers
// and honor do-not-disturb on every CRM contact using that number.
async function checkContact(db,s,guest,lock){
  if(!guest.phone)return {blocked:true};
  const digits=guest.phone.slice(1);
  const addresses=[digits,digits.length===11&&digits.startsWith('1')?digits.slice(1):digits];
  const matches=await db.all(`SELECT id,email,phone,deleted_at,archived_at,merged_into_id FROM crm_contacts
    WHERE workspace_id=? AND project_id=? AND REGEXP_REPLACE(phone,'[^0-9]','') IN (?,?)`+(lock?' FOR UPDATE':''),
    [...W(s),...addresses]);
  const exact=matches.filter(c=>!c.deleted_at&&!c.archived_at&&!c.merged_into_id&&
    c.email&&c.email.toLowerCase()===guest.email.toLowerCase()&&normalize(c.phone)===guest.phone);
  if(exact.length!==1)return {blocked:true};
  // A revoked call destination remains blocked if that contact later edits their phone.
  const rows=await db.all(`SELECT contact_id,channel FROM crm_consent
    WHERE workspace_id=? AND project_id=? AND (suppressed<>0 OR status='revoked')
      AND (contact_id IN (?) OR (channel='call' AND REGEXP_REPLACE(address,'[^0-9]','') IN (?,?)))`+(lock?' FOR UPDATE':''),
    [...W(s),matches.map(c=>c.id),...addresses]);
  const blocked=rows.some(r=>r.channel==='call')||matches.some(c=>{
    const off=ch=>rows.some(r=>r.contact_id===c.id&&r.channel===ch);
    return off('sms')&&off('email');
  });
  return {blocked,id:exact[0].id};
}

function checkedExcerpt(input,admin,contact,seconds){
  if(input.transcript==null||input.transcript==='')return '';
  if(!admin)fail(403,'Only authorized CRM managers can store transcript excerpts.');
  if(!contact?.id||contact.blocked||!(seconds>0))
    fail(409,'Verify the contact, calling preferences and live conversation before keeping an excerpt.');
  if(input.consent!=='1'||input.reviewed!=='1'||!['answered','tour','followup'].includes(input.outcome)||input.permission==='declined')
    fail(400,'Check recording consent and review the excerpt before saving.');
  if(typeof input.transcript!=='string'||input.transcript.length>1200||/[@<>]|https?:|www\.|(?:\d[\s().+\-]*){4}/i.test(input.transcript))
    fail(400,'Remove names, addresses, numbers, links and personal details from the excerpt.');
  return input.transcript.trim();
}

// An old withdrawal remains in effect even after 100 newer history entries.
async function lastPermission(db,s,guest,lock){
  const {card}=guest;
  const cutoff=await preference(db,s,guest,lock);
  const previous=await db.get(`SELECT permission,created_at,party_key FROM pm_leasing_calls WHERE workspace_id=? AND project_id=?
    AND property_id=? AND application_id=? AND permission IN ('declined','allowed') ORDER BY id DESC LIMIT 1`+(lock?' FOR UPDATE':''),
    [...W(s),card.property_id,card.id]);
  if(cutoff&&(!previous||previous.party_key!==destination(s,guest)||previous.created_at<=cutoff))
    return {permission:'declined',created_at:cutoff};
  return previous;
}
export async function callDetails(s,id,admin,review=null){
  const vis=await propertyFilterSql(s,'p.id');
  return txRetry(async db=>{
    const guest=await cardOf(db,s,id,vis,false),{card}=guest;
    const contact=admin?await checkContact(db,s,guest,false):{blocked:true};
    const history=await db.all(`SELECT id,called_on,direction,outcome,permission,duration_sec,callback_on,session_key,created_by,
      consent_checked,transcript_sealed,party_key,reviewed_by,reviewed_at,bridge_result FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND property_id=?
      AND application_id=? ORDER BY id DESC LIMIT 100`,[...W(s),card.property_id,card.id]);
    const declined=(await lastPermission(db,s,guest,false))?.permission==='declined';
    const allowed=!contact.blocked&&!declined;
    const sessions=contact.id&&!card.closed?await matchingSessions(db,s,guest,contact,allowed):[];
    let preview=null;
    if(review){
      if(!admin)fail(403,'Only CRM managers may review a transcript.');
      if(review.consent!=='1')fail(400,'Confirm permission to review the CRM transcript.');
      if(!allowed||card.closed||!validId(review.revision)||Number(review.revision)!==Number(card.revision))
        fail(409,'Check the current guest card and permission before reviewing a transcript.');
      const session=sessions.find(item=>String(item.id)===review.session&&item.hasDraft);
      if(!session)fail(404,'Matching transcript not found.');
      preview=await readDraft(db,s,guest,contact,session);
    }
    const reviews=admin?await pendingRequests(db,s,guest,contact):[];
    const onHold=await held(db,s,guest,history[0]?.id??null);
    const stale=!!(allowed&&isDue(card,history[0])&&history[0].party_key!==destination(s,guest));
    const pending=onHold&&await held(db,s,guest);
    const due=allowed&&!onHold&&!stale&&isDue(card,history[0]);
    const lines=due&&await phone.ready(s)?await bridgeLines(db,s,guest,false):[];
    const calls=history.map(({session_key,transcript_sealed,party_key,...item})=>({...item,linked:session_key.startsWith('crm-'),
      excerpt:admin&&allowed&&party_key===destination(s,guest)&&item.consent_checked&&transcript_sealed?unseal(transcript_sealed,keyFor(s,card.id,session_key)):null}));
    return {card,calls,allowed,sessions,preview,due,lines,reviews,onHold,pending,stale,decisions,canLink:!!contact.id,canRestore:declined&&!contact.blocked,declined};
  });
}

export async function logCall(s,input,admin){
  const vis=await propertyFilterSql(s,'p.id');
  return txRetry(async db=>{
    const guest=await cardOf(db,s,input.card,vis,true),{card}=guest;
    if(!validId(input.revision)||Number(input.revision)!==Number(card.revision))fail(409,'The guest card changed. Reload the call history.');
    const key=[...W(s),card.id];
    if(input.action==='resolve-bridge'){
      if(!admin)fail(403,'Only CRM managers can review callback results.');
      return resolveRequest(db,s,guest,await checkContact(db,s,guest,true),input);
    }
    const withdraw=input.action==='withdraw';
    if(withdraw&&input.confirm!=='1')fail(400,'Confirm withdrawal before clearing excerpts.');
    if(!withdraw&&(card.closed||input.action!=='log'))fail(409,'Choose an open guest card to log a call.');
    const outcome=withdraw?'withdrawn':input.outcome;
    const permission=withdraw?'declined':input.permission;
    if(!withdraw&&(typeof outcome!=='string'||!Object.hasOwn(outcomes,outcome)||
        typeof permission!=='string'||!Object.hasOwn(permissions,permission)))fail(400,'Choose an outcome and permission status.');
    const linked=!withdraw&&!!input.session;
    if(linked&&!admin)fail(403,'Only CRM managers may link call sessions.');
    let started=null,session='manual-'+randomUUID(),date=today(),direction='privacy',seconds=0,callback=null,excerpt='';
    if(!withdraw){
      if(permission==='allowed'&&input.attest!=='1')fail(400,'Verify callback permission separately from the rental application.');
      const prior=await lastPermission(db,s,guest,true);
      const contact=(linked||input.callback||permission==='allowed'||(admin&&input.transcript))?await checkContact(db,s,guest,true):null;
      if(linked){
        if(!contact.id||!validId(input.session))fail(404,'Matching call session not found.');
        const c=await db.get(`SELECT direction,peer,started_at,duration_sec,status,is_voicemail FROM crm_call_sessions c
          WHERE c.workspace_id=? AND c.project_id=? AND c.id=? AND c.contact_id=? AND ${endedSession} FOR UPDATE`,
          [...W(s),Number(input.session),contact.id]);
        if(!c||normalize(c.peer)!==guest.phone||!directions.includes(c.direction)||c.started_at<card.created_at)fail(404,'Matching call session not found.');
        if(permission==='allowed'||input.transcript){
          const cutoff=await preference(db,s,guest);
          if(cutoff&&c.started_at<=cutoff)fail(409,'Choose a conversation after the most recent withdrawal.');
        }
        if(await sessionUsed(db,s,input.session,true))fail(409,'That CRM call has already been linked.');
        if((permission==='allowed'||input.transcript)&&(c.status!=='completed'||Number(c.is_voicemail)||!(c.duration_sec>0)))
          fail(409,'Only a completed live CRM conversation can verify permission or include a transcript excerpt.');
        started=c.started_at;
        date=businessDay(c.started_at).date;
        seconds=Number(c.duration_sec);
        direction=c.direction;
        session='crm-'+input.session;
      }else{
        direction=input.direction;
        date=day(input.day);
        if(!directions.includes(direction)||typeof input.minutes!=='string'||!/^\d{1,4}$/.test(input.minutes)||Number(input.minutes)>1440)
          fail(400,'Choose a direction and a duration of up to 1,440 minutes.');
        seconds=Number(input.minutes)*60;
      }
      if(date<fmtDate(card.created_on)||date>today())fail(400,'Use a call date between the inquiry and today.');
      if(permission==='allowed'){
        if(!admin||contact.blocked||!['answered','tour','followup'].includes(outcome)||!(seconds>0))
          fail(409,'Verify callback permission with a CRM manager after a live conversation and a clear do-not-disturb check.');
        if(prior?.permission==='declined'&&(!started||direction!=='inbound'||started<=prior.created_at))
          fail(409,'After withdrawal, verify renewed permission on a new incoming CRM call before scheduling a callback.');
      }
      if(input.callback){
        if(await held(db,s,guest,null,true))fail(409,'A previous callback still needs review. Check CRM before scheduling another.');
        if(permission!=='allowed')
          fail(409,'A callback needs a verified contact, callback permission and an unrestricted CRM record.');
        callback=day(input.callback);
        if(callback<today())fail(400,'Schedule the callback for today or later.');
      }
      if(input.transcript&&prior?.permission==='declined'&&permission!=='allowed')
        fail(409,'Do not retain an excerpt after permission was withdrawn.');
      if(input.from_session){
        if(!linked||!input.transcript||input.from_session!==input.session||contact.blocked||prior?.permission==='declined')
          fail(409,'Check the matching session and permissions again before saving the excerpt.');
        const matches=await matchingSessions(db,s,guest,contact,true);
        if(!matches.some(item=>String(item.id)===input.session&&item.hasDraft))
          fail(409,'The transcript is no longer available. Reload the card.');
      }
      excerpt=checkedExcerpt(input,admin,contact,seconds);
    }
    if(permission==='declined')await suppress(db,s,guest);
    const encrypted=excerpt?JSON.stringify(seal(excerpt,keyFor(s,card.id,session))):null;
    try{
      await db.run(`INSERT INTO pm_leasing_calls (workspace_id,project_id,property_id,application_id,session_key,called_on,
        direction,duration_sec,outcome,permission,callback_on,transcript_sealed,consent_checked,created_by,party_key)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [...W(s),card.property_id,card.id,session,date,direction,seconds,outcome,permission,callback,encrypted,encrypted?1:0,s.userId,destination(s,guest)]);
    }catch(e){
      if(e.code==='ER_DUP_ENTRY')fail(409,'That CRM call has already been linked.');
      throw e;
    }
    const clear=card.next_step==='call'&&!callback;
    await db.run(`UPDATE pm_applications SET revision=revision+1,next_step=?,follow_up_on=?
      WHERE workspace_id=? AND project_id=? AND id=?`,[callback?'call':clear?'terms':card.next_step,
      callback||(clear?null:fmtDate(card.follow_up_on)),...key]);
    await record(db,s,card.id,withdraw?'Call permission withdrawn':('Call · '+outcomes[outcome]+(callback?' · callback '+callback:'')));
    return card.id;
  });
}

// Consent to call never grants recording or transcription rights. Offer only
// existing Voice AI material with the same adapter ID, party, channel and scope.
// The ordinary page reads availability flags, never the text or recording URL.
const endedSession='c.started_at<=c.ended_at AND c.ended_at<=NOW(3)';
const voiceMatch=` FROM crm_call_sessions c JOIN crm_ai_calls v
  ON v.workspace_id=c.workspace_id AND v.project_id=c.project_id AND v.contact_id=c.contact_id
  AND v.provider='twilio' AND BINARY v.provider_call_id=BINARY c.provider_call_sid
  AND ((v.direction='in' AND c.direction='inbound' AND v.from_number=c.peer)
    OR (v.direction='out' AND c.direction='outbound' AND v.to_number=c.peer))
  WHERE c.workspace_id=? AND c.project_id=? AND c.contact_id=? AND c.id IN (?)
  AND ${endedSession} AND c.status='completed' AND c.is_voicemail=0 AND c.duration_sec>0
  AND v.status IN ('completed','transferred') AND CHAR_LENGTH(TRIM(v.transcript))>0
  AND NOT EXISTS (SELECT 1 FROM pm_call_preferences x WHERE x.workspace_id=c.workspace_id AND x.project_id=c.project_id
    AND x.party_key=? AND x.withdrawn_at>=c.started_at)
  AND NOT EXISTS (SELECT 1 FROM pm_leasing_calls h WHERE h.workspace_id=c.workspace_id
    AND h.project_id=c.project_id AND h.application_id=? AND h.permission='declined' AND h.created_at>=c.started_at)`;
async function matchingSessions(db,s,{phone,card},contact,allowed){
  const recent=await db.all(`SELECT c.id,c.direction,c.started_at,c.peer,c.duration_sec,c.status,c.is_voicemail
    FROM crm_call_sessions c WHERE c.workspace_id=? AND c.project_id=? AND c.contact_id=? AND ${endedSession}
    AND c.started_at>=?
    AND NOT EXISTS (SELECT 1 FROM pm_call_preferences x WHERE x.workspace_id=c.workspace_id AND x.project_id=c.project_id
    AND x.party_key=? AND x.withdrawn_at>=c.started_at)
  AND NOT EXISTS (SELECT 1 FROM pm_leasing_calls h WHERE h.workspace_id=c.workspace_id AND h.project_id=c.project_id
      AND h.session_key=CONCAT('crm-',c.id))
    ORDER BY c.started_at DESC,c.id DESC LIMIT 15`,[...W(s),contact.id,card.created_at,destination(s,{phone})]);
  const available=[];
  const ids=await excludeErasedSessions(db,s,recent.filter(c=>directions.includes(c.direction)&&normalize(c.peer)===phone).map(c=>c.id));
  const drafts=allowed&&ids.length?await db.all('SELECT c.id'+voiceMatch,[...W(s),contact.id,ids,destination(s,{phone}),card.id]):[];
  for(const c of recent){
    if(!ids.includes(c.id))continue;
    const live=c.status==='completed'&&!Number(c.is_voicemail)&&Number(c.duration_sec)>0;
    const hasDraft=live&&drafts.some(d=>d.id===c.id);
    available.push({id:c.id,hasDraft,label:'#'+c.id+' · '+businessTime(c.started_at)+' ET · '+c.direction+
      ' · '+Number(c.duration_sec)+'s'+(live?'':' · no live conversation')});
  }
  return available;
}
async function readDraft(db,s,guest,contact,session){
  if(await sessionUsed(db,s,session.id))fail(404,'Matching transcript not found.');
  const row=await db.get('SELECT LEFT(v.transcript,3600) draft'+voiceMatch,
    [...W(s),contact.id,session.id,destination(s,guest),guest.card.id]);
  if(!row)fail(404,'Matching transcript not found.');
  const text=row.draft.replace(/(?:https?:\/\/|www\.)\S+|\S*@\S*|\+?\d(?:[\s().+\-]*\d){3,}/gi,'[removed]')
    .replace(/[<>]/g,'').slice(0,1200);
  return {id:session.id,label:session.label,text};
}

export const handoffs={pending:'Check CRM for callback status',placed:'Callback sent to CRM',
  blocked:'Callback blocked by CRM',uncertain:'Call status unknown. Check CRM before calling again.'};
const phone={
  ready:async s=>process.env.PM_LEASING_BRIDGE==='1'&&(await status(s)).channels.call.on,
  place:placeCall
};
function isDue(card,latest){
  return !card.closed&&card.next_step==='call'&&fmtDate(card.follow_up_on)===today()&&
    latest?.permission==='allowed'&&fmtDate(latest.callback_on)===today()&&latest.duration_sec>0&&
    ['answered','tour','followup'].includes(latest.outcome);
}
async function bridgeLines(db,s,guest,lock){
  const rows=await db.all(`SELECT id,e164,forward_to,assigned_user_id,record_calls,capabilities,provider FROM crm_phone_numbers
    WHERE workspace_id=? AND project_id=? AND status='active' ORDER BY id`+(lock?' FOR UPDATE':''),W(s));
  return rows.filter(n=>n.provider==='twilio'&&!Number(n.record_calls)&&String(n.capabilities).split(',').includes('voice')&&
    (!n.assigned_user_id||Number(n.assigned_user_id)===Number(s.userId))&&
    /^\+[1-9]\d{7,14}$/.test(n.forward_to)&&/^\+[1-9]\d{7,14}$/.test(n.e164)&&
    n.forward_to!==guest.phone&&n.e164!==guest.phone&&!rows.some(other=>other.e164===n.forward_to))
    .map(n=>({id:n.id,label:'Line ending '+n.e164.slice(-4)+' → staff ending '+n.forward_to.slice(-4)}));
}
async function checkBridge(db,s,guest,requested){
  const contact=await checkContact(db,s,guest,true);
  if(contact.blocked)fail(409,'Confirm the contact and check do-not-disturb before calling.');
  const lines=await bridgeLines(db,s,guest,true);
  const line=lines.find(n=>String(n.id)===requested);
  if(!line)fail(409,'Choose a configured staff line with recording disabled.');
  return {contact_id:contact.id,number_id:line.id};
}

// Persist the claim *before* dispatch. A lost response or crash must never cause
// the same click to redial. No phone or provider data is copied into this log.
export async function bridgeCall(s,input,admin,adapter=phone){
  if(!admin)fail(403,'Only CRM managers may start a callback.');
  if(input.confirm!=='1'||!validId(input.line))fail(400,'Choose the staff line and confirm this live callback.');
  if(!await adapter.ready(s))fail(409,'Calling is off. Check CRM phone settings with your administrator.');
  const vis=await propertyFilterSql(s,'p.id');
  const claim=await txRetry(async db=>{
    const guest=await cardOf(db,s,input.card,vis,true),{card}=guest;
    const key=[...W(s),card.property_id,card.id];
    const prior=await lastPermission(db,s,guest,true);
    const last=await db.get(`SELECT id,outcome,permission,duration_sec,callback_on,party_key FROM pm_leasing_calls
      WHERE workspace_id=? AND project_id=? AND property_id=? AND application_id=? ORDER BY id DESC LIMIT 1 FOR UPDATE`,key);
    if(!validId(input.revision)||Number(card.revision)!==Number(input.revision)||!isDue(card,last)||
      prior?.permission!=='allowed'||last.party_key!==destination(s,guest)||await held(db,s,guest,last.id,true))
      fail(409,'Reload the card. Only a verified callback due today can be started.');
    const target=await checkBridge(db,s,guest,input.line);
    const event=await db.run(`INSERT INTO pm_leasing_calls (workspace_id,project_id,property_id,application_id,session_key,
      called_on,direction,duration_sec,outcome,permission,created_by,party_key,bridge_line_id)
      VALUES (?,?,?,?,?,?,'bridge',0,'pending','unknown',?,?,?)`,
      [...key,'bridge-'+randomUUID(),today(),s.userId,destination(s,guest),target.number_id]);
    await db.run(`UPDATE pm_applications SET revision=revision+1,next_step='terms',follow_up_on=NULL
      WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?`,key);
    await record(db,s,card.id,'One callback requested through CRM');
    return {key,id:event.insertId,target,guest};
  });
  try{
    // Never retry this transaction. The durable claim remains visible even if
    // the process exits between requesting the call and recording the result.
    await tx(async db=>{
      const guest=await cardOf(db,s,input.card,vis,true);
      const args=[...claim.key,claim.id];
      const row=await db.get(`SELECT created_at FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND property_id=?
        AND application_id=? AND id=? AND direction='bridge' AND outcome='pending' AND reviewed_at IS NULL FOR UPDATE`,args);
      if(!row)return;
      let outcome='blocked',session=null;
      if(!guest.card.closed&&Number(guest.card.revision)===Number(input.revision)+1&&guest.phone===claim.guest.phone&&
        guest.email===claim.guest.email&&(await lastPermission(db,s,guest,true))?.permission==='allowed'){
        const target=await checkBridge(db,s,guest,input.line);
        if(target.contact_id===claim.target.contact_id&&await adapter.ready(s)){
          const result=await adapter.place(s,target);
          if(result.placed)session=await sessionEvidence(db,s,{sessionId:result.session_id,contactId:target.contact_id,
            phone:guest.phone,lineId:target.number_id,staffId:s.userId,createdAt:row.created_at},true);
          outcome=session?'placed':(!result.placed&&result.blocked)?'blocked':'uncertain';
        }
      }
      await db.run(`UPDATE pm_leasing_calls SET outcome=?,bridge_session_id=?
        WHERE workspace_id=? AND project_id=? AND property_id=? AND application_id=? AND id=?
        AND direction='bridge' AND outcome='pending' AND reviewed_at IS NULL`,[outcome,session?.id||null,...args]);
    });
  }catch{
    // The carrier may already have started the call. Never pass its message to the browser.
    await q(`UPDATE pm_leasing_calls SET outcome='uncertain' WHERE workspace_id=? AND project_id=? AND property_id=?
      AND application_id=? AND id=? AND direction='bridge' AND outcome='pending' AND reviewed_at IS NULL`,[...claim.key,claim.id]);
  }
  return Number(input.card);
}
