import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ensureTestDb,resetTables} from './helpers.js';
await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {tx}=await import('../src/crm/store.js');
const {sessionEvidence}=await import('../src/pm/callback-session.js');

const scope={workspaceId:101,projectId:202,userId:303};
const attempt={contactId:401,phone:'+15025550175',lineId:501,staffId:601};
before(async()=>{
  await resetTables();
  const {stamp}=await one('SELECT DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 MINUTE) stamp');
  attempt.createdAt=new Date(stamp.getTime()+438);
});
after(async()=>closePool());

async function session(status,{started=attempt.createdAt,ended=null,direction='outbound',voicemail=0,peer=attempt.phone}={}){
  const row=await q(`INSERT INTO crm_call_sessions
    (workspace_id,project_id,contact_id,number_id,requested_by,direction,provider_call_sid,status,peer,started_at,
     ended_at,is_voicemail,duration_sec,recording_url,note)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,23,'https://invalid.example/private','Private note')`,
  [scope.workspaceId,scope.projectId,attempt.contactId,attempt.lineId,attempt.staffId,direction,randomUUID(),
    status,peer,started,ended,voicemail]);
  return row.insertId;
}
const read=(sessionId,change={},s=scope)=>sessionEvidence({get:one},s,{...attempt,sessionId,...change});
const afterClaim=ms=>new Date(attempt.createdAt.getTime()+ms);

test('only the exact tenant, outward call, phone, line, contact, requester and claim time match',async()=>{
  const id=await session('ringing');
  const expected={id,state:'ringing',label:'CRM reports ringing',ended:false};
  assert.deepEqual(await read(id),expected);
  assert.deepEqual(await tx(db=>sessionEvidence(db,scope,{...attempt,sessionId:String(id)},true)),expected);
  for(const mismatch of [{workspaceId:111},{projectId:222}])assert.equal(await read(id,{},{...scope,...mismatch}),null);
  for(const mismatch of [{lineId:502},{contactId:402},{phone:'+15025550176'},{staffId:scope.userId},
    {createdAt:afterClaim(1)},{sessionId:'0'},{sessionId:[id]},{lineId:null},{contactId:null},{phone:null},
    {phone:['+15025550175']},{staffId:0},{createdAt:null},{createdAt:new Date('invalid')}]){
    assert.equal(await read(id,mismatch),null);
  }
  assert.equal(await read(await session('ringing',{direction:'inbound'})),null);
  assert.equal(await read(await session('ringing',{peer:attempt.phone+' '})),null);
  assert.equal(await read(await session('ringing',{started:afterClaim(-1)})),null);
  assert.equal(await read(await session('ringing',{started:afterClaim(3600000)})),null);
  assert.equal(await read(id+9999),null);
});

test('terminal evidence requires an actual end and never asserts a conversation',async()=>{
  const ended=afterClaim(23000);
  for(const state of ['completed','busy','no-answer','failed','canceled','voicemail']){
    const id=await session(state,{ended,voicemail:state==='voicemail'?1:0});
    const evidence=await read(id);
    assert.equal(evidence.id,id);
    assert.equal(evidence.state,state);
    assert.equal(evidence.ended,true);
    assert.match(evidence.label,/CRM/);
    assert.doesNotMatch(evidence.label,/spoke|answered|successful|connected|conversation confirmed/i);
    assert.deepEqual(Object.keys(evidence).sort(),['ended','id','label','state']);
    assert.doesNotMatch(JSON.stringify(evidence),/Private|invalid\.example|provider|1502555/i);
  }
  const voicemail=await read(await session('completed',{ended,voicemail:1}));
  assert.equal(voicemail.state,'voicemail');
  assert.equal(voicemail.ended,true);
});

test('nonterminal, stale or inconsistent evidence cannot be treated as a finished attempt',async()=>{
  const live=await read(await session('in-progress'));
  assert.equal(live.state,'in-progress');
  assert.equal(live.ended,false);
  for(const id of [
    await session('failed'),await session('completed'),
    await session('ringing',{ended:afterClaim(1)}),
    await session('completed',{ended:afterClaim(-1)}),
    await session('completed',{ended:afterClaim(3600000)}),
    await session('private-status',{ended:afterClaim(1)}),
  ]){
    const evidence=await read(id);
    assert.equal(evidence.state,'unknown');
    assert.equal(evidence.ended,false);
    assert.doesNotMatch(JSON.stringify(evidence),/private-status/);
  }
});
