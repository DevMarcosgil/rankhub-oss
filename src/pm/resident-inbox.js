// Household inbox. Consent is for optional posts in one resident portal only.
// A rotation or renewal never copies the previous household’s messages or permission.
import {createHmac,randomBytes} from 'node:crypto';
import {config} from '../config.js';
import {can} from '../security.js';
import {scheduledReader} from './collections.js';
import {appsFor} from '../entitlements.js';
import {activity,fail,str,txRetry} from '../crm/store.js';
import {businessDay,businessTime,fmtDate} from '../field/store.js';
import {hashToken} from '../util/token-hash.js';
import {addDays,LIVE_LEASE} from './leases.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';

const key=s=>[s.workspaceId,s.projectId];
const random=()=>randomBytes(16).toString('hex');
const signatureKey=config.sessionSecret||random();
const gone=()=>fail(404,'Resident inbox not found.');
const stale=()=>fail(409,'The message or its audience changed. Check the eligible households and preview again.');
const id=value=>{if(!validId(value)) fail(400,'Choose a valid record.');return Number(value);};
const text=(v,max=1200,min=1)=>str(v,{label:'Message',min,max}).replace(/\r\n?/g,'\n');
const surveyNames={repair:'Maintenance',move:'Move-out'};
const moveDue=(lease,today)=>lease.status==='notice'||[lease.end_on,lease.move_out_on].some(v=>v&&fmtDate(v)<=addDays(today,30));
const notUnique=e=>{if(e.code==='ER_DUP_ENTRY') fail(409,'This has already been saved. Refresh to see the latest activity.');throw e;};
const savedLabel=(input,labels)=>typeof input.saved==='string'&&Object.hasOwn(labels,input.saved)?labels[input.saved]:null;

// Lock the lease and the exact token row before publishing or accepting an answer.
async function resident(db,scope,link,today,lock){
  const l=await db.get(`SELECT l.id,l.property_id,l.unit_id,l.status,l.move_out_on,l.end_on,p.name
    FROM pm_leases l JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.id=? AND p.archived_at IS NULL AND l.status IN (?)
      AND l.start_on<=? AND (l.end_on IS NULL OR l.end_on>=?) AND (l.move_out_on IS NULL OR l.move_out_on>=?)`+lock,
    [...key(scope),link.lease_id,LIVE_LEASE,today,today,today]);
  if(!l) gone();
  const k=await db.get(`SELECT id FROM pm_portal_links WHERE workspace_id=? AND project_id=? AND id=? AND lease_id=?
    AND kind='tenant' AND token_hash=? AND revoked_at IS NULL`+lock,[...key(scope),link.id,l.id,hashToken(link.token)]);
  if(!k) gone();
  const ids=[...key(scope),l.property_id,l.id,k.id];
  const c=await db.get(`SELECT opted_in,revision FROM pm_resident_channels WHERE workspace_id=? AND project_id=?
    AND property_id=? AND lease_id=? AND link_id=?`+lock,ids);
  return {l,ids,enabled:!!c?.opted_in,revision:c?.revision};
}
async function repairs(db,ids,l,target){
  return db.all(`SELECT id,description FROM pm_requests WHERE workspace_id=? AND project_id=? AND property_id=?
    AND lease_id=? AND unit_id=? AND status IN ('done','closed')`+(target?' AND id=? FOR UPDATE':' ORDER BY id DESC'),
    [...ids.slice(0,4),l.unit_id,...(target?[target]:[])]);
}

export async function residentInbox(link,input,post){
  if(!(await appsFor(link.workspace_id)).has('pm')) gone();
  const scope={workspaceId:link.workspace_id,projectId:link.project_id,userId:null};
  const readReminder=post?null:await scheduledReader(link);
  return txRetry(async db=>{
    const today=businessDay().date;
    const {l,ids,enabled,revision}=await resident(db,scope,link,today,post?' FOR UPDATE':'');
    if(!post){
      const messages=await db.all(`SELECT sender,body,created_at FROM pm_resident_messages WHERE workspace_id=? AND project_id=?
        AND property_id=? AND lease_id=? AND link_id=? ORDER BY id DESC LIMIT 100`,ids);
      const answered=await db.all(`SELECT kind,target_id FROM pm_resident_surveys WHERE workspace_id=? AND project_id=?
        AND property_id=? AND lease_id=?`,ids.slice(0,4));
      const pending=(kind,target)=>!answered.some(r=>r.kind===kind&&r.target_id===target);
      const surveys=(await repairs(db,ids,l)).filter(r=>pending('repair',r.id)).map(r=>({kind:'repair',target:r.id,
        subject:'Maintenance #'+r.id+' · '+r.description.slice(0,140),question:'How satisfied are you with this repair?'}));
      if(moveDue(l,today)&&pending('move',0))
        surveys.unshift({kind:'move',target:0,subject:'Move-out',question:'How has the move-out process been so far?'});
      return {messages,enabled,property:l.name,surveys,requestKey:random(),businessTime,
        rentReminder:enabled&&readReminder?await readReminder(db):null,
        saved:savedLabel(input,{subscribe:'Portal messages enabled.',unsubscribe:'New messages paused.',reply:'Your message is in the office inbox.',survey:'Thank you. Your response was recorded.'})};
    }
    if(['project','project_id','workspace_id','property','lease','link_id'].some(f=>input[f]!==undefined))
      fail(400,'Use the inbox on your own resident link.');
    const {action}=input;
    if(action==='subscribe'||action==='unsubscribe'){
      const value=action==='subscribe'?1:0;
      await db.run(`INSERT INTO pm_resident_channels (workspace_id,project_id,property_id,lease_id,link_id,opted_in)
        VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE opted_in=?,revision=revision+1,changed_at=NOW(3)`,[...ids,value,value]);
    }else if(action==='reply'){
      if(!enabled) fail(409,'Enable portal messages before posting.');
      if(typeof input.key!=='string'||!/^[a-f0-9]{32}$/.test(input.key)) fail(400,'Reload the form before posting.');
      await db.run(`INSERT INTO pm_resident_messages (workspace_id,project_id,property_id,lease_id,link_id,channel_revision,
        sender,request_key,body) VALUES (?,?,?,?,?,?,'resident',?,?)`,[...ids,revision,input.key,text(input.text)]).catch(notUnique);
    }else if(action==='survey'){
      const score=Number(input.score);
      if(!validId(input.score)||score>5) fail(400,'Select a rating from 1 to 5.');
      let target=0;
      if(input.kind==='repair'){
        target=id(input.target);
        if(!(await repairs(db,ids,l,target)).length) gone();
      }else if(input.kind==='move'&&String(input.target)==='0'){
        if(!moveDue(l,today)) fail(409,'The move-out survey opens with notice or during the last 30 days.');
      }else fail(400,'Choose a survey.');
      await db.run(`INSERT INTO pm_resident_surveys (workspace_id,project_id,property_id,lease_id,link_id,kind,target_id,score,body)
        VALUES (?,?,?,?,?,?,?,?,?)`,[...ids,input.kind,target,score,text(input.text,800,0)]).catch(notUnique);
    }else fail(400,'Choose an inbox action.');
    await activity(db,scope,'pm.inbox.'+action,l.id,'Resident portal link '+link.id);
    return {saved:action};
  });
}

const audienceQuery=`SELECT l.id,l.property_id,p.name,u.label,k.id AS link_id,c.opted_in,c.revision
  FROM pm_leases l JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
  JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
  LEFT JOIN pm_portal_links k ON k.workspace_id=l.workspace_id AND k.project_id=l.project_id AND k.lease_id=l.id
    AND k.kind='tenant' AND k.revoked_at IS NULL
  LEFT JOIN pm_resident_channels c ON c.workspace_id=l.workspace_id AND c.project_id=l.project_id AND c.property_id=l.property_id
    AND c.lease_id=l.id AND c.link_id=k.id
  WHERE l.workspace_id=? AND l.project_id=? AND p.archived_at IS NULL AND l.status IN (?)
  AND l.start_on<=? AND (l.end_on IS NULL OR l.end_on>=?) AND (l.move_out_on IS NULL OR l.move_out_on>=?)`;

function messagePreview(scope,rows,properties,input,publish){
  const audience=str(input.audience,{label:'Audience',max:40,min:1});
  const targets=rows.filter(r=>audience==='all'||audience==='property-'+r.property_id||audience==='lease-'+r.id);
  if(!targets.length&&audience!=='all'&&!properties.some(p=>audience==='property-'+p.id)) gone();
  const recipients=targets.filter(r=>r.opted_in);
  if(!recipients.length) fail(409,'No current households have enabled portal messages for this audience.');
  const body=text(input.text);
  const nonce=publish?input.nonce:random(),expires=publish?Number(input.expires):Date.now()+600000;
  if(typeof nonce!=='string'||!/^[a-f0-9]{32}$/.test(nonce)||!Number.isSafeInteger(expires)||expires<Date.now()) stale();
  const stamp=createHmac('sha256',signatureKey).update(JSON.stringify(['resident-inbox',...key(scope),scope.userId,
    audience,body,nonce,expires,recipients.map(r=>[r.id,r.link_id,r.revision,r.name,r.label])])).digest('hex');
  if(publish&&input.stamp!==stamp) stale();
  const deliveries=recipients.map(r=>({...r,body:body.replace(/\{\{(property|unit)\}\}/g,(_,name)=>name==='unit'?r.label:r.name)}));
  return {audience,nonce,expires,stamp,text:body,skipped:targets.length-deliveries.length,deliveries};
}

async function address(db,scope,input,vis){
  const table=({message:'pm_resident_messages',survey:'pm_resident_surveys'})[input.kind];
  if(!['message','survey'].includes(input.kind)) fail(400,'Choose an inbox item.');
  const item=id(input.item);
  const row=await db.get(`SELECT m.id,m.addressed_at FROM `+table+` m JOIN pm_properties p
    ON p.workspace_id=m.workspace_id AND p.project_id=m.project_id AND p.id=m.property_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.id=? AND p.archived_at IS NULL`+
    (input.kind==='message'?" AND m.sender='resident'":'')+vis.sql+' FOR UPDATE',[...key(scope),item,...vis.args]);
  if(!row) gone();
  if(row.addressed_at) fail(409,'This item is already marked as handled.');
  await db.run('UPDATE '+table+` SET addressed_at=NOW(3),addressed_by=?,staff_note=?
    WHERE workspace_id=? AND project_id=? AND id=?`,[scope.userId,text(input.note,500),...key(scope),item]);
  await activity(db,scope,'pm.inbox.address',item,input.kind+' marked as handled');
}

export async function staffInbox({scope,base,post,input,req}){
  const canPublish=can(req.auth,'publish');
  const vis=await propertyFilterSql(scope,'p.id');
  const publish=post&&input.action==='publish';
  return txRetry(async db=>{
    if(post&&input.action==='address'){
      await address(db,scope,input,vis);
      return {redirect:base+'&saved=address'};
    }
    if(post&&!publish&&input.action!=='preview') fail(400,'Choose an inbox action.');
    const today=businessDay().date;
    const rows=await db.all(audienceQuery+vis.sql+' ORDER BY p.name,p.id,u.label,l.id,k.id'+(publish?' FOR UPDATE':''),
      [...key(scope),LIVE_LEASE,today,today,today,...vis.args]);
    const properties=await db.all(`SELECT p.id,p.name FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=?
      AND p.archived_at IS NULL`+vis.sql+' ORDER BY p.name,p.id',[...key(scope),...vis.args]);
    const preview=post?messagePreview(scope,rows,properties,input,publish):null;
    if(preview&&!canPublish) fail(403,'Portal announcements need publishing permission.');
    if(publish){
      for(const r of preview.deliveries){
        await db.run(`INSERT INTO pm_resident_messages (workspace_id,project_id,property_id,lease_id,link_id,channel_revision,
          sender,request_key,body,created_by) VALUES (?,?,?,?,?,?,'office',?,?,?)`,
          [...key(scope),r.property_id,r.id,r.link_id,r.revision,preview.stamp,r.body,scope.userId]).catch(notUnique);
      }
      await activity(db,scope,'pm.inbox.publish',null,'Portal post to '+preview.deliveries.length+' opted-in households');
      return {redirect:base+'&saved=publish'};
    }
    const filter=input.property?id(input.property):null;
    if(filter&&!properties.some(p=>p.id===filter)) gone();
    const propArgs=filter?[filter]:[],propSql=filter?' AND p.id=?':'';
    const history=async(kind)=>{
      const survey=kind==='survey',table=survey?'pm_resident_surveys':'pm_resident_messages';
      const select=survey?"m.kind,m.score,m.target_id,'resident' AS sender":"m.sender";
      const sql='SELECT '+select+`,m.id,m.body,m.lease_id,m.link_id,m.created_at,m.addressed_at,m.staff_note,p.name AS property,u.label
        FROM `+table+` m JOIN pm_properties p ON p.workspace_id=m.workspace_id AND p.project_id=m.project_id AND p.id=m.property_id
        JOIN pm_leases l ON l.workspace_id=m.workspace_id AND l.project_id=m.project_id AND l.id=m.lease_id AND l.property_id=m.property_id
        JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=l.property_id
        WHERE m.workspace_id=? AND m.project_id=? AND p.archived_at IS NULL`+vis.sql+propSql;
      const args=[...key(scope),...vis.args,...propArgs];
      const waiting=await db.all(sql+' AND m.addressed_at IS NULL'+(survey?'':" AND m.sender='resident'")+' ORDER BY m.id',args);
      const recent=await db.all(sql+' AND (m.addressed_at IS NOT NULL'+(survey?'':" OR m.sender='office'")+') ORDER BY m.id DESC LIMIT 100',args);
      return {waiting,recent};
    };
    const benchmarks=await db.all(`SELECT p.name,p.id,s.kind,COUNT(*) AS responses,AVG(s.score) AS average,
      AVG(IF(s.created_at>=DATE_SUB(NOW(),INTERVAL 90 DAY),s.score,NULL)) AS recent,
      SUM(IF(s.created_at>=DATE_SUB(NOW(),INTERVAL 90 DAY),1,0)) AS recent_count
      FROM pm_resident_surveys s JOIN pm_properties p ON p.workspace_id=s.workspace_id AND p.project_id=s.project_id AND p.id=s.property_id
      WHERE s.workspace_id=? AND s.project_id=? AND p.archived_at IS NULL`+vis.sql+
      ' GROUP BY p.id,p.name,s.kind ORDER BY p.name,p.id,s.kind',[...key(scope),...vis.args]);
    return {rows,canPublish,replyTo:validId(input.reply)?Number(input.reply):null,eligible:rows.filter(r=>r.opted_in),preview,properties,filter,benchmarks,businessTime,surveyNames,
      messages:await history('message'),surveys:await history('survey'),
      saved:savedLabel(input,{publish:'Posted to the selected resident portals.',address:'Marked as handled.'})};
  });
}
