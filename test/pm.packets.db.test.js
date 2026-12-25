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
const {setView}=await import('../src/ui/library.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {createProperty,addOwner,endOwnership}=await import('../src/pm/properties.js');
const {createContactTx}=await import('../src/crm/store.js');
const {makeBook,memberWith}=await import('./books-p4-fixture.js');
const {saveOwnerStatement,buildOwnerStatement}=await import('../src/pm/owner-statements.js');
const {distributionReview}=await import('../src/pm/distributions.js');
const {createOwnerLink}=await import('../src/pm/portal.js');
const {businessDay}=await import('../src/field/store.js');
const {addDays}=await import('../src/pm/leases.js');
const today=businessDay().date;
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

async function setup(){
  const t=await makeBook(randomUUID()+'@example.org',{app});
  const s=t.s;
  await setWorkspaceApps(t.workspaceId,['pm'],{source:'owner'});
  const property=await createProperty(s,{name:'Pine Row',unit_labels:'Unit A',address_line1:'1 Sample St',city:'Example',state:'KY'});
  const owners=[];
  for(const name of ['First owner','Other owner']){
    const c=await createContactTx(s,{name});
    const {id}=await addOwner(s,{property_id:property.id,contact_id:c.id,pct:'50',from_on:'2026-01-01'});
    const {path}=await createOwnerLink(s,{property_id:property.id,contact_id:c.id});
    owners.push({id,contact:c.id,path});
  }
  const statement=await saveOwnerStatement(s,buildOwnerStatement({propertyId:property.id,periodStart:'2026-03-01',periodEnd:'2026-03-31',
    reserveHoldCents:20000,managementFeePct:5,ledgerEntries:[{kind:'rent',amount_cents:100001}]}));
  const data={statement:String(statement.id),confirm:'1',note:'Private accounting note'};
  async function update(fields){
    const state=await distributionReview(s,data,false,false);
    await distributionReview(s,{...data,...fields,stamp:state.stamp},true,false);
  }
  await update({action:'approve'});
  const url='/pm/packets?project='+s.projectId+'&statement='+statement.id;
  const visitor=createBrowser(app);
  const [first,other]=owners;
  const packets=first.path+'/packets';
  async function get(){
    const res=await t.b.get(url);
    assert.equal(res.statusCode,200,res.body.slice(0,110));
    return load(res.body);
  }
  async function form(fields){
    const stamp=(await get())('[name=stamp]').first().val();
    assert.ok(stamp);
    return {project:String(s.projectId),statement:String(statement.id),confirm:'1',stamp,action:'schedule',owner:String(first.id),
      release:today,expiry:addDays(today,30),section:'monthly',detail:'1',...fields};
  }
  const post=async fields=>t.b.post(url,await form(fields));
  return {...t,property,first,other,url,get,form,post,visitor,packets,update,statement};
}
test('an owner can open only their own approved figures and export a private CSV in the release window',async()=>{
  const t=await setup();
  await setView(t.workspaceId,t.userId,'classic');
  const index=await t.b.get('/pm/packets?project='+t.projectId);
  assert.match(index.body,/Pine Row/);
  assert.ok((await t.get())('[data-shell="classic"]').length);
  const owner=await t.visitor.get(t.first.path);
  assert.ok(load(owner.body)('a[href$="/packets"]').length);
  const form=await t.form({});
  const saved=await Promise.all([t.b.post(t.url,form),t.b.post(t.url,form)]);
  assert.deepEqual(saved.map(r=>r.statusCode).sort(),[303,409]);
  await setView(t.workspaceId,t.userId,'app');
  const staff=await t.get();
  assert.ok(staff('[data-shell="ros"]').length);
  const id=staff('[name=packet]').first().val();
  assert.ok(id);
  const list=await t.visitor.get(t.packets);
  assert.equal(list.statusCode,200);
  assert.match(list.headers['cache-control'],/no-store/);
  assert.match(list.body,/Pine Row/);
  const detail=t.packets+'/'+id;
  const page=await t.visitor.get(detail);
  assert.equal(page.statusCode,200);
  assert.match(page.body,/\$375\.01/);
  assert.doesNotMatch(page.body,/Other owner|Private accounting note|1000\.01/);
  const csv=await t.visitor.get(detail+'?format=csv');
  assert.match(csv.headers['content-disposition'],/attachment/);
  assert.match(csv.body,/375\.01/);
  assert.doesNotMatch(csv.body,/Other owner|Private accounting note/);
  const foreign=t.other.path+'/packets/'+id;
  assert.equal((await t.visitor.get(foreign+'?format=csv')).statusCode,404);
  assert.equal((await t.post({action:'revoke',packet:id})).statusCode,303);
  assert.equal((await t.visitor.get(detail)).statusCode,404);
  assert.equal((await t.visitor.get(detail+'?format=csv')).statusCode,404);
});
test('date and access checks cover scheduling, expiry, portal rotation and former ownership',async()=>{
  const t=await setup();
  const denied=await memberWith(app,t,['properties.view','leases.view','money.view','money.edit'],randomUUID()+'@example.org');
  assert.equal((await denied.b.get(t.url)).statusCode,403);
  for(const fields of [{release:addDays(today,-1)},{expiry:today},{expiry:addDays(today,400)},{section:'secret'},{confirm:''}]){
    assert.equal((await t.post(fields)).statusCode,400);
  }
  assert.equal((await t.post({release:addDays(today,1)})).statusCode,303);
  const packet=(await t.get())('[name=packet]').first().val();
  const detail=t.packets+'/'+packet;
  assert.equal((await t.visitor.get(detail)).statusCode,404);
  const ids=[t.workspaceId,t.projectId,packet];
  await q('UPDATE pm_owner_packets SET release_on=?,expires_on=? WHERE workspace_id=? AND project_id=? AND id=?',[addDays(today,-1),today,...ids]);
  assert.equal((await t.visitor.get(detail)).statusCode,404);
  await q('UPDATE pm_owner_packets SET expires_on=? WHERE workspace_id=? AND project_id=? AND id=?',[addDays(today,1),...ids]);
  assert.equal((await t.visitor.get(detail)).statusCode,200);
  const other=await createOwnerLink(t.s,{property_id:t.property.id,contact_id:t.first.contact});
  assert.equal((await t.visitor.get(detail)).statusCode,404);
  assert.equal((await t.visitor.get(other.path+'/packets/'+packet)).statusCode,404);
  assert.equal((await t.post({})).statusCode,303);
  const fresh=(await t.get())('[name=packet]').first().val();
  assert.notEqual(fresh,packet);
  await endOwnership(t.s,{ownership_id:t.first.id,to_on:today});
  assert.equal((await t.visitor.get(other.path+'/packets/'+fresh)).statusCode,404);
});
test('private or unrelated documents are refused, and a payment change pauses the old report',async()=>{
  const t=await setup();
  const insert=async(type,name)=>(await q(`INSERT INTO field_documents
      (workspace_id,project_id,name,mime,size_bytes,sha256,storage_key,access,doc_type)
      VALUES (?,?,?,'application/pdf',1,REPEAT('a',64),?,'customer',?)`,
      [t.workspaceId,t.projectId,name,name,type])).insertId;
  const pub=await insert(null,'Management agreement'),blocked=await insert('lease','Restricted lease');
  await q('UPDATE pm_properties SET mgmt_document_id=? WHERE workspace_id=? AND project_id=? AND id=?',[pub,t.workspaceId,t.projectId,t.property.id]);
  assert.equal((await t.post({['doc_'+blocked]:'1'})).statusCode,400);
  assert.equal((await t.post({['doc_'+pub]:'1'})).statusCode,303);
  const id=(await t.get())('[name=packet]').first().val();
  const detail=t.packets+'/'+id;
  const res=await t.visitor.get(detail);
  assert.match(res.body,/Management agreement/);
  assert.doesNotMatch(res.body,/Restricted lease/);
  await q("UPDATE field_documents SET access='owner' WHERE workspace_id=? AND project_id=? AND id=?",[t.workspaceId,t.projectId,pub]);
  assert.doesNotMatch((await t.visitor.get(detail)).body,/Management agreement/);
  await t.update({action:'draw',date:today,owner:String(t.first.id),amount:'25'});
  assert.equal((await t.visitor.get(detail)).statusCode,404);
});

test('custom folders and selected amounts stay recipient-scoped when reusing a release pattern',async()=>{
  const t=await setup();
  const fields={folder:'Operations / Spring',detail:'',payments:'1',section:'quarterly'};
  for(const folder of ['/Private','..','a/b/c','Directory//Name','<script>','a'.repeat(40)]){
    assert.equal((await t.post({...fields,folder})).statusCode,400);
  }
  assert.equal((await t.post(fields)).statusCode,303);
  const packet=(await t.get())('[name=packet]').first().val();
  const list=load((await t.visitor.get(t.packets)).body);
  assert.match(list('details details summary').text(),/Spring/);
  const csv=await t.visitor.get(t.packets+'/'+packet+'?format=csv');
  assert.match(csv.body,/Paid later/);
  assert.doesNotMatch(csv.body,/Contributions/);
  assert.doesNotMatch((await t.visitor.get(t.other.path+'/packets')).body,/Spring/);
  const next=await saveOwnerStatement(t.s,buildOwnerStatement({propertyId:t.property.id,periodStart:'2026-04-01',periodEnd:'2026-04-30',
    reserveHoldCents:20000,managementFeePct:5,ledgerEntries:[{kind:'rent',amount_cents:110000}]}));
  const request={statement:String(next.id),confirm:'1',note:'April'};
  const {stamp}=await distributionReview(t.s,request,false,false);
  await distributionReview(t.s,{...request,stamp,action:'approve'},true,false);
  const href=(await t.get())('a[data-next-packet]').first().attr('href');
  assert.ok(href);
  const page=await t.b.get(href);
  assert.equal(page.statusCode,200);
  const $=load(page.body);
  const prefill=$('details[open] form');
  assert.equal(prefill.find('[name=owner]').val(),String(t.first.id));
  assert.equal(prefill.find('[name=folder]').val(),'Operations / Spring');
  assert.equal(prefill.find('[name=section]').val(),'quarterly');
  assert.ok(prefill.find('[name=payments]').is(':checked'));
  assert.equal(prefill.find('[name=contributions]').is(':checked'),false);
  assert.equal($('[name=payments]:checked').length,1);
  assert.equal($('[name^="doc_"]:checked').length,0);
  assert.equal((await one('SELECT COUNT(*) n FROM pm_owner_packets WHERE workspace_id=? AND project_id=? AND statement_id=?',[t.workspaceId,t.projectId,next.id])).n,0);
  assert.equal((await t.b.get(t.url+'&from='+packet)).statusCode,404);
  assert.equal((await t.post({action:'revoke',packet})).statusCode,303);
  assert.equal((await t.b.get(href)).statusCode,404);
});
