import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ensureTestDb,resetTables} from './helpers.js';
import {tenant,member,addProject} from './r13-seo.fixture.js';

await ensureTestDb();
const {one,q,closePool}=await import('../src/db.js');
const {createContactTx}=await import('../src/crm/store.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {createProperty,readProperty}=await import('../src/pm/properties.js');
const {associationData,updateAssociation}=await import('../src/pm/association.js');
const {communityQueue,updateCommunity}=await import('../src/pm/community-automation.js');

before(resetTables);
after(closePool);
const email=()=>randomUUID()+'@example.org';
async function setup(){
  const s=await tenant(null,email());
  await setWorkspaceApps(s.workspaceId,['pm','crm'],{source:'owner'});
  const {id:property}=await createProperty(s,{name:'Private Ridge',kind:'association',unit_labels:'10,11'});
  const {units}=await readProperty(s,property);
  async function add(role,name){
    const {id:contact}=await createContactTx(s,{name});
    await updateAssociation(s,{property,action:'add',role,contact,unit:units[0].id});
    return (await one(`SELECT id FROM pm_association_members
      WHERE workspace_id=? AND project_id=? AND property_id=? AND contact_id=?`,[s.workspaceId,s.projectId,property,contact])).id;
  }
  const member=await add('owner','Private Owner'),voter=await add('chair','Private Chair');
  const open=async(kind='motion')=>(await updateAssociation(s,{property,action:'open',kind,token:randomUUID(),member,
    title:'Private motion',description:'Do not expose this',due:'2099-04-10',amount:'14.00',cycles:'2'})).item;
  const snapshot=item=>associationData(s,property,{item});
  return {s,property,open,voter,snapshot};
}
const reminder=({id,property,revision})=>({action:'association-reminder',id,property,revision,due:'2099-04-08',confirm:true});
const prepare=({id,property,revision})=>({action:'association-prepared',id,property,revision,confirm:true});

test('queue returns only open architectural requests and motions with no resident names, notes, ballot choices or money',async()=>{
  const {s,open,property,snapshot}=await setup();
  const a=await open('architecture'),b=await open();
  const issue=await open('violation');
  for(const action of ['notice','hearing']){
    await updateAssociation(s,{action,property,item:issue,note:'Private hearing'});
  }
  const dues=await open('dues'),assessment=await open('assessment');
  const rows=await communityQueue(s,{});
  assert.deepEqual(rows,[
    {id:a,property,detail:'architecture',status:'pending',revision:(await snapshot(a)).events[0].id,date:'2099-04-10'},
    {id:b,property,detail:'motion',status:'pending',revision:(await snapshot(b)).events[0].id,date:'2099-04-10'},
  ]);
  assert.deepEqual(await communityQueue(s,{after:String(a),property:String(property)}),rows.slice(1));
  for(const id of [dues,assessment,issue]){
    await assert.rejects(updateCommunity(s,reminder({id,property,revision:(await snapshot(id)).events.at(-1).id})),{statusCode:404});
  }
  await updateAssociation(s,{action:'withdraw',property,item:a,note:'Private reason'});
  assert.deepEqual(await communityQueue(s,{property}),rows.slice(1));
  await assert.rejects(updateCommunity(s,prepare(rows[0])),{statusCode:404});
});

test('one reminder per review, stale preparation rejected after a human vote, no board or task decision made by automation',async()=>{
  const {s,open,property,snapshot,voter}=await setup();
  const id=await open();
  const [first]=await communityQueue(s,{property});
  const results=await Promise.allSettled([1,2].map(()=>updateCommunity(s,reminder(first))));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.statusCode,409);
  const saved=results.find(r=>r.status==='fulfilled').value;
  const [scheduled]=await communityQueue(s,{property});
  assert.deepEqual(scheduled,{...first,status:'scheduled',revision:saved.revision,task:saved.task,
    task_revision:1,completed:false,due:'2099-04-08'});
  assert.deepEqual(saved,{saved:true,id,revision:(await snapshot(id)).events.at(-1).id,task:saved.task});
  await assert.rejects(updateCommunity(s,reminder(scheduled)),{statusCode:409});
  await updateAssociation(s,{action:'vote',property,item:id,voter,choice:'no',note:'Private minutes'});
  await assert.rejects(updateCommunity(s,prepare(scheduled)),{statusCode:409});
  const [review]=await communityQueue(s,{property});
  assert.deepEqual(review,{...scheduled,revision:(await snapshot(id)).events.at(-1).id});
  const result=await updateCommunity(s,prepare(review));
  const [prepared]=await communityQueue(s,{property});
  assert.deepEqual(prepared,{...scheduled,status:'prepared',revision:result.revision});
  await assert.rejects(updateCommunity(s,prepare(prepared)),{statusCode:409});
  await assert.rejects(updateCommunity(s,reminder(prepared)),{statusCode:409});
  const {item,ballots,events}=await snapshot(id);
  assert.equal(item.status,'review');
  assert.equal(item.due,'2099-04-10');
  assert.deepEqual(ballots.map(b=>b.choice),['no']);
  assert.equal(events[1].actor_id,s.userId);
  assert.ok(events[1].note.includes('#'+saved.task));
  assert.match(events.at(-1).note,/review/i);
  assert.deepEqual(result,{saved:true,id,revision:events.at(-1).id});
  const tasks=await q(`SELECT id,created_by,completed_at,title,DATE_FORMAT(due_on,'%Y-%m-%d') due FROM pm_calendar_tasks
    WHERE workspace_id=? AND project_id=? AND property_id=?`,[s.workspaceId,s.projectId,property]);
  assert.equal(tasks.length,1);
  assert.equal(tasks[0].id,saved.task);
  assert.equal(tasks[0].created_by,s.userId);
  assert.equal(tasks[0].completed_at,null);
  assert.equal(tasks[0].due,'2099-04-08');
  assert.doesNotMatch(tasks[0].title,/private|expose/i);
  const trail=await q(`SELECT action,entity_id FROM crm_activity WHERE workspace_id=? AND project_id=? AND actor_id=?
    AND action IN ('pm.association.reminder','pm.association.prepared') ORDER BY id`,[s.workspaceId,s.projectId,s.userId]);
  assert.deepEqual(trail,[{action:'pm.association.reminder',entity_id:property},{action:'pm.association.prepared',entity_id:property}]);
  await updateAssociation(s,{action:'close',property,item:id,note:'Private minutes',confirm:'1'});
  assert.deepEqual(await communityQueue(s,{}),[]);
});

test('owner-only strict confirmations and property scope reject stale, cross-project, archived and unsafe changes',async()=>{
  const {s,open,property,snapshot}=await setup();
  const id=await open();
  const [first]=await communityQueue(s,{});
  const request=reminder(first);
  const other=await tenant(null,email());
  const admin=await member(null,s,email(),'admin');
  const different={...s,projectId:await addProject(s,{domain:'example.org',name:'Other'})};
  for(const login of [other,different]){
    assert.deepEqual(await communityQueue(login,{}),[]);
    await assert.rejects(communityQueue(login,{property}),{statusCode:404});
    await assert.rejects(updateCommunity(login,request),{statusCode:404});
  }
  const denied={...s,userId:admin.userId};
  await assert.rejects(communityQueue(denied,{}),{statusCode:403});
  await assert.rejects(updateCommunity(denied,request),{statusCode:403});
  for(const invalid of [{confirm:'true'},{confirm:false},{id:String(id)},{revision:0},{choice:'yes'},{note:'Paid'},
    {action:'vote'},{action:'association-prepared'},{due:'2000-01-01'},{due:'2099-02-29'},{due:'4/5/2099'}]){
    await assert.rejects(updateCommunity(s,{...request,...invalid}),{statusCode:400});
  }
  const second=(await createProperty(s,{kind:'association',name:'Other association'})).id;
  await assert.rejects(updateCommunity(s,{...request,property:second}),{statusCode:404});
  assert.deepEqual(await communityQueue(s,{property:second}),[]);
  assert.equal((await snapshot(id)).events.length,1);
  for(const [status,archive] of [['inactive',false],['managed',true]]){
    await q('UPDATE pm_properties SET status=?,archived_at=IF(?,NOW(3),NULL) WHERE workspace_id=? AND project_id=? AND id=?',
      [status,archive,s.workspaceId,s.projectId,property]);
    await assert.rejects(updateCommunity(s,request),{statusCode:404});
    assert.deepEqual(await communityQueue(s,{}),[]);
  }
  assert.equal(await one('SELECT id FROM pm_calendar_tasks WHERE workspace_id=? AND project_id=? AND property_id=?',[s.workspaceId,s.projectId,property]),null);
});

test('owner can record prepared materials directly without creating a task; cursor stays bounded',async()=>{
  const {s,property,open,snapshot}=await setup();
  const id=await open('architecture');
  for(let n=0;n<51;n++)await open();
  const batch=await communityQueue(s,{property});
  assert.equal(batch.length,51);
  const next=await communityQueue(s,{property,after:batch[49].id});
  assert.equal(next.length,2);
  assert.deepEqual(next[0],batch[50]);
  const result=await updateCommunity(s,prepare(batch[0]));
  const {item,ballots,events}=await snapshot(id);
  assert.deepEqual(result,{saved:true,id,revision:events.at(-1).id});
  assert.equal(item.status,'review');
  assert.deepEqual(ballots.map(b=>b.choice),[null]);
  assert.equal((await communityQueue(s,{property}))[0].status,'prepared');
  assert.equal(await one('SELECT id FROM pm_calendar_tasks WHERE workspace_id=? AND project_id=? AND property_id=?',[s.workspaceId,s.projectId,property]),null);
});
