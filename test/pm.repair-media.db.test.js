import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb, resetTables, createBrowser} from './helpers.js';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const store=fs.mkdtempSync(path.join(os.tmpdir(),'pm-repairs-'));
process.env.FILE_STORAGE_DIR=store;
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {businessDay}=await import('../src/field/store.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,readProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {addDays,createLease,activateLease}=await import('../src/pm/leases.js');
const {createTenantLink,revokeTenantLink}=await import('../src/pm/tenant-portal.js');
const {triageRequest,readRequest,listRequests,makeWorkOrder}=await import('../src/pm/requests.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const today=businessDay().date, day=addDays(today,2);
let app;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();fs.rmSync(store,{recursive:true,force:true});});

async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Shared spaces',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Community','')",[workspaceId])).insertId;
  const scope={workspaceId,userId,projectId},url='/pm/repair-media?project='+projectId;
  const b=session(userId,workspaceId);
  const property=await createProperty(scope,{name:'Lake Park',unit_labels:'Blue door\nGreen door'});
  const members=[];
  for(const unit of (await readProperty(scope,property.id)).units){
    const contact=await createContactTx(scope,{name:unit.label+' resident'});
    const lease=await createLease(scope,{unit_id:unit.id,tenant_contact_id:contact.id,start_on:addDays(today,-1),rent:'900'});
    await activateLease(scope,{lease_id:lease.id});
    const link=await createTenantLink(scope,{lease_id:lease.id});
    members.push({unit:unit.id,id:lease.id,portal:link.path,base:link.path+'/inbox',client:createBrowser(app)});
  }
  const staff=(fields,client=b)=>client.post(url,{project:String(projectId),...fields});
  return {scope,property,members,b,url,staff};
}
async function repair(s,m,status='new'){
  return (await q('INSERT INTO pm_requests(workspace_id,project_id,lease_id,property_id,unit_id,description,status) VALUES (?,?,?,?,?,?,?)',
    [s.scope.workspaceId,s.scope.projectId,m.id,s.property.id,m.unit,'Leak in kitchen',status])).insertId;
}

const photo=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const route=(m,r)=>m.portal+'/request/'+r+'/media';
function upload(client,url,data,mime='image/png',stage=''){
  const token='----rh'+randomUUID();
  const fields=stage?'--'+token+'\r\nContent-Disposition: form-data; name="stage"\r\n\r\n'+stage+'\r\n':'';
  const payload=Buffer.concat([
    Buffer.from(fields+'--'+token+'\r\nContent-Disposition: form-data; name="original"; filename="image"\r\nContent-Type: '+mime+'\r\n\r\n'),
    data,Buffer.from('\r\n--'+token+'--\r\n')]);
  return client.post(url,payload,{'content-type':'multipart/form-data; boundary='+token});
}

test('an open repair accepts a decoded image, ignores appended metadata, and the two shells show staff and resident evidence',async()=>{
  const s=await setup(),[a,b]=s.members,r=await repair(s,a);
  const target=route(a,r),staff=s.url+'&request='+r;
  const source=Buffer.concat([photo,Buffer.from('private metadata')]);
  const res=await upload(a.client,target,source);
  assert.equal(res.statusCode,200,res.body.slice(0,160));
  const {id}=res.json();
  assert.ok(id);
  const again=await upload(a.client,target,source);
  assert.equal(again.json().id,id);
  const file=await a.client.get(target+'/'+id);
  assert.equal(file.statusCode,200);
  assert.match(file.headers['content-type'],/image\/jpeg/);
  assert.match(file.headers['cache-control'],/no-store/);
  assert.equal(file.rawPayload.includes('private metadata'),false);
  assert.equal((await b.client.get(route(b,r)+'/'+id)).statusCode,404);
  assert.equal((await upload(b.client,route(b,r),photo)).statusCode,404);
  const internal=await upload(s.b,staff+'&revision=1',photo,'image/png','after');
  assert.equal(internal.statusCode,200,internal.body.slice(0,160));
  assert.equal((await a.client.get(target+'/'+internal.json().id)).statusCode,404);
  assert.equal((await s.b.get(staff+'&file='+id)).statusCode,200);
  for(const view of ['classic','app']){
    await setView(s.scope.workspaceId,s.scope.userId,view);
    const page=await s.b.get('/pm/repair-desk?project='+s.scope.projectId+'&request='+r);
    assert.equal(page.statusCode,200);
    const $=load(page.body);
    assert.equal($('[data-repair-evidence] img').length,2);
    assert.match($('[data-repair-evidence]').text(),/After/);
  }
  const portal=load((await a.client.get(a.portal)).body);
  assert.equal(portal('[data-repair-evidence] img').length,1);
  assert.equal(portal('[data-repair-evidence] input[type=file]').length,1);
  await revokeTenantLink(s.scope,{lease_id:a.id});
  assert.equal((await a.client.get(target+'/'+id)).statusCode,404);
});

test('a lease or saved evidence pins a request to its unit, including an open stale triage form',async()=>{
  const s=await setup(),[a,b]=s.members,{scope}=s;
  const resident=await repair(s,a);
  const second=await createProperty(scope,{name:'Other property',unit_labels:'Front door'});
  const other=(await readProperty(scope,second.id)).units[0].id;
  const move=(request_id,unit_id)=>triageRequest(scope,{request_id,unit_id,revision:1,priority:'urgent'});
  await assert.rejects(move(resident,b.unit),{statusCode:409});
  const target=route(a,resident);
  const original=(await upload(a.client,target,photo)).json().id;
  await assert.rejects(move(resident,other),{statusCode:409});
  assert.equal((await a.client.get(target+'/'+original)).statusCode,200);
  const internal=await repair(s,{...a,id:0});
  const detail=id=>'/pm/maintenance-request?project='+scope.projectId+'&id='+id;
  const picker='form[data-form=triage] select[name=unit_id]';
  const stale=load((await s.b.get(detail(internal))).body);
  assert.equal(stale(picker).length,1);
  const staff=s.url+'&request='+internal;
  const file=(await upload(s.b,staff+'&revision=1',photo,'image/png','before')).json().id;
  await assert.rejects(move(internal,b.unit),{statusCode:409});
  assert.equal((await s.b.get(staff+'&file='+file)).statusCode,200);
  for(const id of [resident,internal]){
    const r=await readRequest(scope,id);
    assert.deepEqual([r.revision,r.unit_id,r.priority],[1,a.unit,'routine']);
    for(const view of ['classic','app']){
      await setView(scope.workspaceId,scope.userId,view);
      const page=await s.b.get(detail(id));
      assert.equal(page.statusCode,200);
      const $=load(page.body);
      assert.equal($(picker).length,0);
      assert.match($('form[data-form=triage]').text(),/unit is locked/i);
    }
    await move(id,a.unit);
    assert.equal((await readRequest(scope,id)).priority,'urgent');
  }
  const loose=await repair(s,{unit:null,id:0});
  await move(loose,b.unit);
  assert.equal((await readRequest(scope,loose)).unit_id,b.unit);
});

test('staff cannot attach photos from an old desk form after an unbound request moves',async()=>{
  const s=await setup(),[a,b]=s.members,{scope}=s;
  const id=await repair(s,{...a,id:0});
  const desk='/pm/repair-desk?project='+scope.projectId+'&request='+id;
  async function action(){
    const page=await s.b.get(desk);
    assert.equal(page.statusCode,200);
    const url=load(page.body)('[data-repair-upload]').attr('action');
    assert.ok(url);
    return url;
  }
  const before=await action();
  await triageRequest(scope,{request_id:id,unit_id:b.unit,revision:1});
  for(const target of [before,s.url+'&request='+id]){
    const response=await upload(s.b,target,photo,'image/png','before');
    assert.equal(response.statusCode,409);
  }
  const fresh=await upload(s.b,await action(),photo,'image/png','before');
  assert.equal(fresh.statusCode,200);
  const saved=await q('SELECT unit_id FROM pm_repair_media WHERE workspace_id=? AND project_id=? AND request_id=?',
    [scope.workspaceId,scope.projectId,id]);
  assert.deepEqual(saved.map(m=>m.unit_id),[b.unit]);
});

test('old requests on a different unit than their lease stay out of resident and staff workflows',async()=>{
  const s=await setup(),[a,b]=s.members,{scope}=s;
  const id=await repair(s,{...a,unit:b.unit},'scheduled');
  const desk='/pm/repair-desk?project='+scope.projectId;
  for(const m of [a,b]){
    const page=await m.client.get(m.portal);
    assert.equal(page.statusCode,200);
    assert.doesNotMatch(page.body,/Leak in kitchen/);
  }
  assert.equal((await listRequests(scope)).rows.length,0);
  await assert.rejects(readRequest(scope,id),{statusCode:404});
  await assert.rejects(triageRequest(scope,{request_id:id,priority:'urgent'}),{statusCode:404});
  await assert.rejects(makeWorkOrder(scope,{request_id:id}),{statusCode:404});
  const media=await upload(s.b,s.url+'&request='+id,photo,'image/png','before');
  assert.equal(media.statusCode,404);
  for(const view of ['classic','app']){
    await setView(scope.workspaceId,scope.userId,view);
    const history=await s.b.get(desk+'&history=all&find=kitchen');
    assert.equal(history.statusCode,200);
    assert.doesNotMatch(history.body,/Leak in kitchen/);
    assert.equal((await s.b.get(desk+'&request='+id)).statusCode,404);
  }
});

test('invalid and spoofed media, altered ownership, completed repairs and missing permission fail closed',async()=>{
  const s=await setup(),[a]=s.members,r=await repair(s,a);
  const target=route(a,r),staff=s.url+'&request='+r;
  for(const [mime,bytes] of [['image/svg+xml',Buffer.from('<svg/>')],['image/png',photo.subarray(0,20)],['video/mp4',Buffer.from('not!ftypisombad file')]]){
    const res=await upload(a.client,target,bytes,mime);
    assert.equal(res.statusCode,415,res.body.slice(0,160));
  }
  assert.equal((await upload(a.client,target,photo,'image/png','after')).statusCode,400);
  const {scope}=s;
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Assistant','disabled','member')",[scope.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(scope,{name:'Dispatcher',permissions:['properties.view','properties.edit','leases.view','jobs.view','jobs.edit']});
  await setUserRole(scope,{user_id:user,role_id:role.id});
  assert.equal((await upload(session(user,scope.workspaceId),staff,photo,'image/png','before')).statusCode,403);
  await q("UPDATE pm_requests SET status='closed' WHERE workspace_id=? AND project_id=? AND id=?",[scope.workspaceId,scope.projectId,r]);
  assert.equal((await upload(a.client,target,photo)).statusCode,409);
  const count=await one('SELECT COUNT(*) n FROM pm_repair_media WHERE workspace_id=? AND project_id=?',[scope.workspaceId,scope.projectId]);
  assert.equal(Number(count.n),0);
});

test('a short video is normalized, stripped of audio and tags, and playable by authenticated byte range',async()=>{
  const s=await setup(),[a]=s.members,r=await repair(s,a);
  const src=path.join(store,'sample.mp4');
  execFileSync('ffmpeg',['-nostdin','-loglevel','error','-f','lavfi','-i','color=s=64x48:d=1',
    '-f','lavfi','-i','sine=duration=1','-metadata','title=private video metadata','-threads','1','-c:v','libx264','-c:a','aac',src]);
  const res=await upload(a.client,route(a,r),fs.readFileSync(src),'video/mp4');
  assert.equal(res.statusCode,200,res.body.slice(0,180));
  const url=s.url+'&request='+r+'&file='+res.json().id;
  const file=await s.b.get(url);
  assert.match(file.headers['content-type'],/video\/mp4/);
  assert.equal(file.rawPayload.includes('private video metadata'),false);
  const out=path.join(store,'published.mp4');
  fs.writeFileSync(out,file.rawPayload);
  const streams=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type','-of','json',out]));
  assert.deepEqual(streams.streams.map(r=>r.codec_type),['video']);
  const chunk=await s.b.get(url,{range:'bytes=0-63'});
  assert.equal(chunk.statusCode,206);
  assert.equal(chunk.rawPayload.length,64);
  assert.equal((await s.b.get(url,{range:'bytes=70000000-'})).statusCode,416);
});

test('the desk and direct evidence routes enforce job edit, full seat scope and crew restrictions in both shells',async()=>{
  const s=await setup(),[a]=s.members,r=await repair(s,a);
  const {scope}=s;
  const {setAssignment}=await import('../src/ui/roles.js');
  const {createCrew,addMember}=await import('../src/field/work-orders.js');
  const desk='/pm/repair-desk?project='+scope.projectId+'&request='+r;
  const media=s.url+'&request='+r;
  const file=(await upload(a.client,route(a,r),photo)).json().id;
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Dispatcher','disabled','member')",[scope.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(scope,{name:'Repair team',permissions:['properties.view','properties.edit','leases.view','jobs.view','jobs.edit','documents.view','documents.edit']});
  await setUserRole(scope,{user_id:user,role_id:role.id});
  const client=session(user,scope.workspaceId);
  const denied=async()=>{
    for(const view of ['classic','app']){
      await setView(scope.workspaceId,user,view);
      for(const url of [desk,media+'&file='+file]) assert.ok([403,404].includes((await client.get(url)).statusCode));
      const result=await upload(client,media,photo,'image/png','before');
      assert.ok([403,404].includes(result.statusCode));
      const review=await client.post(desk,{project:String(scope.projectId),request:String(r),revision:'1',action:'triage',summary:'Dispatch',priority:'urgent'});
      assert.ok([403,404].includes(review.statusCode));
    }
  };
  await setAssignment(scope.workspaceId,user,'accountant');
  await denied();
  await setAssignment(scope.workspaceId,user,'salesman');
  await denied();
  await setAssignment(scope.workspaceId,user,'ceo');
  assert.equal((await client.get(desk)).statusCode,200);
  assert.equal((await client.get(media+'&file='+file)).statusCode,200);
  const crew=await createCrew(scope,{name:'External maintenance'});
  await addMember(scope,{crew_id:crew.id,user_id:user,kind:'sub'});
  await denied();
  const count=await one('SELECT COUNT(*) n FROM pm_repair_media WHERE workspace_id=? AND project_id=?',[scope.workspaceId,scope.projectId]);
  assert.equal(Number(count.n),1);
});

test('AI options only include attached images on the current unit work order, even when two units share a job',async()=>{
  const s=await setup(),[a,b]=s.members,{scope}=s;
  const {createPropertyJob}=await import('../src/pm/properties.js');
  const {createWorkOrder,attachPhotos}=await import('../src/field/work-orders.js');
  const contact=await createContactTx(scope,{name:'Maintenance contact'});
  const job=await createPropertyJob(scope,{property_id:s.property.id,contact_id:contact.id,type:'Maintenance'});
  const p=[scope.workspaceId,scope.projectId];
  const image=async caption=>(await q("INSERT INTO field_photos (workspace_id,project_id,job_id,client_uuid,stage,created_by,taken_at,caption) VALUES (?,?,?,?,'other',?,NOW(),?)",
    [...p,job.id,randomUUID(),scope.userId,caption])).insertId;
  async function fixture(unit,caption){
    const request=await repair(s,unit);
    const w=await createWorkOrder(scope,{job_id:job.id,title:'Leak repair'});
    const picture=await image(caption);
    await attachPhotos(scope,{work_order_id:w.id,photo_ids:[picture]});
    await q('UPDATE field_work_orders SET unit_id=? WHERE workspace_id=? AND project_id=? AND id=?',[unit.unit,...p,w.id]);
    await q('UPDATE pm_requests SET work_order_id=?,job_id=? WHERE workspace_id=? AND project_id=? AND id=?',[w.id,job.id,...p,request]);
    return {request,order:w.id,picture};
  }
  const first=await fixture(a,'First kitchen'),second=await fixture(b,'Private other kitchen');
  const spare=await image('Unrelated job photo');
  const desk='/pm/repair-desk?project='+scope.projectId+'&request='+first.request;
  for(const view of ['classic','app']){
    await setView(scope.workspaceId,scope.userId,view);
    const page=await s.b.get(desk);
    assert.equal(page.statusCode,200);
    const $=load(page.body);
    assert.deepEqual($('select[name=photo] option').map((_,el)=>$(el).val()).get(),['',String(first.picture)]);
    assert.doesNotMatch(page.body,/Private other kitchen|Unrelated job photo/);
  }
  const rejected=async id=>{
    const res=await s.b.post(desk,{project:String(scope.projectId),request:String(first.request),revision:'1',
      action:'assist',report:'Dripping sink',confirm:'yes',photo:String(id)});
    assert.equal(res.statusCode,404);
  };
  await rejected(second.picture);
  await rejected(spare);
  await attachPhotos(scope,{work_order_id:first.order,photo_ids:[]});
  await rejected(first.picture);
});
