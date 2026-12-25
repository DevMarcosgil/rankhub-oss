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
const {addDays,createLease,activateLease,addParty,addRentStep}=await import('../src/pm/leases.js');
const {generateRent,postCharge,recordChargePayment}=await import('../src/pm/charges.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const {reversePayment}=await import('../src/crm/payments-extra.js');
const {canReviewRent}=await import('../src/pm/rent-review-routes.js');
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
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Rental reviews','')",[workspaceId])).insertId;
  const url='/pm/rent-review?project='+projectId;
  return {workspaceId,userId,projectId,url,b:session(userId,workspaceId)};
}
async function occupied(s,name){
  const property=await createProperty(s,{name,unit_labels:'A',address_line1:'12 Fictional Road',city:'Example',state:'KY'});
  const unit=(await readProperty(s,property.id)).units[0];
  const contact=await createContactTx(s,{name:name+' resident'});
  const start=today.slice(0,7)+'-01';
  const lease=await createLease(s,{unit_id:unit.id,tenant_contact_id:contact.id,start_on:start,rent:'850',deposit:'400',due_day:'1'});
  await activateLease(s,{lease_id:lease.id});
  await generateRent(s,lease.id,{today});
  const charge=await one("SELECT id FROM pm_charges WHERE workspace_id=? AND project_id=? AND lease_id=? AND kind='rent'",[s.workspaceId,s.projectId,lease.id]);
  const doc=await postCharge(s,{charge_id:charge.id,today});
  return {property,lease,charge,docId:doc.document_id};
}

test('both shells link from rent roll and reconcile payments, reversals and the editable invoice due date',async()=>{
  const s=await setup();
  await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other business','other.example.com')",[s.workspaceId]);
  const {lease,docId,charge}=await occupied(s,'=Example');
  const person=await createContactTx(s,{name:'Second <Tenant>'});
  await addParty(s,{lease_id:lease.id,contact_id:person.id,role:'tenant'});
  await addRentStep(s,{lease_id:lease.id,effective_on:addDays(today,1),rent:'980'});
  const key=randomUUID();
  const pay=(amount,request_key)=>recordChargePayment(s,{charge_id:charge.id,amount,method:'check',received_on:today,reference:'never-export-this',request_key});
  await pay('200',key);
  await pay('200',key);
  await pay('25',randomUUID());
  const returned=await one('SELECT id FROM crm_manual_payments WHERE workspace_id=? AND project_id=? AND document_id=? AND request_key=?',[s.workspaceId,s.projectId,docId,key]);
  await reversePayment(s,{payment_id:returned.id,reason:'Correction'});
  await q('UPDATE crm_documents SET due_date=? WHERE id=? AND workspace_id=? AND project_id=?',[addDays(today,-31),docId,s.workspaceId,s.projectId]);
  const url=s.url+'&view=late';
  const response=await s.b.get(url+'&format=json');
  assert.equal(response.statusCode,200,response.body.slice(0,140));
  const {rows,totals}=response.json();
  assert.equal(rows.length,1);
  assert.equal(rows[0].invoices.length,1);
  assert.equal(rows[0].rentCents,85000);
  assert.equal(rows[0].oldest,31);
  assert.equal(totals.balance,82500);
  assert.equal(totals.aging.d31,82500);
  assert.equal(totals.overdue,82500);
  assert.doesNotMatch(response.body,/never-export-this/);
  const reversal=await one("SELECT DATE_FORMAT(received_on,'%Y-%m-%d') AS day FROM crm_manual_payments WHERE workspace_id=? AND project_id=? AND reversal_of=?",[s.workspaceId,s.projectId,returned.id]);
  assert.equal(totals.received,22500);
  assert.equal(totals.net,reversal.day<=today && reversal.day.slice(0,7)===today.slice(0,7)?2500:22500);
  const csv=await s.b.get(url+'&format=csv');
  assert.match(csv.headers['content-type'],/text\/csv/);
  assert.match(csv.body,/'=Example/);
  assert.match(csv.body,/825\.00/);
  assert.doesNotMatch(csv.body,/never-export-this/);
  for (const view of ['classic','app']) {
    await setView(s.workspaceId,s.userId,view);
    const roll=await s.b.get('/pm/rent-roll?project='+s.projectId);
    assert.ok(load(roll.body)('a[href="'+s.url+'"]').length,'Rent roll entry in '+view);
    const page=await s.b.get(url);
    assert.equal(page.statusCode,200,page.body.slice(0,130));
    assert.match(page.headers['cache-control'],/no-store/);
    assert.match(page.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    const $=load(page.body);
    if(view==='app') assert.equal($('form[action="/pm/rent-review"] button[name="project"][aria-current=true]').val(),String(s.projectId));
    assert.equal($('.pm-rent-review h1').text(),'Rent and collections');
    assert.equal($('.pm-rent-review [data-lease]').length,1);
    assert.match($('.pm-rent-review [data-lease]').text(),/Second <Tenant>/);
    assert.ok($('.pm-rent-review a[href*="/pm/lease?project='+s.projectId+'&id='+lease.id+'"]').length);
    assert.match($('.pm-rent-review a[download]').attr('href'),/view=late/);
    assert.doesNotMatch(page.body,/Second <Tenant>|never-export-this/);
  }
});

test('property assignments, granular transaction grants and application access guard every format',async()=>{
  const s=await setup();
  const mine=await occupied(s,'Visible');
  const theirs=await occupied(s,'Restricted');
  const stranger=await setup();
  const grants=['properties.view','leases.view','money.view'];
  const reader=async permissions=>{
    const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
    const role=await createRole(s,{name:'Reader '+user,permissions});
    await setUserRole(s,{user_id:user,role_id:role.id});
    await setRoleProperties(s,{role_id:role.id,property_ids:String(mine.property.id)});
    return session(user,s.workspaceId);
  };
  const allowed=await reader([...grants,'properties.assigned_only']);
  const denied=await reader([...grants,'properties.assigned_only','pay.products']);
  const noMoney=await reader(['properties.view','leases.view','properties.assigned_only']);
  assert.equal(canReviewRent(new Set(grants),{access:{customers:'full',money:'hidden'}}),false);
  assert.equal(canReviewRent(new Set([...grants,'crm.assigned_only']),null),false);
  for(const suffix of ['', '&format=json','&format=csv']){
    const res=await allowed.get(s.url+suffix);
    assert.equal(res.statusCode,200,res.body.slice(0,100));
    assert.match(res.body,/Visible resident/);
    assert.doesNotMatch(res.body,/Restricted resident/);
    assert.equal((await allowed.get(s.url+'&property='+theirs.property.id+suffix)).statusCode,404);
    assert.equal((await stranger.b.get(s.url+suffix)).statusCode,404);
    for(const b of [denied,noMoney])assert.equal((await b.get(s.url+suffix)).statusCode,403);
  }
  assert.equal((await allowed.get(s.url+'&format=json')).json().totals.balance,85000);
  for(const bad of ['&project=1','&view=unknown','&property=0','&format=xlsx','&month=2088-11']) {
    const res=await s.b.get(s.url+bad);
    assert.ok([400,404].includes(res.statusCode),bad+' '+res.statusCode);
  }
  await setWorkspaceApps(s.workspaceId,['pm'],{source:'owner',status:'canceled'});
  assert.equal((await s.b.get(s.url)).statusCode,403);
});

test('cross-project invoice links and duplicate aliases are excluded rather than counted',async()=>{
  const s=await setup();
  const first=await occupied(s,'First');
  const other=await occupied(s,'Other');
  const outside=await setup();
  const foreign=await occupied(outside,'Other workspace');
  const change=doc=>q('UPDATE pm_charges SET document_id=? WHERE workspace_id=? AND project_id=? AND id=?',[doc,s.workspaceId,s.projectId,first.charge.id]);
  const read=async()=>(await s.b.get(s.url+'&format=json')).json();
  await change(foreign.docId);
  const result=await read();
  assert.equal(result.totals.balance,85000);
  assert.equal(result.totals.excluded,1);
  assert.doesNotMatch(JSON.stringify(result),/Other workspace/);
  await change(other.docId);
  const duplicate=await read();
  assert.equal(duplicate.totals.balance,0);
  assert.equal(duplicate.totals.excluded,2);
});

test('a 360px reader can reach invoice details and print only the report in either shell',async()=>{
  const {launchPhone}=await import('../scripts/lib/cdp-phone.mjs');
  const {config}=await import('../src/config.js');
  const s=await setup();
  await occupied(s,'Example home services rental');
  const prior=config.appUrl;
  const page=await launchPhone({width:360,height:760,scale:1});
  try{
    const origin=await app.listen({host:'127.0.0.1',port:0});
    config.appUrl=origin;
    await page.setCookies(origin,{rh_session:signSession({uid:s.userId,wid:s.workspaceId,sv:0,exp:Date.now()+3600000})});
    for(const view of ['classic','app']){
      await setView(s.workspaceId,s.userId,view);
      await page.open(origin+s.url,200);
      assert.equal(await page.evaluate("document.querySelector('.pm-rent-review h1')?.textContent"),'Rent and collections');
      assert.equal(await page.evaluate("document.querySelector('[data-print-rent]')?.hidden"),false);
      await page.evaluate("document.querySelector('.pm-rent-review summary').click()");
      assert.equal(await page.evaluate("document.querySelector('.prr-invoice').offsetWidth>0"),true);
      assert.equal(await page.evaluate("document.documentElement.scrollWidth<=innerWidth+1"),true,view);
      await page.send('Emulation.setEmulatedMedia',{media:'print'});
      const paper=await page.evaluate('document.body.innerText');
      assert.match(paper,/Example home services rental resident/);
      assert.match(paper,/\$850\.00/);
      assert.doesNotMatch(paper,/Save CSV|View leases|Review lease and charges|App navigation/);
      await page.send('Emulation.setEmulatedMedia',{media:'screen'});
    }
  } finally {
    config.appUrl=prior;
    await page.close();
    app.server.closeIdleConnections?.();
  }
});
