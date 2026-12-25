// Run on a disposable database with CHROME set. Drive the two real SSR shells.
// Only the provider response is a fixture. The job queue and CRM use MariaDB.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
for(const flag of ['TAB','RUNTIME','GOALS','BRIEF','WORKLOG','POLICY','KEYS','ORG','DELEGATE','SOPS','CUSTOM_TOOLS']) process.env['HARNESS_'+flag]='1';
process.env.ROS_FULL_SUITE='1';
process.env.HARNESS_SIGNING_KEY=randomUUID();
process.env.VAULT_MASTER_KEY=randomUUID();

test('owner connects on a phone, submits on ROS and sees a verified result after a real queue drain',
  {skip:!process.env.CHROME},async t=>{
  const {dbAvailable,resetTables}=await import('./helpers.js');
  assert.ok(await dbAvailable());
  const {buildApp}=await import('../src/app.js');
  const {q,one,closePool}=await import('../src/db.js');
  const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
  const {setWorkspaceApps}=await import('../src/entitlements.js');
  const {launchPhone}=await import('../scripts/lib/cdp-phone.mjs');
  const {tick}=await import('../src/jobs.js');
  const {config}=await import('../src/config.js');
  const app=await buildApp({logger:false});
  t.after(async()=>{await app.close();await closePool();});
  await resetTables();
  const {workspaceId:ws,userId:uid}=await createWorkspaceWithOwner({
    email:randomUUID()+'@example.com',password:'longenough123',workspaceName:'Sample Roofing',plan:'agency'});
  await setWorkspaceApps(ws,['seo','crm','field','books','concierge','pm']);
  const pid=Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Service','demo.example')",[ws])).insertId);
  const cid=Number((await q("INSERT INTO crm_contacts(workspace_id,project_id,name) VALUES (?,?,'Pat')",[ws,pid])).insertId);
  const session=signSession({uid,wid:ws,sv:0,exp:Date.now()+600000});
  await app.listen({port:0,host:'127.0.0.1'});
  const base='http://127.0.0.1:'+app.server.address().port;
  config.appUrl=base;
  const apiKey='test-'+randomUUID();
  async function visit(prefix,width,act) {
    const b=await launchPhone({width,height:844,mobile:width===390,scale:1});
    try {
      await b.setCookies(base,{rh_session:session,rh_project:pid});
      const metrics=await b.open(base+prefix+'/harness?project='+pid);
      assert.equal(metrics.overflow,false,JSON.stringify(metrics.offenders).slice(0,200));
      assert.equal(await b.evaluate("!!document.querySelector('#ai-goal')"),true);
      assert.equal(await b.evaluate("document.body.innerText.includes('Manage custom tools')"),true);
      await act(b);
    } finally {await b.close();}
  }
  async function click(b,mode) {
    const loaded=b.waitForEvent('Page.loadEventFired');
    await b.evaluate("document.querySelector('#ai-goal button[value="+mode+"]').click()");
    await loaded;
    assert.equal(await b.evaluate("location.search.includes('saved=1')"),true);
    assert.equal(await b.evaluate("document.documentElement.outerHTML.includes("+JSON.stringify(apiKey)+")"),false);
  }
  await visit('',390,async b=>{
    await b.evaluate(`(()=>{const f=document.querySelector('#ai-goal input[name=api_key]').form;
      f.elements.api_key.value=${JSON.stringify(apiKey)};f.elements.cap.value='10';f.elements.consent.checked=true;})()`);
    await click(b,'connect');
  });
  await visit('/ros',1280,async b=>{
    await b.evaluate(`(()=>{const f=document.querySelector('#ai-goal textarea').form;
      f.elements.contact_id.value='${cid}';f.elements.goal.value='Create a task to inspect the roof';})()`);
    await click(b,'submit');
  });
  let calls=0;
  const original=globalThis.fetch;
  try {
    globalThis.fetch=async(url,init)=>{
      assert.equal(url,'https://api.openai.com/v1/responses');
      assert.ok(init.headers.authorization==='Bearer '+apiKey);
      calls++;
      const text=JSON.stringify({blocked:'',tasks:[{operation:'crm/tasks.create',title:'Inspect the roof',contact_id:cid,due_date:null}]});
      return new Response(JSON.stringify({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text}]}],
        usage:{input_tokens:400,output_tokens:65}}),{headers:{'content-type':'application/json'}});
    };
    for(let i=0;i<4;i++) assert.equal((await tick()).failed,0);
  } finally {globalThis.fetch=original;}
  assert.equal(calls,1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND contact_id=?',[ws,pid,cid])).n),1);
  await visit('',390,async b=>{
    assert.equal(await b.evaluate("document.body.innerText.includes('Verified complete')"),true);
    assert.equal(await b.evaluate("document.querySelector('#ai-goal').innerText.includes('Inspect the roof')"),true);
  });
});
