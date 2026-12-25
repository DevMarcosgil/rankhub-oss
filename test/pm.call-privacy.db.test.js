import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ensureTestDb,resetTables} from './helpers.js';
await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {businessDay}=await import('../src/field/store.js');
const {createWorkspaceWithOwner}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,readProperty}=await import('../src/pm/properties.js');
const {updateApplication,binding}=await import('../src/pm/applications.js');
const {callDetails,logCall}=await import('../src/pm/leasing-calls.js');
const {seal}=await import('../src/vault.js');
before(resetTables);
after(closePool);

const today=businessDay().date;
const excerpt={transcript:'Afternoon tour requested.',consent:'1',reviewed:'1'};
const cb={permission:'allowed',attest:'1',callback:today};
const manual={action:'log',revision:'1',direction:'inbound',day:today,minutes:'3',outcome:'answered',permission:'unknown'};

async function fixture(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',
    password:'longenough123',workspaceName:'Test rentals',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Calls','')",[workspaceId])).insertId;
  const s={workspaceId,projectId,userId},ids=[workspaceId,projectId];
  const {id}=await createProperty(s,{name:'North Court',unit_labels:'A\nB'});
  const units=(await readProperty(s,id)).units;
  const email=randomUUID()+'@example.org',phone='+15025550124',name='Example Guest';
  const contact=await createContactTx(s,{name,email,phone});
  async function card(unit){
    const {id}=await updateApplication({scope:s,input:{action:'create',unit:String(unit.id),source:'search',due:today,
      step:'contact',name,email}});
    const person=await one('SELECT id FROM pm_applicants WHERE workspace_id=? AND project_id=? AND application_id=?',[...ids,id]);
    await q('UPDATE pm_applicants SET answers_sealed=?,consented_at=NOW(3) WHERE workspace_id=? AND project_id=? AND id=?',
      [JSON.stringify(seal({phone},binding(s,person.id))),...ids,person.id]);
    return String(id);
  }
  const a=await card(units[0]),b=await card(units[1]);
  const session=String((await q(`INSERT INTO crm_call_sessions(workspace_id,project_id,contact_id,direction,
    provider_call_sid,peer,status,ended_at,duration_sec) VALUES (?,?,?,'inbound',?,?,'completed',NOW(3),120)`,
    [...ids,contact.id,randomUUID(),phone])).insertId);
  await q(`INSERT INTO crm_ai_calls(workspace_id,project_id,contact_id,provider,provider_call_id,direction,from_number,started_at,duration_s,transcript)
    SELECT workspace_id,project_id,contact_id,'twilio',provider_call_sid,'in',peer,started_at,duration_sec,'Private test conversation'
    FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND id=?`,[...ids,session]);
  const log=(fields,admin=true)=>logCall(s,{...manual,card:a,...fields},admin);
  const suppress=id=>q(`INSERT INTO crm_consent(workspace_id,project_id,contact_id,channel,address,status,source)
    VALUES (?,?,?,'call','(502) 555-0124','revoked','test')`,[...ids,id]);
  return {s,ids,a,b,contact,session,log,suppress};
}

test('clearing a guest removes the transcript and call identifiers without reopening its conversation on another matching card',async()=>{
  const {s,ids,a,b,session,log}=await fixture();
  assert.equal((await callDetails(s,b,true)).sessions[0].hasDraft,true);
  await log({...excerpt,session});
  assert.equal((await callDetails(s,b,true)).sessions.length,0);
  const bridge=await q(`INSERT INTO pm_leasing_calls(workspace_id,project_id,property_id,application_id,session_key,
    called_on,direction,duration_sec,outcome,permission,created_by,party_key,bridge_session_id,bridge_line_id)
    SELECT workspace_id,project_id,property_id,application_id,'bridge-review',called_on,'bridge',0,'placed','unknown',
      created_by,REPEAT('a',64),4242,42 FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND application_id=?`,
    [...ids,a]);
  await updateApplication({scope:s,input:{action:'close',card:a,revision:'2',reason:'other'}});
  await updateApplication({scope:s,rights:{admin:true},input:{action:'redact',card:a,revision:'3',confirm:'1'}});
  await assert.rejects(callDetails(s,a,true),{statusCode:404});
  assert.equal((await callDetails(s,b,true)).sessions.length,0);
  await assert.rejects(callDetails(s,b,true,{session,consent:'1',revision:'1'}),{statusCode:404});
  await assert.rejects(log({card:b,session}),{statusCode:409});
  const row=await one(`SELECT session_key,bridge_session_id,bridge_line_id,party_key,transcript_sealed
    FROM pm_leasing_calls WHERE workspace_id=? AND project_id=? AND application_id=? AND direction='inbound'`,[...ids,a]);
  assert.match(row.session_key,/^erased-v1-[a-z0-9_-]{43}$/i);
  for(const field of ['bridge_session_id','bridge_line_id','party_key','transcript_sealed'])assert.equal(row[field],null);
  const cleared=await one(`SELECT session_key,bridge_session_id,bridge_line_id,party_key FROM pm_leasing_calls
    WHERE workspace_id=? AND project_id=? AND id=?`,[...ids,bridge.insertId]);
  assert.deepEqual([cleared.session_key,cleared.bridge_session_id,cleared.bridge_line_id,cleared.party_key],
    ['erased-'+bridge.insertId,null,null,null]);
});

test('an excerpt needs an actual conversation, manager review and a current verified contact',async()=>{
  const {s,ids,a,contact,log}=await fixture();
  await assert.rejects(log(excerpt,false),{statusCode:403});
  await assert.rejects(log({...excerpt,minutes:'0'}),{statusCode:409});
  await q('UPDATE crm_contacts SET archived_at=NOW(3) WHERE workspace_id=? AND project_id=? AND id=?',[...ids,contact.id]);
  await assert.rejects(log(excerpt),{statusCode:409});
  await log({outcome:'missed',minutes:'0'});
  assert.equal((await callDetails(s,a,true)).calls[0].excerpt,null);
});

test('an opt-out blocks both manual and linked excerpts even if the draft marker is omitted',async()=>{
  const {s,a,contact,suppress,session,log}=await fixture();
  assert.equal((await callDetails(s,a,true,{session,consent:'1',revision:'1'})).preview.id,Number(session));
  await suppress(contact.id);
  await assert.rejects(log({...excerpt,session}),{statusCode:409});
  await assert.rejects(log(excerpt),{statusCode:409});
  await log({session});
});

test('existing excerpts stay sealed when phone consent or CRM access is lost',async()=>{
  const {s,a,contact,suppress,log}=await fixture();
  await log(excerpt);
  assert.equal((await callDetails(s,a,true)).calls[0].excerpt,excerpt.transcript);
  assert.equal((await callDetails(s,a,false)).calls[0].excerpt,null);
  await suppress(contact.id);
  assert.equal((await callDetails(s,a,true)).calls[0].excerpt,null);
});

test('another contact changing phone numbers does not lift the original destination opt-out',async()=>{
  const {s,a,suppress,log}=await fixture();
  const other=await createContactTx(s,{name:'Different contact',email:randomUUID()+'@example.org',phone:'+15025550125'});
  await suppress(other.id);
  assert.equal((await callDetails(s,a,true)).allowed,false);
  await assert.rejects(log(cb),{statusCode:409});
});

test('a suppressed destination applies only within the same project',async()=>{
  const {s,ids,a,log}=await fixture();
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sibling','')",[s.workspaceId])).insertId;
  const suppress=async scope=>{
    const other=await createContactTx(scope,{name:'Another guest',email:randomUUID()+'@example.org',phone:'+15025550126'});
    await q(`INSERT INTO crm_consent(workspace_id,project_id,contact_id,channel,address,status,suppressed,source)
      VALUES (?,?,?,'call','+15025550124','granted',1,'test')`,[scope.workspaceId,scope.projectId,other.id]);
  };
  await suppress({...s,projectId});
  assert.equal((await callDetails(s,a,true)).allowed,true);
  await log(excerpt);
  await suppress(s);
  assert.equal((await callDetails(s,a,true)).calls[0].excerpt,null);
  await assert.rejects(log({...cb,revision:'2'}),{statusCode:409});
  assert.ok((await one(`SELECT transcript_sealed FROM pm_leasing_calls WHERE workspace_id=? AND project_id=?
    AND application_id=?`,[...ids,a])).transcript_sealed);
});

test('an impossible or future call cannot establish renewed permission by direct submission',async()=>{
  const {s,a,ids,session,log}=await fixture();
  await log({action:'withdraw',confirm:'1'});
  await q(`UPDATE crm_call_sessions SET started_at=DATE_ADD(NOW(3),INTERVAL 30 SECOND),ended_at=DATE_ADD(NOW(3),INTERVAL 31 SECOND)
    WHERE workspace_id=? AND project_id=? AND id=?`,[...ids,session]);
  await assert.rejects(log({...cb,session,revision:'2'}),{statusCode:404});
  await q(`UPDATE crm_call_sessions SET started_at=NOW(3),ended_at=DATE_SUB(NOW(3),INTERVAL 1 SECOND)
    WHERE workspace_id=? AND project_id=? AND id=?`,[...ids,session]);
  assert.equal((await callDetails(s,a,true)).sessions.length,0);
  await assert.rejects(log({session,revision:'2'}),{statusCode:404});
});
