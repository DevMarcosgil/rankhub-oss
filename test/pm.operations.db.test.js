import {randomUUID} from 'node:crypto';
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {buildApp}=await import('../src/app.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {businessDay}=await import('../src/field/store.js');
const {createLease,activateLease,addDays}=await import('../src/pm/leases.js');
const {generateRent,postCharge,recordChargePayment}=await import('../src/pm/charges.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,readProperty}=await import('../src/pm/properties.js');
const {setView}=await import('../src/ui/library.js');
let app,workspaceId,userId,projectId,scope,owner,staff,second,first,role,home,statement;
const auth=uid=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
before(async()=>{
  await resetTables();app=await buildApp({logger:false});
  ({workspaceId,userId}=await createWorkspaceWithOwner({email:'operator@example.org',password:'temporary!12345',workspaceName:'Operations',plan:'internal'}));
  await setWorkspaceApps(workspaceId,['pm']);
  projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Rentals','')",[workspaceId])).insertId;
  scope={workspaceId,projectId,userId};
  owner=auth(userId);
  await setView(workspaceId,userId,'classic');
  home='/pm/home?project='+projectId;
  statement='/pm/owner-review?project='+projectId;
  const member=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,'assistant@example.org','Staff','disabled','member')",[workspaceId])).insertId;
  role=(await q("INSERT INTO field_roles(workspace_id,name,permissions) VALUES (?,'Rentals desk',?)",[workspaceId,JSON.stringify(['properties.assigned_only','properties.view'])])).insertId;
  await q('INSERT INTO field_user_roles(workspace_id,user_id,role_id) VALUES (?,?,?)',[workspaceId,member,role]);
  staff=auth(member);
});
after(async()=>{await app?.close();await closePool();});
test('project selection and empty setup show the first action without inventing a portfolio',async()=>{
  const r=await owner.get(home);
  assert.equal(r.statusCode,200,r.body.slice(0,150));
  assert.match(r.headers['cache-control'],/no-store/);
  assert.match(r.body,/Add your first property/);
  assert.equal((await owner.get('/pm/home?project=9999999')).statusCode,404);
  first=await createProperty(scope,{name:'Oak <Street>',unit_labels:'A\nB'});
  second=await createProperty(scope,{name:'Other building'});
  await q('INSERT INTO pm_role_properties(workspace_id,project_id,role_id,property_id) VALUES (?,?,?,?)',[workspaceId,projectId,role,first.id]);
});
test('one dashboard for both shells with task links, stable project and accurate visible units',async()=>{
  for(const mode of ['classic','app']){
    await setView(workspaceId,userId,mode);
    const page=await owner.get(home);
    assert.equal(page.statusCode,200,page.body.slice(0,140));
    const $=load(page.body);
    assert.equal($(mode==='app'?'body[data-shell=ros]':'#classic-navigation').length,1);
    assert.equal($('[data-pm-stat=units]').text().trim(),'3');
    assert.equal($('[data-pm-stat=vacant]').text().trim(),'3');
    assert.ok($('[data-pm-home] a[href*="/pm/rent-review"]').length);
    assert.ok($('[data-pm-home] a[href*="/pm/leases"]').length);
    assert.ok($('[data-pm-home] a[href*="/pm/maintenance"]').length);
    assert.doesNotMatch(page.body,/<Street>/);
    const landing=await owner.get((mode==='app'?'/library':'/overview')+'?project='+projectId);
    assert.ok(load(landing.body)('a[href="'+home+'"]').length,mode+' needs a direct link');
    const report=await owner.get(statement+'&property='+first.id+'&month=2026-02');
    assert.equal(report.statusCode,200,report.body.slice(0,120));
    assert.match(report.body,/Owner statement/);
  }
});
test('limited staff see only assigned units and no lease or financial actions',async()=>{
  const r=await staff.get(home);
  assert.equal(r.statusCode,200,r.body.slice(0,138));
  assert.equal(load(r.body)('[data-pm-stat=units]').text().trim(),'2');
  assert.doesNotMatch(r.body,/Other building/);
  assert.equal(load(r.body)('[data-pm-home] a[href*="rent-review"],[data-pm-home] a[href*="/pm/leases"]').length,0);
  assert.equal((await staff.get(statement)).statusCode,403);
  assert.equal((await staff.post(statement,{project:projectId,property:first.id,action:'save'})).statusCode,403);
});
test('attention rows respect assignments, scheduled dates, unplaced repairs and residents',async()=>{
  const today=businessDay().date;
  const unit=(await readProperty(scope,first.id)).units[0];
  const contact=await createContactTx(scope,{name:'Private resident'});
  const lease=await createLease(scope,{unit_id:unit.id,tenant_contact_id:contact.id,
    start_on:today.slice(0,7)+'-01',end_on:addDays(today,60),rent:'850',due_day:'1'});
  await activateLease(scope,{lease_id:lease.id});
  await q(`INSERT INTO pm_requests (workspace_id,project_id,property_id,priority,description) VALUES
    (?,?,?,'emergency','Private request'),(?,?,?,'emergency','Restricted'),(?,?,NULL,'routine','No placement')`,
    [workspaceId,projectId,first.id,workspaceId,projectId,second.id,workspaceId,projectId]);
  const dashboard=load((await owner.get(home)).body);
  const limited=load((await staff.get(home)).body);
  const count=($,query)=>$('[data-pm-home] [href*="'+query+'"] .pmo-count').text().trim();
  assert.equal(count(dashboard,'queue=renewals'),'1');
  assert.equal(count(dashboard,'queue=move_in'),'1');
  assert.equal(count(dashboard,'priority=emergency'),'2');
  assert.equal(count(limited,'priority=emergency'),'1');
  assert.equal(limited('[data-pm-stat=repairs]').text().trim(),'1');
  assert.equal(dashboard('[data-pm-stat=repairs]').text().trim(),'3');
  assert.doesNotMatch(limited('[data-pm-home]').text(),/Private resident|Private request|Restricted|Requests without/);

  await generateRent(scope,lease.id,{today});
  const charge=await one("SELECT id FROM pm_charges WHERE workspace_id=? AND project_id=? AND lease_id=? AND kind='rent'",[workspaceId,projectId,lease.id]);
  await postCharge(scope,{charge_id:charge.id,today});
  const pay=amount=>recordChargePayment(scope,{charge_id:charge.id,amount,method:'check',received_on:today,request_key:randomUUID()});
  await pay('250.55');
  const form={project:projectId,property:first.id,month:today.slice(0,7),opening:'0',rentSource:'recorded',rent:'999',
    other:'0',expenses:'0',fee:'0',reserve:'0',draw:'0',actual:'250.55',action:'preview'};
  const result=load((await owner.post(statement,form)).body);
  assert.match(result('[data-pm-result]').text(),/Balances match/);
  const stamp=result('input[name=stamp]').val();
  assert.ok(stamp);
  await pay('100');
  const stale=await owner.post(statement,{...form,action:'save',stamp});
  assert.equal(stale.statusCode,409);
  assert.match(stale.body,/Preview again/);
});

test('a PM-only business can start with no CRM subscription, create contacts in context and roll back failed changes',async()=>{
  const path='/pm/property?project='+projectId+'&id='+second.id;
  const newOwner={project:projectId,id:second.id,action:'add-owner',new_contact_name:'First owner',
    new_contact_email:'owner@example.org',pct:'100'};
  const people=()=>one("SELECT COUNT(*) n FROM crm_contacts WHERE workspace_id=? AND project_id=? AND source='property_management'",[workspaceId,projectId]);
  for(const mode of ['classic','app']) {
    await setView(workspaceId,userId,mode);
    const profile=await owner.get(path);
    const leases=await owner.get('/pm/leases?project='+projectId);
    assert.equal(load(profile.body)('form[data-form=add-owner] [name=new_contact_name]').length,1);
    assert.equal(load(leases.body)('form[data-form=create] [name=new_contact_email]').length,1);
  }
  assert.equal((await staff.post(path+'&format=json',newOwner)).statusCode,403);
  const added=await owner.post(path+'&format=json',newOwner);
  assert.equal(added.statusCode,200,added.body.slice(0,120));
  assert.equal((await people()).n,1);
  assert.equal((await readProperty(scope,second.id)).owners[0].name,'First owner');
  const rejected=await owner.post(path+'&format=json',{...newOwner,new_contact_name:'Too many shares',new_contact_email:'other@example.org'});
  assert.equal(rejected.statusCode,400);
  assert.equal((await people()).n,1);
  const unit=(await readProperty(scope,second.id)).units[0];
  const draft={project:projectId,unit_id:unit.id,action:'create',rent:'700',start_on:businessDay().date,new_contact_name:'First renter',new_contact_email:'resident@example.org'};
  const createLeaseUrl='/pm/leases?format=json&project='+projectId;
  assert.equal((await owner.post(createLeaseUrl,{...draft,new_contact_email:newOwner.new_contact_email})).statusCode,409);
  assert.equal((await owner.post(createLeaseUrl,{...draft,tenant_contact_id:'1'})).statusCode,400);
  const saved=await owner.post(createLeaseUrl,draft);
  assert.equal(saved.statusCode,200,saved.body.slice(0,140));
  assert.equal((await people()).n,2);
  const linked=await one(`SELECT c.name FROM pm_lease_parties a JOIN crm_contacts c ON c.id=a.contact_id
    WHERE a.workspace_id=? AND a.project_id=? AND c.email=?`,[workspaceId,projectId,draft.new_contact_email]);
  assert.equal(linked.name,draft.new_contact_name);
});

test('on a phone the owner form stays tappable near the bottom of the Classic screen',async()=>{
  const {launchPhone}=await import('../scripts/lib/cdp-phone.mjs');
  const {config}=await import('../src/config.js');
  const prior=config.appUrl;
  const page=await launchPhone({width:390,height:844,scale:1});
  try {
    const origin=await app.listen({host:'127.0.0.1',port:0});
    config.appUrl=origin;
    await setView(workspaceId,userId,'classic');
    await page.setCookies(origin,{rh_session:signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
    await page.open(origin+'/pm/property?project='+projectId+'&id='+first.id,200);
    const spot=await page.evaluate(`(()=>{
      const form=document.querySelector('form[data-form="add-owner"]');
      form.querySelector('details').open=true;
      form.elements.new_contact_name.value='Test partner';
      form.elements.pct.focus();
      form.elements.pct.value='100';
      const submit=form.querySelector('button[type=submit]');
      const rect=submit.getBoundingClientRect();
      window.scrollBy(0,rect.y+rect.height/2-(innerHeight-87));
      const box=submit.getBoundingClientRect();
      const x=box.x+box.width/2,y=box.y+box.height/2;
      return {x,y,ready:document.elementFromPoint(x,y)===submit,
        feedback:getComputedStyle(document.querySelector('.w16-fb-open')).position};
    })()`);
    assert.notEqual(spot.feedback,'fixed');
    assert.ok(spot.ready);
    const loaded=page.waitForEvent('Page.loadEventFired',5000);
    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:spot.x,y:spot.y}]});
    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await loaded;
    assert.equal((await readProperty(scope,first.id)).owners[0]?.name,'Test partner');
  } finally {
    config.appUrl=prior;
    await page.close();
    app.server.closeIdleConnections?.();
  }
});

test('statement preview, exact money, bank variance, immutable save, history and safe export',async()=>{
  const form={project:projectId,property:first.id,month:'2026-02',opening:'100.25',rentSource:'manual',rent:'850.17',
    other:'0',expenses:'90.11',fee:'5',reserve:'100',draw:'600',actual:'217.80',action:'preview'};
  const post=(changes={})=>owner.post(statement,{...form,...changes});
  const before=await post();
  assert.equal(before.statusCode,200,before.body.slice(0,160));
  const $=load(before.body);
  assert.match($('[data-pm-result]').text(),/217\.80/);
  assert.match($('[data-pm-result]').text(),/Balances match/);
  const stamp=$('[name=stamp]').val();assert.ok(stamp);
  assert.equal((await post({action:'save',stamp,expenses:'100'})).statusCode,409);
  for(const bad of [{opening:'1e4'},{rent:'-1'},{other:'3.112'},{month:'2025-13'},{property:9999999},{fee:'101'}])
    assert.ok((await post(bad)).statusCode>=400);
  const saved=await post({action:'save',stamp});
  assert.equal(saved.statusCode,303,saved.body.slice(0,120));
  assert.equal((await post({action:'save',stamp})).statusCode,409);
  assert.equal((await owner.get(saved.headers.location)).statusCode,200);
  const csv=await owner.get(saved.headers.location+'&format=csv');
  assert.match(csv.headers['content-type'],/text\/csv/);
  assert.match(csv.body,/217\.80/);
  const row=await one('SELECT trust_reconciled,opening_balance_cents,owner_draw_cents FROM pm_owner_statements WHERE workspace_id=? AND project_id=?',[workspaceId,projectId]);
  assert.equal(row.trust_reconciled,1);assert.equal(row.opening_balance_cents,10025);assert.equal(row.owner_draw_cents,60000);
  const unverified=load((await post({actual:''})).body);
  assert.match(unverified('[data-pm-result]').text(),/Balance not supplied/);
  await setWorkspaceApps(workspaceId,['pm'],{status:'canceled'});
  assert.equal((await owner.get(home)).statusCode,403);
  assert.equal((await owner.get(saved.headers.location)).statusCode,403);
});

test('personal shortcuts follow the business, owner and current permissions between Classic and ROS',async()=>{
  await setWorkspaceApps(workspaceId,['pm']);
  const secondId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Personal test','')",[workspaceId])).insertId;
  const page=async(session=owner,path=home)=>load((await session.get(path)).body);
  const links=$=>$('[data-pm-shortcuts] a').map((_,a)=>$(a).attr('href')).get();
  await setView(workspaceId,userId,'classic');
  const $=await page();
  assert.equal($('[data-pm-shortcuts] select').length,4);
  assert.deepEqual(links($),[]);
  const body={project:projectId,action:'shortcuts',revision:'0',slot1:'rent-review',slot2:'leases',slot3:'scheduled-renewals',slot4:''};
  assert.equal((await staff.post(home,body)).statusCode,400);
  assert.equal((await owner.post(home,{...body,slot2:'rent-review'})).statusCode,400);
  assert.equal((await owner.post(home,{...body,slot1:'https://example.org/'})).statusCode,400);
  assert.equal((await owner.post(home,{...body,slot2:['leases','equipment']})).statusCode,400);
  assert.equal((await owner.post(home,{...body,project:secondId})).statusCode,400);
  const race=await Promise.all([owner.post(home,body),owner.post(home,body)]);
  assert.deepEqual(race.map(r=>r.statusCode).sort(),[303,409]);
  await setView(workspaceId,userId,'app');
  const view=await page();
  assert.equal(view('body[data-shell=ros]').length,1);
  assert.deepEqual(links(view),['/pm/rent-review?project='+projectId,'/pm/leases?project='+projectId,'/pm/leases?project='+projectId+'&queue=scheduled']);
  assert.deepEqual(links(await page(staff)),[]);
  assert.deepEqual(links(await page(owner,'/pm/home?project='+secondId)),[]);
  const limited=await page(staff);
  assert.equal(limited('[data-pm-shortcuts] option[value=rent-review]').length,0);
  assert.equal((await staff.post(home,{...body,slot1:'units',slot2:'',slot3:''})).statusCode,303);
  assert.deepEqual(links(await page(staff)),['/pm/units?project='+projectId]);
  assert.equal((await owner.post(home,{...body,revision:'1',slot1:'',slot2:'',slot3:''})).statusCode,303);
  assert.deepEqual(links(await page()),[]);
  assert.deepEqual(links(await page(staff)),['/pm/units?project='+projectId]);
});
