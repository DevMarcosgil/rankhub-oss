import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp,redactUrl}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {businessDay}=await import('../src/field/store.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {createProperty,readProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const {createContactTx}=await import('../src/crm/store.js');
const {addDays}=await import('../src/pm/leases.js');
const {hashToken}=await import('../src/util/token-hash.js');
const today=businessDay().date;
let app;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

const first={name:'Jordan Green',email:'jordan@example.org'};
const second={name:'Casey Brown',email:'casey@example.org'};
const submission={...first,consent:'1',move_in:addDays(today,15),letter:'Reference from Elm Apartments'};
const draft={action:'draft',confirm:'1',rent:'1275.33',start_on:addDays(today,20),deposit:'300'};
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Test',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Leasing office','')",[workspaceId])).insertId;
  const s={workspaceId,userId,projectId,base:'/pm/applications?project='+projectId,b:session(userId,workspaceId)};
  const p=await createProperty(s,{name:'Aspen',unit_labels:'A',address_line1:'1 Example Road',city:'Example',state:'KY'});
  s.property=p.id;
  s.unit=(await readProperty(s,p.id)).units[0].id;
  return s;
}
async function open(s){
  const res=await s.b.post(s.base,{project:String(s.projectId),action:'create',...first,unit:String(s.unit),source:'search',due:today});
  assert.equal(res.statusCode,303,res.body.slice(0,100));
  s.detail=res.headers.location;
  s.id=new URL(s.detail,'https://example.org').searchParams.get('card');
  assert.ok(s.id);
  return s;
}
async function state(s){
  const res=await s.b.get(s.detail);
  assert.equal(res.statusCode,200,res.body.slice(0,100));
  const $=load(res.body);
  return {revision:$('[name=revision]').first().val(),people:$('[data-applicant]').map((_,e)=>$(e).attr('data-applicant')).get(),$};
}
const post=(s,fields,version)=>s.b.post(s.detail,{project:String(s.projectId),card:s.id,revision:version,...fields});
async function action(s,fields,code=303){
  const res=await post(s,fields,(await state(s)).revision);
  assert.equal(res.statusCode,code,res.body.slice(0,110));
  return res;
}
async function invite(s,index=0){
  const person=(await state(s)).people[index];
  const response=await action(s,{action:'invite',person},200);
  const path=new URL(load(response.body)('[data-application-link]').val()).pathname;
  assert.match(path,/^\/share\/application\/[0-9a-f]{32}$/);
  assert.equal(redactUrl(path),'/share/application/[redacted]');
  assert.ok(!(await s.b.get(s.detail)).body.includes(path));
  return path;
}
test('Classic and ROS open and work the same guest card in due order and filter history by source',async()=>{
  const s=await open(await setup());
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const home=await s.b.get(s.base);
    assert.equal(home.statusCode,200);
    assert.match(home.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(home.body,/Jordan Green/);
    assert.doesNotMatch((await s.b.get(s.base+'&source=referral')).body,/Jordan Green/);
    const {revision,$}=await state(s);
    assert.match($.text(),/Aspen/);
    await action(s,{action:'follow',step:'tour',due:addDays(today,2)});
    assert.equal((await post(s,{action:'close',reason:'withdrawn'},revision)).statusCode,409);
  }
  assert.equal((await state(s)).$('select[name=step]').val(),'tour');
  await action(s,{action:'toured',tour_on:today});
  assert.match((await state(s)).$.text(),/First visit/);
  await action(s,{action:'close',reason:'withdrawn'});
  assert.doesNotMatch((await s.b.get(s.base)).body,/Jordan Green/);
  assert.match((await s.b.get(s.base+'&list=closed')).body,/Jordan Green/);
});
test('single-use consent, separate co-applicants and verified staff handoff create one atomic lease draft',async()=>{
  const s=await open(await setup()),guest=createBrowser(app);
  await action(s,{action:'add',...second});
  const url=await invite(s),other=await invite(s,1);
  const submitted=await guest.get(url);
  assert.equal(submitted.statusCode,200);
  assert.match(submitted.headers['cache-control'],/no-store/);
  assert.ok(load(submitted.body)('input[name=_csrf]').length);
  assert.doesNotMatch(submitted.body,/Casey|Jordan|example.org/);
  assert.equal((await app.inject({method:'POST',url,payload:submission})).statusCode,403);
  assert.equal((await guest.post(url,{...submission,consent:''})).statusCode,400);
  assert.equal((await guest.post(url,{...submission,email:second.email})).statusCode,400);
  const repeated=await Promise.all([guest.post(url,submission),guest.post(url,submission)]);
  assert.deepEqual(repeated.map(r=>r.statusCode).sort(),[200,404]);
  assert.equal((await guest.get(url)).statusCode,404);
  await action(s,{action:'review',confirm:'1'},409);
  assert.equal((await guest.post(other,{...submission,...second})).statusCode,200);
  const stored=await one('SELECT * FROM pm_applicants WHERE workspace_id=? AND project_id=? AND application_id=? LIMIT 1',[s.workspaceId,s.projectId,s.id]);
  assert.ok(stored.consented_at);
  assert.ok(!JSON.stringify(stored).includes(submission.letter));
  assert.match((await state(s)).$.text(),/Reference from Elm Apartments/);
  await action(s,draft,409);
  await action(s,{action:'review'},400);
  await action(s,{action:'review',confirm:'1'});
  await action(s,{...draft,rent:'-10'},400);
  const version=(await state(s)).revision;
  const results=await Promise.all([post(s,draft,version),post(s,draft,version)]);
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[303,409]);
  const leases=await q('SELECT * FROM pm_leases WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId]);
  assert.equal(leases.length,1);
  assert.equal(leases[0].status,'draft');
  assert.equal(leases[0].rent_cents,127533);
  assert.equal(leases[0].unit_id,s.unit);
  const parties=await q("SELECT * FROM pm_lease_parties WHERE workspace_id=? AND project_id=? AND lease_id=? AND role='tenant'",[s.workspaceId,s.projectId,leases[0].id]);
  assert.equal(parties.length,2);
  assert.match((await state(s)).$.text(),/Open draft|Open lease/);
});
test('rotating, revoking, expiring or closing a link stops intake without leaking a secret',async()=>{
  const s=await open(await setup()),guest=createBrowser(app);
  const firstPath=await invite(s),path=await invite(s);
  assert.equal((await guest.get(firstPath)).statusCode,404);
  const person=(await state(s)).people[0];
  const row=await one('SELECT * FROM pm_applicants WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,person]);
  assert.equal(row.token_hash,hashToken(path.split('/').pop()));
  await action(s,{action:'revoke',person});
  assert.equal((await guest.post(path,submission)).statusCode,404);
  const expiring=await invite(s);
  await q('UPDATE pm_applicants SET expires_at=DATE_SUB(NOW(),INTERVAL 1 DAY) WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,person]);
  assert.equal((await guest.get(expiring)).statusCode,404);
  const closed=await invite(s);
  await action(s,{action:'close',reason:'withdrawn'});
  assert.equal((await guest.post(closed,submission)).statusCode,404);
});
test('visible property, current issuer access, documents, workspace and project are rechecked',async()=>{
  const s=await open(await setup()),guest=createBrowser(app);
  const foreign=await setup();
  assert.equal((await foreign.b.get(foreign.base+'&card='+s.id)).statusCode,404);
  assert.equal((await post(s,{project:String(foreign.projectId),action:'review'},'1')).statusCode,404);
  const sibling=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other','other.example.org')",[s.workspaceId])).insertId;
  assert.equal((await post(s,{project:String(sibling),action:'review'},'1')).statusCode,400);
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Assigned',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit']});
  await setUserRole(s,{user_id:user,role_id:role.id});
  const member={...s,b:session(user,s.workspaceId)};
  assert.equal((await member.b.get(s.detail)).statusCode,404);
  assert.doesNotMatch((await member.b.get(s.base)).body,/Jordan Green/);
  await setRoleProperties(s,{role_id:role.id,property_ids:String(s.property)});
  const path=await invite(member);
  await q('UPDATE users SET deactivated_at=NOW() WHERE workspace_id=? AND id=?',[s.workspaceId,user]);
  assert.equal((await guest.get(path)).statusCode,404);
  await q('UPDATE users SET deactivated_at=NULL WHERE workspace_id=? AND id=?',[s.workspaceId,user]);
  assert.equal((await guest.post(path,submission)).statusCode,200);
  assert.doesNotMatch((await member.b.get(s.detail)).body,/Reference from Elm Apartments/);
  await action(member,{action:'review',confirm:'1'},403);
});
test('a CRM email match needs an explicit identity check and closed records support retention cleanup',async()=>{
  const s=await open(await setup()),guest=createBrowser(app);
  const contact=await createContactTx(s,first);
  const path=await invite(s);
  assert.equal((await guest.post(path,submission)).statusCode,200);
  await action(s,{action:'review',confirm:'1'});
  await action(s,draft,409);
  const person=(await state(s)).people[0];
  await action(s,{...draft,['contact_'+person]:String(contact.id)});
  const call=await q(`INSERT INTO pm_leasing_calls (workspace_id,project_id,property_id,application_id,session_key,
    called_on,direction,duration_sec,outcome,permission,transcript_sealed,created_by)
    VALUES (?,?,?,?,'manual-retention',?,'inbound',60,'answered','verified','encrypted-test-content',?)`,
  [s.workspaceId,s.projectId,s.property,s.id,today,s.userId]);
  await action(s,{action:'redact',confirm:'1'});
  const cleared=await one('SELECT transcript_sealed,session_key FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND id=?',
    [s.workspaceId,s.projectId,call.insertId]);
  assert.equal(cleared.transcript_sealed,null);
  assert.equal(cleared.session_key,'erased-'+call.insertId);
  const { $ }=await state(s);
  assert.doesNotMatch($.text(),/Jordan Green|Reference from Elm Apartments|jordan@example.org/);
  assert.equal((await one('SELECT name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,contact.id])).name,first.name);
});
test('generic guest steps cannot bypass callback consent and valid PNG framing alone is insufficient for a reference image',async()=>{
  const s=await setup();
  const bad=await s.b.post(s.base,{project:String(s.projectId),action:'create',...first,unit:String(s.unit),source:'search',due:today,step:'call'});
  assert.equal(bad.statusCode,400);
  await open(s);
  const {revision,$}=await state(s);
  assert.equal($('select[name=step] option[value=call]').length,0);
  assert.equal((await post(s,{action:'follow',step:'call',due:today},revision)).statusCode,400);
  const path=await invite(s),guest=createBrowser(app);
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+xL1sAAAAASUVORK5CYII=','base64');
  const corrupt=Buffer.concat([bytes.subarray(0,33),bytes.subarray(-12)]).toString('base64');
  assert.equal((await guest.post(path,{...submission,image:corrupt})).statusCode,400);
  const withTrailer=Buffer.concat([bytes,Buffer.from('private metadata')]).toString('base64');
  assert.equal((await guest.post(path,{...submission,image:withTrailer})).statusCode,200);
  const detail=(await s.b.get(s.detail)).body;
  assert.match(detail,/data:image\/png/);
  assert.ok(!detail.includes(withTrailer));
});
