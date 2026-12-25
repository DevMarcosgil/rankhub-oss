import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import path from 'node:path';
import {q,one} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {appsFor} from '../entitlements.js';
import {hashToken} from '../util/token-hash.js';
import {businessDay,businessTime} from '../field/store.js';
import {propertyFilterSql} from './access.js';
import {gateDecision} from '../ui/roles.js';
import {woVisibility} from '../field/work-orders.js';
import {propertyContext,validId} from './operations-access.js';
import {LIVE_LEASE} from './leases.js';
import {OPEN_REQUEST,REQUEST_LEASE_MATCH} from './requests.js';
import {ingestRepairMedia,mediaRoot} from './repair-media-files.js';

const key=s=>[s.workspaceId,s.projectId];
const missing=()=>fail(404,'Repair media not found.');
const stages={resident:'Resident report',before:'Before',during:'During',after:'After'};
const scopeFor=link=>({workspaceId:link.workspace_id,projectId:link.project_id,userId:null});
const reader={all:q,get:one};
const entry=(r,url)=>({id:r.id,when:businessTime(r.created_at),stage:stages[r.stage],video:r.mime==='video/mp4',url:url+r.id});
const sameRequest=`m.workspace_id=r.workspace_id AND m.project_id=r.project_id AND m.request_id=r.id
  AND m.property_id=r.property_id AND m.unit_id=r.unit_id AND m.lease_id=r.lease_id`;

// No unplaced request, shared property job or user-submitted job id grants access.
async function target(db,ctx,lock=''){
  const {scope,request,link,vis,post}=ctx;
  if(!validId(request)) missing();
  const r=await db.get(`SELECT r.id,r.unit_id,r.lease_id,r.property_id,r.status,r.work_order_id,r.revision FROM pm_requests r
    JOIN pm_properties p ON p.workspace_id=r.workspace_id AND p.project_id=r.project_id AND p.id=r.property_id AND p.archived_at IS NULL
    JOIN pm_units u ON u.workspace_id=r.workspace_id AND u.project_id=r.project_id AND u.property_id=p.id AND u.id=r.unit_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.id=? AND ${REQUEST_LEASE_MATCH}`+vis.sql+lock,[...key(scope),Number(request),...vis.args]);
  if(!r) missing();
  // Check both before decoding and under the request lock. A staff member
  // might still have the previous unit's desk page open after a move.
  if(post&&!link&&(!validId(ctx.req.query.revision)||Number(ctx.req.query.revision)!==r.revision))
    fail(409,'This repair changed. Refresh and check its unit before uploading again.');
  if(link){
    if(r.lease_id!==link.lease_id) missing();
    const today=businessDay().date;
    const verified=await db.get(`SELECT k.id FROM pm_portal_links k JOIN pm_leases l ON l.workspace_id=k.workspace_id
      AND l.project_id=k.project_id AND l.id=k.lease_id WHERE k.workspace_id=? AND k.project_id=? AND k.id=?
      AND k.token_hash=? AND k.kind='tenant' AND k.revoked_at IS NULL AND l.id=? AND l.property_id=? AND l.unit_id=?
      AND l.status IN (?) AND l.start_on<=? AND (l.end_on IS NULL OR l.end_on>=?) AND (l.move_out_on IS NULL OR l.move_out_on>=?)`+lock,
      [...key(scope),link.id,hashToken(link.token),r.lease_id,r.property_id,r.unit_id,LIVE_LEASE,today,today,today]);
    if(!verified) missing();
    if(post&&!OPEN_REQUEST.includes(r.status)) fail(409,'This request is closed. Please open a new request if the issue continues.');
  }
  return r;
}

export async function attachResidentMedia(link,requests){
  if(!requests.length) return;
  const scope=scopeFor(link);
  const list=await q(`SELECT m.id,m.stage,m.mime,m.created_at,m.request_id FROM pm_repair_media m
    JOIN pm_requests r ON m.workspace_id=r.workspace_id AND m.project_id=r.project_id AND m.request_id=r.id
    AND m.property_id=r.property_id AND m.unit_id=r.unit_id AND m.lease_id=r.lease_id
    JOIN pm_leases l ON l.id=r.lease_id AND l.workspace_id=r.workspace_id
    AND l.project_id=r.project_id AND l.property_id=r.property_id AND l.unit_id=r.unit_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.lease_id=? AND m.link_id=? AND m.stage='resident'
    AND m.request_id IN (?) ORDER BY m.id`,[...key(scope),link.lease_id,link.id,requests.map(r=>r.id)]);
  for(const request of requests){
    const url='/share/tenant/'+link.token+'/request/'+request.id+'/media';
    request.media={resident:true,url,upload:OPEN_REQUEST.includes(request.status),
      files:list.filter(r=>r.request_id===request.id).map(r=>entry(r,url+'/'))};
  }
}

export async function repairMediaModel(scope,{id:request,revision},edit){
  const vis=await propertyFilterSql(scope,'r.property_id');
  const rows=await q(`SELECT r.id,m.id AS file_id,m.stage,m.mime,m.created_at,m.work_order_id FROM pm_requests r
    JOIN pm_properties p ON p.workspace_id=r.workspace_id AND p.project_id=r.project_id AND p.id=r.property_id AND p.archived_at IS NULL
    LEFT JOIN pm_repair_media m ON `+sameRequest+`
    WHERE r.workspace_id=? AND r.project_id=? AND r.id=? AND r.revision=? AND r.unit_id IS NOT NULL AND ${REQUEST_LEASE_MATCH}`+vis.sql+' ORDER BY m.created_at,m.id',
    [...key(scope),request,revision,...vis.args]);
  if(!rows.length) return null;
  const url='/pm/repair-media?project='+scope.projectId+'&request='+request;
  return {resident:false,url:url+'&revision='+revision,upload:edit,files:rows.filter(r=>r.file_id).map(r=>({
    ...entry({...r,id:r.file_id},url+'&file='),order:r.work_order_id
  }))};
}

async function record(ctx,initial,file){
  const {scope,link}=ctx;
  if(link){
    if(!(await appsFor(scope.workspaceId)).has('pm')) missing();
  }else{
    await staffScope(ctx.req);
    ctx.vis=await propertyFilterSql(scope,'r.property_id');
  }
  return txRetry(async db=>{
    const r=await target(db,ctx,' FOR UPDATE');
    if(['property_id','unit_id','lease_id','work_order_id'].some(k=>initial[k]!==r[k]))
      fail(409,'The repair assignment changed. Refresh before uploading again.');
    const ids=[...key(scope),r.property_id,r.unit_id,r.lease_id,r.id];
    const entries=await db.all(`SELECT id,source_sha256,stage,link_id FROM pm_repair_media WHERE workspace_id=?
      AND project_id=? AND property_id=? AND unit_id=? AND lease_id=? AND request_id=? FOR UPDATE`,ids);
    const duplicate=entries.find(e=>e.source_sha256===file.hash&&e.stage===file.stage&&e.link_id===(link?.id||0));
    if(duplicate) return {id:duplicate.id,duplicate:true};
    if(entries.filter(e=>link?!!e.link_id:!e.link_id).length>=(link?6:24))
      fail(409,'This repair has reached its attachment limit.');
    const saved=await db.run(`INSERT INTO pm_repair_media (workspace_id,project_id,property_id,unit_id,lease_id,request_id,
      work_order_id,link_id,created_by,stage,storage_key,mime,source_sha256,bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [...ids,r.work_order_id,link?.id||0,scope.userId,file.stage,file.storageKey,file.mime,file.hash,file.bytes]);
    await activity(db,scope,'pm.repair.media',r.id,stages[file.stage]+' · attachment '+saved.insertId);
    return {id:saved.insertId,duplicate:false};
  });
}

async function deliver(ctx,reply,r){
  const {req,file,scope,link}=ctx;
  if(!validId(file)) missing();
  const media=await one(`SELECT storage_key,mime,bytes FROM pm_repair_media WHERE workspace_id=? AND project_id=?
    AND property_id=? AND unit_id=? AND lease_id=? AND request_id=? AND id=?`+(link?" AND link_id=? AND stage='resident'":''),
    [...key(scope),r.property_id,r.unit_id,r.lease_id,r.id,Number(file),...(link?[link.id]:[])]);
  if(!media||!['image/jpeg','video/mp4'].includes(media.mime)||!/^[a-f0-9-]{36}$/.test(media.storage_key)) missing();
  const filename=path.join(mediaRoot(scope),media.storage_key);
  const info=await stat(filename).catch(()=>null);
  if(!info?.isFile()||info.size!==media.bytes) missing();
  reply.type(media.mime).header('Accept-Ranges','bytes').header('Content-Security-Policy',"sandbox; default-src 'none'")
    .header('Cross-Origin-Resource-Policy','same-origin');
  let start=0,end=info.size-1;
  if(req.headers.range){
    const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if(match?.[1]) start=Number(match[1]);
    else start=match?.[2]?Math.max(0,info.size-Number(match[2])):info.size;
    if(match?.[1]&&match[2]) end=Math.min(end,Number(match[2]));
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end)
      return reply.code(416).header('Content-Range','bytes */'+info.size).send();
    reply.code(206).header('Content-Range','bytes '+start+'-'+end+'/'+info.size);
  }
  return reply.header('Content-Length',String(end-start+1)).send(createReadStream(filename,{start,end}));
}

// Both staff entry points expose a property-wide queue. A read-only Jobs
// seat, own-jobs seat or subcontractor must not inherit full dispatcher access.
export function canDispatch({rights,grants,seat}){
  return rights.edit&&rights.leases&&rights.jobs&&grants.has('jobs.edit')&&!grants.has('crm.assigned_only')&&
    (!seat||(seat.role?.jobScope==='all'&&gateDecision({level:seat.access?.jobs,method:'POST'})==='allow'));
}
export async function requireDispatchScope(scope){
  if(!(await woVisibility(scope)).all) fail(403,'Repair dispatch requires access to all work orders.');
}

async function staffScope(req){
  if(req.auth?.kind!=='session'||!validId(req.query.project)) fail(403,'Sign in to your business.');
  const scope={workspaceId:req.auth.workspace.id,projectId:Number(req.query.project),userId:req.auth.user.id};
  if(!await one('SELECT id FROM projects WHERE workspace_id=? AND id=?',key(scope))) missing();
  const ctx=await propertyContext(req,scope);
  if(!canDispatch(ctx)||!ctx.rights.documents||(req.method==='POST'&&!ctx.grants.has('documents.edit')))
    fail(403,'Repair and document access is required.');
  await requireDispatchScope(scope);
  return scope;
}

export async function repairMedia(req,reply,link=null){
  reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff')
    .header('Referrer-Policy','no-referrer').header('X-Robots-Tag','noindex');
  try{
    const scope=link?scopeFor(link):await staffScope(req);
    if(link&&!(await appsFor(scope.workspaceId)).has('pm')) missing();
    const {request,file}=link?req.params:req.query;
    const ctx={req,scope,link,request,file,post:req.method==='POST',vis:await propertyFilterSql(scope,'r.property_id')};
    const initial=await target(reader,ctx);
    if(!ctx.post) return await deliver(ctx,reply,initial);
    return await ingestRepairMedia(req,scope,!!link,data=>record(ctx,initial,data));
  }catch(e){
    if(!e.crm) throw e;
    return reply.code(e.statusCode).send({message:e.message});
  }
}
export function mountRepairMedia(app){
  app.get('/pm/repair-media',(req,reply)=>repairMedia(req,reply));
  app.post('/pm/repair-media',{config:{rawMultipart:true}},(req,reply)=>repairMedia(req,reply));
}
