import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.CONTRACTOR_ONBOARDING='1';
await ensureTestDb();
const { buildApp }=await import('../src/app.js');
const { createWorkspaceWithOwner,signSession }=await import('../src/auth.js');
const { one,closePool }=await import('../src/db.js');
let app;
before(async()=>{await resetTables(); app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
const path='/onboarding/contractor';
async function start(id,trade='realty'){
  const {userId,workspaceId}=await createWorkspaceWithOwner({email:id+'@example.org',password:'owner-test-only',plan:'pro'});
  const b=createBrowser(app,{cookie:'rh_session='+signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+600000})});
  const response=await b.post(path+'/start',{trade,areas:'Lexington',name:'Pine & Co'});
  assert.equal(response.statusCode,303);
  const {id:project,domain}=await one('SELECT id, domain FROM projects WHERE workspace_id=?',[workspaceId]);
  assert.equal(domain,'');
  return {b,project,ids:[workspaceId,project]};
}
test('a new agent starts in the residential sales pipeline, with no domain, job or MLS feed',async()=>{
  const {b,project,ids}=await start('sales');
  const page=await b.get(path+'?project='+project);
  assert.ok(page.body.includes('First real estate lead'));
  assert.ok(page.body.includes('Listing preparation'));
  assert.ok(page.body.includes('vertical=realty'));
  assert.doesNotMatch(page.body,/Service address|Create first job/);
  const stage=await one(`SELECT p.book,s.name FROM crm_pipelines p JOIN crm_stages s ON s.workspace_id=p.workspace_id AND s.pipeline_id=p.id
    WHERE p.workspace_id=? AND p.project_id=? AND p.is_default=1 AND s.journey_step='under_contract'`,ids);
  assert.equal(stage.book,'realty');
  for(const route of ['territories','campaigns','strategy','market-review']){
    const url='/ros/grow/'+route+'?project='+project;
    const landing=await b.get(url);
    assert.equal(landing.statusCode,302,route);
    assert.equal(landing.headers.location,url+'&vertical=realty');
    assert.equal((await b.get(landing.headers.location)).statusCode,200);
    assert.equal((await b.get(url+'&vertical=services')).statusCode,200);
  }
  const lead={project,name:'Example lead',side:'buyer',followups:'1'};
  assert.equal((await b.post(path+'/lead',{...lead,side:'invalid'})).statusCode,400);
  const other=await start('other','hvac');
  assert.equal((await other.b.post(path+'/lead',lead)).statusCode,404);
  assert.equal((await other.b.post(path+'/lead',{...lead,project:other.project})).statusCode,409);
  assert.equal((await b.post(path+'/job',{project,address:'Street',description:'Invalid request'})).statusCode,409);
  const writes=await Promise.all([b.post(path+'/lead',lead),b.post(path+'/lead',lead)]);
  assert.deepEqual(writes.map(r=>r.statusCode).sort(),[303,409]);
  for (const [table,n] of [['field_jobs',0],['crm_contacts',1],['crm_opportunities',1],['crm_tasks',2]]) {
    const count=await one('SELECT COUNT(*) n FROM '+table+' WHERE workspace_id=? AND project_id=?',ids);
    assert.equal(Number(count.n),n,table);
  }
  const after=await b.get(path+'?project='+project);
  assert.ok(after.body.includes('Buyer consultation'));
  assert.doesNotMatch(after.body,/action="\/onboarding\/contractor\/lead"/);
});
