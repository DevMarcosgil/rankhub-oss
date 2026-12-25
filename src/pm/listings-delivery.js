import {one,q} from '../db.js';
import {fail} from '../crm/store.js';
import {consumeRateLimit} from '../security.js';
import {toCsv} from '../util/csv.js';
import {hashToken} from '../util/token-hash.js';
import {validId} from './operations-access.js';

const offered={accepted:'Accepted',published:'Published',rejected:'Rejected',price:'Price mismatch',details:'Incorrect details'};
const withdrawn={removed:'Removed',retained:'Still displayed'};
const alerts=new Set(['rejected','price','details','retained']);
const conflict=()=>fail(409,'Use the receipt, ETag, IDs and results for this exact feed revision.');
const bad=()=>fail(400,'Send 1 to 100 unique listing IDs with a supported status.');

export async function recordDelivery(db,ids,partner,fetchId,items,offeredIds){
  const included=new Set(offeredIds);
  const rows=[];
  for(const item of items){
    const live=included.has(item.id);
    if(live||item.last_fetch_id) rows.push([...ids,partner,fetchId,item.id,live?item.listing_id:null,live?fetchId:item.last_fetch_id]);
  }
  if(rows.length) await db.run(`INSERT INTO pm_listing_deliveries
    (workspace_id,project_id,channel_id,fetch_id,item_id,listing_id,included_fetch_id) VALUES ?`,[rows]);
}

// Importers can report only an enumerated outcome for each ID in their own response.
// This never verifies a receipt, confirms removal, closes an issue or publishes a home.
async function report(req,db,ids,p){
  const code=req.headers['x-rankhub-receipt'],etag=req.headers['if-match'];
  if(!/^[a-f0-9]{32}$/.test(code)||!/^"[a-f0-9]{64}"$/.test(etag))conflict();
  const results=req.body?.results;
  if(!Array.isArray(results)||!results.length||results.length>100||Object.keys(req.body).length!==1)bad();
  const requested=new Map();
  for(const row of results){
    if(typeof row?.id!=='string'||!/^[a-f0-9]{32}$/.test(row.id)||Object.keys(row).length!==2||requested.has(row.id)||
      typeof row.status!=='string'||!(Object.hasOwn(offered,row.status)||Object.hasOwn(withdrawn,row.status)))bad();
    requested.set(row.id,row.status);
  }
  const args=[...ids,p.id];
  const fetch=await db.get(`SELECT id FROM pm_listing_fetches WHERE workspace_id=? AND project_id=? AND channel_id=? AND revision=? AND receipt_hash=? AND content_hash=? FOR UPDATE`,
    [...args,p.revision,hashToken(code),etag.slice(1,-1)]);
  if(!fetch)conflict();
  const rows=await db.all(`SELECT i.external_id,d.item_id,d.listing_id,d.outcome FROM pm_listing_deliveries d
    JOIN pm_listing_items i ON i.workspace_id=d.workspace_id AND i.project_id=d.project_id AND i.channel_id=d.channel_id AND i.id=d.item_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.channel_id=? AND d.fetch_id=? AND i.external_id IN (?) FOR UPDATE`,
  [...args,fetch.id,[...requested.keys()]]);
  if(rows.length!==requested.size)conflict();
  for(const row of rows){
    const status=requested.get(row.external_id);
    if(!Object.hasOwn(row.listing_id?offered:withdrawn,status)||(row.outcome&&row.outcome!==status))conflict();
    if(!row.outcome) await db.run(`UPDATE pm_listing_deliveries SET outcome=?,reported_at=UTC_TIMESTAMP(3)
      WHERE workspace_id=? AND project_id=? AND channel_id=? AND fetch_id=? AND item_id=? AND reported_at IS NULL`,[status,...args,fetch.id,row.item_id]);
  }
  return {received:rows.length};
}

export function mountResults(app,withChannel){
  app.post('/share/rental-feed/:token/catalog/results',{bodyLimit:16384},async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer').header('X-Robots-Tag','noindex, nofollow');
    if(!await consumeRateLimit('pm-import-result:'+req.ip,{limit:240,seconds:900}))
      return reply.header('Retry-After','900').code(429).send({error:'Rate limited'});
    if(req.headers['content-type']?.split(';')[0].trim()!=='application/json')return reply.code(415).send({error:'Send JSON.'});
    try{
      return await withChannel(req.params.token,(db,ids,p)=>report(req,db,ids,p));
    }catch(e){
      if(e.crm&&[400,404,409].includes(e.statusCode))return reply.code(e.statusCode).send({error:e.message});
      throw e;
    }
  });
}

// Use fetch order, not arrival order. A delayed report for an old copy cannot replace newer evidence.
export async function latestResults(ids){
  const rows=await q(`SELECT t.* FROM (
    SELECT d.workspace_id,d.project_id,d.channel_id,d.item_id,d.listing_id,d.included_fetch_id,d.fetch_id,d.outcome,d.reported_at,f.revision,
      ROW_NUMBER() OVER (PARTITION BY d.channel_id,d.item_id ORDER BY d.fetch_id DESC) AS rn
    FROM pm_listing_deliveries d JOIN pm_listing_fetches f ON f.workspace_id=d.workspace_id AND f.project_id=d.project_id
      AND f.channel_id=d.channel_id AND f.id=d.fetch_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.reported_at IS NOT NULL) t WHERE t.workspace_id=? AND t.project_id=? AND t.rn=1`,[...ids,...ids]);
  return new Map(rows.map(r=>[r.item_id,{...r,label:(r.listing_id?offered:withdrawn)[r.outcome],alert:alerts.has(r.outcome)}]));
}

export function reconcile(p,reports){
  const cleared=i=>p.removals.some(r=>r.item_id===i.id&&r.fetch_id===i.last_fetch_id);
  p.replacements=[];
  p.results=[];
  p.hasReports=false;
  for(const i of p.inventory){
    // Never infer the title of a legacy response from later approved terms.
    i.priorTitle=i.delivered_title||'Earlier listing';
    if(i.current&&i.last_fetch_id&&!cleared(i)&&
      (i.delivered_id?i.delivered_id!==i.listing_id:i.fetch_revision!==p.revision))p.replacements.push(i);
    const r=reports.get(i.id);
    if(!r)continue;
    p.hasReports=true;
    if(r.revision!==p.revision)continue;
    if(r.listing_id?(!i.current||r.listing_id!==i.listing_id):(i.current||i.last_fetch_id!==r.included_fetch_id||cleared(i)))continue;
    p.results.push({...r,item:i});
  }
  p.alerts=p.results.filter(r=>r.alert).length;
}

export async function resultHistory(s,partnerId){
  const args=[s.workspaceId,s.projectId,Number(partnerId)];
  if(!validId(partnerId)||!await one('SELECT id FROM pm_listing_channels WHERE workspace_id=? AND project_id=? AND id=?',args))
    fail(404,'Partner feed unavailable.');
  const rows=await q(`SELECT i.external_id,d.fetch_id,d.listing_id,d.included_fetch_id,f.revision,f.payload_format,f.content_hash,
      d.outcome partner_report,DATE_FORMAT(d.reported_at,'%Y-%m-%d %H:%i:%s.%f') AS reported_utc
    FROM pm_listing_deliveries d JOIN pm_listing_fetches f ON f.workspace_id=d.workspace_id AND f.project_id=d.project_id
      AND f.channel_id=d.channel_id AND f.id=d.fetch_id
    JOIN pm_listing_items i ON i.workspace_id=d.workspace_id AND i.project_id=d.project_id AND i.channel_id=d.channel_id AND i.id=d.item_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.channel_id=? AND d.reported_at IS NOT NULL ORDER BY d.fetch_id DESC,d.item_id`,args);
  const keys=['external_id','fetch_id','listing_id','included_fetch_id','revision','payload_format','content_hash','partner_report','reported_utc'];
  return {csv:toCsv(keys.map(key=>({key})),rows),filename:'partner-reports-'+args[2]+'.csv'};
}
