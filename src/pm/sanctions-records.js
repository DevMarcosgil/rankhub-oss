import {fail,txRetry} from '../crm/store.js';
import {seal,unseal} from '../vault.js';
import {permissionsFor} from '../field/team.js';
import {dateOf} from '../field/store.js';
import {pmRights,validId} from './operations-access.js';
import {propertyFilterSql} from './access.js';
import {scopeIds,exactName,statusOf} from './sanctions-queue.js';
import {vendorAccess} from './vendors.js';
import {selectedRecord,sourceChanged} from './sanctions-sources.js';
import {file,scanNames} from './sanctions-files.js';

const unavailable=()=>fail(404,'Review not found.');
const changed=()=>fail(409,'The case changed. Open the latest review before recording another action.');
const bind=(s,row,key)=>['pm-review-v1',...scopeIds(s),row.property_id,row.id,key].join(':');
const ids=(s,row)=>[...scopeIds(s),row.property_id,row.id];
const validDate=(value,label)=>{
  if(typeof value!=='string'||!/^[1-9]\d{3}-\d\d-\d\d$/.test(value))fail(400,'Check the '+label+'.');
  return dateOf(value,label);
};
export const canReview=({rights,grants})=>rights.admin&&rights.editLeases&&!grants.has('crm.assigned_only');

// Recheck direct staff access inside the write transaction, including
// changes to assigned properties after a user opened the form.
async function lockAccess(db,ctx,property,kind){
  const {scope:s,req,seat}=ctx;
  const staff=await db.get(`SELECT role FROM users WHERE workspace_id=? AND id=? AND deactivated_at IS NULL FOR UPDATE`,
    [s.workspaceId,s.userId]);
  if(!staff)fail(403,'Active reviewer access is required.');
  const role=await db.get(`SELECT r.id FROM field_user_roles u JOIN field_roles r ON r.workspace_id=u.workspace_id AND r.id=u.role_id
    WHERE u.workspace_id=? AND u.user_id=? FOR UPDATE`,[s.workspaceId,s.userId]);
  const grants=await permissionsFor(s,db);
  const rights=pmRights(req,grants,seat);
  if(kind==='vendor'){
    if(staff.role!=='owner'||!vendorAccess({...ctx,grants,rights}))unavailable();
    const app=await db.get("SELECT status FROM workspace_apps WHERE workspace_id=? AND app='books' FOR UPDATE",[s.workspaceId]);
    if(app&&app.status!=='active')unavailable();
  }
  if(!canReview({rights,grants}))fail(403,'You need permission to review these checks.');
  if(grants.has('properties.assigned_only')&&(!role||!await db.get(`SELECT property_id FROM pm_role_properties
    WHERE workspace_id=? AND project_id=? AND role_id=? AND property_id=? FOR UPDATE`,[...scopeIds(s),role.id,property])))unavailable();
  const found=await db.get(`SELECT id FROM pm_properties WHERE workspace_id=? AND project_id=? AND id=?
    AND archived_at IS NULL FOR UPDATE`,[...scopeIds(s),property]);
  if(!found)unavailable();
}

function comparison(input,name,date){
  if(input.confirm!=='yes')fail(400,'Confirm your authorization and verify the source before comparing.');
  const published=validDate(input.sourceDate,'release date');
  if(published>date)fail(400,'Enter the actual release date, no later than today.');
  return {published,evidence:scanNames(name,file(input.sdn),file(input.alt))};
}

export async function createReview(ctx,date){
  const {scope:s,input}=ctx;
  if(!validId(input.property))fail(400,'Choose the property for this review.');
  return txRetry(async db=>{
    await lockAccess(db,ctx,input.property,input.source);
    const {name,link}=await selectedRecord(db,ctx);
    if(!name||name.length>180||/[\x00-\x1f\x7f]/.test(name))fail(400,'Enter a name up to 180 characters.');
    const {published,evidence}=comparison(input,name,date);
    const row={property_id:Number(input.property)};
    const saved=await db.run(`INSERT INTO pm_name_reviews
      (workspace_id,project_id,property_id,subject_name,source_date,evidence_json,checked_by,subject_key,source_kind,source_id)
      VALUES (?,?,?,'',?,'{}',?,?,?,?)`,[...scopeIds(s),row.property_id,published,s.userId,exactName(s,name),link?.kind??null,link?.id??null]);
    row.id=saved.insertId;
    const sealed=seal({name,evidence,link},bind(s,row,'comparison'));
    await db.run(`UPDATE pm_name_reviews SET evidence_json=? WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?`,
      [JSON.stringify(sealed),...ids(s,row)]);
    return row.id;
  });
}

async function load(db,ctx,id,vis,date,lock){
  const {scope:s}=ctx;
  const suffix=lock?' FOR UPDATE':'';
  const row=await db.get(`SELECT r.*,p.name property,DATE_FORMAT(r.source_date,'%Y-%m-%d') published
    FROM pm_name_reviews r JOIN pm_properties p ON r.property_id=p.id AND r.workspace_id=p.workspace_id AND r.project_id=p.project_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.id=? AND p.archived_at IS NULL`+vis.sql+suffix,
    [...scopeIds(s),id,...vis.args]);
  if(!row||(row.source_kind==='vendor'&&!vendorAccess(ctx)))unavailable();
  if(lock)await lockAccess(db,ctx,row.property_id,row.source_kind);
  const steps=await db.all(`SELECT revision,kind,DATE_FORMAT(due_on,'%Y-%m-%d') due,DATE_FORMAT(source_date,'%Y-%m-%d') published,
    result_key AS result,created_by,created_at,detail_sealed FROM pm_review_steps WHERE workspace_id=? AND project_id=?
    AND property_id=? AND review_id=? ORDER BY revision DESC`+suffix,ids(s,row));
  try{
    // Legacy plaintext decisions are readable without changing the original record.
    if(row.subject_key!==null){
      const data=unseal(row.evidence_json,bind(s,row,'comparison'));
      row.link=data.link;
      row.subject_name=data.name;
      row.evidence=data.evidence;
    }else row.evidence=JSON.parse(row.evidence_json);
    if(row.review_note_sealed)row.reason=unseal(row.review_note_sealed,bind(s,row,'decision')).reason;
    for(const step of steps){
      const data=unseal(step.detail_sealed,bind(s,row,'step-'+step.revision));
      step.reference=data.reference;
      step.evidence=data.evidence;
    }
  }catch{
    fail(409,'The private review could not be opened. Check the application encryption key before proceeding.');
  }
  row.stale=await sourceChanged(db,s,row,lock);
  return {...row,steps,revision:steps[0]?.revision||0,due:steps[0]?.due||null,group:statusOf(row,steps[0],date)};
}

async function resolve(db,s,row,input,choices){
  if(row.decision)changed();
  if(typeof input.decision!=='string'||!Object.hasOwn(choices,input.decision))
    fail(400,'Choose a review outcome.');
  const reason=typeof input.reason==='string'?input.reason.trim():'';
  if(reason.length<12||reason.length>800||/@|https?:\/\/|(?:\d[ ().-]*){7}/i.test(reason))
    fail(400,'Use 12–800 characters. Leave out private identifiers, addresses and links.');
  const note=seal({reason},bind(s,row,'decision'));
  const result=await db.run(`UPDATE pm_name_reviews SET decision=?,review_note_sealed=?,reviewed_by=?,reviewed_at=UTC_TIMESTAMP(3)
    WHERE workspace_id=? AND project_id=? AND property_id=? AND id=? AND decision IS NULL`,
    [input.decision,JSON.stringify(note),s.userId,...ids(s,row)]);
  if(result.affectedRows!==1)changed();
}

async function append(db,s,row,input,date){
  const kind=input.action;
  if(!['plan','complete','reopen','recheck'].includes(kind))fail(400,'Choose a follow-up action.');
  if(input.confirm!=='yes')fail(400,'Confirm this case action.');
  if(!row.decision||!(input.revision==='0'||validId(input.revision))||Number(input.revision)!==row.revision)changed();
  if(kind!=='recheck'&&(kind==='reopen')!==(row.group==='complete'))changed();
  const data={};
  let due=null,source=null,result=null;
  if(kind==='recheck'){
    const {published,evidence}=comparison(input,row.subject_name,date);
    const prior=row.steps.find(step=>step.kind==='recheck')||row;
    if(published<prior.published)fail(409,'Choose a list at least as recent as the latest comparison.');
    if([row,...row.steps].some(r=>r.evidence?.sdn===evidence.sdn&&(!evidence.alt||r.evidence.alt===evidence.alt)))
      fail(409,'These files have already been compared. Use updated files or review the earlier evidence.');
    data.evidence=evidence;
    source=published;
    due=date;
  }else if(kind==='complete'){
    if(!['reviewed','distinct'].includes(input.result))fail(400,'Choose the verified outcome.');
    const reference=typeof input.reference==='string'?input.reference.trim():'';
    if(!/^[\p{L}\p{N} _-]{3,48}$/u.test(reference)||!/\p{L}/u.test(reference)||/(?:\p{N}[ _-]*){7}/u.test(reference))
      fail(400,'Use a short case reference with a letter. Leave out contact details and personal identifiers.');
    result=input.result;
    data.reference=reference;
  }else{
    due=validDate(input.due,'follow-up date');
    if(due<date)fail(400,'Use today or a future follow-up date.');
    if(kind==='plan'&&due===row.due)fail(409,'This check is already scheduled for that date.');
  }
  const revision=row.revision+1;
  const details=seal(data,bind(s,row,'step-'+revision));
  await db.run(`INSERT INTO pm_review_steps
    (workspace_id,project_id,property_id,review_id,revision,kind,due_on,source_date,result_key,detail_sealed,created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,[...ids(s,row),revision,kind,due,source,result,JSON.stringify(details),s.userId]);
}

export async function caseRecord(ctx,date,choices){
  const {scope:s,input,post}=ctx;
  if(!validId(input.review))unavailable();
  const vis=await propertyFilterSql(s);
  return txRetry(async db=>{
    const row=await load(db,ctx,input.review,vis,date,post);
    if(post){
      if(row.stale&&input.action==='recheck')fail(409,'The original record changed. Start a new comparison.');
      if(['source','selection','property','name','building'].some(key=>input[key]!==undefined))
        fail(400,'Use the original property and subject for a follow-up.');
      if(input.action==='resolve')await resolve(db,s,row,input,choices);
      else await append(db,s,row,input,date);
    }
    return row;
  });
}
