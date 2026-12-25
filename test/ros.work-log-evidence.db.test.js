import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.ROS_WORK_LOG_EVIDENCE='1';
process.env.UI_APP_LIBRARY='1';
const { buildApp }=await import('../src/app.js');
const { config }=await import('../src/config.js');
const { q, closePool }=await import('../src/db.js');
const { createWorkspaceWithOwner, signSession }=await import('../src/auth.js');
const { workLog }=await import('../src/ros/work-log.js');
let app,b,scope,pair;
before(async()=>{await ensureTestDb();app=await buildApp({logger:false});});
beforeEach(async()=>{
  await resetTables();
  const {workspaceId,userId}=await createWorkspaceWithOwner({workspaceName:'Work',email:randomUUID()+'@example.com',password:randomUUID(),plan:'pro'});
  const {insertId:projectId}=await q('INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,?)',[workspaceId,'Shop','shop.example.com']);
  scope={workspaceId,projectId,userId}; pair=[workspaceId,projectId];
  b=createBrowser(app,{cookie:'rh_session='+signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
});
after(async()=>{await app?.close();await closePool();});
const url=()=>'/ros/work-log?project='+scope.projectId;
async function message({contact=11,channel='sms',direction='outbound',status='delivered',ids=pair}={}) {
  const {insertId:conv}=await q('INSERT INTO crm_conversations(workspace_id,project_id,contact_id,channel) VALUES(?,?,?,?)',[...ids,contact,channel]);
  const {insertId:id}=await q('INSERT INTO crm_messages(workspace_id,project_id,conversation_id,channel,direction,status,body) VALUES(?,?,?,?,?,?,?)',
    [...ids,conv,channel,direction,status,'PRIVATE MESSAGE']);
  return {id,conv};
}
async function review({id,contact=11,channel='sms',kind='review'}) {
  return (await q("INSERT INTO crm_review_requests(workspace_id,project_id,contact_id,channel,due_at,status,last_message_id,kind) VALUES(?,?,?,?,NOW(),'drafted',?,?)",
    [...pair,contact,channel,id,kind])).insertId;
}
const feed=async (query={})=>(await workLog(scope,query,true)).rows;

test('a delivery for another customer cannot confirm a review, hide a text or reveal contact details',async()=>{
  const sent=await message({contact:12});
  await review(sent);
  const [row]=await feed({kind:'review'});
  assert.equal(row.state,'attention');
  assert.match(row.result,/Receipt mismatch/);
  assert.equal((await feed({kind:'text'})).length,1);
  assert.equal((await feed({kind:'review',state:'confirmed'})).length,0);
  const page=await b.get(url()+'&state=attention');
  assert.equal(page.statusCode,200);
  assert.match(page.body,/Receipt mismatch/);
  assert.match(page.body,/Why this status/);
  assert.doesNotMatch(page.body,/PRIVATE MESSAGE/);
  const csv=await b.get(url()+'&format=csv&kind=review');
  assert.match(csv.body,/Receipt mismatch/);
  assert.match(csv.body,/evidence/);
  assert.doesNotMatch(csv.body,/PRIVATE MESSAGE|Delivered/);
});

test('wrong channel, inbound and cross-project receipts never prove a review was delivered',async()=>{
  await review(await message({channel:'email'}));
  await review(await message({direction:'inbound'}));
  const {insertId:other}=await q('INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,?)',[pair[0],'Other','other.example.com']);
  await review(await message({ids:[pair[0],other]}));
  const rows=await feed({kind:'review'});
  assert.equal(rows.length,3);
  for (const r of rows) {
    assert.equal(r.state,'attention');
    assert.match(r.result,/Receipt mismatch/);
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE MESSAGE|other.example/);
  }
});

test('a same-contact outbound receipt is counted once and a referral remains visible as a separate text',async()=>{
  const sent=await message({status:'sent'});
  await review(sent);
  await review({...await message({contact:14}),contact:14,kind:'referral'});
  const [before]=await feed({kind:'review'});
  assert.equal(before.state,'waiting');
  assert.match(before.evidence,/No delivery receipt/);
  await q("UPDATE crm_messages SET provider_response='delivered' WHERE workspace_id=? AND project_id=? AND id=?",[...pair,sent.id]);
  const [after]=await feed({kind:'review'});
  assert.equal(after.state,'confirmed');
  assert.match(after.evidence,new RegExp('Message #'+sent.id+'\\b'));
  assert.equal(after.result,'Delivered');
  assert.equal((await feed({kind:'text'})).length,1);
  const page=await b.get(url()+'&kind=review&state=confirmed');
  assert.match(page.body,/Delivery receipt/);
  assert.doesNotMatch(page.body,/PRIVATE MESSAGE/);
});

test('mismatched AI conversation links cannot hide an outbound text and a missing receipt stays unconfirmed',async()=>{
  const sent=await message();
  await q("INSERT INTO crm_ai_suggestions(workspace_id,project_id,conversation_id,inbound_message_id,draft_message_id,kind,status,body) VALUES (?,?,?,101,?,'followup','sent','PRIVATE')",
    [...pair,sent.conv+1,sent.id]);
  assert.equal((await feed({kind:'text'})).length,1);
  assert.equal((await feed({kind:'followup'}))[0].state,'attention');
  await q("UPDATE crm_ai_suggestions SET draft_message_id=NULL WHERE workspace_id=? AND project_id=?",pair);
  assert.equal((await feed({kind:'followup'}))[0].state,'waiting');
});

test('an execution with zero actions cannot be verified and a call record does not prove a booking',async()=>{
  await q("INSERT INTO field_receptionist_calls(workspace_id,project_id,provider_call_sid,status,transcript) VALUES (?,?,'PRIVATE','completed','PRIVATE')",pair);
  await q("INSERT INTO seo_verification_runs(workspace_id,project_id,plan_id,target_url,overall_status,passed_count,failed_count,checks_json) VALUES(?,?,1,'PRIVATE','pass',0,0,'[]')",pair);
  const rows=await feed();
  const call=rows.find(r=>r.kind==='call');
  assert.equal(call.state,'confirmed');
  assert.match(call.evidence,/Call status/);
  assert.doesNotMatch(call.evidence,/booked/i);
  assert.equal(rows.find(r=>r.kind==='seo').state,'attention');
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE/);
  assert.equal((await workLog(scope,{},false)).rows.some(r=>r.kind==='seo'),false);
});

test('evidence off keeps the existing valid feed, HTML and CSV shape',async()=>{
  const saved=config.rosWorkLogEvidence;
  try {
    config.rosWorkLogEvidence=false;
    await review(await message());
    const [row]=await feed();
    assert.equal(row.state,'confirmed');
    assert.equal(Object.hasOwn(row,'evidence'),false);
    assert.doesNotMatch((await b.get(url())).body,/Why this status/);
    assert.doesNotMatch((await b.get(url()+'&format=csv')).body,/evidence/);
  } finally {config.rosWorkLogEvidence=saved;}
});
