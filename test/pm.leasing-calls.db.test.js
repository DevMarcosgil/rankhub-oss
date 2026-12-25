import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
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
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,readProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const {updateApplication,binding}=await import('../src/pm/applications.js');
const {seal}=await import('../src/vault.js');
const today=businessDay().date;
let app;
const browser=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'PM',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Calls','')",[workspaceId])).insertId;
  const url='/pm/leasing-calls?project='+projectId;
  const s={workspaceId,userId,projectId,url,b:browser(userId,workspaceId)};
  const property=await createProperty(s,{name:'Copper Court',unit_labels:'A',address_line1:'12 Test Street',city:'Example',state:'KY'});
  const unit=(await readProperty(s,property.id)).units[0];
  const email=randomUUID()+'@example.org',phone='+15025550124';
  const {id}=await updateApplication({scope:s,input:{action:'create',unit:String(unit.id),source:'search',due:today,step:'contact',name:'Taylor Sample',email}});
  const params=[workspaceId,projectId,id];
  const person=await one('SELECT id FROM pm_applicants WHERE workspace_id=? AND project_id=? AND application_id=?',params);
  await q('UPDATE pm_applicants SET answers_sealed=?,consented_at=NOW(3) WHERE workspace_id=? AND project_id=? AND application_id=?',
    [JSON.stringify(seal({phone},binding(s,person.id))),...params]);
  const contact=await createContactTx(s,{name:'Taylor Sample',email,phone});
  const session=(await q("INSERT INTO crm_call_sessions (workspace_id,project_id,contact_id,direction,provider_call_sid,peer,status,ended_at,duration_sec,recording_url) VALUES (?,?,?,'inbound',?,?,'completed',NOW(3),120,'https://invalid.example/private')",
    [workspaceId,projectId,contact.id,randomUUID(),phone])).insertId;
  return {...s,id:String(id),session:String(session),contact,property,params,phone,email,detail:url+'&card='+id};
}
const post=(s,extra)=>s.b.post(s.url,{project:String(s.projectId),card:s.id,revision:'1',action:'log',direction:'inbound',day:today,
  outcome:'answered',minutes:'3',permission:'unknown',...extra});
test('masked queue and sealed reviewed excerpt in both shells, permission withdrawal erases the excerpt and callback',async()=>{
  const s=await setup();
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const page=await s.b.get(s.url),detail=await s.b.get(s.detail);
    assert.match(page.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(page.body,/Copper Court/);
    assert.match(detail.body,/0124/);
    for(const body of [page.body,detail.body]){
      assert.ok(!body.includes(s.phone)&&!body.includes(s.email)&&!body.includes('Taylor Sample')&&!body.includes('invalid.example/private'));
    }
  }
  const fields={permission:'allowed',attest:'1',callback:today,transcript:'Guest requested an afternoon tour.',consent:'1',reviewed:'1',session:s.session};
  assert.equal((await post(s,{...fields,consent:''})).statusCode,400);
  assert.equal((await post(s,{...fields,transcript:s.phone})).statusCode,400);
  assert.equal((await post(s,fields)).statusCode,303);
  assert.equal((await post(s,fields)).statusCode,409);
  const read=()=>one('SELECT transcript_sealed FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND application_id=? ORDER BY id LIMIT 1',s.params);
  assert.ok(!(await read()).transcript_sealed.includes('afternoon tour'));
  assert.match((await s.b.get(s.detail)).body,/afternoon tour/);
  assert.equal((await post(s,{revision:'2',action:'withdraw',confirm:'1'})).statusCode,303);
  assert.equal((await read()).transcript_sealed,null);
  assert.doesNotMatch((await s.b.get(s.detail)).body,/afternoon tour/);
  const app=await one('SELECT next_step FROM pm_applications WHERE workspace_id=? AND project_id=? AND id=?',s.params);
  assert.notEqual(app.next_step,'call');
});
test('CRM do-not-disturb, mismatched sessions, reused sessions and cross-workspace requests fail closed',async()=>{
  const s=await setup(),t=await setup();
  const cb={permission:'allowed',attest:'1',callback:today};
  assert.equal((await post(s,{session:t.session})).statusCode,404);
  assert.equal((await post(s,{card:t.id})).statusCode,404);
  await q("INSERT INTO crm_consent(workspace_id,project_id,contact_id,channel,address,status,source) VALUES (?,?,?,'call',?,'revoked','test')",
    [s.workspaceId,s.projectId,s.contact.id,s.phone]);
  assert.equal((await post(s,cb)).statusCode,409);
  assert.equal((await post(s,{session:s.session})).statusCode,303);
  assert.equal((await post(s,{revision:'2',session:s.session})).statusCode,409);
  assert.equal((await post(s,{revision:'2',direction:'outbound'})).statusCode,303);
  const uid=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Assigned',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit']});
  await setUserRole(s,{user_id:uid,role_id:role.id});
  await setRoleProperties(s,{role_id:role.id,property_ids:''});
  assert.ok([403,404].includes((await browser(uid,s.workspaceId).get(s.detail)).statusCode));
});
test('withdrawal holds past the recent history window and only a newer verified inbound conversation can restore it',async()=>{
  const s=await setup(),cb={permission:'allowed',attest:'1',callback:today};
  for(const outcome of ['missed','voicemail','wrong']){
    assert.equal((await post(s,{...cb,outcome})).statusCode,409);
  }
  assert.equal((await post(s,{...cb,minutes:'0'})).statusCode,409);
  assert.equal((await post(s,{action:'withdraw',confirm:'1'})).statusCode,303);
  const ids=[s.workspaceId,s.projectId,s.property.id,s.id];
  const silent=Array.from({length:101},()=>[...ids,'manual-'+randomUUID(),today,'inbound',0,'missed','unknown',s.userId]);
  await q(`INSERT INTO pm_leasing_calls (workspace_id,project_id,property_id,application_id,session_key,called_on,direction,
    duration_sec,outcome,permission,created_by) VALUES ?`,[silent]);
  assert.match((await s.b.get(s.detail)).body,/Do not call/);
  assert.equal((await post(s,{...cb,revision:'2'})).statusCode,409);
  await q("UPDATE pm_leasing_calls SET created_at=DATE_ADD(NOW(3),INTERVAL 60 SECOND) WHERE workspace_id=? AND project_id=? AND application_id=? AND permission='declined'",s.params);
  assert.equal((await post(s,{...cb,revision:'2',session:s.session})).statusCode,409);
  assert.doesNotMatch((await s.b.get(s.url+'&list=callbacks')).body,/Copper Court/);
  await q("UPDATE pm_leasing_calls SET created_at=DATE_SUB(NOW(3),INTERVAL 120 SECOND) WHERE workspace_id=? AND project_id=? AND application_id=? AND permission='declined'",s.params);
  await q('UPDATE pm_call_preferences SET withdrawn_at=DATE_SUB(NOW(3),INTERVAL 120 SECOND) WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId]);
  await q("UPDATE crm_call_sessions SET status='voicemail',is_voicemail=1 WHERE workspace_id=? AND project_id=? AND id=?",[s.workspaceId,s.projectId,s.session]);
  assert.equal((await post(s,{...cb,revision:'2',session:s.session})).statusCode,409);
  await q("UPDATE crm_call_sessions SET status='completed',is_voicemail=0 WHERE workspace_id=? AND project_id=? AND id=?",[s.workspaceId,s.projectId,s.session]);
  assert.equal((await post(s,{...cb,revision:'2',session:s.session})).statusCode,303);
  assert.match((await s.b.get(s.url+'&list=callbacks')).body,/Copper Court/);
});

test('Voice AI excerpt review is opt-in, same session and party, masked and never saved before review',async()=>{
  const s=await setup(),t=await setup();
  const [w,p]=[s.workspaceId,s.projectId];
  await q(`INSERT INTO crm_ai_calls(workspace_id,project_id,contact_id,provider,provider_call_id,direction,from_number,started_at,duration_s,transcript)
    SELECT workspace_id,project_id,contact_id,'twilio',provider_call_sid,'in',peer,started_at,duration_sec,?
    FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND id=?`,['Afternoon tour requested by '+s.email+' at '+s.phone,w,p,s.session]);
  const preview={action:'preview',consent:'1',session:s.session};
  const detail=await s.b.get(s.detail);
  assert.match(detail.body,/Review CRM transcript/);
  assert.doesNotMatch(detail.body,/Afternoon tour requested/);
  assert.equal((await post(s,{...preview,consent:''})).statusCode,400);
  assert.equal((await post(t,preview)).statusCode,404);
  await q("UPDATE crm_ai_calls SET from_number='+15025550123' WHERE workspace_id=? AND project_id=?",[w,p]);
  assert.equal((await post(s,preview)).statusCode,404);
  await q("UPDATE crm_ai_calls SET from_number=? WHERE workspace_id=? AND project_id=?",[s.phone,w,p]);
  for(const mode of ['classic','app']){
    await setView(w,s.userId,mode);
    const out=await post(s,preview);
    assert.equal(out.statusCode,200);
    assert.match(out.body,/Afternoon tour requested/);
    assert.ok(!out.body.includes(s.email)&&!out.body.includes(s.phone)&&!out.body.includes('invalid.example/private'));
  }
  assert.equal((await one('SELECT COUNT(*) n FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND application_id=?',s.params)).n,0);
  assert.equal((await post(s,{action:'withdraw',confirm:'1'})).statusCode,303);
  assert.equal((await post(s,{...preview,revision:'2'})).statusCode,409);
});
test('a due callback has one deliberate handoff, no browser-supplied destination and no automatic dialing',async()=>{
  const s=await setup(),{bridgeCall}=await import('../src/pm/leasing-calls.js');
  const line=(await q(`INSERT INTO crm_phone_numbers(workspace_id,project_id,e164,token,forward_to)
    VALUES (?,?,'+15025550135',?,'+15025550136')`,[s.workspaceId,s.projectId,randomUUID().replaceAll('-','')])).insertId;
  const fields={card:s.id,revision:'2',action:'bridge',confirm:'1',line:String(line),bridge_to:'+15025550140',contact_id:'99999'};
  let calls=0;
  const fake={ready:async()=>true,place:async(scope,data)=>{
    assert.deepEqual(data,{contact_id:s.contact.id,number_id:line});
    calls++;
    const result=await q("INSERT INTO crm_call_sessions (workspace_id,project_id,contact_id,number_id,requested_by,direction,provider_call_sid,peer,status) VALUES (?,?,?,?,?,'outbound',?,?,'ringing')",
      [s.workspaceId,s.projectId,s.contact.id,line,s.userId,randomUUID(),s.phone]);
    return {placed:true,session_id:result.insertId};
  }};
  const conflict=e=>e.statusCode===409;
  await assert.rejects(bridgeCall(s,{...fields,revision:'1'},true,fake),conflict);
  assert.equal((await post(s,{permission:'allowed',attest:'1',callback:today})).statusCode,303);
  assert.equal((await post(s,fields)).statusCode,409);
  assert.match((await s.b.get(s.detail)).body,/Calling is off/);
  await assert.rejects(bridgeCall(s,fields,false,fake),e=>e.statusCode===403);
  await assert.rejects(bridgeCall(s,{...fields,confirm:''},true,fake),e=>e.statusCode===400);
  await q('UPDATE crm_phone_numbers SET record_calls=1 WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,line]);
  await assert.rejects(bridgeCall(s,fields,true,fake),conflict);
  await q('UPDATE crm_phone_numbers SET record_calls=0 WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,line]);
  await q("INSERT INTO crm_consent(workspace_id,project_id,contact_id,channel,address,status,source) VALUES (?,?,?,'call',?,'revoked','test')",
    [s.workspaceId,s.projectId,s.contact.id,s.phone]);
  await assert.rejects(bridgeCall(s,fields,true,fake),conflict);
  await q("DELETE FROM crm_consent WHERE workspace_id=? AND project_id=? AND contact_id=? AND channel='call' AND source='test'",
    [s.workspaceId,s.projectId,s.contact.id]);
  const concurrent=await Promise.allSettled([bridgeCall(s,fields,true,fake),bridgeCall(s,fields,true,fake)]);
  assert.equal(concurrent.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(calls,1);
  assert.match((await s.b.get(s.detail)).body,/Callback sent to CRM/);
  await assert.rejects(bridgeCall(s,fields,true,fake),conflict);
  assert.equal(calls,1);
});

async function callbackSetup(){
  const s=await setup();
  s.line=String((await q("INSERT INTO crm_phone_numbers(workspace_id,project_id,e164,token,forward_to) VALUES (?,?,'+15025550135',?,'+15025550136')",
    [s.workspaceId,s.projectId,randomUUID().replaceAll('-','')])).insertId);
  s.approved={permission:'allowed',attest:'1',callback:today};
  const {bridgeCall}=await import('../src/pm/leasing-calls.js');
  s.bridge=(place,extra={},admin=true)=>bridgeCall(s,{card:s.id,revision:'2',confirm:'1',line:s.line,...extra},admin,{ready:async()=>true,place});
  s.queue=async()=> (await s.b.get(s.url+'&list=review')).body;
  s.attempt=()=>one("SELECT * FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND application_id=? AND direction='bridge' ORDER BY id DESC LIMIT 1",s.params);
  assert.equal((await post(s,s.approved)).statusCode,303);
  return s;
}
async function secondCard(s){
  const {unit_id}=await one('SELECT unit_id FROM pm_applications WHERE workspace_id=? AND project_id=? AND id=?',s.params);
  const {id}=await updateApplication({scope:s,input:{action:'create',unit:String(unit_id),source:'search',due:today,step:'contact',name:'Another inquiry',email:s.email}});
  const params=[s.workspaceId,s.projectId,id];
  const person=await one('SELECT id FROM pm_applicants WHERE workspace_id=? AND project_id=? AND application_id=?',params);
  await q('UPDATE pm_applicants SET answers_sealed=?,consented_at=NOW(3) WHERE workspace_id=? AND project_id=? AND application_id=?',
    [JSON.stringify(seal({phone:'(502) 555-0124'},binding(s,person.id))),...params]);
  return {...s,id:String(id),params,detail:s.url+'&card='+id};
}
const dispositions=(r,extra={})=>({action:'resolve-bridge',revision:'3',attempt:String(r.id),expected:r.outcome,
  state:'unmatched',resolution:'not-placed',confirm:'1',...extra});

test('an uncertain callback stays visible, prevents a second attempt on either card and is resolved once without a redial',async()=>{
  const s=await callbackSetup(),other=await secondCard(s),t=await setup();
  assert.equal((await post(other,s.approved)).statusCode,303);
  let dialed=0;
  const adapter=async()=>{dialed++;throw new Error('Synthetic private timeout '+s.phone)};
  await s.bridge(adapter);
  const row=await s.attempt();
  assert.equal(row.outcome,'uncertain');
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const queue=await s.queue(),body=(await s.b.get(s.detail)).body;
    assert.match(queue,/Check callback results/);
    assert.match(body,/data-bridge-review/);
    assert.ok(!body.includes(s.phone)&&!queue.includes(s.email)&&!body.includes('Synthetic private'));
    assert.doesNotMatch((await s.b.get(other.detail)).body,/Return today’s call/);
  }
  await assert.rejects(s.bridge(adapter,{card:other.id}),{statusCode:409});
  assert.equal(dialed,1);
  assert.equal((await post(s,{...s.approved,revision:'3'})).statusCode,409);
  const payload=dispositions(row);
  assert.equal((await post(t,{...payload,revision:'1'})).statusCode,404);
  assert.equal((await post(s,{...payload,confirm:''})).statusCode,400);
  assert.equal((await post(s,{...payload,expected:'blocked'})).statusCode,409);
  const pair=await Promise.all([post(s,payload),post(s,payload)]);
  assert.deepEqual(pair.map(r=>r.statusCode).sort(),[303,409]);
  const reviewed=await s.attempt();
  assert.equal(reviewed.reviewed_by,s.userId);
  assert.equal(reviewed.bridge_result,'not-placed');
  assert.ok(reviewed.reviewed_at);
  assert.doesNotMatch(await s.queue(),/Copper Court/);
  assert.match((await s.b.get(s.detail)).body,/No call was placed/);
  assert.equal(dialed,1);
});

test('a placed callback links only verified CRM session evidence, waits for a final status and requires a human decision',async()=>{
  const s=await callbackSetup();
  let id;
  await s.bridge(async()=>{
    id=(await q("INSERT INTO crm_call_sessions (workspace_id,project_id,contact_id,number_id,requested_by,direction,provider_call_sid,peer,status) VALUES (?,?,?,?,?,'outbound',?,?,'ringing')",
      [s.workspaceId,s.projectId,s.contact.id,s.line,s.userId,randomUUID(),s.phone])).insertId;
    return {placed:true,session_id:id};
  });
  const row=await s.attempt();
  assert.equal(row.bridge_session_id,id);
  assert.equal(String(row.bridge_line_id),s.line);
  assert.match((await s.b.get(s.detail)).body,/CRM reports ringing/);
  const payload=dispositions(row,{resolution:'no-answer',state:'ringing'});
  assert.equal((await post(s,payload)).statusCode,409);
  await q("UPDATE crm_call_sessions SET status='busy',ended_at=NOW(3) WHERE workspace_id=? AND project_id=? AND id=?",[s.workspaceId,s.projectId,id]);
  assert.match((await s.b.get(s.detail)).body,/CRM reports a busy line/);
  assert.equal((await post(s,payload)).statusCode,409);
  assert.equal((await post(s,{...payload,resolution:'spoke',state:'busy'})).statusCode,409);
  assert.equal((await post(s,{...payload,state:'busy'})).statusCode,303);
  assert.equal((await s.attempt()).bridge_result,'no-answer');
  assert.doesNotMatch(await s.queue(),/Copper Court/);
});

test('a withdrawal holds another inquiry at the same destination, erases retained text and never transfers a fresh grant',async()=>{
  const s=await callbackSetup(),b=await secondCard(s);
  const reference=(await q("INSERT INTO crm_call_sessions (workspace_id,project_id,contact_id,direction,provider_call_sid,peer,status,ended_at,duration_sec) VALUES (?,?,?,'inbound',?,?,'completed',NOW(3),90)",
    [s.workspaceId,s.projectId,s.contact.id,randomUUID(),s.phone])).insertId;
  assert.equal((await post(b,{...s.approved,transcript:'Tour in the afternoon',consent:'1',reviewed:'1',session:String(reference)})).statusCode,303);
  assert.equal((await post(s,{revision:'2',action:'withdraw',confirm:'1'})).statusCode,303);
  const guest=(await s.b.get(b.detail)).body;
  assert.match(guest,/Do not call/);
  assert.doesNotMatch(guest,/Tour in the afternoon|Return today’s call/);
  assert.doesNotMatch((await s.b.get(s.url+'&list=callbacks')).body,/Copper Court/);
  assert.equal((await post(b,{...s.approved,revision:'2'})).statusCode,409);
  let dials=0;
  await assert.rejects(s.bridge(async()=>{dials++;return {placed:true}},{card:b.id}),{statusCode:409});
  assert.equal(dials,0);
  const stored=await one('SELECT transcript_sealed FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND application_id=?',b.params);
  assert.equal(stored.transcript_sealed,null);
  const marker=await one('SELECT * FROM pm_call_preferences WHERE workspace_id=? AND project_id=? AND withdrawn_at IS NOT NULL',[s.workspaceId,s.projectId]);
  assert.ok(marker&&marker.party_key.length===64&&!JSON.stringify(marker).includes(s.phone));
  const session=(await q("INSERT INTO crm_call_sessions (workspace_id,project_id,contact_id,direction,provider_call_sid,peer,status,ended_at,duration_sec) VALUES (?,?,?,'inbound',?,?,'completed',NOW(3),90)",
    [s.workspaceId,s.projectId,s.contact.id,randomUUID(),s.phone])).insertId;
  assert.equal((await post(s,{...s.approved,revision:'3',session:String(session)})).statusCode,303);
  assert.match((await s.b.get(s.detail)).body,/Return today’s call/);
  assert.match((await s.b.get(b.detail)).body,/Do not call/);
  const fresh=await setup();
  assert.equal((await post(fresh,s.approved)).statusCode,303);
});

test('a response missing an exact CRM session stays uncertain, withdrawal never hides the unresolved handoff',async()=>{
  const s=await callbackSetup();
  await s.bridge(async()=>({placed:true,session_id:Number(s.session)}));
  const row=await s.attempt();
  assert.equal(row.outcome,'uncertain');
  assert.equal(row.bridge_session_id,null);
  assert.equal((await post(s,{action:'withdraw',confirm:'1',revision:'3'})).statusCode,303);
  assert.match(await s.queue(),/Copper Court/);
  assert.equal((await post(s,dispositions(row,{revision:'4',resolution:'stop'}))).statusCode,303);
  assert.doesNotMatch(await s.queue(),/Copper Court/);
  assert.match((await s.b.get(s.detail)).body,/Do not call/);
});

test('renewal on a different inquiry cannot revive a pre-withdrawal transcript or call permission',async()=>{
  const s=await setup(),b=await secondCard(s);
  const session=async()=>String((await q("INSERT INTO crm_call_sessions (workspace_id,project_id,contact_id,direction,provider_call_sid,peer,status,ended_at,duration_sec) VALUES (?,?,?,'inbound',?,?,'completed',NOW(3),60)",
    [s.workspaceId,s.projectId,s.contact.id,randomUUID(),s.phone])).insertId);
  const before=await session();
  assert.equal((await post(s,{action:'withdraw',confirm:'1'})).statusCode,303);
  const after=await session();
  assert.equal((await post(b,{permission:'allowed',attest:'1',session:after})).statusCode,303);
  const stale={revision:'2',session:before,permission:'allowed',attest:'1',callback:today};
  assert.equal((await post(b,stale)).statusCode,409);
  assert.equal((await post(b,{session:before,revision:'2',transcript:'Stale request',consent:'1',reviewed:'1'})).statusCode,409);
});

test('a blocked callback can be reviewed after the card closes, without fabricating a conversation',async()=>{
  const s=await callbackSetup();
  await s.bridge(async()=>({placed:false,blocked:true}));
  const row=await s.attempt();
  assert.equal(row.outcome,'blocked');
  await q("UPDATE pm_applications SET stage='closed' WHERE workspace_id=? AND project_id=? AND id=?",s.params);
  assert.match(await s.queue(),/Copper Court/);
  const payload=dispositions(row);
  assert.equal((await post(s,{...payload,resolution:'spoke'})).statusCode,409);
  assert.equal((await post(s,payload)).statusCode,303);
  assert.doesNotMatch(await s.queue(),/Copper Court/);
  assert.equal((await s.attempt()).bridge_result,'not-placed');
  assert.doesNotMatch((await s.b.get(s.detail)).body,/Place one live call/);
});
