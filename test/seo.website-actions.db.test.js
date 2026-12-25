import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {buildApp}=await import('../src/app.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps,APP_KEYS}=await import('../src/entitlements.js');
const {readWebsiteHealth,saveWebsiteAction}=await import('../src/seo/website-actions.js');
let app,scope,other,owner,member,url,site,action;
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
  const {workspaceId:wid,userId}=await createWorkspaceWithOwner({email:'health@example.org',password:'temporary1!test',workspaceName:'Workshop',plan:'internal'});
  await setWorkspaceApps(wid,APP_KEYS);
  const partner=await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Partner','disabled','member')",[wid,'member@example.org']);
  const open=uid=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
  owner=open(userId); member=open(partner.insertId);
  const create=async name=>({workspaceId:wid,userId,projectId:(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'hill.example')",[wid,name])).insertId});
  scope=await create('One'); other=await create('Two');
  url='/ros/grow/website-health?project='+scope.projectId;
  site=(await readWebsiteHealth(scope)).sites[0].key;
  action={site,check:'speed',action:'queue',confirm:true,revision:0,note:'=5+4 <tag>',due:'2022-04-12'};
});
after(async()=>{await app?.close();await closePool();});
test('health list and manual actions require an owner, matching site, project, and valid dates',async()=>{
  const page=await owner.get(url);
  assert.equal(page.statusCode,200,page.body.slice(0,130));
  assert.match(page.body,/Website health/);
  assert.match(page.headers['cache-control'],/no-store/);
  assert.equal((await member.get(url)).statusCode,403);
  assert.equal((await member.post(url,{project:scope.projectId,...action})).statusCode,403);
  assert.equal((await owner.post(url,{project:other.projectId,...action})).statusCode>=400,true);
  for(const change of [{confirm:false},{due:'2025-02-29'},{due:'0000-01-01'},{note:'x'.repeat(501)},{status:'done'},{revision:-1},{check:'constructor'},{site:'a'.repeat(24)},{action:'start'}]){
    await assert.rejects(saveWebsiteAction(scope,{...action,...change}),e=>[400,404,409].includes(e.statusCode));
  }
  await assert.rejects(saveWebsiteAction({...scope,workspaceId:scope.workspaceId+99},action),{statusCode:404});
  assert.equal((await readWebsiteHealth(scope)).summary.open,0);
});
test('concurrent submissions create just one manual SEO action and other projects cannot see it',async()=>{
  const results=await Promise.allSettled([saveWebsiteAction(scope,action),saveWebsiteAction(scope,action)]);
  assert.deepEqual(results.map(r=>r.reason?.statusCode||200).sort(),[200,409]);
  const {summary,sites}=await readWebsiteHealth(scope);
  assert.equal(summary.open,1);assert.equal(summary.overdue,1);
  const task=sites[0].checks.find(c=>c.id==='speed').task;
  assert.equal(task.revision,1);assert.equal(task.note,action.note);
  assert.equal((await readWebsiteHealth(other)).summary.open,0);
  await assert.rejects(saveWebsiteAction(other,action),{statusCode:404});
  const rows=await q("SELECT * FROM va_seo_action_queue WHERE workspace_id=? AND project_id=? AND action_type='website_health'",[scope.workspaceId,scope.projectId]);
  assert.equal(rows.length,1);assert.equal(rows[0].auto_publish,0);assert.equal(rows[0].status,'queued');
  assert.ok(!JSON.stringify(rows).includes('<tag>'));
  const page=await owner.get(url+'&filter=overdue');
  assert.match(page.body,/&lt;tag&gt;/); assert.doesNotMatch(page.body,/<tag>/);
  assert.match((await owner.get(url+'&format=csv')).body,/'=5\+4/);
  assert.equal((await owner.get(url+'&format=json')).json().summary.open,1);
});
test('working, closing and reopening a fix retains evidence and checks revisions',async()=>{
  const change=(name,revision,extra={})=>owner.post(url+'&format=json',{site,check:'speed',action:name,revision,project:scope.projectId,confirm:'1',...extra});
  const start=await change('start',1);
  assert.equal(start.statusCode,200,start.body.slice(0,160));
  assert.equal(start.json().action.status,'in_progress');
  assert.equal(start.json().action.due,action.due);
  assert.equal((await change('resolve',1)).statusCode,409);
  assert.equal((await change('update',2,{due:'',note:''})).json().action.due,null);
  assert.equal((await change('resolve',3)).json().action.status,'resolved');
  assert.equal((await change('dismiss',4)).statusCode,409);
  const report=await readWebsiteHealth(scope);
  assert.equal(report.summary.open,0);
  assert.equal(report.sites[0].checks.find(c=>c.id==='speed').status,'unknown');
  assert.equal((await change('reopen',4)).json().action.status,'queued');
  assert.equal((await change('dismiss',5)).json().action.status,'dismissed');
  const log=await one('SELECT COUNT(*) AS total FROM website_health_action_events WHERE workspace_id=? AND project_id=?',[scope.workspaceId,scope.projectId]);
  assert.equal(Number(log.total),6);
});

test('an owner can close a retired task after the business domain changes',async()=>{
  const reopen=await owner.post(url,{project:String(scope.projectId),...action,action:'reopen',revision:'6',confirm:'1'});
  assert.equal(reopen.statusCode,303);
  assert.ok(reopen.headers.location.startsWith(url+'&filter=all&saved=1#health-'));
  const {setView}=await import('../src/ui/library.js');
  await setView(scope.workspaceId,scope.userId,'classic');
  const home=await owner.get('/overview?project='+scope.projectId);
  assert.equal(home.statusCode,200);
  assert.match(home.body,/Website fixes · 1 open · 1 overdue/);
  const grow=await owner.get('/ros/grow?project='+scope.projectId);
  assert.match(grow.body,/1 open · 1 overdue/);
  await q("UPDATE projects SET domain='new.example' WHERE workspace_id=? AND id=?",[scope.workspaceId,scope.projectId]);
  const report=await readWebsiteHealth(scope);
  assert.equal(report.retired.length,1);
  assert.equal(report.retired[0].site,site);
  assert.ok(report.sites.every(s=>s.checks.every(c=>!c.task)));
  const stale=await owner.post(url,{project:scope.projectId,...action,action:'update',revision:7});
  assert.equal(stale.statusCode,404);
  assert.match(stale.body,/Website check no longer available/);
  assert.equal((await saveWebsiteAction(scope,{...action,action:'dismiss',revision:7})).action.status,'dismissed');
  assert.equal((await readWebsiteHealth(scope)).summary.open,0);
});

test('the owner can queue in Classic and start the same fix in ROS on a 360px screen',async()=>{
  const {launchPhone}=await import('../scripts/lib/cdp-phone.mjs');
  const {setView}=await import('../src/ui/library.js');
  const {config}=await import('../src/config.js');
  const previous=config.appUrl;
  const page=await launchPhone({width:360,height:760,scale:1});
  try {
    const origin=await app.listen({host:'127.0.0.1',port:0});
    config.appUrl=origin;
    await page.setCookies(origin,{rh_session:signSession({uid:scope.userId,wid:scope.workspaceId,sv:0,exp:Date.now()+3600000})});
    for(const view of ['classic','app']){
      await setView(scope.workspaceId,scope.userId,view);
      await page.open(origin+'/ros/grow/website-health?project='+other.projectId,200);
      const classic=view==='classic';
      assert.equal(await page.evaluate('!!document.querySelector(\'[data-shell="'+(classic?'classic':'ros')+'"]\')'),true);
      const target='[data-health-check="speed"]';
      const ready=await page.evaluate(`(()=>{
        const el=document.querySelector('${target}');
        el.querySelector('details').open=true;
        const note=el.querySelector('textarea');
        if(${classic}) note.value='Confirm on mobile';
        return [note.value,document.documentElement.scrollWidth<=innerWidth+1,!!el.querySelector('[name=_csrf]')];
      })()`);
      assert.deepEqual(ready,['Confirm on mobile',true,true]);
      const loaded=page.waitForEvent('Page.loadEventFired');
      await page.evaluate(`document.querySelector('${target} [value="${classic?'queue':'start'}"]').click()`);
      await loaded;
      assert.equal(await page.evaluate("document.querySelector('[data-health-check=speed] .wh-task strong')?.textContent"),classic?'Queued':'In progress');
    }
  } finally {
    config.appUrl=previous;
    await page.close();
    app.server.closeIdleConnections?.();
  }
});
