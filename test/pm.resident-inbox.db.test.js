import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb, resetTables, createBrowser} from './helpers.js';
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
const {createRole,setUserRole}=await import('../src/field/team.js');
const today=businessDay().date, day=addDays(today,2);
let app;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Shared spaces',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Community','')",[workspaceId])).insertId;
  const scope={workspaceId,userId,projectId},url='/pm/resident-inbox?project='+projectId;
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
const write=(m,body)=>m.client.post(m.base,body);
const opt=(m,on=true)=>write(m,{action:on?'subscribe':'unsubscribe'});
const compose={action:'preview',audience:'all',text:'Water service at {{property}} for {{unit}} starts next week.'};
async function preview(s,fields={}){
  const res=await s.staff({...compose,...fields});
  assert.equal(res.statusCode,200,res.body.slice(0,180));
  const form=load(res.body)('form[data-publish]');
  const values=Object.fromEntries(form.find('input[type=hidden]').toArray().map(n=>[n.attribs.name,n.attribs.value]));
  assert.ok(values.stamp);
  return {...values,action:'publish'};
}
async function repair(s,m,status='done'){
  return (await q('INSERT INTO pm_requests(workspace_id,project_id,lease_id,property_id,unit_id,description,status) VALUES (?,?,?,?,?,?,?)',
    [s.scope.workspaceId,s.scope.projectId,m.id,s.property.id,m.unit,'Leak in kitchen',status])).insertId;
}

test('Classic and ROS preview the same opted-in audience, recheck consent and publish once to the correct households',async()=>{
  const s=await setup(),[a,b]=s.members;
  assert.equal((await s.staff(compose)).statusCode,409);
  assert.equal((await opt(a)).statusCode,303);
  for(const view of ['classic','app']){
    await setView(s.scope.workspaceId,s.scope.userId,view);
    const res=await s.b.get(s.url);
    assert.equal(res.statusCode,200);
    assert.match(res.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(res.body,/Lake Park/);
    await preview(s);
  }
  const stale=await preview(s);
  assert.equal((await opt(b)).statusCode,303);
  assert.equal((await s.staff(stale)).statusCode,409);
  const approved=await preview(s,{audience:'property-'+s.property.id});
  assert.equal((await s.staff({...approved,text:'Forged'})).statusCode,409);
  const races=await Promise.all([s.staff(approved),s.staff(approved)]);
  assert.deepEqual(races.map(x=>x.statusCode).sort(),[303,409]);
  for(const m of s.members){
    const portal=await m.client.get(m.portal);
    assert.equal(load(portal.body)('[href="'+m.base+'"]').length,1);
    const r=await m.client.get(m.base);
    assert.equal(r.statusCode,200);
    assert.match(r.headers['cache-control'],/no-store/);
    assert.match(r.body,/Water service at Lake Park for (Blue|Green) door/);
    assert.doesNotMatch(r.body,/\{\{unit\}\}/);
  }
  const n=await one('SELECT COUNT(*) n FROM pm_resident_messages WHERE workspace_id=? AND project_id=?',[s.scope.workspaceId,s.scope.projectId]);
  assert.equal(Number(n.n),2);
});

test('private resident replies and staff follow-up stay on the enrolled link, and revocation drops consent',async()=>{
  const s=await setup(),[a,b]=s.members;
  const reply=async m=>{
    const page=load((await m.client.get(m.base)).body);
    return {action:'reply',key:page('input[name=key]').val(),text:'Hello <not-a-tag> office'};
  };
  assert.equal((await write(a,{action:'reply',text:'Hi'})).statusCode,409);
  await opt(a);
  const pending=await preview(s,{audience:'lease-'+a.id});
  const input=await reply(a);
  assert.ok(input.key);
  assert.equal((await write(a,{...input,lease:String(b.id)})).statusCode,400);
  assert.equal((await write(a,input)).statusCode,303);
  assert.equal((await write(a,input)).statusCode,409);
  assert.doesNotMatch((await b.client.get(b.base)).body,/Hello/);
  const staff=load((await s.b.get(s.url)).body);
  assert.match(staff('[data-resident-desk]').text(),/Hello <not-a-tag>/);
  assert.equal(staff('not-a-tag').length,0);
  const item=staff('[data-address] input[name=item]').val();
  assert.ok(item);
  assert.equal((await s.staff({action:'address',kind:'message',item,note:'Internal record'})).statusCode,303);
  assert.doesNotMatch((await a.client.get(a.base)).body,/Internal record/);
  await opt(a,false);
  assert.equal((await s.staff(pending)).statusCode,409);
  assert.equal((await write(a,input)).statusCode,409);
  await opt(a);
  const replacement=await createTenantLink(s.scope,{lease_id:a.id});
  assert.equal((await a.client.get(a.base)).statusCode,404);
  assert.doesNotMatch((await a.client.get(replacement.path+'/inbox')).body,/Hello/);
  assert.equal((await s.staff(compose)).statusCode,409);
});

test('completed repairs and move-out notice prompt one voluntary survey per event with separate property benchmarks',async()=>{
  const s=await setup(),[a,b]=s.members;
  const item=await repair(s,a),pending=await repair(s,a,'scheduled');
  const response={action:'survey',kind:'repair',target:String(item),score:'3',text:'Needs a second visit'};
  assert.equal((await write(b,response)).statusCode,404);
  assert.equal((await write(a,{...response,target:String(pending)})).statusCode,404);
  assert.equal((await write(a,{...response,score:'6'})).statusCode,400);
  assert.equal((await write(a,response)).statusCode,303);
  assert.equal((await write(a,response)).statusCode,409);
  const move={...response,kind:'move',target:'0',score:'5',text:'Keys returned'};
  assert.equal((await write(a,move)).statusCode,409);
  await q("UPDATE pm_leases SET status='notice',move_out_on=? WHERE workspace_id=? AND project_id=? AND id=?",[day,s.scope.workspaceId,s.scope.projectId,a.id]);
  const portal=await a.client.get(a.base);
  assert.match(portal.body,/Move-out/);
  assert.equal((await write(a,move)).statusCode,303);
  const $=load((await s.b.get(s.url)).body);
  assert.match($('[data-benchmarks]').text(),/3\.0/);
  assert.match($('[data-benchmarks]').text(),/5\.0/);
  assert.match($('[data-resident-desk]').text(),/Needs a second visit/);
  const itemId=$('[data-address] input[name=item]').first().val();
  assert.equal((await s.staff({action:'address',kind:'survey',item:itemId,note:'Review with maintenance'})).statusCode,303);
  assert.doesNotMatch((await b.client.get(b.base)).body,/Needs a second visit|Keys returned|Review with maintenance/);
});

test('restricted staff and expired households cannot read, target or enroll outside their scope',async()=>{
  const s=await setup(),[m]=s.members;
  await opt(m);
  const draft=await preview(s);
  const {scope}=s;
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Assistant','disabled','member')",[scope.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(scope,{name:'Property staff',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit']});
  await setUserRole(scope,{user_id:user,role_id:role.id});
  const member=session(user,scope.workspaceId);
  assert.doesNotMatch((await member.get(s.url)).body,/Lake Park/);
  assert.equal((await s.staff({...compose,audience:'lease-'+m.id},member)).statusCode,404);
  assert.equal((await s.staff(draft,member)).statusCode,403);
  await setRoleProperties(scope,{role_id:role.id,property_ids:String(s.property.id)});
  assert.match((await member.get(s.url)).body,/Lake Park/);
  assert.equal((await s.staff(compose,member)).statusCode,403);
  await revokeTenantLink(scope,{lease_id:m.id});
  assert.equal((await s.staff(draft)).statusCode,409);
  assert.equal((await write(m,{action:'subscribe'})).statusCode,404);
  await setWorkspaceApps(scope.workspaceId,['pm'],{status:'canceled',source:'owner'});
  assert.equal((await s.members[1].client.get(s.members[1].base)).statusCode,404);
});
