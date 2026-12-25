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
const {addDays}=await import('../src/pm/leases.js');
const {createProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {setView}=await import('../src/ui/library.js');
const today=businessDay().date,tomorrow=addDays(today,1);
const day=addDays(today,-3);
const scan={action:'check',name:'Synthetic Cedar',sourceDate:day,confirm:'yes',
  sdn:'234,Cedar Synthetic,individual,TEST\n567,Other Example,individual,TEST',alt:'567,89,aka,Synthetic Cedar,extra'};
const reason='Referral reviewed with compliance staff';
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'temporary!12345',workspaceName:'Review office',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm']);
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Office','')",[workspaceId])).insertId;
  const scope={workspaceId,projectId,userId};
  const auth=uid=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
  const owner=auth(userId),base='/pm/sanctions?project='+projectId;
  const property=(await createProperty(scope,{name:'North Offices',unit_labels:'Retail'})).id;
  const post=(body,b=owner)=>b.post(base,{project:String(projectId),...body});
  const create=async(extra={})=>{
    const res=await post({...scan,property,...extra});
    assert.equal(res.statusCode,303,res.body.slice(0,120));
    return new URL(res.headers.location,'https://example.org').searchParams.get('review');
  };
  const detail=(id,b=owner)=>b.get(base+'&review='+id);
  const resolve=async(review,decision='escalated')=>post({action:'resolve',review,decision,reason});
  const ids=[workspaceId,projectId,property];
  return {scope,auth,owner,base,property,post,create,detail,resolve,ids};
}
const status=async(p,code)=>{const r=await p;assert.equal(r.statusCode,code,r.body.slice(0,125));return r;};
const step=(review,action,revision,extra={})=>({review,action,revision:String(revision),confirm:'yes',...extra});
const close=(review,rev)=>step(review,'complete',rev,{reference:'CASE-420',result:'reviewed'});
const steps=(s,id)=>q('SELECT * FROM pm_review_steps WHERE workspace_id=? AND project_id=? AND property_id=? AND review_id=? ORDER BY revision',[...s.ids,id]);
const original=(s,id)=>one('SELECT * FROM pm_name_reviews WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?',[...s.ids,id]);

test('pending, referred, scheduled, closed and reopened cases keep the original decision, identity and sealed history',async()=>{
  const s=await setup(),id=await s.create();
  await status(s.post(close(id,0)),409);
  const saved=await status(s.resolve(id),303);
  assert.equal(saved.headers.location,s.base+'&review='+id);
  const snapshot=await original(s,id);
  assert.doesNotMatch(JSON.stringify(snapshot),/Synthetic Cedar|Cedar Synthetic|Referral reviewed/);
  const href=s.base+'&review='+id;
  for(const view of ['classic','app']){
    await setView(s.scope.workspaceId,s.scope.userId,view);
    const page=await status(s.owner.get(s.base+'&group=due'),200);
    assert.match(page.headers['cache-control'],/no-store/);
    const $=load(page.body);
    assert.equal($('a[data-case][href="'+href+'"]').length,1);
    assert.doesNotMatch(page.body,/Synthetic Cedar|Cedar Synthetic|Referral reviewed/);
    assert.match((await s.detail(id)).body,/Referral reviewed/);
  }
  const planned=await status(s.post(step(id,'plan',0,{due:tomorrow})),303);
  assert.equal(planned.headers.location,href);
  assert.equal(load((await s.owner.get(s.base+'&group=due')).body)('[data-case]').length,0);
  assert.equal(load((await s.owner.get(s.base+'&group=scheduled')).body)('[data-case]').length,1);
  await status(s.post(close(id,0)),409);
  for(const bad of [{reference:'me@example.org'},{reference:'123-45-6789'},{reference:'CASE-5551234567'},{confirm:''},{result:'deny'}])
    await status(s.post({...close(id,1),...bad}),400);
  const race=await Promise.all([s.post(close(id,1)),s.post(close(id,1))]);
  assert.deepEqual(race.map(r=>r.statusCode).sort(),[303,409]);
  assert.equal(load((await s.owner.get(s.base+'&group=complete')).body)('[data-case]').length,1);
  await status(s.post(step(id,'plan',2,{due:today})),409);
  await status(s.post(step(id,'reopen',2,{due:today})),303);
  const events=await steps(s,id);
  assert.equal(events.length,3);
  assert.deepEqual(events.map(r=>r.revision),[1,2,3]);
  assert.doesNotMatch(JSON.stringify(events),/CASE-420/);
  const details=await status(s.detail(id),200);
  assert.match(details.body,/CASE-420/);
  assert.match(details.body,/Referral reviewed/);
  assert.deepEqual(await original(s,id),snapshot);
});

test('rechecking uses the original property and subject, fresh dated evidence and a new human follow-up',async()=>{
  const s=await setup(),id=await s.create();
  await status(s.resolve(id,'distinct'),303);
  const originalEvidence=await original(s,id);
  const data=step(id,'recheck',0,{sourceDate:today,sdn:'345,Synthetic Cedar,company,TEST-NEW'});
  for(const extra of [{sourceDate:tomorrow},{confirm:''},{name:'Another Person'},{property:9999},{sourceDate:'n/a'}])
    await status(s.post({...data,...extra}),400);
  await status(s.post({...data,sourceDate:addDays(day,-1)}),409);
  await status(s.post({...data,sdn:scan.sdn,alt:scan.alt}),409);
  await status(s.post(data),303);
  await status(s.post(data),409);
  await status(s.post({...data,revision:'1'}),409);
  const detail=await status(s.detail(id),200);
  assert.match(detail.body,/TEST-NEW/);
  assert.match(detail.body,/Cedar Synthetic/);
  assert.equal(load((await s.owner.get(s.base+'&group=due')).body)('[data-case]').length,1);
  assert.equal(load((await s.owner.get(s.base+'&group=complete')).body)('[data-case]').length,0);
  const events=await steps(s,id);
  assert.equal(events.length,1);
  assert.doesNotMatch(JSON.stringify(events),/Synthetic Cedar|TEST-NEW/);
  assert.deepEqual(await original(s,id),originalEvidence);
  await status(s.post(close(id,1)),303);
});

test('private full-name search, case number and paging reach legacy referrals beyond 100 records',async()=>{
  const s=await setup(),id=await s.create();
  const sample=JSON.stringify({primary:1,aliases:0,hits:[],method:'legacy',sdn:'a'.repeat(64)});
  const legacy=(await q(`INSERT INTO pm_name_reviews (workspace_id,project_id,property_id,subject_name,source_date,evidence_json,checked_by,decision,reason,reviewed_by,reviewed_at)
    VALUES (?,?,?,?,?,?,?,'escalated','Earlier referral',?,NOW())`,[...s.ids,'Historical Private',day,sample,s.scope.userId,s.scope.userId])).insertId;
  await q(`INSERT INTO pm_name_reviews (workspace_id,project_id,property_id,subject_name,source_date,evidence_json,checked_by)
    VALUES ?`,[Array.from({length:106},(_,i)=>[...s.ids,'Private pending '+i,day,sample,s.scope.userId])]);
  const ids=new Set();
  let path=s.base+'&group=all',pages=0;
  while(path&&pages++<10){
    const doc=load((await status(s.owner.get(path),200)).body);
    assert.ok(doc('a[data-case]').length<=25);
    for(const link of doc('a[data-case]').toArray())ids.add(link.attribs['data-case']);
    path=doc('a[rel=next][data-review-page]').attr('href');
  }
  assert.equal(ids.size,108);
  assert.ok(ids.has(id)&&ids.has(String(legacy)));
  for(const [name,target] of [['historical private',legacy],['  synthetic cedar  ',id]]){
    const page=await status(s.post({action:'find',name}),200);
    const doc=load(page.body);
    assert.equal(doc('a[data-case]').length,1);
    assert.equal(doc('a[data-case]').attr('data-case'),String(target));
    assert.doesNotMatch(doc('a').toString(),/Historical Private|Synthetic Cedar/i);
  }
  await status(s.owner.get(s.base+'&name=private'),400);
  await status(s.owner.get(s.base+'&group=unknown'),400);
  await status(s.owner.get(s.base+'&page=-1'),400);
  await status(s.owner.get(s.base+'&page=1&page=2'),400);
  assert.match((await s.detail(legacy)).body,/Earlier referral/);
  await status(s.post(close(legacy,0)),303);
  await status(s.post(step(legacy,'reopen',1,{due:today})),303);
});

test('an assigned reviewer sees only current properties in queues, cases and updates, including after reassignment',async()=>{
  const s=await setup(),other=await setup();
  const second=(await createProperty(s.scope,{name:'Hidden Office',unit_labels:'Suite'})).id;
  const id=await s.create(),hidden=await s.create({property:second}),foreign=await other.create();
  for(const r of [id,hidden])await status(s.resolve(r),303);
  const wid=s.scope.workspaceId;
  const member=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reviewer','disabled','member')",[wid,randomUUID()+'@example.org'])).insertId;
  const rights=['properties.assigned_only','properties.view','leases.view','leases.edit','admin'];
  const role=(await q("INSERT INTO field_roles(workspace_id,name,permissions) VALUES (?, 'Restricted reviewer', ?)",[wid,JSON.stringify(rights)])).insertId;
  await q('INSERT INTO field_user_roles(workspace_id,user_id,role_id) VALUES (?,?,?)',[wid,member,role]);
  await setRoleProperties(s.scope,{role_id:role,property_ids:String(s.property)});
  const reviewer=s.auth(member);
  const desk=await status(reviewer.get(s.base+'&group=due'),200);
  const $=load(desk.body);
  assert.equal($('a[data-case]').length,1);
  assert.doesNotMatch(desk.body,/Hidden Office/);
  for(const key of [hidden,foreign]){
    await status(s.detail(key,reviewer),404);
    await status(s.post(close(key,0),reviewer),404);
  }
  await status(reviewer.get(s.base+'&property='+second),404);
  await status(s.post(step(id,'plan',0,{due:today}),reviewer),303);
  await setRoleProperties(s.scope,{role_id:role,property_ids:''});
  await status(s.post(close(id,1),reviewer),404);
  await status(s.detail(id,reviewer),404);
  await q('UPDATE field_roles SET permissions=? WHERE workspace_id=? AND id=?',[JSON.stringify([...rights,'crm.assigned_only']),wid,role]);
  await status(reviewer.get(s.base),403);
  assert.equal((await steps(s,id)).length,1);
});


test('repeated files, empty aliases and private identifiers fail safely, and sealed evidence cannot move between cases',async()=>{
  const s=await setup();
  for(const alt of ['234,7,aka,Title,extra\n234,7,aka,Second,extra','432,9,aka,Unknown,extra',['a','b']])
    await status(s.post({...scan,property:s.property,alt}),400);
  const a=await s.create(),b=await s.create();
  for(const text of ['Mail the note to test@example.org','Referred to https://example.org','Confirmed document 234-56-7890'])
    await status(s.post({review:a,action:'resolve',reason:text,decision:'reviewed'}),400);
  const sealed=(await original(s,b)).evidence_json;
  await q('UPDATE pm_name_reviews SET evidence_json=? WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?',[sealed,...s.ids,a]);
  await status(s.detail(a),409);
  await status(s.resolve(a),409);
  await status(s.detail(b),200);
  await q('UPDATE pm_properties SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?',s.ids);
  await status(s.detail(b),404);
  await status(s.resolve(b),404);
  await status(s.post({...scan,property:s.property}),404);
  const list=await status(s.owner.get(s.base),200);
  assert.equal(load(list.body)('[data-case]').length,0);
});

const pickUrl=(s,source,property=s.property)=>s.base+'&building='+property+'&source='+source;
const linked=(source,property,selection)=>{
  const {name,...files}=scan;
  return {...files,source,property,selection};
};
const selected=body=>load(body)('select[name="selection"] option[value*="."]').first().val();
const vendor=async(s,name)=>(await q('INSERT INTO books_vendors(workspace_id,project_id,name) VALUES (?,?,?)',[...s.ids.slice(0,2),name])).insertId;

test('vendor selection binds the reviewer, business, property, exact name and vendor access, including queue counts',async()=>{
  const s=await setup(),other=await setup(),v=await vendor(s,'Sunrise Services');
  await vendor(other,'Other office vendor');
  await setWorkspaceApps(s.scope.workspaceId,['books'],{status:'canceled'});
  const url=pickUrl(s,'vendor');
  await status(s.owner.get(url),404);
  await setWorkspaceApps(s.scope.workspaceId,['books']);
  let selection;
  for(const view of ['classic','app']){
    await setView(s.scope.workspaceId,s.scope.userId,view);
    const {body,headers}=await status(s.owner.get(url),200);
    assert.match(headers['cache-control'],/no-store/);
    assert.match(body,/Sunrise Services/);
    assert.doesNotMatch(body,/Other office vendor/);
    selection=selected(body);
    assert.ok(selection);
    assert.equal(load(body)('input[name="name"]').length,0);
  }
  const input=linked('vendor',s.property,selection);
  const building=await createProperty(s.scope,{name:'Other location'});
  await status(s.post({...input,name:'Not the supplier'}),400);
  await status(s.post({...input,selection:selection+'a'}),409);
  await status(s.post({...input,property:building.id}),409);
  await status(s.post({...input,source:'tenant'}),409);
  const result=await status(s.post(input),303);
  const review=new URL(result.headers.location,'https://example.org').searchParams.get('review');
  const row=await original(s,review);
  assert.equal(row.source_kind,'vendor');
  assert.equal(row.source_id,v);
  assert.doesNotMatch(JSON.stringify(row),/Sunrise Services/);
  assert.match((await status(s.detail(review),200)).body,/Sunrise Services/);
  await status(s.resolve(review),303);
  await q("UPDATE books_vendors SET name='SUNRISE SERVICES' WHERE workspace_id=? AND project_id=? AND id=?",[...s.ids.slice(0,2),v]);
  await status(s.post(input),409);
  assert.doesNotMatch((await s.detail(review)).body,/value="recheck"/);
  await status(s.post({...scan,action:'recheck',name:undefined,review,revision:'0',sdn:'123,New,individual,TEST',alt:''}),409);
  await setWorkspaceApps(s.scope.workspaceId,['books'],{status:'canceled'});
  await status(s.detail(review),404);
  await status(s.post(close(review,0)),404);
  await status(s.post(input),404);
  for(const call of [s.owner.get(s.base),s.post({action:'find',name:'Sunrise Services'})]){
    const page=await status(call,200);
    assert.equal(load(page.body)('[data-case]').length,0);
    assert.doesNotMatch(page.body,/value="vendor"/);
  }
});

test('commercial tenant choices require a current party on the selected lease and never expose other contacts',async()=>{
  const s=await setup(),keys=s.ids.slice(0,2);
  const {createContactTx}=await import('../src/crm/store.js');
  const building=await createProperty(s.scope,{kind:'commercial',name:'Main Arcade',unit_labels:'East'});
  const unit=await one('SELECT id FROM pm_units WHERE workspace_id=? AND project_id=? AND property_id=?',[...keys,building.id]);
  const lease=(await q('INSERT INTO pm_leases(workspace_id,project_id,unit_id,property_id,start_on,rent_cents) VALUES (?,?,?,?,?,50000)',
    [...keys,unit.id,building.id,today])).insertId;
  for(const [name,role] of [['Demo Store','tenant'],['Guarantor Hidden','guarantor']]){
    const c=await createContactTx(s.scope,{name,email:role+'@example.org'});
    await q('INSERT INTO pm_lease_parties(workspace_id,project_id,lease_id,contact_id,role) VALUES (?,?,?,?,?)',[...keys,lease,c.id,role]);
  }
  const url=pickUrl(s,'tenant',building.id);
  const page=await status(s.owner.get(url),200);
  assert.match(page.body,/Demo Store/);
  assert.doesNotMatch(page.body,/Guarantor Hidden|tenant@example.org/);
  const input=linked('tenant',building.id,selected(page.body));
  await status(s.post({...input,property:s.property}),409);
  const response=await status(s.post(input),303);
  const review=new URL(response.headers.location,'https://example.org').searchParams.get('review');
  await status(s.post({action:'resolve',reason,decision:'distinct',review,selection:input.selection}),400);
  await status(s.resolve(review,'distinct'),303);
  assert.match((await s.detail(review)).body,/value="recheck"/);
  await q("UPDATE pm_leases SET status='ended' WHERE workspace_id=? AND project_id=? AND id=?",[...keys,lease]);
  await status(s.post(input),409);
  assert.doesNotMatch((await s.owner.get(url)).body,/Demo Store/);
  const snapshot=await status(s.detail(review),200);
  assert.match(snapshot.body,/Demo Store/);
  assert.doesNotMatch(snapshot.body,/value="recheck"/);
});

test('vendor picker paginates without placing names in links or offering archived vendors',async()=>{
  const s=await setup();
  await setWorkspaceApps(s.scope.workspaceId,['books']);
  const keys=s.ids.slice(0,2);
  const suppliers=Array.from({length:26},(_,i)=>[...keys,'Supplier '+String(i).padStart(2,'0')]);
  await q('INSERT INTO books_vendors(workspace_id,project_id,name) VALUES ?',[suppliers]);
  const id=await vendor(s,'A hidden vendor');
  await q('UPDATE books_vendors SET archived_at=UTC_TIMESTAMP() WHERE workspace_id=? AND project_id=? AND id=?',[...keys,id]);
  const url=pickUrl(s,'vendor');
  const first=load((await status(s.owner.get(url),200)).body);
  assert.equal(first('select[name="selection"] option[value*="."]').length,25);
  assert.doesNotMatch(first('select[name="selection"]').text(),/A hidden|Supplier 25/);
  const next=first('.pm-review-picker a[rel="next"]').attr('href');
  assert.ok(next&&!next.includes('Supplier'));
  const last=load((await status(s.owner.get(next),200)).body);
  assert.match(last('select[name="selection"]').text(),/Supplier 25/);
  assert.equal(last('.pm-review-picker a[rel="prev"]').length,1);
  await status(s.owner.get(url+'&page=-2'),400);
});
