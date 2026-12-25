import {randomUUID,createHash} from 'node:crypto';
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
const {addDays}=await import('../src/pm/leases.js');
const {createProperty,readProperty}=await import('../src/pm/properties.js');
const {setView}=await import('../src/ui/library.js');
let app,workspaceId,userId,projectId,scope,owner,staff,first,role,home;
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
  const member=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,'assistant@example.org','Staff','disabled','member')",[workspaceId])).insertId;
  role=(await q("INSERT INTO field_roles(workspace_id,name,permissions) VALUES (?,'Rentals desk',?)",[workspaceId,JSON.stringify(['properties.assigned_only','properties.view'])])).insertId;
  await q('INSERT INTO field_user_roles(workspace_id,user_id,role_id) VALUES (?,?,?)',[workspaceId,member,role]);
  staff=auth(member);
});
after(async()=>{await app?.close();await closePool();});
const pages=['amenities','association','trust','beds','applications','recoveries','sanctions','leasing-desk','repair-desk'];
test('each workflow has a reachable home tile, a private page in both shells and a protected post',async()=>{
  const another=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Second office','')",[workspaceId])).insertId;
  for(const mode of ['classic','app']){
    await setView(workspaceId,userId,mode);
    const $=load((await owner.get(home)).body);
    const limited=load((await staff.get(home)).body);
    for(const slug of pages){
      const url='/pm/'+slug+'?project='+projectId;
      const link='[data-pm-home] a[href="'+url+'"]';
      assert.equal($(link).length,1,slug);
      assert.equal(limited(link).length,0);
      const res=await owner.get(url);
      assert.equal(res.statusCode,200,slug+' '+res.body.slice(0,130));
      assert.match(res.headers['cache-control'],/no-store/);
      assert.equal(load(res.body)(mode==='app'?'body[data-shell=ros]':'#classic-navigation').length,1,slug);
      assert.equal((await staff.get(url)).statusCode,403);
      assert.equal((await staff.post(url,{project:projectId})).statusCode,403);
      assert.equal((await owner.post(url,{project:another})).statusCode,400);
      assert.equal((await owner.post(url,{project:9999999})).statusCode,404);
      assert.equal((await owner.post(url,{action:'unknown'})).statusCode,400);
      assert.equal((await owner.get('/pm/'+slug+'?project=99999999')).statusCode,404);
    }
  }
});
test('watch list comparisons support aliases and require a reviewed, non-duplicated resolution',async()=>{
  const {scanNames}=await import('../src/pm/sanctions.js');
  const sample='123,"Díaz, Jo",individual,TEST\n456,Example,test,TEST';
  const aliases='456,99,aka,"Jó Díaz",extra';
  assert.deepEqual(scanNames('Jo Diaz',sample,aliases).hits.map(h=>h.uid),['123','456']);
  assert.throws(()=>scanNames('Jo Diaz','',aliases));
  assert.throws(()=>scanNames('Jo Diaz',sample,'789,1,aka,Jo Diaz,extra'));
  first=await createProperty(scope,{name:'North Court',unit_labels:'A\nB'});
  const path='/pm/sanctions?project='+projectId;
  const body={project:projectId,action:'check',property:first.id,name:'Jo Diaz',sourceDate:businessDay().date,sdn:sample,alt:aliases};
  assert.equal((await owner.post(path,body)).statusCode,400);
  const res=await owner.post(path,{...body,confirm:'yes'});
  assert.equal(res.statusCode,303,res.body.slice(0,120));
  const detail=await owner.get(res.headers.location);
  assert.match(detail.body,/Díaz, Jo/);
  const id=new URL(res.headers.location,'https://example.org').searchParams.get('review');
  const resolve={project:projectId,action:'resolve',review:id,decision:'escalated',reason:'Sent references to compliance for review'};
  assert.equal((await owner.post(path,resolve)).statusCode,303);
  assert.equal((await owner.post(path,resolve)).statusCode,409);
  assert.match((await owner.get(res.headers.location)).body,/Sent references to compliance/);
});
test('leasing assistant limits answers to current stock, runs isolated model adapter and refuses invented values',async()=>{
  const {extractFilters,selectUnits}=await import('../src/pm/desk-ai.js');
  const stock=[{beds:2,market_rent_cents:120000},{beds:2,market_rent_cents:null},{beds:1,market_rent_cents:90000}];
  const filters=await extractFilters(scope,'Two beds up to 1200',async()=>({text:'{"beds":2,"rent":1200}'}));
  assert.deepEqual(selectUnits(stock,filters),stock.slice(0,1));
  await assert.rejects(()=>extractFilters(scope,'somewhere',async()=>({text:'{"beds":0,"rent":0,"name":"fake address"}'})));
});
test('a valid JSON reply is rejected if the provider changes or drops an explicit rental constraint',async()=>{
  const {extractFilters}=await import('../src/pm/desk-ai.js');
  const reply=(beds,rent)=>async()=>({text:JSON.stringify({beds,rent})});
  for(const args of [[3,1800],[2,2000],[null,1800],[2,null]]){
    await assert.rejects(()=>extractFilters(scope,'Two bedrooms up to $1,800 per month',reply(...args)),{statusCode:422});
  }
  await assert.rejects(()=>extractFilters(scope,'Find a place near work',reply(2,2000)),{statusCode:422});
  await assert.rejects(()=>extractFilters(scope,'2 beds, my deposit is $500',reply(2,500)),{statusCode:422});
  for(const phrase of ['max 2 bedrooms','Up to two bedrooms','2 bedrooms or less','2 bedrooms, rent up to $500 per week']){
    await assert.rejects(()=>extractFilters(scope,phrase,reply(2,phrase.includes('500')?500:null)),{statusCode:422});
  }
  assert.deepEqual(await extractFilters(scope,'I want a 2-bedroom. My budget is $1,800 a month.',reply(2,1800)),{beds:2,rent:1800});
  assert.deepEqual(await extractFilters(scope,'I need two bedrooms with a maximum rent of $1,800',reply(2,1800)),{beds:2,rent:1800});
});

test('leasing inquiries with obvious contact details are stopped before the provider call',async()=>{
  const {extractFilters}=await import('../src/pm/desk-ai.js');
  let calls=0;
  for(const detail of ['example@example.org','(555) 010-3467','+1 555 555 0123','https://example.org/name']){
    await assert.rejects(()=>extractFilters(scope,'Two bedrooms '+detail,async()=>{
      calls++;return {text:'{"beds":2,"rent":null}'};
    }),{statusCode:400});
  }
  assert.equal(calls,0);
});

test('offline rental preferences in both views filter current vacancies and reject unsupported or ambiguous wording',async()=>{
  const path='/pm/leasing-desk?project='+projectId;
  const property=await createProperty(scope,{name:'Options',unit_labels:'South gate\nWest gate\nGarden'});
  const [a,b,c]=(await readProperty(scope,property.id)).units;
  for(const [unit,beds,rent] of [[a,2,180000],[b,2,180001],[c,1,100000]]){
    await q('UPDATE pm_units SET beds=?,market_rent_cents=? WHERE workspace_id=? AND project_id=? AND id=?',[beds,rent,workspaceId,projectId,unit.id]);
  }
  const local=question=>owner.post(path,{project:projectId,action:'local',question});
  for(const mode of ['classic','app']){
    await setView(workspaceId,userId,mode);
    const response=await local('Two bedrooms up to $1,800 per month');
    assert.equal(response.statusCode,200);
    const $=load(response.body);
    assert.equal($('[name=beds]').val(),'2');
    assert.equal($('[name=rent]').val(),'1800');
    assert.match($('[data-local-filters]').text(),/No AI provider/);
    assert.equal($('select[name=unit] option[value="'+a.id+'"]').length,1);
    for(const unit of [b,c])assert.equal($('select[name=unit] option[value="'+unit.id+'"]').length,0);
  }
  for(const input of ['near a school','2 or 3 bedrooms','one bedroom up to $1,200.55','2 beds up to 1,50','max 2 bedrooms','studio up to 900 euros','up to 3 bedrooms','2 beds, up to $2,000 a week']){
    assert.equal((await local(input)).statusCode,422,input);
  }
  for(const [query,beds,rent] of [['at least 2 beds','2',''],['2+ bedrooms, max $1,800','2','1800'],['up to 1700','','1700']]){
    const response=await local(query);
    assert.equal(response.statusCode,200);
    const $=load(response.body);
    assert.equal($('[name=beds]').val(),beds);
    assert.equal($('[name=rent]').val(),rent);
  }
  await q("UPDATE pm_units SET status='occupied' WHERE workspace_id=? AND project_id=? AND id=?",[workspaceId,projectId,a.id]);
  assert.equal(load((await local('2 beds up to 1800')).body)('select[name=unit] option[value="'+a.id+'"]').length,0);
  assert.equal((await owner.post(path,{project:projectId,action:'assist',question:'2 beds'})).statusCode,403);
});

test('a slot books once, creates a real guest card, hides guest details and respects a change of occupancy',async()=>{
  const unit=(await readProperty(scope,first.id)).units[0];
  const path='/pm/leasing-desk?project='+projectId;
  const slot={project:projectId,action:'offer',unit:unit.id,on:addDays(businessDay().date,2),time:'09:00',label:'North · studio',source:'website'};
  const offered=await owner.post(path,slot);
  assert.equal(offered.statusCode,303,offered.body.slice(0,115));
  const $=load((await owner.get(path)).body);
  const share=$('[data-tour-link]').first().attr('href');
  assert.match(share,/^\/share\/vacancy\//);
  const guest=createBrowser(app);
  assert.match((await guest.get(share)).body,/North · studio/);
  const body={name:'Private Guest',email:'guest@example.org',consent:'yes'};
  const all=await Promise.all([guest.post(share,body),guest.post(share,body)]);
  assert.deepEqual(all.map(r=>r.statusCode).sort(),[200,409]);
  const closed=await guest.get(share);
  assert.doesNotMatch(closed.body,/Private Guest|guest@example.org/);
  const found=await one('SELECT COUNT(*) n FROM pm_applications WHERE workspace_id=? AND project_id=? AND unit_id=? AND source_key=?',[workspaceId,projectId,unit.id,'website']);
  assert.equal(Number(found.n),1);
  assert.equal((await owner.post(path,{...slot,time:'10:00'})).statusCode,303);
  const second=load((await owner.get(path)).body)('[data-tour-link]').first().attr('href');
  await q("UPDATE pm_units SET status='occupied' WHERE workspace_id=? AND project_id=? AND id=?",[workspaceId,projectId,unit.id]);
  assert.equal((await guest.post(second,body)).statusCode,409);
  assert.doesNotMatch((await owner.get(path)).body,/data-tour-link/);
});
test('priority escalation cannot be overridden by an AI suggestion or stale form',async()=>{
  const {prepareRepair}=await import('../src/pm/desk-ai.js');
  const request={priority:'routine',description:'There is a gas leak at the stove.'};
  assert.equal(prepareRepair(request,{priority:'routine'}).priority,'emergency');
  const result=await q("INSERT INTO pm_requests(workspace_id,project_id,property_id,description) VALUES (?,?,?,?)",[workspaceId,projectId,first.id,request.description]);
  const path='/pm/repair-desk?project='+projectId;
  const target=path+'&request='+result.insertId;
  assert.match((await owner.get(target)).body,/immediate danger/);
  const {revision}=await one('SELECT revision FROM pm_requests WHERE workspace_id=? AND project_id=? AND id=?',[workspaceId,projectId,result.insertId]);
  const body={project:projectId,action:'triage',request:result.insertId,revision,priority:'routine',summary:'Gas smell near stove'};
  assert.equal((await owner.post(path,body)).statusCode,409);
  const raised=await owner.post(path,{...body,priority:'emergency'});
  assert.equal(raised.statusCode,303,raised.body.slice(0,100));
  assert.equal((await owner.post(path,{...body,priority:'emergency'})).statusCode,409);
  assert.match((await owner.get(target)).body,/Gas smell near stove/);
});
test('hazard warnings reach the front of the open queue before pagination without changing saved priority',async()=>{
  const building=await createProperty(scope,{name:'Valley repairs',unit_labels:'East'});
  await q("INSERT INTO pm_requests(workspace_id,project_id,property_id,description,priority) VALUES (?,?,?,'No heat','emergency')",
    [workspaceId,projectId,building.id]);
  const rows=['GAS LEAK at stove','Sparks inside outlet',...Array(31).fill('Replace fireplace tile')];
  const seed=await q('INSERT INTO pm_requests(workspace_id,project_id,property_id,description) VALUES ?',
    [rows.map(description=>[workspaceId,projectId,building.id,description])]);
  const queue='/pm/repair-desk?project='+projectId+'&find=Valley';
  for(const mode of ['classic','app']){
    await setView(workspaceId,userId,mode);
    const page=await owner.get(queue);
    assert.equal(page.statusCode,200);
    const $=load(page.body);
    const list=$('a.pmo-row');
    assert.equal(list.length,30);
    assert.match(list.eq(0).text(),/No heat/);
    assert.doesNotMatch(list.eq(0).text(),/Possible emergency/);
    assert.match(list.eq(1).text(),/Sparks inside outlet/);
    assert.match(list.eq(2).text(),/GAS LEAK/);
    assert.equal(list.find('.pmo-urgent').length,3);
    assert.match(list.eq(2).text(),/Possible emergency/);
    assert.match(list.eq(2).text(),/Saved priority.*routine/);
    const next=load((await owner.get(queue+'&page=2')).body);
    assert.equal(next('a.pmo-row').length,4);
    assert.doesNotMatch(next('a.pmo-row').text(),/GAS LEAK|Possible emergency/);
    const all=load((await owner.get(queue+'&history=all')).body);
    assert.match(all('a.pmo-row').first().text(),/fireplace/);
    const filtered=load((await owner.get('/pm/repair-desk?project='+projectId+'&find=GAS%20LEAK%20at%20stove')).body);
    assert.match(filtered('a.pmo-row').first().text(),/Possible emergency/);
  }
  const r=await one('SELECT priority,revision FROM pm_requests WHERE workspace_id=? AND project_id=? AND id=?',
    [workspaceId,projectId,seed.insertId]);
  assert.deepEqual([r.priority,r.revision],['routine',1]);
});
test('approved vacancy feeds remove changed listings and block expired, superseded and revoked links',async()=>{
  const u=(await readProperty(scope,first.id)).units[1];
  const ids=[workspaceId,projectId,u.id];
  await q("UPDATE pm_units SET market_rent_cents=129900,beds=2 WHERE workspace_id=? AND project_id=? AND id=?",ids);
  const url='/pm/listings?project='+projectId;
  const request={project:projectId,action:'publish',unit:u.id,price:'129900',revision:String(u.revision),channel:'Local site',
    headline:'Clean two bedroom',description:'Contact the office to arrange a visit.',duration:'14',confirm:'yes'};
  assert.equal((await owner.post(url,{...request,confirm:''})).statusCode,400);
  assert.equal((await staff.post(url,request)).statusCode,403);
  const link=async()=>{
    const r=await owner.post(url,request);
    assert.equal(r.statusCode,303,r.body.slice(0,95));
    const $=load((await owner.get(url)).body);
    const href=$('[data-listing]').first().attr('href');
    assert.match(href,/^\/share\/rental-feed\//);
    return {href,id:$('[name=listing]').first().val()};
  };
  const guest=createBrowser(app);
  const firstLink=await link();
  // A JSON-only feed does not implicitly authorize a public intake form.
  assert.equal((await guest.get(firstLink.href+'?view=listing')).statusCode,404);
  const json=(await guest.get(firstLink.href)).json();
  assert.equal(json.rent_cents,129900);
  assert.equal(json.headline,request.headline);
  assert.equal(json.unit_id,undefined);
  assert.doesNotMatch(JSON.stringify(json),/Díaz|North Court|Private Guest/);
  request.page='yes';
  const live=await link();
  const flyer=live.href+'?view=listing';
  const published=await guest.get(flyer);
  assert.equal(published.statusCode,200);
  assert.match(published.body,/Clean two bedroom/);
  assert.doesNotMatch(published.body,/North Court|Local site|Private Guest/);
  assert.equal(load((await owner.get(url)).body)('[data-rental-page]').attr('href'),flyer);
  const contact={name:'Rental prospect',email:'interested@example.org'};
  assert.equal((await guest.post(flyer,contact)).statusCode,400);
  const submit=()=>guest.post(flyer,{...contact,consent:'yes'});
  for(const response of await Promise.all([submit(),submit()])){
    assert.equal(response.statusCode,200);
    assert.match(response.body,/Inquiry received/);
    assert.doesNotMatch(response.body,/Rental prospect|interested@example.org/);
  }
  const cards=await q("SELECT id,stage FROM pm_applications WHERE workspace_id=? AND project_id=? AND unit_id=? AND source_key='listing'",ids);
  assert.equal(cards.length,1);
  assert.equal(cards[0].stage,'inquiry');
  const events=await q("SELECT actor_id FROM crm_activity WHERE workspace_id=? AND project_id=? AND entity_id=? AND action='pm.application.updated'",[workspaceId,projectId,cards[0].id]);
  assert.deepEqual(events.map(e=>e.actor_id),[null]);
  assert.equal((await guest.post(firstLink.href+'?view=listing',{...contact,consent:'yes'})).statusCode,404);
  assert.equal((await guest.get(firstLink.href)).statusCode,404);
  await q('UPDATE pm_units SET market_rent_cents=139900 WHERE workspace_id=? AND project_id=? AND id=?',ids);
  assert.equal((await guest.get(live.href)).statusCode,404);
  assert.equal((await submit()).statusCode,404);
  assert.equal((await owner.post(url,request)).statusCode,409);
  await q('UPDATE pm_units SET market_rent_cents=129900 WHERE workspace_id=? AND project_id=? AND id=?',ids);
  assert.equal((await owner.post(url,{project:projectId,action:'withdraw',listing:live.id})).statusCode,303);
  assert.equal((await guest.get(live.href)).statusCode,404);
  assert.equal((await submit()).statusCode,404);
  const expired=await link();
  await q('UPDATE pm_listing_feeds SET expires_at=UTC_TIMESTAMP() WHERE workspace_id=? AND project_id=? AND id=?',[workspaceId,projectId,expired.id]);
  assert.equal((await guest.get(expired.href)).statusCode,404);
});
test('authorized owner subscription sends only approved identifiers and revocation stops pending retries',async()=>{
  const {tx,activity}=await import('../src/crm/store.js');
  const {deliver}=await import('../src/crm/webhooks.js');
  await setWorkspaceApps(workspaceId,['crm','pm']);
  const path='/pm/integrations?project='+projectId;
  const endpoint=(await q("INSERT INTO crm_webhook_endpoints(workspace_id,project_id,name,url,secret,created_by) VALUES (?,?,'Test','https://example.org/isolated',?,?)",
    [workspaceId,projectId,randomUUID(),userId])).insertId;
  const action={action:'publish-subscription',project:projectId,endpoint:endpoint+'-'+createHash('sha256').update('https://example.org/isolated').digest('hex'),event:'pm.request.created',confirm:'yes'};
  assert.equal((await owner.post(path,{...action,confirm:''})).statusCode,400);
  assert.equal((await owner.post(path,{...action,endpoint:endpoint+'-'+'a'.repeat(64)})).statusCode,409);
  assert.equal((await owner.post(path,action)).statusCode,303);
  await tx(db=>activity(db,scope,'pm.request.created',57,'private resident, address and key code'));
  const row=await one("SELECT payload FROM jobs WHERE workspace_id=? AND type='crm_webhook_deliver' AND JSON_EXTRACT(payload,'$.pmSubscription') IS NOT NULL ORDER BY id DESC LIMIT 1",[workspaceId]);
  assert.ok(row);
  const payload=typeof row.payload==='string'?JSON.parse(row.payload):row.payload;
  const sent=[];
  const post=async x=>{sent.push(JSON.parse(x.body));return {ok:false,statusCode:503,ms:3};};
  const first=await deliver({workspace_id:workspaceId,payload},{post});
  assert.equal(first.done,false);
  assert.deepEqual(Object.keys(sent[0]).sort(),['entity_id','event','event_id','project_id']);
  assert.equal(sent[0].entity_id,57);
  assert.equal((await owner.post(path,{project:projectId,action:'revoke',subscription:payload.pmSubscription})).statusCode,303);
  const blocked=await deliver({workspace_id:workspaceId,payload:first.payload},{post});
  assert.equal(blocked.result.skipped,true);
  assert.equal(sent.length,1);
  assert.equal((await staff.get(path)).statusCode,403);
});

test('leasing agents without financial access cannot inspect or infer prices by filtering',async()=>{
  await q('UPDATE field_roles SET permissions=? WHERE id=? AND workspace_id=?',
    [JSON.stringify(['properties.view','leases.view','leases.edit']),role,workspaceId]);
  const url='/pm/leasing-desk?project='+projectId;
  const page=await staff.get(url);
  assert.equal(page.statusCode,200,page.body.slice(0,125));
  const $=load(page.body);
  assert.equal($('input[name=rent]').length,0);
  assert.doesNotMatch($('.pmo').text(),/1,299|129900/);
  assert.equal((await staff.get(url+'&rent=1300')).statusCode,403);
  assert.equal($('button[value=local]').length,0);
  assert.equal((await staff.post(url,{project:projectId,action:'local',question:'Up to 1300'})).statusCode,403);
});
test('the browser CSV path accepts only the two watch list files on the authorized form',async()=>{
  const path='/pm/sanctions?project='+projectId;
  const upload=(url,key)=>{
    const fields={project:projectId,property:first.id,action:'check',name:'Example Company',sourceDate:businessDay().date,confirm:'yes'};
    const token='pmFileBoundary';
    const body=Object.entries(fields).map(([field,value])=>'--'+token+'\r\nContent-Disposition: form-data; name="'+field+'"\r\n\r\n'+value+'\r\n').join('')+
      '--'+token+'\r\nContent-Disposition: form-data; name="'+key+'"; filename="sdn.csv"\r\nContent-Type: text/csv\r\n\r\n1,Example Company,company,TEST\r\n'+
      '--'+token+'\r\nContent-Disposition: form-data; name="alt"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--'+token+'--\r\n';
    return owner.post(url,Buffer.from(body),{'content-type':'multipart/form-data; boundary='+token});
  };
  assert.equal((await upload(path,'other')).statusCode,415);
  assert.equal((await upload('/pm/home?project='+projectId,'sdn')).statusCode,415);
  const res=await upload(path,'sdn');
  assert.equal(res.statusCode,303,res.body.slice(0,130));
  assert.match((await owner.get(res.headers.location)).body,/Example Company/);
});

test('all 50 original gaps and partials have evidence, a dashboard link and a working screen in both views',async()=>{
  const {readFileSync,existsSync}=await import('node:fs');
  const read=path=>readFileSync(new URL('../docs/parity/'+path+'/README.md',import.meta.url),'utf8').split('\n');
  const split=line=>line.split('|').map(s=>s.trim());
  const baseline=read('property-2026-12-13').filter(s=>/^\| \[\d+\]/.test(s))
    .map(split).filter(row=>['Partial','Gap'].includes(row[4])).map(row=>[row[1].match(/\[(\d+)\]/)[1],row[3],row[4]]);
  assert.equal(baseline.length,50);
  assert.equal(load((await staff.get(home)).body)('[data-plan-reviews]').length,0);
  assert.equal(baseline.filter(row=>row[2]==='Gap').length,9);
  const records=read('property-workflows-2026-12-13').filter(s=>/^\| \d+ \|/.test(s)).map(split);
  assert.deepEqual(records.map(row=>row.slice(1,4)),baseline);
  const slugs=new Set();
  for(const row of records){
    const [,id,,,state,check,limits,evidence]=row;
    assert.ok(['Built','Partial','Review'].includes(state)&&check&&limits,'incomplete entry '+id);
    const slug=evidence.match(/^\[([\w-]+)\]/)?.[1];
    assert.ok(slug&&evidence.includes('views/pm/'+slug+'.ejs')&&evidence.includes('[tests]('),id);
    for(const [,path] of evidence.matchAll(/\]\(\.\.\/\.\.\/\.\.\/([^)]+)\)/g)){
      assert.ok(existsSync(new URL('../'+path,import.meta.url)),path);
    }
    slugs.add(slug);
    for(const [,screen] of evidence.matchAll(/views\/pm\/([\w-]+)\.ejs/g)) slugs.add(screen);
  }
  await setWorkspaceApps(workspaceId,['pm','crm','field','books']);
  for(const mode of ['classic','app']){
    await setView(workspaceId,userId,mode);
    const $=load((await owner.get(home)).body);
    for(const slug of slugs){
      const url='/pm/'+slug+'?project='+projectId;
      assert.equal($('[data-pm-home] a[href="'+url+'"]').length,1,slug);
      const page=await owner.get(url);
      assert.equal(page.statusCode,200,slug+' '+page.body.slice(0,95));
      assert.equal(load(page.body)(mode==='app'?'body[data-shell=ros]':'#classic-navigation').length,1,slug);
    }
  }
});
test('text repair review rejects an incomplete reply and never lowers an emergency',async()=>{
  const {prepareRepair,suggestRepair}=await import('../src/pm/desk-ai.js');
  const report='There is a gas leak at the stove.';
  const suggestion=await suggestRepair(scope,report,null,async()=>({text:'{"priority":"routine","summary":"Check appliance."}'}));
  assert.equal(prepareRepair({description:report,priority:'routine'},suggestion).priority,'emergency');
  await assert.rejects(()=>suggestRepair(scope,report,null,async()=>({text:'{"priority":"unknown"}'})),/incomplete/);
});

test('PM tool pages keep their business link, named keyboard scroll targets and staff assignment labels in both views',async()=>{
  await setWorkspaceApps(workspaceId,['pm','crm','field','books']);
  await createProperty(scope,{name:'Access test property',unit_labels:'Suite'});
  await q('INSERT INTO field_roles(workspace_id,name,permissions) VALUES (?,?,?)',
    [workspaceId,'Limited desk',JSON.stringify(['properties.assigned_only','properties.view'])]);
  for(const mode of ['classic','app']){
    await setView(workspaceId,userId,mode);
    for(const slug of ['properties','listing-prep','showings','keys','tours']){
      const res=await owner.get('/pm/'+slug+'?project='+projectId);
      assert.equal(res.statusCode,200,slug);
      const $=load(res.body);
      assert.equal($('a.back-home[href="'+home+'"]').length,1,slug);
      assert.equal($('link[href*="pm-tool-access.css"]').length,1,slug);
      const tables=$('table.data');
      assert.ok(tables.length,slug);
      tables.each((i,table)=>{
        assert.equal($(table).attr('tabindex'),'0',slug);
        assert.ok($(table).attr('aria-label')?.trim(),slug);
      });
      if(slug==='properties'){
        const choices=$('input[name="property_ids"]');
        assert.ok(choices.length,mode);
        choices.each((_,c)=>assert.ok($(c).closest('label').text().trim()));
      }
    }
  }
});

test('all 51 property workflow migrations replay twice without changing their columns or keys',async()=>{
  const {readFileSync,readdirSync}=await import('node:fs');
  const {isResumable}=await import('../src/db.js');
  const migrations=new URL('../migrations/',import.meta.url);
  // Identify this workflow's migrations by purpose: integration can renumber unapplied
  // files to avoid collisions with main without changing the SQL being replayed.
  const workflowNames=new Set([
    'applications','beds','trust','recoveries','association','amenities','reviews','desks',
    'distributions','resident_inbox','fee_plans','organizer','equipment','forecast',
    'repair_media','owner_packets','renewal_desk','vendors','collections','moves',
    'signatures','year_end','field_notes','leasing_calls','listing_feeds','subscriptions',
    'vendor_batches','move_requests','lease_folders','listing_pages','task_requests',
    'move_handoffs','vendor_settlements','distribution_checks','field_note_photos',
    'listing_channels','bank_feeds','property_ledger','signature_codes','local_forms',
    'simplefin','listing_checks','delivery_retries','listing_referrals','shortcuts',
    'vacancy_sites','listing_deliveries','callback_reviews','rental_costs','review_steps','review_sources',
  ]);
  const files=readdirSync(migrations).filter(file=>{
    const match=file.match(/^\d+_pm_(.+)\.sql$/);
    return match&&workflowNames.has(match[1]);
  }).sort();
  assert.equal(files.length,51);
  assert.deepEqual(new Set(files.map(file=>file.replace(/^\d+_pm_|\.sql$/g,''))),workflowNames);
  const executed=await q('SELECT name FROM schema_migrations WHERE name IN (?)',[files]);
  assert.deepEqual(executed.map(r=>r.name).sort(),files);
  const commands=[];
  const tables=new Set();
  for(const file of files){
    const sql=readFileSync(new URL(file,migrations),'utf8');
    assert.ok(isResumable(sql,file),file);
    for(const command of sql.split(/;\s*(?:\r?\n|$)/).map(s=>s.replace(/^\s*--.*$/gm,'').trim()).filter(Boolean)){
      const target=command.match(/^(?:CREATE TABLE IF NOT EXISTS |ALTER TABLE )(pm_[a-z0-9_]+)\b/);
      assert.ok(target,file);
      if(command.startsWith('ALTER')&&command.includes(' ADD INDEX ')){
        assert.equal(command,'ALTER TABLE pm_listing_items ADD INDEX IF NOT EXISTS pm_item_inquiry_hash (inquiry_hash)',file);
      }else if(command.startsWith('ALTER'))assert.match(command,/^ALTER TABLE pm_\w+ ADD COLUMN IF NOT EXISTS /,file);
      tables.add(target[1]);
      commands.push(command);
    }
  }
  async function metadata(){
    const rows=[];
    for(const table of tables){
      const [record]=await q('SHOW CREATE TABLE '+table);
      rows.push(record['Create Table']);
    }
    return rows;
  }
  const before=await metadata();
  for(let i=0;i<2;i++){
    for(const command of commands) await q(command);
    assert.deepEqual(await metadata(),before);
  }
});
