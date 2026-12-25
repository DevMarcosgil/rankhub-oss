import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import https from 'node:https';
import {EventEmitter} from 'node:events';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const {one,q,closePool}=await import('../src/db.js');
const {buildApp}=await import('../src/app.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {createKey}=await import('../src/api/keys.js');
const {setView}=await import('../src/ui/library.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {tx,activity}=await import('../src/crm/store.js');
const {deliver,postSigned}=await import('../src/crm/webhooks.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
const digest=v=>createHash('sha256').update(v).digest('hex');
const decode=row=>typeof row.payload==='string'?JSON.parse(row.payload):row.payload;
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Property test',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm']);
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Delivery team','')",[workspaceId])).insertId;
  const ids=[workspaceId,projectId],scope={workspaceId,userId,projectId};
  const owner=createBrowser(app,{cookie:'rh_session='+signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
  const url='https://partner.example.org/private-path?key=not-for-logs';
  const secret=randomUUID();
  const endpoint=(await q("INSERT INTO crm_webhook_endpoints(workspace_id,project_id,name,url,secret,created_by) VALUES (?,?,'Receiver',?,?,?)",[...ids,url,secret,userId])).insertId;
  const path='/pm/integrations?project='+projectId;
  const post=fields=>owner.post(path,{project:String(projectId),...fields});
  const approve={action:'publish-subscription',endpoint:endpoint+'-'+digest(url),event:'pm.task.created',confirm:'yes'};
  assert.equal((await post(approve)).statusCode,303);
  const emit=()=>tx(db=>activity(db,scope,approve.event,57,'never send this detail or resident name'));
  const last=()=>one("SELECT id,payload FROM jobs WHERE workspace_id=? AND type='crm_webhook_deliver' AND JSON_EXTRACT(payload,'$.projectId')=? ORDER BY id DESC LIMIT 1",ids);
  const run=(payload,post)=>deliver({workspace_id:workspaceId,payload},{post});
  await emit();
  const job=await last(),payload=decode(job);
  const receipt=()=>one('SELECT * FROM crm_webhook_deliveries WHERE workspace_id=? AND project_id=? AND delivery_key=? ORDER BY id DESC LIMIT 1',[...ids,payload.deliveryKey]);
  const fail=async()=>{
    let p=payload;
    for(let i=1;i<=4;i++){
      const result=await run(p,async()=>({ok:false,statusCode:503,ms:7,error:'not-for-logs'}));
      assert.equal(result.done,i===4);
      p=result.payload;
    }
    return receipt();
  };
  return {scope,workspaceId,projectId,userId,ids,owner,path,url,secret,endpoint,approve,post,emit,last,run,payload,job,receipt,fail};
}
const retry=delivery=>({action:'retry-delivery',delivery:String(delivery.id),confirm:'yes'});

test('owner sees the latest outcome in both shells, exports a safe CSV and can retry once after terminal failure',async()=>{
  const t=await setup(),d=await t.fail();
  for(const mode of ['classic','app']){
    await setView(t.workspaceId,t.userId,mode);
    const res=await t.owner.get(t.path+'&status=failed');
    assert.equal(res.statusCode,200);
    assert.match(res.body,mode==='app'?/data-shell="ros"/:/data-shell="classic"/);
    const $=load(res.body);
    assert.equal($('[data-pm-delivery]').length,1);
    assert.equal($('[data-pm-delivery] input[name=delivery]').val(),String(d.id));
    assert.doesNotMatch(res.body,/private-path|not-for-logs|never send/);
    assert.equal(res.body.includes(t.secret),false);
    const file=await t.owner.get(t.path+'&download=deliveries&status=failed');
    assert.equal(file.statusCode,200);
    assert.match(file.headers['content-type'],/text\/csv/);
    assert.match(file.body,/pm.task.created/);
    assert.doesNotMatch(file.body,/private-path|not-for-logs|never send|partner\.example/);
    assert.match(file.headers['cache-control'],/no-store/);
  }
  assert.equal((await t.post({...retry(d),confirm:'no'})).statusCode,400);
  const race=await Promise.all([t.post(retry(d)),t.post(retry(d))]);
  assert.deepEqual(race.map(x=>x.statusCode).sort(),[303,409]);
  const queued=await t.last();
  assert.notEqual(queued.id,t.job.id);
  const next=decode(queued);
  assert.deepEqual(JSON.parse(next.body),JSON.parse(t.payload.body));
  assert.equal(next.deliveryKey,t.payload.deliveryKey);
  assert.equal(next.attempt,5);
  const pending=load((await t.owner.get(t.path+'&status=queued')).body);
  assert.equal(pending('[data-pm-delivery]').length,1);
  assert.equal(pending('[data-pm-delivery] [value=retry-delivery]').length,0);
  await t.run(next,async()=>({ok:true,statusCode:204,ms:6}));
  assert.equal((await t.receipt()).status,'ok');
  const ok=load((await t.owner.get(t.path+'&status=ok')).body);
  assert.equal(ok('[data-pm-delivery]').length,1);
  assert.equal((await t.post(retry(await t.receipt()))).statusCode,409);
  assert.equal((await t.post(retry(d))).statusCode,409);
});
test('property retries never reuse changed endpoints, suspended grants, foreign records or a live worker retry',async()=>{
  const t=await setup(),other=await setup();
  const r=await t.run(t.payload,async()=>({ok:false,statusCode:503,ms:1}));
  assert.equal(r.done,false);
  assert.equal((await t.post(retry(await t.receipt()))).statusCode,409);
  const d=await t.fail();
  assert.equal((await other.post(retry(d))).statusCode,404);
  assert.equal((await t.owner.get(t.path+'&status=unknown')).statusCode,400);
  await q('UPDATE crm_webhook_endpoints SET url=? WHERE workspace_id=? AND project_id=? AND id=?',[t.url+'-changed',...t.ids,t.endpoint]);
  assert.equal((await t.post(retry(d))).statusCode,409);
  await q('UPDATE crm_webhook_endpoints SET url=? WHERE workspace_id=? AND project_id=? AND id=?',[t.url,...t.ids,t.endpoint]);
  assert.equal((await t.post(retry(d))).statusCode,303);
  const queued=decode(await t.last());
  assert.equal((await t.post({action:'revoke',subscription:String(t.payload.pmSubscription)})).statusCode,303);
  assert.equal((await t.run(queued,async()=>assert.fail('revoked event sent'))).result.skipped,true);
  assert.equal((await t.post(retry(await t.receipt()))).statusCode,409);
  assert.equal((await t.post(t.approve)).statusCode,303);
  assert.equal((await t.post(retry(d))).statusCode,409);
  await setWorkspaceApps(t.workspaceId,['crm'],{status:'canceled'});
  assert.equal((await t.post(retry(d))).statusCode,403);
});
test('REST and MCP list the same redacted, cursor-paged owner delivery history and enforce both apps',async()=>{
  const t=await setup();
  const key=(await createKey({...t.scope,scopes:['read'],ratePerMin:200,maxSpendUsdMonth:0})).raw;
  const id=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Staff','disabled','member')",[t.workspaceId,randomUUID()+'@example.org'])).insertId;
  const member=createBrowser(app,{cookie:'rh_session='+signSession({uid:id,wid:t.workspaceId,sv:0,exp:Date.now()+3600000})});
  assert.equal((await member.get(t.path)).statusCode,403);
  const read=(query='',project=t.projectId)=>app.inject({url:'/api/v1/projects/'+project+'/property-deliveries'+query,headers:{authorization:'Bearer '+key}});
  const mcp=async(args={})=>(await app.inject({method:'POST',url:'/mcp',headers:{authorization:'Bearer '+key,accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'pm_delivery_history',arguments:{project:t.projectId,...args}}}})).json().result;
  for(let i=0;i<51;i++){
    if(i) await t.emit();
    const p=decode(await t.last());
    await t.run(p,async()=>({ok:true,statusCode:202,ms:3}));
  }
  const response=await read('?status=ok');
  assert.equal(response.statusCode,200);
  const batch=response.json();
  assert.equal(batch.items.length,50);
  assert.ok(batch.before);
  assert.equal(batch.items[49].id,batch.before);
  assert.deepEqual(JSON.parse((await mcp({status:'ok'})).content[0].text),batch);
  assert.equal((await read('?before='+batch.before)).json().items.length,1);
  assert.equal((await read('?subscription=999999')).json().items.length,0);
  assert.doesNotMatch(response.body,/private-path|never send|partner|entity_id|actor|Receiver/);
  assert.equal((await read('?before=abc')).statusCode,400);
  assert.equal((await read('?url=bad')).statusCode,400);
  assert.equal((await read('',99999999)).statusCode,404);
  const schema=(await app.inject({url:'/api/v1/openapi.json'})).json().paths;
  assert.ok(schema['/api/v1/projects/{id}/property-deliveries'].get);
  await setWorkspaceApps(t.workspaceId,['crm'],{status:'canceled'});
  assert.equal((await read()).statusCode,403);
  assert.equal((await mcp()).isError,true);
  assert.equal((await t.owner.get(t.path+'&download=deliveries')).statusCode,403);
});
test('in-memory HTTPS receiver verifies HMAC bytes, stable event IDs and automatic retries with no network calls',async t=>{
  const s=await setup();
  const accepted=new Set(),attempts=[];
  // No socket or external DNS. Exercise the real signing, headers, retry scheduler and response handling.
  t.mock.method(https,'request',(options,callback)=>{
    const req=new EventEmitter();
    req.end=body=>{
      const headers=options.headers;
      assert.equal(headers['x-rankhub-signature'],'sha256='+createHmac('sha256',s.secret).update(body).digest('hex'));
      assert.equal(headers['x-rankhub-delivery'],s.payload.deliveryKey);
      const event=JSON.parse(body);
      assert.deepEqual(Object.keys(event).sort(),['entity_id','event','event_id','project_id']);
      assert.equal(event.event,headers['x-rankhub-event']);
      attempts.push(event.event_id);
      accepted.add(event.event_id);
      const res=Object.assign(new EventEmitter(),{statusCode:attempts.length===1?503:204});
      callback(res);res.emit('close');
    };
    return req;
  });
  const post=options=>postSigned({...options,lookup:async()=>[{address:'93.184.216.34',family:4}]});
  const failed=await s.run(s.payload,post);
  assert.equal(failed.done,false);
  assert.equal((await s.run(failed.payload,post)).result.ok,true);
  assert.equal(accepted.size,1);
  assert.equal(attempts.length,2);
  const tampered={...s.payload,body:JSON.stringify({...JSON.parse(s.payload.body),private:'never transmit'})};
  assert.equal((await s.run(tampered,async()=>assert.fail('private data was sent'))).result.skipped,true);
  assert.equal((await s.run({...s.payload,pmSubscription:undefined},async()=>assert.fail('no grant'))).result.skipped,true);
});

test('Classic and ROS owners can inspect and export all thirteen queues without names, raw notes, secrets or amounts',async()=>{
  const t=await setup();
  const building=(await q("INSERT INTO pm_properties(workspace_id,project_id,name) VALUES (?,?,'Sample place')",t.ids)).insertId;
  const foreign=await setup();
  const wrong=(await q("INSERT INTO pm_properties(workspace_id,project_id,name) VALUES (?,?,'Forbidden')",foreign.ids)).insertId;
  for(let i=0;i<51;i++)await t.emit();
  const url=t.path+'&queue=events';
  for(const mode of ['classic','app']){
    await setView(t.workspaceId,t.userId,mode);
    const page=await t.owner.get(url);
    const $=load(page.body);
    assert.equal(page.statusCode,200);
    assert.equal($('[data-work-export] option[data-queue]').length,13);
    assert.equal($('[data-queue-record]').length,50);
    assert.ok($('[data-queue-next]').attr('href'));
    const next=await t.owner.get($('[data-queue-next]').attr('href').split('#')[0]);
    assert.equal(load(next.body)('[data-queue-record]').length,2);
    const file=await t.owner.get($('[data-queue-export]').attr('href'));
    assert.match(file.headers['content-type'],/text\/csv/);
    assert.equal(file.body.trim().split('\n').length,53);
    assert.doesNotMatch(file.body,/never send|not-for-logs|Sample place|Forbidden/);
    assert.match(file.body,/pm.task.created/);
    assert.doesNotMatch(page.body,/never send|not-for-logs|Forbidden/);
  }
  const association=(await q("INSERT INTO pm_properties(workspace_id,project_id,name,kind) VALUES (?,?,'Example board','association')",t.ids)).insertId;
  for(const key of ['applications','leases','move-in','repairs','inspections','turnovers','visits','listings','equipment','documents','approvals','community']){
    const result=await t.owner.get(t.path+'&queue='+key+'&building='+(key==='community'?association:building)+'&download=queue');
    assert.equal(result.statusCode,200,key);
    assert.match(result.headers['content-type'],/text\/csv/);
    assert.match(result.body,/property_id/);
  }
  assert.equal((await t.owner.get(url+'&building='+building)).statusCode,400);
  assert.equal((await t.owner.get(t.path+'&queue=leases&building='+wrong+'&download=queue')).statusCode,404);
  assert.equal((await t.owner.get(t.path+'&queue=unknown&download=queue')).statusCode,400);
  assert.equal((await t.owner.get(t.path+'&queue=leases&after=0')).statusCode,400);
  await setWorkspaceApps(t.workspaceId,['crm'],{status:'canceled'});
  assert.equal((await t.owner.get(url+'&download=queue')).statusCode,200);
});

test('queue actions hand off between Classic and ROS and reject modified requests',async()=>{
  const {scope,path,ids,userId,workspaceId,owner,projectId,post}=await setup();
  const {createProperty,readProperty,addOwner}=await import('../src/pm/properties.js');
  const {createRequest,makeWorkOrder}=await import('../src/pm/requests.js');
  const {createLease,activateLease}=await import('../src/pm/leases.js');
  const {updateAssociation}=await import('../src/pm/association.js');
  const {createContactTx}=await import('../src/crm/store.js');
  const {seedPropertyManagement}=await import('../src/pm/seeds.js');
  await seedPropertyManagement(scope);
  const person=async name=>(await createContactTx(scope,{name})).id;
  const contact=await person('Private owner');
  const property=(await createProperty(scope,{name:'Preview building',unit_labels:'Private unit'})).id;
  await addOwner(scope,{property_id:property,contact_id:contact,pct:'100'});
  const unit=(await readProperty(scope,property)).units[0].id;
  const request=await createRequest(scope,{unit_id:unit,description:'Private repair',category:'roofing'});
  await makeWorkOrder(scope,{request_id:request.id,nte:'1487.33'});
  const lease=await createLease(scope,{unit_id:unit,tenant_contact_id:await person('Private resident'),start_on:'2026-04-01',rent:'1452.79'});
  await activateLease(scope,{lease_id:lease.id});
  const hoa=(await createProperty(scope,{name:'Board',kind:'association'})).id;
  await updateAssociation(scope,{property:hoa,action:'add',role:'chair',contact});
  await updateAssociation(scope,{property:hoa,action:'open',kind:'motion',title:'Private motion',
    description:'Private work on roof',token:randomUUID(),due:'2032-05-01'});
  const readForm=async(mode,queue,action)=>{
    await setView(workspaceId,userId,mode);
    const dashboard=load((await owner.get('/pm/home?project='+projectId)).body);
    const link=dashboard('[data-plan-reviews] a[data-queue="'+queue+'"]').attr('href');
    assert.equal(link,path+'&queue='+queue+'#work-export');
    const res=await owner.get(link.split('#')[0]);
    assert.equal(res.statusCode,200,queue);
    const $=load(res.body);
    const panel=$('[data-work-export]');
    assert.doesNotMatch(panel.text(),/Private|1487|1452/);
    const form=panel.find('form[data-plan="'+action+'"]');
    assert.equal(form.length,1,action);
    assert.equal((await owner.get(form.closest('article').find('[data-open-review]').attr('href'))).statusCode,200);
    const payload=Object.fromEntries(form.find('input[type="hidden"]').toArray().map(el=>[$(el).attr('name'),$(el).val()]));
    if(action!=='association-prepared') payload.due='2032-03-15';
    assert.equal((await post(payload)).statusCode,400);
    payload.confirm='yes';
    assert.equal((await post({...payload,decision:'approved'})).statusCode,400);
    assert.equal((await post({...payload,revision:'99999'})).statusCode,409);
    assert.equal((await post({...payload,action:'review-plan',plan:'approval-decision'})).statusCode,400);
    const changed=await post(payload);
    assert.equal(changed.statusCode,303,changed.body.slice(0,180));
    assert.match(changed.headers.location,/^\/pm\/integrations\?/);
    const next=await owner.get(changed.headers.location.split('#')[0]);
    assert.equal(next.statusCode,200);
    assert.equal(load(next.body)('form[data-plan="'+action+'"]').length,0);
    const csv=await owner.get(path+'&queue='+queue+'&download=queue');
    assert.equal(csv.statusCode,200);
    assert.doesNotMatch(csv.body,/Private|148733|145279|[a-f0-9]{64}/);
  };
  await readForm('classic','approvals','approval-followup');
  await readForm('app','documents','document-review');
  await readForm('classic','community','association-reminder');
  await readForm('app','community','association-prepared');
  for(const mode of ['classic','app']){
    await setView(workspaceId,userId,mode);
    const cal=await owner.get('/pm/organizer?project='+projectId+'&from=2032-03-15&to=2032-03-15');
    assert.equal(cal.statusCode,200);
    assert.match(cal.body,/Check pending owner approval/);
    assert.match(cal.body,/Review documents and folder access/);
    assert.match(cal.body,/Prepare materials for association review/);
  }
  assert.equal((await one('SELECT COUNT(*) n FROM pm_calendar_tasks WHERE workspace_id=? AND project_id=?',ids)).n,3);
});
