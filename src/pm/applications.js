import {q,one} from '../db.js';
import {fail,str,emailOf,activity} from '../crm/store.js';
import {businessDay,businessTime,dateOf,fmtDate,retryTx} from '../field/store.js';
import {hashToken,newHexToken} from '../util/token-hash.js';
import {unseal} from '../vault.js';
import {rentalUnitSql} from './beds-access.js';
import {validId} from './operations-access.js';
import {propertyFilterSql} from './access.js';
import {newRentalContact,rentalContact} from './contacts.js';
import {createLeaseIn,insertParty} from './leases.js';
import {clearCallHistory} from './call-privacy.js';

export const sources={search:'Search',listing:'Rental listing',website:'Website',social:'Social media',
  referral:'Referral',sign:'Yard sign',walkin:'Walk-in',other:'Other or unknown'};
export const steps={contact:'Make contact',tour:'Arrange a tour',documents:'Check documents',review:'Review application',
  call:'Return a call',terms:'Discuss terms'};
// Only the consent-checked call log may create a callback task.
const followStep=value=>{
  if(value==='call') fail(400,'Use Leasing calls to verify permission and schedule a callback.');
  return pick(value,steps,'a next step');
};
export const stages={inquiry:'New inquiry',invited:'Collecting applications',submitted:'Ready for review',
  reviewed:'Staff review complete',drafted:'Lease drafted',closed:'Closed'};
export const reasons={withdrawn:'Applicant withdrew',duplicate:'Duplicate inquiry',unavailable:'Unit unavailable',
  other:'Closed by staff'};
export const W=s=>[s.workspaceId,s.projectId];
export const binding=(s,id)=>'pm-application:'+W(s).join(':')+':'+id;
export const terminal=card=>card.stage==='drafted'||card.stage==='closed';
export const cardAccess=({rights,grants})=>rights.editLeases&&!grants.has('crm.assigned_only');
const today=()=>businessDay().date;
const openUnit=`p.archived_at IS NULL AND p.status<>'inactive' AND u.status<>'offline'`;
const unitJoin=`JOIN pm_properties p ON p.workspace_id=u.workspace_id AND p.project_id=u.project_id AND p.id=u.property_id`;
const cardJoin=`FROM pm_applications a JOIN pm_units u ON u.workspace_id=a.workspace_id AND u.project_id=a.project_id
  AND u.property_id=a.property_id AND u.id=a.unit_id ${unitJoin}`;
const usable=`u.status IN ('vacant','notice','turn') AND ${rentalUnitSql}`;
const cardWhere='workspace_id=? AND project_id=? AND id=?';
const peopleWhere='workspace_id=? AND project_id=? AND application_id=?';
const personWhere=peopleWhere+' AND id=?';
const pick=(value,labels,label)=>{
  if(typeof value!=='string'||!Object.hasOwn(labels,value)) fail(400,'Choose '+label+'.');
  return value;
};
export function cardId(value){
  if(!validId(value)) fail(404,'Guest card not found.');
  return Number(value);
}
export function requiredDate(value,label){
  const day=typeof value==='string'&&dateOf(value,label);
  if(!day||day<'1900-01-01') fail(400,label+' is required.');
  return day;
}
export function identity(input){
  const name=str(input.name,{min:1,max:160,label:'Applicant name'});
  const email=emailOf(input.email);
  if(!email) fail(400,'Enter an email address.');
  return {name,email};
}
export async function record(db,s,id,label){
  await db.run(`INSERT INTO pm_application_history (workspace_id,project_id,application_id,user_id,action_label)
    VALUES (?,?,?,?,?)`,[...W(s),id,s.userId??null,label]);
  await activity(db,s,'pm.application.updated',id,label);
}

export async function guestQueue(s,input){
  const vis=await propertyFilterSql(s,'p.id');
  const choices=await q(`SELECT u.id,u.label,p.name,u.status FROM pm_units u ${unitJoin}
    WHERE u.workspace_id=? AND u.project_id=? AND ${openUnit} AND ${usable}${vis.sql} ORDER BY p.name,u.label,u.id`,
  [...W(s),...vis.args]);
  const unit=input.unit===undefined?null:cardId(input.unit);
  if(unit&&!choices.some(row=>row.id===unit)) fail(404,'Available unit not found.');
  const source=input.source?pick(input.source,sources,'a source'):'';
  const from=input.from?requiredDate(input.from,'From date'):'';
  const to=input.to?requiredDate(input.to,'Through date'):'';
  if(from&&to&&from>to) fail(400,'Choose an end date on or after the start date.');
  const closed=input.list==='closed';
  const page=input.page===undefined?1:cardId(input.page);
  if(page>1000000) fail(400,'Choose a smaller page number.');
  const where=`WHERE a.workspace_id=? AND a.project_id=? AND p.archived_at IS NULL${vis.sql}`+
    (source?' AND a.source_key=?':'')+(from?' AND a.created_on>=?':'')+(to?' AND a.created_on<=?':'');
  const params=[...W(s),...vis.args,...[source,from,to].filter(Boolean)];
  const funnel=await q(`SELECT a.source_key,COUNT(*) inquiries,COUNT(a.first_tour_on) tours,
    COUNT(a.first_submitted_on) submissions,COUNT(a.lease_id) drafts,
    SUM(CASE WHEN l.activated_at IS NOT NULL AND l.status IN ('active','notice','ended') THEN 1 ELSE 0 END) started
    ${cardJoin} LEFT JOIN pm_leases l ON l.id=a.lease_id AND l.unit_id=a.unit_id AND l.property_id=a.property_id
      AND l.workspace_id=a.workspace_id AND l.project_id=a.project_id
    ${where} GROUP BY a.source_key ORDER BY inquiries DESC,a.source_key`,params);
  const rows=await q(`SELECT a.id,a.stage,a.follow_up_on,a.next_step,a.source_key,
    p.name AS property_name,u.label,c.guest_name,a.first_tour_on
    ${cardJoin} JOIN pm_applicants c ON c.workspace_id=a.workspace_id AND c.project_id=a.project_id
      AND c.application_id=a.id AND c.position_no=1
    ${where} AND a.stage ${closed?'':'NOT'} IN ('closed','drafted')
    ORDER BY ${closed?'a.id DESC':'a.follow_up_on,a.id'} LIMIT 41 OFFSET ?`,[...params,(page-1)*40]);
  return {choices,rows:rows.slice(0,40),more:rows.length>40,funnel,filters:{source,from,to,closed,page,unit}};
}

async function findCard(s,id,db){
  const vis=await propertyFilterSql(s,'p.id');
  const sql=`SELECT a.*,p.name AS property_name,u.label,u.status AS unit_state,p.status AS property_state
    ${cardJoin} WHERE a.workspace_id=? AND a.project_id=? AND a.id=? AND p.archived_at IS NULL${vis.sql}`;
  const params=[...W(s),id,...vis.args];
  const card=db?await db.get(sql+' FOR UPDATE',params):await one(sql,params);
  if(!card) fail(404,'Guest card not found.');
  return card;
}
async function match(db,s,email){
  const sql=`SELECT id,name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=?
    AND deleted_at IS NULL AND archived_at IS NULL AND merged_into_id IS NULL`;
  return db?db.get(sql+' FOR UPDATE',[...W(s),email]):one(sql,[...W(s),email]);
}
export async function guestCard(s,id,rights){
  const card=await findCard(s,id);
  const rows=await q(`SELECT id,position_no,guest_name,email,answers_sealed,consented_at,consent_version,
    CASE WHEN token_hash IS NOT NULL AND expires_at>NOW(3) THEN expires_at END AS expiry
    FROM pm_applicants WHERE ${peopleWhere} ORDER BY position_no`,[...W(s),id]);
  const people=[];
  for(const row of rows){
    const {answers_sealed,consented_at,expiry,...person}=row;
    if(answers_sealed){
      const {letter,image,...profile}=unseal(answers_sealed,binding(s,row.id));
      person.answers=profile;
      person.letter=rights.documents?letter:'';
      person.image=rights.documents?image:'';
      person.hasLetter=!!(letter||image);
      person.consent=businessTime(consented_at);
    }
    if(expiry) person.expiry=businessTime(expiry);
    if(card.stage==='reviewed'&&rights.saveStatement) person.contact=await match(null,s,row.email);
    people.push(person);
  }
  const history=await q(`SELECT user_id,action_label,happened_at FROM pm_application_history
    WHERE ${peopleWhere} ORDER BY id DESC`,[...W(s),id]);
  // Read only the immutable source of this authorized guest card. No current
  // feed credentials, internal partner names or other properties are needed.
  const origin=card.source_key==='listing'&&!card.redacted_at?await one(`SELECT r.site_id,r.site_title,r.revision,
    h.channel_id,h.revision AS partner_revision FROM pm_applications a
    LEFT JOIN pm_vacancy_referrals r ON r.workspace_id=a.workspace_id AND r.project_id=a.project_id AND r.application_id=a.id
    LEFT JOIN pm_listing_referrals h ON h.workspace_id=a.workspace_id AND h.project_id=a.project_id AND h.application_id=a.id
    WHERE a.workspace_id=? AND a.project_id=? AND a.id=? AND a.property_id=? AND a.unit_id=? AND a.redacted_at IS NULL`,
    [...W(s),id,card.property_id,card.unit_id]):null;
  return {card,people,history,origin,done:terminal(card),ready:people.every(p=>p.answers)};
}

async function addGuest(db,s,id,input,rows){
  const {name,email}=identity(input);
  if(rows.some(person=>person.email===email)) fail(409,'Each person needs a separate email and private invitation.');
  if(rows.length>=10) fail(409,'A guest card can include up to ten applicants.');
  await db.run(`INSERT INTO pm_applicants (workspace_id,project_id,application_id,position_no,guest_name,email)
    VALUES (?,?,?,?,?,?)`,[...W(s),id,rows.length+1,name,email]);
}

export async function createCard(db,s,input,{publicOrigin}={}){
  // The approving host is responsible for the queue. A guest, never the host, submitted a public form.
  const vis=await propertyFilterSql(s,'p.id');
  const u=await db.get(`SELECT u.id,u.property_id FROM pm_units u ${unitJoin}
    WHERE u.workspace_id=? AND u.project_id=? AND u.id=? AND ${openUnit} AND ${usable}${vis.sql} FOR UPDATE`,
  [...W(s),cardId(input.unit),...vis.args]);
  if(!u) fail(404,'Available unit not found.');
  const source=pick(input.source,sources,'a source');
  const due=requiredDate(input.due,'Next follow-up');
  const step=followStep(input.step??'contact');
  const result=await db.run(`INSERT INTO pm_applications
    (workspace_id,project_id,property_id,unit_id,created_by,created_on,source_key,follow_up_on,next_step)
    VALUES (?,?,?,?,?,?,?,?,?)`,[...W(s),u.property_id,u.id,s.userId,today(),source,due,step]);
  const id=Number(result.insertId);
  await addGuest(db,s,id,input,[]);
  await record(db,publicOrigin?{...s,userId:null}:s,id,(publicOrigin||'Inquiry opened')+' · follow up '+due);
  return {id};
}

// Normal lease validations, household roles and CRM visibility apply to every party.
// An email alone cannot authorize linking an applicant to an existing CRM record.
async function draftLease(db,s,input,card,people){
  if(card.stage!=='reviewed'||!people.every(p=>p.consented_at)) fail(409,'Complete the household review first.');
  if(input.confirm!=='1') fail(400,'Check the identities and proposed terms before drafting.');
  if(!['vacant','notice','turn'].includes(card.unit_state)||card.property_state==='inactive')
    fail(409,'Check unit availability before drafting.');
  const contacts=[];
  for(const p of people){
    const found=await match(db,s,p.email);
    const selected=input['contact_'+p.id];
    if(found){
      if(!validId(selected)||Number(selected)!==Number(found.id)) fail(409,'Verify the matching contact before drafting.');
      contacts.push(await rentalContact(db,s,found.id));
    }else{
      if(selected) fail(409,'The contact changed. Refresh the card and check the names.');
      const {name}=unseal(p.answers_sealed,binding(s,p.id));
      contacts.push(await newRentalContact(db,s,{new_contact_name:name,new_contact_email:p.email}));
    }
  }
  const lease=await createLeaseIn(db,s,{unit_id:card.unit_id,tenant_contact_id:contacts[0].id,start_on:input.start_on,
    end_on:input.end_on,rent:input.rent,deposit:input.deposit,due_day:input.due_day});
  for(const contact of contacts.slice(1)) await insertParty(db,s,{...lease,property_id:card.property_id},contact,'tenant');
  return lease.id;
}

export async function updateApplication({scope:s,rights,input}){
  return retryTx(async db=>{
    if(input.action==='create') return createCard(db,s,input);
    const id=cardId(input.card);
    const card=await findCard(s,id,db);
    if(!validId(input.revision)||Number(input.revision)!==card.revision) fail(409,'This guest card changed. Reload before continuing.');
    const key=[...W(s),id];
    const people=await db.all(`SELECT id,position_no,email,consented_at,answers_sealed FROM pm_applicants
      WHERE ${peopleWhere} ORDER BY position_no FOR UPDATE`,key);
    if(!people.length) fail(409,'Missing primary applicant. Ask a manager to check this record.');
    const expired=terminal(card);
    let label,issued;
    if(input.action==='redact'){
      if(!rights.admin) fail(403,'An administrator must confirm retention cleanup.');
      if(!expired||card.redacted_at) fail(409,'Close the card before clearing personal data.');
      if(input.confirm!=='1') fail(400,'Check the retention requirement and legal holds before confirming removal.');
      await db.run(`UPDATE pm_applicants SET guest_name='Cleared',email='',answers_sealed=NULL,token_hash=NULL,
        expires_at=NULL,consented_at=NULL,consent_version=NULL WHERE ${peopleWhere}`,key);
      await clearCallHistory(db,s,card);
      await db.run(`UPDATE pm_applications SET redacted_at=NOW(3) WHERE ${cardWhere}`,key);
      label='Application personal data cleared';
    }else if(expired){
      fail(409,'This card has already been closed.');
    }else if(input.action==='close'){
      label=reasons[pick(input.reason,reasons,'a closing reason')];
      card.stage='closed';
    }else if(input.action==='follow'){
      card.next_step=followStep(input.step);
      card.follow_up_on=requiredDate(input.due,'Next follow-up');
      label=steps[card.next_step]+' · '+card.follow_up_on;
    }else if(input.action==='toured'){
      if(card.first_tour_on) fail(409,'The first tour is already recorded.');
      const date=requiredDate(input.tour_on,'Tour date');
      if(date>today()) fail(400,'Record a visit only after it happens.');
      card.first_tour_on=date;
      label='Toured · '+date;
    }else if(input.action==='review'){
      if(!rights.documents) fail(403,'Document access is required to complete a review.');
      if(card.stage!=='submitted'||!people.every(p=>p.consented_at)) fail(409,'Wait for each applicant to submit.');
      if(input.confirm!=='1') fail(400,'Check the household details before finishing review.');
      card.stage='reviewed';
      card.next_step='terms';
      label='Household review completed';
    }else if(input.action==='draft'){
      if(!rights.saveStatement) fail(403,'Money editing access is required to enter lease terms.');
      card.lease_id=await draftLease(db,s,input,card,people);
      card.stage='drafted';
      label='Drafted lease #'+card.lease_id;
    }else if(input.action==='add'){
      await addGuest(db,s,id,input,people);
      card.stage='invited';
      card.next_step='contact';
      label='Co-applicant added · review required';
    }else if(['invite','revoke'].includes(input.action)){
      const person=people.find(p=>p.id===cardId(input.person));
      if(!person) fail(404,'Applicant not found.');
      if(person.consented_at) fail(409,'This person already submitted an application.');
      if(input.action==='invite'){
        if(card.unit_state==='offline'||card.property_state==='inactive') fail(409,'Check unit availability before inviting.');
        const token=newHexToken();
        await db.run(`UPDATE pm_applicants SET token_hash=?,issued_by=?,expires_at=DATE_ADD(NOW(3),INTERVAL 7 DAY)
          WHERE ${personWhere}`,[hashToken(token),s.userId,...key,person.id]);
        issued={path:'/share/application/'+token,personId:person.id};
        card.stage='invited';
        card.next_step='documents';
        label='Invitation created';
      }else{
        await db.run(`UPDATE pm_applicants SET token_hash=NULL,expires_at=NULL WHERE ${personWhere}`,[...key,person.id]);
        label='Invitation revoked';
      }
      label+=' · applicant '+person.position_no;
    }else fail(400,'Choose a guest card action.');
    if(terminal(card)){
      card.follow_up_on=null;
      await db.run(`UPDATE pm_applicants SET token_hash=NULL,expires_at=NULL WHERE ${peopleWhere}`,key);
    }
    await db.run(`UPDATE pm_applications SET revision=revision+1,stage=?,next_step=?,follow_up_on=?,first_tour_on=?,
      lease_id=? WHERE ${cardWhere}`,[card.stage,card.next_step,fmtDate(card.follow_up_on),fmtDate(card.first_tour_on),
      card.lease_id,...key]);
    await record(db,s,id,label);
    return {id,issued};
  });
}
