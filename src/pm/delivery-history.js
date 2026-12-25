// Show one result per PM event and destination. Never return the CRM error
// (may include a URL), the raw job payload, an endpoint secret or resident data.
import {q} from '../db.js';
import {fail,txRetry,activity} from '../crm/store.js';
import {toCsv} from '../util/csv.js';
import {validId} from './operations-access.js';
import {eventTypes,propertyBody} from './subscriptions.js';

const keys=s=>[s.workspaceId,s.projectId];
const statuses=['failed','skipped','retrying','ok','queued'];
const eventId="CAST(SUBSTRING_INDEX(d.delivery_key,':',-1) AS UNSIGNED)";
const status=`CASE WHEN r.id IS NULL THEN d.status WHEN j.state='failed' THEN 'failed' ELSE 'queued' END`;
const match=` FROM crm_webhook_deliveries d
  JOIN pm_event_subscriptions s ON s.workspace_id=d.workspace_id AND s.project_id=d.project_id AND s.endpoint_id=d.endpoint_id
    AND s.event_name=d.event AND d.delivery_key=CONCAT('property:',s.id,':',`+eventId+`)
  LEFT JOIN crm_webhook_endpoints ep ON ep.workspace_id=s.workspace_id AND ep.project_id=s.project_id AND ep.id=s.endpoint_id
  LEFT JOIN pm_delivery_retries r ON r.workspace_id=d.workspace_id AND r.project_id=d.project_id AND r.delivery_id=d.id
  LEFT JOIN jobs j ON j.workspace_id=r.workspace_id AND j.id=r.job_id AND j.type='crm_webhook_deliver'
  LEFT JOIN crm_activity a ON a.workspace_id=s.workspace_id AND a.project_id=s.project_id AND a.action=s.event_name AND a.id=`+eventId+`
  LEFT JOIN workspace_members m ON m.workspace_id=s.workspace_id AND m.user_id=s.approved_by AND m.role='owner'
  LEFT JOIN users u ON u.workspace_id=s.workspace_id AND u.id=s.approved_by AND u.role='owner' AND u.deactivated_at IS NULL
  WHERE d.workspace_id=? AND d.project_id=? AND d.delivery_key LIKE 'property:%'`;
const latest=` AND NOT EXISTS (SELECT 1 FROM crm_webhook_deliveries other WHERE other.workspace_id=d.workspace_id
  AND other.project_id=d.project_id AND other.endpoint_id=d.endpoint_id AND other.delivery_key=d.delivery_key AND other.attempt>d.attempt)`;
const allowed=`(d.status IN ('failed','skipped') AND r.id IS NULL AND s.active_slot=0
  AND ep.active=1 AND ep.url LIKE 'https://%' AND s.endpoint_hash=SHA2(ep.url,256) AND a.entity_id>0
  AND u.id IS NOT NULL AND m.user_id IS NOT NULL)`;

export async function deliveryHistory(s,input){
  if(Object.keys(input).some(k=>!['status','before','subscription'].includes(k))||
    (input.status!==undefined&&!statuses.includes(input.status))||
    (input.subscription!==undefined&&!validId(input.subscription))||
    (input.before!==undefined&&!validId(input.before)))fail(400,'Select a valid delivery filter.');
  let where='',args=keys(s);
  if(input.subscription){where+=' AND s.id=?';args.push(Number(input.subscription));}
  if(input.before){where+=' AND d.id<?';args.push(Number(input.before));}
  if(input.status){where+=' AND '+status+'=?';args.push(input.status);}
  const rows=await q(`SELECT d.id,s.id AS subscription,d.event,d.attempt,d.status_code AS response,
    DATE_FORMAT(d.created_at,'%Y-%m-%dT%H:%i:%sZ') AS occurred,`+eventId+' AS event_id,'+status+' AS status,'+allowed+' AS eligible,'+
    'j.state AS job_state'+match+latest+where+' ORDER BY d.id DESC LIMIT 51',args);
  const items=rows.slice(0,50).map(({eligible,job_state,...row})=>({...row,
    eligible:!!eligible&&Object.hasOwn(eventTypes,row.event),worker_failed:job_state==='failed'}));
  return {items,before:rows.length>50?items.at(-1).id:null};
}
export async function historyPage(s,input,base){
  const filters=Object.fromEntries(['status','before','subscription'].filter(k=>input[k]!==undefined&&input[k]!=='').map(k=>[k,input[k]]));
  const result=await deliveryHistory(s,filters);
  if(input.download==='deliveries'){
    const fields=['id','event_id','event','subscription','attempt','status','response','occurred','worker_failed'];
    return {csv:toCsv(fields.map(key=>({key})),result.items),filename:'property-deliveries.csv'};
  }
  const link=data=>base+'&'+new URLSearchParams({...filters,...data}).toString();
  return {...result,filters,download:link({download:'deliveries'}),next:result.before?link({before:result.before})+'#deliveries':null};
}
const changed=()=>fail(409,'This attempt is no longer eligible. Check the latest result, subscription and destination.');
export async function retryDelivery(s,input){
  if(input.confirm!=='yes'||!validId(input.delivery))fail(400,'Select a failed delivery and confirm that a retry is safe.');
  try{
    return await txRetry(async db=>{
      // Lock the source receipt, grant and destination. Rebuild the four approved
      // fields from committed activity, never from the request or a failed job.
      const row=await db.get(`SELECT d.id,d.delivery_key,d.attempt,s.id AS subscription,s.endpoint_id,s.event_name,
        a.id AS event_id,a.entity_id,`+allowed+' AS eligible'+match+' AND d.id=? FOR UPDATE',[...keys(s),Number(input.delivery)]);
      if(!row)fail(404,'Delivery not found.');
      if(!row.eligible||!Object.hasOwn(eventTypes,row.event_name))changed();
      const newer=await db.get(`SELECT id FROM crm_webhook_deliveries WHERE workspace_id=? AND project_id=?
        AND endpoint_id=? AND delivery_key=? AND attempt>? LIMIT 1 FOR UPDATE`,[...keys(s),row.endpoint_id,row.delivery_key,row.attempt]);
      if(newer)changed();
      const payload={pmSubscription:row.subscription,endpointId:row.endpoint_id,projectId:s.projectId,
        key:row.delivery_key,deliveryKey:row.delivery_key,event:row.event_name,attempt:row.attempt+1,manual:true,
        body:propertyBody(row.event_id,row.event_name,s.projectId,row.entity_id)};
      const job=await db.run(`INSERT INTO jobs (workspace_id,type,payload,run_after)
        VALUES (?,'crm_webhook_deliver',?,NOW())`,[s.workspaceId,JSON.stringify(payload)]);
      await db.run(`INSERT INTO pm_delivery_retries (workspace_id,project_id,subscription_id,delivery_id,event_id,job_id,requested_by)
        VALUES (?,?,?,?,?,?,?)`,[...keys(s),row.subscription,row.id,row.event_id,job.insertId,s.userId]);
      await activity(db,s,'pm.delivery.retry',row.id,'Owner requested one retry for property event #'+row.event_id);
    });
  }catch(e){ if(e.errno===1062)changed();throw e; }
}
