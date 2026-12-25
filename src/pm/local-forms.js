// The business supplies approved wording. Address matching is for convenience only.
// Keep templates as plain text. No executable expressions, HTML rendering or auto-delivery.
import {createHash} from 'node:crypto';
import {q,one} from '../db.js';
import {activity,fail,str,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {validId} from './operations-access.js';
import {renewalAccess} from './renewal-desk-policy.js';
import {dollars} from './rent-review-model.js';
import {propertyFilterSql} from './access.js';

const kinds={lease:'Lease',disclosure:'Disclosure',renewal:'Renewal',increase:'Rent increase notice'};
const states='AK AL AR AS AZ CA CO CT DC DE FL GA GU HI IA ID IL IN KS KY LA MA MD ME MI MN MO MP MS MT NC ND NE NH NJ NM NV NY OH OK OR PA PR RI SC SD TN TX UT VA VI VT WA WI WV WY'.split(' ');
const tokens=['property','unit','address','city','state','zip','start','end'];
const noticeTokens=['priorrent','newrent','effective'];
const placeholders=/\{\{([a-z]+)\}\}/g;
const keys=s=>[s.workspaceId,s.projectId];
const normalize=text=>text.normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase();
const missing=()=>fail(404,'This form is unavailable for this lease. Check its location and the latest review.');
const stale=()=>fail(409,'The form already exists or has changed. Open the current version before replacing it.');
function value(text,label,min,max){
  if(typeof text!=='string'||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) fail(400,'Check '+label+'.');
  return str(text.replace(/\r\n?/g,'\n'),{label,min,max});
}
function reviewed(input,today){
  const {kind}=input;
  if(typeof kind!=='string'||!Object.hasOwn(kinds,kind)) fail(400,'Choose a form type.');
  const title=value(input.title,'Title',3,90);
  const city=value(input.city??'','City',0,80);
  const state=value(input.state,'State',2,2).toUpperCase();
  if(!states.includes(state)) fail(400,'Choose a state or territory.');
  const source=value(input.source,'Review reference',4,180);
  const body=value(input.body,'Form text',15,32000);
  const rest=body.replace(placeholders,(all,key)=>tokens.includes(key)||(kind==='increase'&&noticeTokens.includes(key))?'':all);
  if(/[{}]/.test(rest)) fail(400,'Use only the listed fields in double braces. Remove unmatched braces.');
  const start=dateOf(input.starts,'First day'),end=dateOf(input.through,'Last day');
  if(!start||!end||start>today||end<today) fail(400,'The approved period must include today.');
  const series=createHash('sha256').update(JSON.stringify([kind,state,normalize(city),normalize(title)])).digest('hex');
  return {title,kind,state,city,source,body,start,end,series};
}
async function retire(db,s,id){
  const result=await db.run(`UPDATE pm_local_forms SET retired_at=NOW(3),retired_by=?,active_slot=NULL
    WHERE workspace_id=? AND project_id=? AND id=? AND active_slot=1 AND retired_at IS NULL`,[s.userId,...keys(s),id]);
  if(!result.affectedRows) stale();
  await activity(db,s,'pm.form.retire',id,'Reviewed local form retired');
}
async function change(s,input,today){
  if(input.confirm!=='1') fail(400,'Confirm the form decision first.');
  if(input.action==='retire'){
    if(!validId(input.id)) fail(400,'Choose a current form.');
    await txRetry(db=>retire(db,s,Number(input.id)));
    return 'retired';
  }
  if(input.action!=='publish'||(input.previous!==undefined&&!validId(input.previous))) fail(400,'Choose a form action.');
  const f=reviewed(input,today);
  try{
    await txRetry(async db=>{
      const row=await db.get(`SELECT id,version,active_slot FROM pm_local_forms
        WHERE workspace_id=? AND project_id=? AND series_hash=? ORDER BY version DESC LIMIT 1 FOR UPDATE`,[...keys(s),f.series]);
      if(input.previous!==undefined){
        if(!row?.active_slot||Number(row.id)!==Number(input.previous)) stale();
        await retire(db,s,row.id);
      }else if(row?.active_slot) stale();
      const next=Number(row?.version||0)+1;
      const result=await db.run(`INSERT INTO pm_local_forms
        (workspace_id,project_id,series_hash,version,kind,title,state,city,starts_on,through_on,source,body,created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,[...keys(s),f.series,next,f.kind,f.title,f.state,f.city,f.start,f.end,f.source,f.body,s.userId]);
      await activity(db,s,'pm.form.publish',result.insertId,'Reviewed local form version '+next);
    });
  }catch(error){
    if(error.code==='ER_DUP_ENTRY') stale();
    throw error;
  }
  return 'added';
}
const display=(r,today)=>({...r,starts:fmtDate(r.starts_on),through:fmtDate(r.through_on),
  status:r.retired_at?'Retired':today>fmtDate(r.through_on)?'Expired':'Available'});
const visible=` FROM pm_leases l
  JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
  JOIN pm_units u ON u.id=l.unit_id AND u.property_id=p.id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
  WHERE l.workspace_id=? AND l.project_id=? AND p.archived_at IS NULL AND p.status<>'inactive' AND l.status IN ('active','draft')`;
const fields='id,title,kind,state,city,version,starts_on,through_on,retired_at,created_by';
const available=` FROM pm_local_forms WHERE workspace_id=? AND project_id=? AND state=?
  AND active_slot=1 AND retired_at IS NULL AND starts_on<=? AND through_on>=?`;
// Resolve the pending proposal again for every preview and download. The URL
// cannot supply the rent amounts, effective date, property or policy.
async function noticeFor(s,lease,id,today){
  const row=await one(`SELECT a.id,a.previous_cents,a.proposed_cents,a.start_on
    FROM pm_renewal_actions a
    JOIN pm_leases l ON l.workspace_id=a.workspace_id AND l.project_id=a.project_id
      AND l.id=a.lease_id AND l.property_id=a.property_id AND l.status='active' AND l.revision=a.lease_revision
    JOIN pm_renewal_policies v ON v.workspace_id=a.workspace_id AND v.project_id=a.project_id
      AND v.id=a.policy_id AND v.id=(SELECT MAX(p.id) FROM pm_renewal_policies p
        WHERE p.workspace_id=a.workspace_id AND p.project_id=a.project_id)
    WHERE a.workspace_id=? AND a.project_id=? AND a.lease_id=? AND a.id=?
      AND a.action_type='step' AND a.state='prepared' AND a.start_on>?
      AND DATEDIFF(a.start_on,?)>=v.notice_days
      AND NOT EXISTS (SELECT 1 FROM pm_leases r WHERE r.workspace_id=l.workspace_id
        AND r.project_id=l.project_id AND r.renewal_of_id=l.id AND r.status='draft')`,
    [...keys(s),lease.id,Number(id),today,today]);
  if(!row)missing();
  return {id:row.id,priorrent:dollars(row.previous_cents),newrent:dollars(row.proposed_cents),effective:fmtDate(row.start_on)};
}
function fill(form,selected,proposal){
  const missingFields=new Set();
  const values={...selected,...proposal,start:fmtDate(selected.start_on),end:fmtDate(selected.end_on)};
  const text=form.body.replace(placeholders,(pattern,key)=>{
    if(!(tokens.includes(key)||(form.kind==='increase'&&noticeTokens.includes(key)))||!values[key]){ missingFields.add(key);return pattern; }
    return String(values[key]).replace(/[\r\n]/g,' ');
  });
  return {text,missing:[...missingFields],form};
}
export async function localForms({scope:s,rights,grants,financial,base,input,post}){
  const administer=rights.admin&&!grants.has('properties.assigned_only');
  const today=businessDay().date;
  if(post){
    if(!administer) fail(403,'A business administrator with access to all properties must manage these forms.');
    return {redirect:base+'&saved='+await change(s,input,today)};
  }
  if((input.lease!==undefined&&!validId(input.lease))||
    (input.proposal!==undefined&&(!validId(input.proposal)||!input.lease))||
    (input.form!==undefined&&(!validId(input.form)||!input.lease))||
    (input.download!==undefined&&(input.download!=='1'||!input.form))) fail(400,'Choose a lease and available form.');
  const canPrepare=renewalAccess({rights,financial});
  if(input.proposal&&!canPrepare) fail(403,'You need permission to review rent increases.');
  const vis=await propertyFilterSql(s,'p.id');
  const sql='SELECT l.id,l.status,p.name AS property,u.label AS unit,p.state,p.city';
  const ids=[...keys(s),...vis.args];
  const selected=input.lease?await one(sql+',p.address_line1 AS address,p.postal AS zip,l.start_on,l.end_on'+visible+vis.sql+' AND l.id=?',
    [...ids,Number(input.lease)]):null;
  if(input.lease&&!selected) missing();
  const proposal=input.proposal?await noticeFor(s,selected,input.proposal,today):null;
  let preview=null;
  const matches=[];
  if(selected?.state){
    const args=[...keys(s),selected.state,today,today];
    const rows=await q('SELECT '+fields+available+' ORDER BY kind,title',args);
    for(const r of rows) if((!proposal||r.kind==='increase')&&(!r.city||normalize(r.city)===normalize(selected.city||''))) matches.push(display(r,today));
    if(input.form&&matches.some(f=>Number(f.id)===Number(input.form))){
      const r=await one('SELECT '+fields+',source,body'+available+' AND id=?',[...args,Number(input.form)]);
      if(r) preview=fill(display(r,today),selected,proposal);
    }
  }
  if(input.form&&!preview) missing();
  if(input.download){
    if(preview.missing.length) fail(409,'Complete the missing lease fields or choose a different approved form.');
    return {draftText:preview.text,filename:'draft-'+preview.form.kind+'-'+preview.form.id+'-v'+preview.form.version+'.txt'};
  }
  const leases=await q(sql+visible+vis.sql+' ORDER BY p.name,u.label,l.id DESC',ids);
  const library=administer?(await q('SELECT '+fields+`,source,body FROM pm_local_forms
    WHERE workspace_id=? AND project_id=? ORDER BY active_slot DESC,state,city,title,version DESC`,keys(s))).map(r=>display(r,today)):[];
  return {administer,states,kinds,tokens,noticeTokens,leases,selected,proposal,canPrepare,library,preview,matches,today,
    saved:['added','retired'].includes(input.saved)?input.saved:null};
}
