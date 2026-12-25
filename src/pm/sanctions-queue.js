import {createHmac} from 'node:crypto';
import {config} from '../config.js';
import {fail,txRetry} from '../crm/store.js';
import {propertyFilterSql} from './access.js';
import {validId,visibleBuilding} from './operations-access.js';

const size=25;
export const groups={all:'All checks',pending:'Initial review',due:'Follow up now',scheduled:'Scheduled',complete:'Completed'};
export const scopeIds=s=>[s.workspaceId,s.projectId];

export const exactName=(s,name)=>reviewMac(s,'pm-review-v1',name.trim().normalize('NFC').toUpperCase());

export function reviewMac(s,domain,...values){
  const secret=process.env.CONNECTOR_ENCRYPTION_KEY||(!config.isProd()&&config.sessionSecret);
  if(!secret)throw new Error('Private reviews require a persistent encryption key.');
  return createHmac('sha256',secret).update(JSON.stringify([domain,...scopeIds(s),...values])).digest('hex');
}

export function statusOf(review,latest,date){
  if(!review.decision)return 'pending';
  if(latest?latest.kind==='complete':review.decision!=='escalated')return 'complete';
  return latest?.due>date?'scheduled':'due';
}

// The queue never selects names or notes. Even a private name lookup returns
// only case numbers, the property, dates and current review status.
export async function readQueue(s,base,input,date,find,vendorsEnabled){
  const {group='all',property='',page='1'}=input;
  if(typeof group!=='string'||!Object.hasOwn(groups,group)||!validId(page)||Number(page)>1000000||
      (!find&&input.name!==undefined))fail(400,'Check the review filters and page.');
  if(property!=='')await visibleBuilding(s,property);
  const name=find&&typeof input.name==='string'?input.name.trim():'';
  if(find&&(!name||name.length>180||/[\x00-\x1f\x7f]/.test(name)))fail(400,'Enter a complete name for the private search.');
  const vis=await propertyFilterSql(s);
  const args=[date,...scopeIds(s),...vis.args];
  let where=vis.sql;
  if(!vendorsEnabled)where+=" AND (r.source_kind IS NULL OR r.source_kind='tenant')";
  if(property!==''){where+=' AND p.id=?';args.push(property);}
  if(find){
    where+=' AND (r.subject_key=? OR (r.subject_key IS NULL AND BINARY UPPER(TRIM(r.subject_name))=BINARY ?))';
    args.push(exactName(s,name),name.toUpperCase());
  }
  const data=`SELECT r.id,r.checked_at,r.decision,p.name property,
      DATE_FORMAT(COALESCE((SELECT MAX(c.source_date) FROM pm_review_steps c
        WHERE c.workspace_id=r.workspace_id AND c.project_id=r.project_id AND c.property_id=r.property_id
          AND c.review_id=r.id),r.source_date),'%Y-%m-%d') published,DATE_FORMAT(t.due_on,'%Y-%m-%d') due,
      CASE WHEN r.decision IS NULL THEN 'pending'
        WHEN t.kind='complete' OR (t.revision IS NULL AND r.decision<>'escalated') THEN 'complete'
        WHEN t.due_on>? THEN 'scheduled' ELSE 'due' END state
    FROM pm_name_reviews r JOIN pm_properties p ON r.property_id=p.id
      AND r.workspace_id=p.workspace_id AND r.project_id=p.project_id AND p.archived_at IS NULL
    LEFT JOIN pm_review_steps t ON t.workspace_id=r.workspace_id AND t.project_id=r.project_id AND t.property_id=r.property_id
      AND t.review_id=r.id AND t.revision=(SELECT MAX(e.revision) FROM pm_review_steps e WHERE e.workspace_id=r.workspace_id
        AND e.project_id=r.project_id AND e.property_id=r.property_id AND e.review_id=r.id)
    WHERE r.workspace_id=? AND r.project_id=?`+where;
  return txRetry(async db=>{
    const counts={all:0,pending:0,due:0,scheduled:0,complete:0};
    const totals=await db.all('SELECT state,COUNT(*) n FROM ('+data+') reviews GROUP BY state',args);
    for(const row of totals){counts[row.state]=Number(row.n);counts.all+=Number(row.n);}
    const pages=Math.max(1,Math.ceil(counts[group]/size)),current=Math.min(Number(page),pages);
    const rows=await db.all('SELECT * FROM ('+data+') reviews '+(group==='all'?'':'WHERE state=? ')+
      "ORDER BY FIELD(state,'due','pending','scheduled','complete'),due ASC,id DESC LIMIT ? OFFSET ?",
    [...args,...(group==='all'?[]:[group]),size,(current-1)*size]);
    const link=n=>base+'&group='+group+(property?'&property='+property:'')+'&page='+n;
    return {groups,group,property:String(property),counts,page:current,pages,name,
      rows:rows.map(r=>({...r,group:r.state})),next:current<pages?link(current+1):null,prev:current>1?link(current-1):null};
  });
}
