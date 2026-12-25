import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ensureTestDb,resetTables} from './helpers.js';

await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {businessDay}=await import('../src/field/store.js');
const {createProperty,readProperty,addOwner}=await import('../src/pm/properties.js');
const {createContactTx}=await import('../src/crm/store.js');
const {seedPropertyManagement}=await import('../src/pm/seeds.js');
const {createLease,activateLease,addDays}=await import('../src/pm/leases.js');
const {scheduleInspection}=await import('../src/pm/inspections.js');
const {createTenantLink}=await import('../src/pm/tenant-portal.js');
const {leaseFolders}=await import('../src/pm/lease-folders.js');
const {organizerAction}=await import('../src/pm/organizer.js');
const {documentQueue,scheduleDocumentReview}=await import('../src/pm/document-automation.js');
const today=businessDay().date;
const future=days=>addDays(today,days);
before(async()=>resetTables());
after(async()=>closePool());

async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',
    password:'longenough123',workspaceName:'Private business',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','field','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Private business','')",[workspaceId])).insertId;
  const s={workspaceId,userId,projectId},ids=[workspaceId,projectId];
  await seedPropertyManagement(s);
  const p=await createProperty(s,{name:'Private building',unit_labels:'Private unit'});
  const owner=await createContactTx(s,{name:'Private owner'});
  await addOwner(s,{property_id:p.id,contact_id:owner.id,pct:'100'});
  const unit=(await readProperty(s,p.id)).units[0];
  const resident=await createContactTx(s,{name:'Private resident'});
  const lease=await createLease(s,{unit_id:unit.id,tenant_contact_id:resident.id,start_on:future(-45),rent:'997'});
  await activateLease(s,{lease_id:lease.id});
  const {job_id}=await scheduleInspection(s,{unit_id:unit.id,kind:'move_in',lease_id:lease.id});
  const doc=async(access='customer',kind='other',expiry=null)=>(await q(`INSERT INTO field_documents
    (workspace_id,project_id,job_id,name,mime,size_bytes,sha256,storage_key,access,doc_type,expires_on)
    VALUES (?,?,?,'Private lease.pdf','application/pdf',1,REPEAT('a',64),'private/example',?,?,?)`,
  [...ids,job_id,access,kind,expiry])).insertId;
  const rows=()=>documentQueue(s,{property:String(p.id)});
  const first=async()=>(await rows())[0];
  const action=async()=>{const {id,revision,property,snapshot}=await first();
    return {action:'document-review',id,revision,property,snapshot,confirm:true,due:future(2)};};
  const portal=()=>createTenantLink(s,{lease_id:lease.id});
  const rule=async(document,action='share',release=today,expiry=future(70))=>{
    const {stamp}=await leaseFolders(s,{lease:lease.id},false);
    await leaseFolders(s,{lease:lease.id,stamp,action,document:String(document),release,expiry,
      folder:'Private filing',confirm:'1'},true);
  };
  return {s,ids,p,unit,lease,doc,rows,first,action,portal,rule};
}

test('lease document worklist includes no restricted records, personal text, file identity or access credentials',async()=>{
  const t=await setup();
  const before=await t.first();
  assert.equal(before.status,'empty');
  assert.equal(before.date,null);
  await t.doc('team');
  await t.doc('owner');
  await t.doc('customer','owner_insurance');
  await t.doc('customer','w9');
  assert.deepEqual(await t.first(),before);
  const file=await t.doc();
  assert.equal((await t.first()).status,'standard');
  const {path}=await t.portal();
  await t.rule(file,'share',future(5));
  const row=await t.first();
  assert.deepEqual(Object.keys(row).sort(),['date','detail','id','property','revision','snapshot','status','unit']);
  assert.equal(row.id,t.lease.id);
  assert.equal(row.property,t.p.id);
  assert.equal(row.unit,t.unit.id);
  assert.equal(row.status,'scheduled');
  assert.equal(row.detail,'unscheduled');
  assert.equal(row.date,future(5));
  assert.match(row.snapshot,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(row),/private|\.pdf|storage|token|email|@|aaaaaaaaaaaaaaaa/i);
  assert.ok(!JSON.stringify(row).includes(path));
  assert.deepEqual(await documentQueue(t.s,{after:String(row.id)}),[]);
  await t.rule(file);
  assert.equal((await t.first()).status,'shared');
  await t.portal();
  assert.equal((await t.first()).status,'paused');
  assert.equal((await t.first()).date,today);
  await t.rule(file,'withdraw');
  assert.equal((await t.first()).status,'withdrawn');
});

test('calendar review is confirmed and idempotent under concurrent requests and never shares a document',async()=>{
  const t=await setup();
  await t.doc('customer','renters_insurance',future(7));
  const row=await t.first();
  assert.equal(row.status,'expiring');
  assert.equal(row.date,future(7));
  const input=await t.action();
  const run=change=>scheduleDocumentReview(t.s,{...input,...change});
  for(const change of [{action:'share'},{confirm:false},{due:future(-1)},{due:'2030-02-30'},
    {title:'Private note'},{revision:'1'},{snapshot:'no'},{folder:'Private filing'},{document:1}]){
    await assert.rejects(run(change),{statusCode:400});
  }
  for(const change of [{revision:input.revision+1},{snapshot:'f'.repeat(64)}]) await assert.rejects(run(change),{statusCode:409});
  const [created,retry]=await Promise.all([run(),run()]);
  assert.deepEqual(created,retry);
  assert.deepEqual(created,{saved:true,id:row.id,revision:row.revision,task:created.task});
  assert.ok(created.task>0);
  await assert.rejects(run({due:future(3)}),{statusCode:409});
  const tasks=await q('SELECT * FROM pm_calendar_tasks WHERE workspace_id=? AND project_id=?',t.ids);
  assert.equal(tasks.length,1);
  assert.doesNotMatch(tasks[0].title,/private|\.pdf|storage|token|email|@/i);
  assert.equal((await t.first()).detail,'review-scheduled');
  assert.equal((await t.first()).date,input.due);
  assert.equal((await t.first()).snapshot,row.snapshot);
  await organizerAction(t.s,{action:'complete',property:input.property,task:created.task,revision:1},{edit:true},false);
  assert.equal((await t.first()).detail,'review-complete');
  await assert.rejects(run(),{statusCode:409});
  const events=await q("SELECT entity_id FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='pm.task.created'",t.ids);
  assert.deepEqual(events.map(e=>e.entity_id),[created.task]);
  for(const table of ['pm_lease_document_rules','pm_portal_links','pm_lease_invitations']){
    assert.equal((await one('SELECT COUNT(*) n FROM '+table+' WHERE workspace_id=? AND project_id=?',t.ids)).n,0);
  }
});

test('stale folders, link rotation, modified files, wrong scopes and inactive leases fail closed',async()=>{
  const t=await setup(),other=await setup();
  const file=await t.doc();
  await t.portal();
  const start=await t.action();
  await t.rule(file);
  const stale=async input=>assert.rejects(scheduleDocumentReview(t.s,input),{statusCode:409});
  await stale(start);
  const shared=await t.action();
  await t.portal();
  await stale(shared);
  const paused=await t.action();
  await q("UPDATE field_documents SET name='New private name' WHERE workspace_id=? AND project_id=? AND id=?",[...t.ids,file]);
  await stale(paused);
  const input=await t.action();
  await assert.rejects(scheduleDocumentReview(other.s,input),{statusCode:404});
  await assert.rejects(scheduleDocumentReview(t.s,{...input,property:other.p.id}),{statusCode:404});
  for(const extra of [{after:'0'},{property:'bad'},{name:true}])await assert.rejects(documentQueue(t.s,extra),{statusCode:400});
  const uid=(await q("INSERT INTO users (workspace_id,email,password_hash,role) VALUES (?,?,'demo','admin')",[t.s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const admin={...t.s,userId:uid};
  await assert.rejects(documentQueue(admin,{}),{statusCode:403});
  await assert.rejects(scheduleDocumentReview(admin,input),{statusCode:403});
  await q("UPDATE pm_leases SET status='ended' WHERE workspace_id=? AND project_id=? AND id=?",[...t.ids,input.id]);
  assert.deepEqual(await documentQueue(t.s,{}),[]);
  await assert.rejects(scheduleDocumentReview(t.s,input),{statusCode:404});
  assert.equal((await one('SELECT COUNT(*) n FROM pm_calendar_tasks WHERE workspace_id=? AND project_id=?',t.ids)).n,0);
  await setWorkspaceApps(other.s.workspaceId,['pm'],{status:'canceled'});
  await assert.rejects(documentQueue(other.s,{}),{statusCode:403});
});

test('expired files need attention today, and numeric cursors preserve the 51-row lookahead without crossing the property filter',async()=>{
  const t=await setup();
  await t.doc('customer','renters_insurance',future(-1));
  const first=await t.first();
  assert.equal(first.status,'expired');
  assert.equal(first.date,today);
  const p=await createProperty(t.s,{name:'Private annex',unit_labels:'First'});
  await q('INSERT INTO pm_units (workspace_id,project_id,property_id,label,status,qr_token) VALUES ?',
    [Array.from({length:52},(_,i)=>[...t.ids,p.id,'Section '+i,'occupied',randomUUID().replaceAll('-','')])]);
  const units=await q("SELECT id FROM pm_units WHERE workspace_id=? AND project_id=? AND property_id=? AND status='occupied' ORDER BY id",[...t.ids,p.id]);
  await q('INSERT INTO pm_leases (workspace_id,project_id,property_id,unit_id,start_on,status,rent_cents) VALUES ?',
    [units.map(({id},i)=>[...t.ids,p.id,id,future(-2),i===51?'notice':'active',97500])]);
  const page=await documentQueue(t.s,{property:p.id});
  assert.equal(page.length,51);
  assert.ok(page.every(row=>row.property===p.id&&row.status==='empty'));
  const next=await documentQueue(t.s,{property:String(p.id),after:String(page[49].id)});
  assert.equal(next.length,2);
  assert.deepEqual(page[50],next[0]);
  assert.equal(next[1].unit,units[51].id);
  assert.deepEqual(await t.rows(),[first]);
  await q('UPDATE pm_properties SET archived_at=UTC_TIMESTAMP() WHERE workspace_id=? AND project_id=? AND id=?',[...t.ids,p.id]);
  assert.deepEqual(await documentQueue(t.s,{}),[first]);
});
