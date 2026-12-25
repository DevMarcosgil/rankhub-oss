import {test} from 'node:test';
import assert from 'node:assert/strict';
for (const flag of ['RUNTIME','BRIEF','WORKLOG','POLICY','KEYS','DELEGATE','ORG']) process.env['HARNESS_'+flag]='1';
process.env.HARNESS_SIGNING_KEY='mcp-lab-only';
const {dbAvailable,resetTables} = await import('./helpers.js');
const {buildApp} = await import('../src/app.js');
const {q,closePool} = await import('../src/db.js');
const {createWorkspaceWithOwner} = await import('../src/auth.js');
const {createKey} = await import('../src/api/keys.js');
const {setWorkspaceApps} = await import('../src/entitlements.js');

test('authenticated MCP client can discover, brief, delegate and inspect only granted tools',async t=>{
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({logger:false});
  t.after(async()=>{await app.close();await closePool();});
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:'agent@example.com',password:'longenough123',workspaceName:'Agent test',plan:'agency'});
  await setWorkspaceApps(workspaceId,['seo','crm','field','books','concierge','pm']);
  const project=Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Demo','demo.example')",[workspaceId])).insertId);
  const contact_id=Number((await q("INSERT INTO crm_contacts(workspace_id,project_id,name) VALUES (?,?,'Sam')",[workspaceId,project])).insertId);
  const tools=['harness/brief','harness/delegate','harness/delegate-progress','crm/tasks'];
  for(const options of [{scopes:['read'],maxSpendUsdMonth:5},{scopes:['read','tool:harness/brief']},
    {scopes:['read','tool:harness/brief'],maxSpendUsdMonth:5,master:true}]) {
    const unsafe=await createKey({workspaceId,userId,...options});
    const blocked=await app.inject({url:'/api/v1/tools',headers:{authorization:'Bearer '+unsafe.raw}});
    assert.equal(blocked.statusCode,403);
    assert.equal(blocked.json().error,'runtime_key_required');
  }
  const key=await createKey({workspaceId,userId,name:'pilot',maxSpendUsdMonth:0,scopes:['read','run','write',...tools.map(k=>'tool:'+k)]});
  const headers={authorization:'Bearer '+key.raw};
  const get=url=>app.inject({url,headers});
  const catalog=await get('/api/v1/tools');
  assert.equal(catalog.statusCode,200,catalog.body.slice(0,200));
  assert.deepEqual(catalog.json().tools.map(t=>t.key).sort(),tools.sort());
  assert.equal((await get('/api/v1/tools/harness/worklog/schema')).statusCode,404);
  assert.equal((await get('/api/v1/actions')).statusCode,404);
  // Reconciled scoping semantics (Dec 19): wrong param names (project_id,
  // project_name alongside project) and malformed values (abc, 1.5) refuse
  // 400; a well-formed digit id that is not in this workspace ('01' = project
  // 1, another tenant's) answers 404 unknown_project.
  for(const suffix of ['', '?project='+project+'&project_name=other', '?project_id='+project,'?project=01','?project=abc','?project=1.5']) {
    const res=await get('/api/v1/tools/harness/brief'+suffix);
    assert.equal(res.statusCode,suffix==='?project=01'?404:400,JSON.stringify([suffix,res.json().error]));
    assert.ok(!res.json().brief);
  }
  assert.equal((await app.inject({method:'POST',url:'/api/v1/tools/harness/brief?project_id=other',headers,payload:{project}})).statusCode,400);
  const rpc=async (method,params)=>{
    const r=await app.inject({method:'POST',url:'/mcp',headers:{...headers,accept:'application/json, text/event-stream','content-type':'application/json'},payload:{jsonrpc:'2.0',id:1,method,params}});
    assert.equal(r.statusCode,200);
    const result=r.json().result;
    assert.ok(result);
    return result;
  };
  assert.deepEqual((await rpc('tools/list',{})).tools.map(t=>t.name).sort(),['harness_brief','list_tools','run_tool']);
  const call=async(name,args)=>{
    const result=await rpc('tools/call',{name,arguments:args});
    assert.notEqual(result.isError,true,result.content?.[0]?.text?.slice(0,200));
    return JSON.parse(result.content[0].text);
  };
  const {brief_receipt}=await call('harness_brief',{project});
  assert.ok(brief_receipt);
  const created=await call('run_tool',{tool:'harness/delegate',run:true,args:{project,brief_receipt,action:'create',params:{
    goal:'Follow up',request_id:'mcp-request-123',tool_families:['crm'],tasks:[{operation:'crm/tasks.create',contact_id,title:'Review request'}]}}});
  assert.ok(created.run?.managed);
  const progress=await call('run_tool',{tool:'harness/delegate-progress',args:{project,params:{run_id:created.run.id}}});
  assert.equal(progress.run.request,'Follow up');
  const log=await q("SELECT request_json FROM harness_work_log WHERE workspace_id=? AND tool='harness/transport'",[workspaceId]);
  const captured=JSON.stringify(log);
  assert.ok(captured.includes('/mcp'));
  assert.ok(captured.includes('/api/v1/tools'));
  assert.ok(!captured.includes(key.raw) && !captured.includes('other') && !captured.includes(brief_receipt));
});
