import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
for (const flag of ['TAB','RUNTIME','BRIEF','WORKLOG','POLICY','KEYS','DELEGATE']) process.env['HARNESS_' + flag] = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'controls-test-key';
const {dbAvailable, resetTables, createBrowser} = await import('./helpers.js');
const ok = await dbAvailable();
const {buildApp} = await import('../src/app.js');
const {q, one, closePool} = await import('../src/db.js');
const {createWorkspaceWithOwner, signSession} = await import('../src/auth.js');
const {setWorkspaceApps} = await import('../src/entitlements.js');
const {assertHarnessActive} = await import('../src/harness/controls.js');
let app;
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({logger:false});
});
after(async () => { await app?.close(); await closePool(); });

test('owner can stop in Classic and resume in ROS, preserving cutoff and rejecting stale forms', async () => {
  const {workspaceId,userId} = await createWorkspaceWithOwner({email:'controls@example.com', password:'longenough123', workspaceName:'Controls', plan:'agency'});
  await setWorkspaceApps(workspaceId,['seo','crm','field','books','concierge','pm']);
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',[workspaceId,'Controls','controls.example'])).insertId);
  const session = signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+600000});
  const browser = createBrowser(app,{cookie:'rh_session='+session});
  const classic = '/harness/controls?project='+projectId;
  const ros = '/ros'+classic;
  const ctx = {workspaceId,projectId};
  const stopped = await browser.post(classic,{kind:'all',mode:'stop'});
  assert.equal(stopped.statusCode,303);
  assert.doesNotMatch(stopped.headers.location,/error=/);
  await assert.rejects(assertHarnessActive(ctx), {code:'harness_paused',permanent:true});
  const page = await browser.get('/ros/harness?project='+projectId);
  assert.equal(page.statusCode,200);
  assert.ok(await one("SELECT id FROM harness_work_log WHERE workspace_id=? AND project_id=? AND tool='harness/page' AND state='read'",[workspaceId,projectId]));
  assert.match(page.body,/Stopped · All AI dispatch/);
  const first = await one("SELECT revision FROM harness_controls WHERE workspace_id=? AND project_id=0 AND kind='all'",[workspaceId]);
  await browser.post(classic,{kind:'all',mode:'stop'});
  const stale = await browser.post(ros,{kind:'all',mode:'resume',revision:first.revision});
  assert.equal(stale.statusCode,303,stale.body.slice(0,180));
  assert.match(stale.headers.location,/error=/);
  await assert.rejects(assertHarnessActive(ctx), {code:'harness_paused',permanent:true});
  const fresh = await browser.post(ros,{kind:'all',mode:'resume',revision:Number(first.revision)+1});
  assert.doesNotMatch(fresh.headers.location,/error=/);
  await assertHarnessActive(ctx);
  await assert.rejects(assertHarnessActive({...ctx,startedAt:new Date(0)}), {code:'harness_paused',permanent:true});
  assert.match(page.body, /value="tool:field\/board"/);
  await browser.post(ros,{selection:'tool:field/board',mode:'pause'});
  await assert.rejects(assertHarnessActive({...ctx,tool:'field/board'}), {code:'harness_paused',permanent:false});
  await assertHarnessActive({...ctx,tool:'harness/brief'});
  assert.equal((await browser.post(classic+'&project_id=5',{kind:'all',mode:'pause'})).statusCode,404);
  assert.equal((await browser.post('/harness/controls?project=999999999',{kind:'all',mode:'pause'})).statusCode,404);
  const events = await q("SELECT state FROM harness_work_log WHERE workspace_id=? AND project_id=? AND tool='harness/controls'", [workspaceId,projectId]);
  assert.equal(events.length,4);
  const {createKey} = await import('../src/api/keys.js');
  const key = await createKey({workspaceId,userId,scopes:['read','role:Estimator']});
  const run = await q("INSERT INTO harness_delegated_runs (workspace_id,project_id,title,status) VALUES (?,?,'Waiting job','waiting')",[workspaceId,projectId]);
  const runId = Number(run.insertId);
  const classicPage = await browser.get('/harness?project='+projectId);
  assert.equal(classicPage.statusCode,200);
  assert.ok(!classicPage.body.includes(key.raw));
  for (const selection of ['key:'+key.id, 'role:estimator', 'run:'+runId]) {
    assert.ok(classicPage.body.includes('value="'+selection+'"'),selection);
    const response = await browser.post(classic,{selection,mode:'stop'});
    assert.equal(response.statusCode,303);
    assert.doesNotMatch(response.headers.location,/error=/);
  }
  for (const target of [{apiKeyId:key.id},{roleId:'Estimator'},{runId}]) {
    await assert.rejects(assertHarnessActive({...ctx,...target}), {code:'harness_paused',permanent:true});
  }
  const result = await one('SELECT status FROM harness_delegated_runs WHERE workspace_id=? AND project_id=? AND id=?',[workspaceId,projectId,runId]);
  assert.equal(result.status,'stopped');
  await assertHarnessActive(ctx);
  const managed = await q(`INSERT INTO harness_delegated_runs (workspace_id,project_id,title,request,actor_json,envelope_id)
    VALUES (?,?,'Review estimates','private-request',?,59)`,[workspaceId,projectId,JSON.stringify({operations:[{body:'private-args'}]})]);
  const pending = await q(`INSERT INTO harness_approvals (workspace_id,project_id,tool,requester_json,envelope_id,expires_at)
    VALUES (?,?,'crm/tasks',?,59,DATE_ADD(NOW(),INTERVAL 1 HOUR))`, [workspaceId,projectId,JSON.stringify({delegated_run_id:managed.insertId})]);
  const item = (id,n,status,receipt) => q(`INSERT INTO harness_delegated_items
    (workspace_id,project_id,run_id,ordinal,status,evidence_json) VALUES (?,?,?,?,?,?)`,
    [workspaceId,projectId,id,n,status,JSON.stringify(receipt)]);
  await item(managed.insertId,1,'done',{verified:true,resource_id:745,operation:'crm/tasks.create'});
  await item(managed.insertId,2,'in_progress',{approval_id:pending.insertId});
  await item(runId,1,'done',{verified:true,resource_id:788,operation:'crm/tasks.create'});
  for (const path of ['/harness','/ros/harness']) {
    const page = await browser.get(path+'?project='+projectId);
    assert.equal(page.statusCode,200);
    const panel = page.body.split('Recent delegated work</h2>')[1]?.split('</section>')[0] || '';
    assert.match(panel,/Review estimates/);
    assert.match(panel,/Managed · running · 1 of 2 verified/);
    assert.match(panel,/Task #745/);
    assert.ok(panel.includes('Approval #'+pending.insertId+' pending'));
    assert.match(panel,/Manual · stopped · 1 of 1 reported/);
    assert.match(panel,/Stopped by the owner/);
    assert.doesNotMatch(panel,/private-request|private-args|Task #788/);
  }
});
