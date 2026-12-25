import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { q, one, closePool } = await import('../src/db.js');
const { dueBriefs } = await import('../src/ros/job-brief.js');
let app,owner,crew,scope,job,url,path,roleId;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
const plain=()=>({action:'save',revision:0,project:scope.projectId,outcome:'Finish flashing on unit 12',may_do:'Measure 25 ft',ask_first:'Extra work',deadline:'2026-01-15',cadence:'weekly'});
const priced=()=>({...plain(),outcome:'Repair $950.00, USD 150, 250 dollars',may_do:'Allowance of 1200 USD',ask_first:'Extras over $ 2,300.00 and US$1 478.22',note:'Depósito de 310 dólares'});
const read=()=>one('SELECT * FROM ros_job_brief_revisions WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY revision DESC LIMIT 1',[scope.workspaceId,scope.projectId,job]);
const save=async()=>{assert.equal((await owner.post(path,priced())).statusCode,303);};
before(async()=>{await ensureTestDb();app=await buildApp({logger:false});});
beforeEach(async()=>{
  await resetTables();
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.com',password:randomUUID(),workspaceName:'Shop',plan:'pro'});
  const {insertId:projectId}=await q('INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,?)',[workspaceId,'Shop','shop.example.com']);
  job=(await q("INSERT INTO field_jobs(workspace_id,project_id,job_code) VALUES (?,?,'SAMPLE-BRIEF')",[workspaceId,projectId])).insertId;
  const uid=(await q("INSERT INTO users(workspace_id,email,password_hash,role,email_verified_at) VALUES(?,?,?,'member',NOW())",[workspaceId,randomUUID()+'@example.com','disabled'])).insertId;
  roleId=(await q('INSERT INTO field_roles(workspace_id,name,permissions) VALUES(?,?,?)',[workspaceId,'Crew',JSON.stringify(['jobs.view','jobs.edit','jobs.assigned_only','documents.view'])])).insertId;
  await q('INSERT INTO field_user_roles(workspace_id,user_id,role_id) VALUES(?,?,?)',[workspaceId,uid,roleId]);
  await q('INSERT INTO field_job_assignments(workspace_id,project_id,job_id,user_id) VALUES(?,?,?,?)',[workspaceId,projectId,job,uid]);
  owner=session(userId,workspaceId);
  crew=session(uid,workspaceId);
  scope={workspaceId,projectId,userId:uid,canMoney:false};
  path='/ros/jobs/'+job+'/brief'; url=path+'?project='+projectId;
});
after(async()=>{await app?.close();await closePool();});

test('money-limited editors cannot replace the owner instructions with the redacted form',async()=>{
  await save();
  const page=await crew.get(url);
  assert.equal(page.statusCode,200);
  assert.match(page.body,/Repair/);
  assert.match(page.body,/value="checkin"/);
  assert.doesNotMatch(page.body,/name="outcome"/);
  const attempt=await crew.post(path,{...plain(),revision:1,outcome:'Repair $***'});
  assert.equal(attempt.statusCode,403);
  const current=await read();
  assert.equal(current.revision,1);
  assert.equal(current.outcome,priced().outcome);
});

test('masked monetary wording is consistent across brief, history, JSON and the morning pulse',async()=>{
  await save();
  const page=await crew.get(url+'&format=json');
  assert.equal(page.statusCode,200);
  const {current,history}=page.json();
  for (const row of [current,...history]) {
    const fields=[row.outcome,row.ask_first,row.may_do,row.note].join(' ');
    assert.match(fields,/Repair/);
    assert.doesNotMatch(fields,/950|150|250|1200|2,300|310|478/);
  }
  const [due]=await dueBriefs(scope,'2026-02-10');
  assert.equal(due.reason,'overdue');
  assert.equal(due.outcome,current.outcome);
  assert.equal((await owner.get(url+'&format=json')).json().current.outcome,priced().outcome);
});

test('an assigned crew check-in copies the actual stored brief, never a client replacement',async()=>{
  await save();
  const result=await crew.post(path+'?format=json',{project:scope.projectId,action:'checkin',revision:1,note:'Measured 25 ft',outcome:'Override'});
  assert.equal(result.statusCode,200);
  assert.equal(result.json().revision,2);
  const row=await read();
  assert.equal(row.outcome,priced().outcome);
  assert.equal(row.ask_first,priced().ask_first);
  assert.equal(row.note,'Measured 25 ft');
  assert.equal(row.created_by,scope.userId);
  assert.equal((await crew.post(path,{...plain(),revision:2})).statusCode,403);
});

test('money.view does not grant money.edit and plain editing still works',async()=>{
  assert.equal((await crew.post(path,plain())).statusCode,303);
  assert.match((await crew.get(url)).body,/Measure 25 ft/);
  assert.equal((await crew.post(path,{...priced(),revision:1})).statusCode,403);
  await q('UPDATE field_roles SET permissions=? WHERE workspace_id=? AND id=?',[JSON.stringify(['jobs.view','jobs.edit','money.view','documents.view']),scope.workspaceId,roleId]);
  assert.equal((await crew.post(path,{...priced(),revision:1})).statusCode,403);
  assert.equal((await owner.post(path,{...priced(),revision:1})).statusCode,303);
  assert.equal((await crew.post(path,{...plain(),revision:2})).statusCode,403);
  assert.equal((await read()).outcome,priced().outcome);
});

test('cash amounts in status notes require financial editing and an unassigned editor cannot write',async()=>{
  assert.equal((await owner.post(path,plain())).statusCode,303);
  const update={project:scope.projectId,revision:1,action:'close',note:'Approved USD 408'};
  assert.equal((await crew.post(path,update)).statusCode,403);
  await q('DELETE FROM field_job_assignments WHERE workspace_id=? AND project_id=? AND job_id=? AND user_id=?',[scope.workspaceId,scope.projectId,job,scope.userId]);
  assert.equal((await crew.post(path,{...update,note:'Finished'})).statusCode,404);
  assert.equal((await read()).revision,1);
});
