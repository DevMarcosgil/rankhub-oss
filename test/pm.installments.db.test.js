import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb, resetTables, createBrowser} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const { buildApp }=await import('../src/app.js');
const { q, one, closePool }=await import('../src/db.js');
const { businessDay }=await import('../src/field/store.js');
const { createWorkspaceWithOwner, signSession }=await import('../src/auth.js');
const { setWorkspaceApps }=await import('../src/entitlements.js');
const { setView }=await import('../src/ui/library.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,readProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {addDays,createLease,activateLease}=await import('../src/pm/leases.js');
const {generateRent,postCharge,recordChargePayment}=await import('../src/pm/charges.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const {reversePayment}=await import('../src/crm/payments-extra.js');
const today=businessDay().date;
let app;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'PM',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Installment schedules','')",[workspaceId])).insertId;
  const url='/pm/installments?project='+projectId;
  return {workspaceId,userId,projectId,url,b:session(userId,workspaceId)};
}
async function occupied(s,name){
  const property=await createProperty(s,{name,unit_labels:'A',address_line1:'12 Fictional Road',city:'Example',state:'KY'});
  const unit=(await readProperty(s,property.id)).units[0];
  const contact=await createContactTx(s,{name:name+' resident'});
  const start=today.slice(0,7)+'-01';
  const lease=await createLease(s,{unit_id:unit.id,tenant_contact_id:contact.id,start_on:start,rent:'850.01',deposit:'400',due_day:'1'});
  await activateLease(s,{lease_id:lease.id});
  await generateRent(s,lease.id,{today});
  const charge=await one("SELECT id FROM pm_charges WHERE workspace_id=? AND project_id=? AND lease_id=? AND kind='rent'",[s.workspaceId,s.projectId,lease.id]);
  const doc=await postCharge(s,{charge_id:charge.id,today});
  await q("UPDATE crm_documents SET due_date=? WHERE id=? AND workspace_id=? AND project_id=?", [addDays(today,-10),doc.document_id,s.workspaceId,s.projectId]);
  return {property,lease,charge,docId:doc.document_id};
}

const {splitSchedule}=await import('../src/pm/installments.js');
const planForm=(s,o)=>({project:String(s.projectId),lease:String(o.lease.id),action:'preview',
  count:'3',cadence:'monthly',first:today,initial:''});
const detail=(s,o)=>s.url+'&lease='+o.lease.id;
const post=(s,o,fields={})=>s.b.post(s.url,{...planForm(s,o),...fields});
const pay=(s,o,amount)=>recordChargePayment(s,{charge_id:o.charge.id,amount,method:'check',received_on:today,request_key:randomUUID()});
async function preview(s,o){
  const res=await post(s,o);
  assert.equal(res.statusCode,200,res.body.slice(0,120));
  const $=load(res.body);
  const stamp=$('input[name=stamp]').val();
  assert.ok(stamp);
  return {stamp,action:'save',confirm:'1'};
}
async function current(s,o){
  const res=await s.b.get(detail(s,o));
  assert.equal(res.statusCode,200,res.body.slice(0,120));
  const $=load(res.body);
  return {$,stamp:$('input[name=stamp]').val(),plan:$('input[name=plan]').val()};
}
async function finish(s,o,action,reason=''){
  const {stamp,plan}=await current(s,o);
  return s.b.post(s.url,{project:String(s.projectId),lease:String(o.lease.id),stamp,plan,action,reason,confirm:'1'});
}

test('monthly anchors recover after February and cents always sum exactly',()=>{
  const options={first:'2028-01-31',count:'3',cadence:'monthly',initial:''};
  const split=change=>splitSchedule(85001,{...options,...change},'2028-01-01');
  assert.deepEqual(split({}).map(p=>p.due),['2028-01-31','2028-02-29','2028-03-31']);
  assert.deepEqual(split({}).map(p=>p.amount),[28334,28334,28333]);
  assert.deepEqual(split({initial:'50'}).map(p=>p.amount),[5000,40001,40000]);
  assert.equal(split({cadence:'fortnightly'})[1].due,'2028-02-14');
  for(const bad of [{first:'2028-02-30'},{first:'2027-12-31'},{initial:'850.00'},{initial:'2e2'},
    {count:'2.5'},{count:'1'},{count:'25'},{cadence:'daily'}]) assert.throws(()=>split(bad),{statusCode:400});
});

test('preview and save in both shells leave invoices and receipts alone, stale and concurrent saves fail',async()=>{
  const s=await setup(),o=await occupied(s,'Willow');
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const index=await s.b.get(s.url);
    assert.match(index.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(index.body,/Willow/);
    const { $ }=await current(s,o);
    assert.equal($('.pm-installments h1').text(),'Rent installments');
    assert.match($('.pm-installments').text(),/Internal only/);
    await preview(s,o);
  }
  const stale=await preview(s,o);
  const count=async()=>Number((await one('SELECT COUNT(*) n FROM pm_installment_plans WHERE lease_id=?',[o.lease.id])).n);
  assert.equal(await count(),0);
  await pay(s,o,'10');
  assert.equal((await post(s,o,stale)).statusCode,409);
  const approved=await preview(s,o);
  assert.equal((await post(s,o,{...approved,confirm:''})).statusCode,400);
  assert.equal((await post(s,o,{...approved,count:'4'})).statusCode,409);
  const results=await Promise.all([post(s,o,approved),post(s,o,approved)]);
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[303,409]);
  assert.equal(await count(),1);
  const {$}=await current(s,o);
  assert.match($('[data-active-plan]').text(),/\$840\.01/);
  assert.equal($('[data-matched]').text(),'$0.00');
  assert.equal((await finish(s,o,'complete')).statusCode,409);
  const doc=await one("SELECT paid_cents,DATE_FORMAT(due_date,'%Y-%m-%d') due FROM crm_documents WHERE id=?",[o.docId]);
  assert.equal(Number(doc.paid_cents),1000);
  assert.equal(doc.due,addDays(today,-10));
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_manual_payments WHERE document_id=?',[o.docId])).n),1);
});

test('track only snapshot rent receipts, back out reversals, freeze credit discrepancies and preserve cancellations',async()=>{
  const s=await setup(),o=await occupied(s,'Acre'),other=await occupied(s,'Outside');
  const save=await preview(s,o);
  assert.equal((await post(s,o,save)).statusCode,303);
  await pay(s,other,'100');
  const [next]=await generateRent(s,o.lease.id,{today:addDays(today.slice(0,7)+'-01',33)});
  await postCharge(s,{charge_id:next,today});
  await pay(s,{charge:{id:next}},'40');
  assert.equal((await current(s,o)).$('[data-matched]').text(),'$0.00');
  await pay(s,o,'300');
  assert.equal((await current(s,o)).$('[data-matched]').text(),'$300.00');
  const payment=await one('SELECT id FROM crm_manual_payments WHERE document_id=?',[o.docId]);
  await reversePayment(s,{payment_id:payment.id,reason:'Payment returned'});
  assert.equal((await current(s,o)).$('[data-matched]').text(),'$0.00');
  await q("UPDATE crm_documents SET credited_cents=500,status='partial' WHERE id=?",[o.docId]);
  const { $ }=await current(s,o);
  assert.equal($('[data-matched]').text(),'$0.00');
  assert.match($('[data-active-plan]').text(),/Review required/);
  assert.equal((await finish(s,o,'cancel','')).statusCode,400);
  assert.equal((await finish(s,o,'cancel','changed')).statusCode,303);
  assert.match((await current(s,o)).$('[data-history]').text(),/Canceled/);
  assert.equal((await post(s,o,save)).statusCode,409);
  assert.equal((await post(s,o,await preview(s,o))).statusCode,303);
  await pay(s,o,'845.01');
  assert.equal((await current(s,o)).$('[data-matched]').text(),'$845.01');
  assert.equal((await finish(s,o,'complete')).statusCode,303);
  const history=(await current(s,o)).$('[data-history]').text();
  assert.match(history,/Completed/);
  assert.match(history,/Canceled/);
  const slots=await q('SELECT id,active_slot FROM pm_installment_plans WHERE workspace_id=? AND project_id=? AND lease_id=?',[s.workspaceId,s.projectId,o.lease.id]);
  assert.equal(slots.length,2);
  assert.ok(slots.every(row=>row.active_slot===row.id+1));
});

test('assignment, money and lease editors, mixed scopes, missing dates and duplicate documents fail closed',async()=>{
  const s=await setup(),o=await occupied(s,'Visible'),other=await occupied(s,'Restricted');
  const reader=async keys=>{
    const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
    const role=await createRole(s,{name:'Reader '+user,permissions:['properties.assigned_only','properties.view','leases.view',...keys]});
    await setUserRole(s,{user_id:user,role_id:role.id});
    await setRoleProperties(s,{role_id:role.id,property_ids:String(o.property.id)});
    return session(user,s.workspaceId);
  };
  const editor=await reader(['money.view','leases.edit','money.edit']);
  const index=await editor.get(s.url);
  assert.match(index.body,/Visible/);
  assert.doesNotMatch(index.body,/Restricted/);
  assert.equal((await editor.post(s.url,planForm(s,o))).statusCode,200);
  assert.equal((await editor.get(detail(s,other))).statusCode,404);
  assert.equal((await editor.post(s.url,planForm(s,other))).statusCode,404);
  for(const keys of [['money.view','leases.edit'],['money.view','money.edit'],['money.view','money.edit','leases.edit','pay.products'],[]]){
    const b=await reader(keys);
    assert.equal((await b.post(s.url,planForm(s,o))).statusCode,403);
  }
  assert.equal((await (await setup()).b.get(detail(s,o))).statusCode,404);
  assert.equal((await s.b.post(detail(s,other),planForm(s,o))).statusCode,400);
  const sibling=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other','other.example.org')",[s.workspaceId])).insertId;
  assert.equal((await post(s,o,{project:String(sibling)})).statusCode,400);
  assert.equal((await post(s,o,{project:'90000'})).statusCode,404);
  await q('UPDATE crm_documents SET due_date=NULL WHERE id=?',[o.docId]);
  assert.equal((await post(s,o)).statusCode,409);
  await q('UPDATE pm_charges SET document_id=? WHERE id=?',[other.docId,o.charge.id]);
  assert.equal((await post(s,o)).statusCode,409);
  assert.equal((await post(s,other)).statusCode,409);
});

test('a 360px phone previews and saves a schedule through the actual forms in each shell',async()=>{
  const {launchPhone}=await import('../scripts/lib/cdp-phone.mjs');
  const {config}=await import('../src/config.js');
  const s=await setup();
  const prior=config.appUrl;
  const page=await launchPhone({width:360,height:760,scale:1});
  const submit=async value=>{
    const loaded=page.waitForEvent('Page.loadEventFired');
    await page.evaluate("document.querySelector('.pm-installments button[value="+value+"]').click()");
    await loaded;
  };
  const fits=()=>page.evaluate("document.documentElement.scrollWidth<=innerWidth+1");
  try {
    const origin=await app.listen({host:'127.0.0.1',port:0});
    config.appUrl=origin;
    await page.setCookies(origin,{rh_session:signSession({uid:s.userId,wid:s.workspaceId,sv:0,exp:Date.now()+3600000})});
    for(const view of ['classic','app']){
      await setView(s.workspaceId,s.userId,view);
      const o=await occupied(s,'Residential apartment '+view);
      await page.open(origin+detail(s,o),200);
      assert.equal(await fits(),true,view);
      await submit('preview');
      assert.equal(await page.evaluate("!!document.querySelector('.pm-installments button[value=save]')"),true,view);
      assert.equal(await fits(),true,view);
      await page.evaluate("document.querySelector('.pm-installments [name=confirm]').click()");
      await submit('save');
      assert.equal(await page.evaluate("document.querySelector('[data-matched]')?.textContent"),'$0.00',view);
      assert.equal(await fits(),true,view);
    }
  } finally {
    config.appUrl=prior;
    await page.close();
    app.server.closeIdleConnections?.();
  }
});
