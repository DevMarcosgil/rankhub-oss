import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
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
const {addDays,createLease}=await import('../src/pm/leases.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const today=businessDay().date;
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
const browser=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
const data={action:'publish',confirm:'1',title:'Reviewed test draft',state:'KY',city:'Lexington',kind:'lease',
  source:'Fictional review #32',starts:today,through:addDays(today,15),
  body:'Sample for {{property}}, {{address}}, {{city}}, {{state}} {{zip}}.\nUnit {{unit}} from {{start}}.'};
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Forms',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Demo','')",[workspaceId])).insertId;
  const scope={workspaceId,userId,projectId};
  const owner=browser(userId,workspaceId);
  const property=await createProperty(scope,{name:'Blue Oaks',address_line1:'121 Test Rd',city:'LEXINGTON',state:'KY',postal:'40502',unit_labels:'Blue door\nGreen door'});
  const unit=(await readProperty(scope,property.id)).units[0];
  const resident=await createContactTx(scope,{name:'Private Renter'});
  const lease=await createLease(scope,{unit_id:unit.id,tenant_contact_id:resident.id,start_on:addDays(today,2),rent:'900'});
  const base='/pm/local-forms?project='+projectId, link=base+'&lease='+lease.id;
  const post=(input={},b=owner)=>b.post(base,{project:String(projectId),...input});
  const current=()=>one('SELECT * FROM pm_local_forms WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1',[workspaceId,projectId]);
  return {workspaceId,userId,projectId,owner,property,scope,lease,base,link,post,current};
}
test('Classic and ROS preview only the current form for this lease and produce an editable private draft',async()=>{
  const t=await setup();
  assert.equal((await t.post(data)).statusCode,303);
  const form=await t.current();
  for(const view of ['classic','app']){
    await setView(t.workspaceId,t.userId,view);
    const home=await t.owner.get('/pm/home?project='+t.projectId);
    assert.ok(load(home.body)('a[href="'+t.base+'"]').length>0);
    const page=await t.owner.get(t.link);
    assert.equal(page.statusCode,200);
    const $=load(page.body);
    assert.ok($('[data-form-library] [data-form-publish] textarea[name=body]').length);
    assert.match(page.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    const path=t.link+'&form='+form.id;
    const preview=await t.owner.get(path);
    assert.equal(preview.statusCode,200);
    assert.match(preview.body,/Download text draft/);
    assert.ok(load(preview.body)('a[href="'+path+'&download=1"]').length);
    const draft=await t.owner.get(path+'&download=1');
    assert.equal(draft.statusCode,200);
    assert.match(draft.headers['content-type'],/^text\/plain/);
    assert.match(draft.headers['content-disposition'],/^attachment;/);
    assert.match(draft.headers['cache-control'],/no-store/);
    assert.match(draft.body,/Blue Oaks, 121 Test Rd, LEXINGTON, KY 40502/);
    assert.match(draft.body,/Unit Blue door from/);
    assert.doesNotMatch(draft.body,/Private Renter|900\.00|Fictional review/);
    for(const slug of ['signatures','renewal-desk']){
      const html=await t.owner.get('/pm/'+slug+'?project='+t.projectId);
      assert.ok(load(html.body)('a[href^="'+t.base+'"]').length,slug);
    }
  }
});
test('one immutable successor wins a race, old URLs expire and a retired copy cannot be restored',async()=>{
  const t=await setup();
  assert.equal((await t.post(data)).statusCode,303);
  const old=await t.current(),previous=String(old.id);
  assert.equal((await t.post(data)).statusCode,409);
  assert.equal((await t.post({...data,previous,state:'OH'})).statusCode,409);
  const jobs=await Promise.all(['First','Second'].map(label=>t.post({...data,previous,body:label+' version for {{property}}'})));
  assert.deepEqual(jobs.map(x=>x.statusCode).sort(),[303,409]);
  const row=await t.current();
  assert.equal(row.version,2);
  assert.equal((await t.owner.get(t.link+'&form='+previous+'&download=1')).statusCode,404);
  const first=await one('SELECT body,retired_at FROM pm_local_forms WHERE workspace_id=? AND project_id=? AND id=?',[t.workspaceId,t.projectId,old.id]);
  assert.equal(first.body,data.body);
  assert.ok(first.retired_at);
  const retire={action:'retire',confirm:'1',id:String(row.id)};
  assert.equal((await t.post({...retire,confirm:'0'})).statusCode,400);
  assert.equal((await t.post(retire)).statusCode,303);
  assert.equal((await t.post(retire)).statusCode,409);
  assert.equal((await t.owner.get(t.link+'&form='+row.id)).statusCode,404);
  assert.equal((await t.post({...data,previous:String(row.id)})).statusCode,409);
});
test('roles and current property location gate preview and download across state, city and business',async()=>{
  const t=await setup(),other=await setup();
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reviewer','disabled','member')",[t.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(t.scope,{name:'Review leases',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit','documents.view','documents.edit']});
  await setUserRole(t.scope,{user_id:user,role_id:role.id});
  const member=browser(user,t.workspaceId);
  assert.equal((await t.post(data)).statusCode,303);
  const row=await t.current(),href=t.link+'&form='+row.id+'&download=1';
  assert.equal((await member.get(href)).statusCode,404);
  assert.equal((await other.owner.get(other.link+'&form='+row.id)).statusCode,404);
  assert.equal((await t.post(data,member)).statusCode,403);
  await setRoleProperties(t.scope,{role_id:role.id,property_ids:String(t.property.id)});
  assert.equal((await member.get(href)).statusCode,200);
  assert.equal((await t.post({...data,kind:'increase',city:'',title:'State level'})).statusCode,303);
  const state=await t.current();
  const any=t.link+'&form='+state.id+'&download=1';
  const change=(city,st)=>q('UPDATE pm_properties SET city=?,state=? WHERE workspace_id=? AND project_id=? AND id=?',[city,st,t.workspaceId,t.projectId,t.property.id]);
  await change('Frankfort','KY');
  assert.equal((await member.get(href)).statusCode,404);
  assert.equal((await member.get(any)).statusCode,200);
  const matches=await member.get(t.link);
  assert.doesNotMatch(matches.body,/Fictional review|Reviewed test draft|data-form-publish/);
  await change('Frankfort','OH');
  assert.equal((await member.get(any)).statusCode,404);
  await change('Lexington','KY');
  await q('UPDATE pm_local_forms SET through_on=? WHERE workspace_id=? AND project_id=?',[addDays(today,-1),t.workspaceId,t.projectId]);
  assert.equal((await member.get(href)).statusCode,404);
  assert.match((await t.owner.get(t.base)).body,/Expired/);
});
test('publish rejects unreviewed or invalid copies, prevents markup execution and blocks incomplete downloads',async()=>{
  const t=await setup();
  for(const changes of [{state:'ZZ'},{confirm:'0'},{source:''},{starts:addDays(today,1)},{through:addDays(today,-1)},
    {body:'Test unrecognized {{tenant}}'},{body:'An incomplete {{address}'},{kind:'toString'},{state:['KY','MD']}]){
    assert.equal((await t.post({...data,...changes})).statusCode,400);
  }
  assert.equal((await t.post({...data,body:'<script>bad()</script> Until {{end}}.'})).statusCode,303);
  const row=await t.current();
  const path=t.link+'&form='+row.id;
  const preview=await t.owner.get(path);
  assert.equal(preview.statusCode,200);
  assert.doesNotMatch(preview.body,/<script>bad|Download text draft/);
  assert.match(preview.body,/&lt;script&gt;bad/);
  assert.equal((await t.owner.get(path+'&download=1')).statusCode,409);
  assert.equal((await t.owner.get(t.base+'&form='+row.id+'&download=1')).statusCode,400);
  assert.equal((await t.owner.get(path+'&project=999999')).statusCode,404);
});

test('only a current, authorized proposal can populate a local increase notice in either shell',async()=>{
  const {activateLease,updateLease}=await import('../src/pm/leases.js');
  const t=await setup();
  await activateLease(t.scope,{lease_id:t.lease.id});
  const req={action:'publish',...data,body:'Training {{unit}} from {{priorrent}} to {{newrent}} effective {{effective}}.'};
  assert.equal((await t.post(req)).statusCode,400);
  assert.equal((await t.post({...req,kind:'increase'})).statusCode,303);
  const form=await t.current();
  assert.equal((await t.post(data)).statusCode,303);
  const other=await t.current();
  const desk='/pm/renewal-desk?project='+t.projectId;
  const send=fields=>t.owner.post(desk,{project:String(t.projectId),...fields});
  const policy={action:'policy',confirm:'1',months:'12',increase:'3.25',cap:'4',notice:'30',spacing:'30',reason:'Trial'};
  assert.equal((await send(policy)).statusCode,303);
  const terms={mode:'step',increase:'3.25',months:'12',leases:String(t.lease.id),effective:addDays(today,45)};
  const proposal=async()=>{
    const res=await send({...terms,action:'preview'});
    assert.equal(res.statusCode,200);
    assert.equal((await send({...terms,action:'save',confirm:'1',stamp:load(res.body)('input[name=stamp]').val()})).statusCode,303);
    return load((await t.owner.get(desk)).body)('input[name=item]').val();
  };
  const id=await proposal();
  const target=t.link+'&proposal='+id;
  const draft=target+'&form='+form.id+'&download=1';
  for(const view of ['classic','app']){
    await setView(t.workspaceId,t.userId,view);
    const $=load((await t.owner.get(desk)).body);
    assert.equal($('a[href="'+target+'#matches"]').length,1);
    const page=await t.owner.get(target);
    const matches=load(page.body)('#matches');
    assert.match(matches.text(),/929\.25/);
    assert.equal(matches.find('a[href="'+target+'&form='+form.id+'#preview"]').length,1);
    assert.equal(matches.find('a[href*="form='+other.id+'"]').length,0);
    const preview=await t.owner.get(target+'&form='+form.id);
    assert.equal(load(preview.body)('#preview a[download]').attr('href'),draft);
    const text=await t.owner.get(draft+'&newrent=5');
    assert.equal(text.body,'Training Blue door from 900.00 to 929.25 effective '+terms.effective+'.');
    assert.match(text.headers['cache-control'],/no-store/);
  }
  assert.equal((await t.owner.get(t.link+'&form='+form.id+'&download=1')).statusCode,409);
  assert.equal((await t.owner.get(target+'&form='+other.id+'&download=1')).statusCode,404);
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reviewer','disabled','member')",[t.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(t.scope,{name:'Docs only',permissions:['properties.view','leases.view','leases.edit','documents.view','documents.edit']});
  await setUserRole(t.scope,{user_id:user,role_id:role.id});
  const staff=browser(user,t.workspaceId);
  assert.equal((await staff.get(t.link)).statusCode,200);
  assert.equal((await staff.get(draft)).statusCode,403);
  assert.equal((await send({action:'withdraw',item:id,confirm:'1',reference:'Withdrawn offer'})).statusCode,303);
  assert.equal((await t.owner.get(draft)).statusCode,404);
  const next=await proposal();
  const url=t.link+'&proposal='+next+'&form='+form.id+'&download=1';
  assert.equal((await t.owner.get(url)).statusCode,200);
  assert.equal((await send(policy)).statusCode,303);
  assert.equal((await t.owner.get(url)).statusCode,404);
  assert.equal((await send({action:'withdraw',item:next,confirm:'1',reference:'New terms'})).statusCode,303);
  const latest=await proposal();
  await updateLease(t.scope,{lease_id:t.lease.id,due_day:3});
  assert.equal((await t.owner.get(t.link+'&proposal='+latest+'&form='+form.id+'&download=1')).statusCode,404);
});
