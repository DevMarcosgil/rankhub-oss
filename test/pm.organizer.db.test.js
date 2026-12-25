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
const {createProperty,readProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const {addDays,createLease,saveMoveInTask,addRentStep,updateLease}=await import('../src/pm/leases.js');
const today=businessDay().date;
let app,s,owner,base,property,unit,lease,other,staff;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Test',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Leasing office','')",[workspaceId])).insertId;
  s={workspaceId,userId,projectId};
  owner=session(userId,workspaceId);
  base='/pm/organizer?project='+projectId;
  property=(await createProperty(s,{name:'Visible Place',unit_labels:'Oak'})).id;
  other=(await createProperty(s,{name:'Hidden Place',unit_labels:'Maple'})).id;
  unit=(await readProperty(s,property)).units[0].id;
  lease=(await createLease(s,{unit_id:unit,start_on:today,end_on:addDays(today,15),rent:'923.12'})).id;
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Assigned',permissions:['properties.assigned_only','properties.view','properties.edit']});
  await setUserRole(s,{user_id:user,role_id:role.id});
  await setRoleProperties(s,{role_id:role.id,property_ids:String(property)});
  staff=session(user,workspaceId);
});
after(async()=>{await app?.close();await closePool();});
const post=(fields,b=owner)=>b.post(base,{project:s.projectId,...fields});
async function accepted(fields,b=owner){
  const r=await post(fields,b);
  assert.equal(r.statusCode,303,r.body.slice(0,140));
  return r.headers.location;
}
async function html(path='',b=owner){
  const r=await b.get(base+path);
  assert.equal(r.statusCode,200,r.body.slice(0,140));
  return load(r.body);
}
test('agenda agrees with lease move-in defaults and deadlines across Classic and ROS',async()=>{
  await saveMoveInTask(s,{lease_id:lease,task:'keys',state:'done',task_revision:0});
  await saveMoveInTask(s,{lease_id:lease,task:'internet',state:'open',task_revision:0,due:addDays(today,1)});
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await html();
    assert.equal($(view==='app'?'body[data-shell=ros]':'#classic-navigation').length,1);
    const text=$('[data-agenda]').text();
    assert.match(text,/Power, gas and water/);
    assert.match(text,/Internet/);
    assert.match(text,/Lease end/);
    assert.doesNotMatch(text,/Keys and access/);
    assert.doesNotMatch(text,/923.12/);
    assert.equal($('[data-agenda] a[href*="/pm/lease?"]').length>=4,true);
  }
  const day=await html('&from='+today+'&to='+today);
  assert.doesNotMatch(day('[data-agenda]').text(),/Internet|Lease end/);
  assert.equal((await owner.get(base+'&from=2026-02-31')).statusCode,400);
});
test('staff tasks can be claimed, rescheduled, completed and reopened once per revision',async()=>{
  const body={action:'task',property,title:'Check smoke detectors',due:today};
  await accepted(body,staff);
  const $=await html('',staff);
  const task=$('[data-task]').first().attr('data-task');
  assert.ok(task);
  assert.match($('[data-agenda]').text(),/Check smoke detectors/);
  const update={task,property,action:'claim',revision:1};
  const answers=await Promise.all([post(update,staff),post(update,staff)]);
  assert.deepEqual(answers.map(r=>r.statusCode).sort(),[303,409]);
  await accepted({task,property,action:'change-date',revision:2,due:addDays(today,3)},staff);
  await accepted({task,property,action:'complete',revision:3},staff);
  assert.equal((await html('',staff))('[data-task]').length,0);
  assert.equal((await html('&completed=yes',staff))('[data-task]').length,1);
  await accepted({task,property,action:'reopen',revision:4},staff);
  assert.equal((await html('',staff))('[data-task]').length,1);
  assert.equal((await post({...body,property:other},staff)).statusCode,404);
});
test('typed custom values are bound to the right property, unit and lease and date fields join the calendar',async()=>{
  for(const [target,kind,label,value] of [
    ['property:'+property,'date','Elevator renewal',today],
    ['unit:'+unit,'number','Window count','6'],
    ['lease:'+lease,'choice','Key type','Badge'],
  ]){
    const type=target.split(':')[0];
    const add={action:'define',type,kind,label,choices:kind==='choice'?'Badge\nKey':''};
    assert.equal((await post(add,staff)).statusCode,403);
    await accepted(add);
    assert.equal((await post(add)).statusCode,409);
    const path='&tab=fields&target='+target;
    const $=await html(path);
    const field=$('[data-field]').first().attr('data-field');
    assert.ok(field);
    const change={action:'save',field,target,revision:0,value};
    assert.equal((await post({...change,value:'invalid'})).statusCode,400);
    await accepted(change);
    assert.equal((await post(change)).statusCode,409);
    assert.equal((await html(path))('[data-field] [name=value]').val(),value);
    if(type==='lease'){
      assert.equal((await staff.get(base+path)).statusCode,403);
      assert.equal((await post({...change,revision:1},staff)).statusCode,403);
    }else if(type==='property'){
      assert.match((await html())('[data-agenda]').text(),/Elevator renewal/);
      assert.equal((await post({...change,target:'property:'+other},staff)).statusCode,404);
      await accepted({action:'archive',field});
      assert.equal((await html(path))('[data-field]').length,0);
      assert.doesNotMatch((await html())('[data-agenda]').text(),/Elevator renewal/);
      await accepted({action:'restore',field});
      assert.equal((await html(path))('[data-field] [name=value]').val(),today);
    }
  }
});
test('owner audit unifies logged property and lease actions, with date, actor and property filters and no free text',async()=>{
  await updateLease(s,{lease_id:lease,due_day:3});
  await addRentStep(s,{lease_id:lease,effective_on:addDays(today,4),rent:'899.20'});
  const path='&tab=audit&from='+today+'&to='+today+'&property='+property;
  const audit=(await html(path))('[data-audit]').text();
  assert.match(audit,/Property created/);
  assert.match(audit,/Lease updated/);
  assert.match(audit,/Rent step added/);
  assert.match(audit,/Task claimed/);
  assert.doesNotMatch(audit,/899.20|Hidden Place|Check smoke detectors/);
  const mine=(await html(path+'&actor='+s.userId))('[data-audit]').text();
  assert.doesNotMatch(mine,/Task claimed/);
  assert.match(mine,/Property created/);
  assert.equal((await staff.get(base+path)).statusCode,403);
  assert.equal((await staff.get(base+'&property='+other)).statusCode,404);
  assert.doesNotMatch((await html('',staff))('[data-organizer]').text(),/Hidden Place|Lease end|Key type/);
  const otherProject=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other','other.example.org')",[s.workspaceId])).insertId;
  assert.equal((await owner.get('/pm/organizer?project='+otherProject+'&property='+property)).statusCode,404);
  assert.equal((await post({project:otherProject,action:'task',property,title:'Unrelated',due:today})).statusCode,400);
  const conflicting=base+'&project_id='+otherProject;
  assert.equal((await owner.get(conflicting)).statusCode,400);
  const refused=await owner.post(conflicting,{project:s.projectId,action:'task',property,title:'Wrong business',due:today});
  assert.equal(refused.statusCode,400);
  assert.doesNotMatch((await html())('[data-organizer]').text(),/Wrong business/);
  assert.equal((await owner.get(base+'&project_id='+s.projectId)).statusCode,200);
});
test('owners can review unlinked events separately and export exactly the selected location without notes',async()=>{
  const {tx,activity}=await import('../src/crm/store.js');
  await tx(async db=>{
    await activity(db,s,'pm.moves.service',lease,'private instructions');
    await activity(db,s,'pm.definition.created',property,'private instructions');
    await activity(db,{...s,userId:null},'pm.unknown.event',null,'private instructions');
    await activity(db,{...s,projectId:(await db.get("SELECT id FROM projects WHERE workspace_id=? AND name='Other'",[s.workspaceId])).id},'pm.unrelated.entry',null,'private instructions');
  });
  const path='&tab=audit';
  for(const mode of ['classic','app']){
    await setView(s.workspaceId,s.userId,mode);
    const current=await html(path+'&property='+property);
    assert.match(current('[data-audit]').text(),/Move service updated/);
    assert.doesNotMatch(current('[data-audit]').text(),/Definition created|Unknown event|Hidden Place|private instructions/);
    const csv=await owner.get(current('[data-audit-csv]').attr('href'));
    assert.match(csv.headers['content-type'],/text\/csv/);
    assert.match(csv.body,/pm\.moves\.service/);
    assert.doesNotMatch(csv.body,/pm\.unknown|Hidden Place|private instructions/);
    const unlinked=await html(path+'&property=unlinked');
    const text=unlinked('[data-audit]').text();
    assert.match(text,/Unknown event/);
    assert.match(text,/Definition created/);
    assert.doesNotMatch(text,/Move service updated|Unrelated entry|private instructions/);
    assert.equal((await staff.get(base+path+'&property=unlinked&export=csv')).statusCode,403);
  }
});
