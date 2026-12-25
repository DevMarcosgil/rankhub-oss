import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
process.env.CONNECTOR_ENCRYPTION_KEY=randomBytes(32).toString('base64');
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {makeBook,bankFor,lines,journalCount,memberWith}=await import('./books-p4-fixture.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
const bridge='https://bridge.simplefin.org/simplefin';
const encode=value=>Buffer.from(value).toString('base64');
const token=encode(bridge+'/claim/temporary-test-claim');
const pass=randomUUID();
const accessUrl='https://synthetic:'+pass+'@bridge.simplefin.org/simplefin';
const sourceId='test-account-'+randomUUID();
const day='2026-01-15';
const transaction={id:'source-transaction-id',description:'Northside deposit',posted:Date.parse(day+'T12:00:00Z')/1000,amount:'250.05'};
const refresh={action:'simplefin-refresh',start:'2026-01-01',end:'2026-01-31',confirm:'1'};
const claim={action:'simplefin-claim',simplefin_token:token,confirm:'1'};
const stop={action:'simplefin-disconnect',confirm:'1'};
const noSecrets=text=>{
  for(const v of [sourceId,token,pass,accessUrl,encode('synthetic:'+pass),'777788889999'])assert.ok(!text.includes(v),'credential or raw account data was exposed');
};
async function setup(){
  process.env.PM_SIMPLEFIN='1';
  const t=await makeBook(randomUUID()+'@example.org',{app});
  await setWorkspaceApps(t.workspaceId,['pm'],{source:'owner'});
  const bank=await bankFor(t),url='/pm/bank-feed?project='+t.projectId+'&bank='+bank;
  const fixture={calls:[],items:[transaction,{...transaction,id:'waiting',posted:0,pending:true}],currency:'USD'};
  // No socket or provider API is used. Only the server can provide this transport.
  app.pmSimplefinTransport=async(raw,opts)=>{
    const url=new URL(raw);
    fixture.calls.push({method:opts.method,path:url.pathname,secure:opts.redirect==='error'&&url.origin==='https://bridge.simplefin.org'&&!url.username&&!url.password});
    if(opts.method==='POST')return fixture.claim?.()??new Response(accessUrl);
    assert.ok(opts.headers.Authorization==='Basic '+encode('synthetic:'+pass));
    const a={id:sourceId,currency:fixture.currency,name:'Checking 777788889999'};
    if(url.searchParams.get('balances-only')==='1')return Response.json({errors:[],accounts:[a,{id:'EUR-ID',currency:'EUR',name:'Euro Only'}]});
    assert.equal(url.searchParams.get('account'),sourceId);
    assert.equal(url.searchParams.get('start-date'),String(Date.parse('2026-01-01T00:00Z')/1000));
    assert.equal(url.searchParams.get('end-date'),String(Date.parse('2026-02-01T00:00Z')/1000));
    return fixture.read?.()??Response.json({errors:[],accounts:[{...a,transactions:fixture.items}]});
  };
  const post=(fields,b=t.b)=>b.post(url,{project:String(t.projectId),bank:String(bank),...fields});
  const get=async()=>{const page=await t.b.get(url);assert.equal(page.statusCode,200);noSecrets(page.body);return load(page.body);};
  const connect=async()=>{
    const response=await post(claim);
    assert.equal(response.statusCode,303);
    const $=await get();
    assert.doesNotMatch($('[data-simplefin]').text(),/Euro Only/);
    const connection=$('[name=connection]').first().val();
    const source=$('[name=source] option[value!=""]').first().val();
    assert.match(connection,/^[0-9a-f]{32}$/);
    assert.match(source,/^[0-9a-f]{64}$/);
    return {connection,source};
  };
  const map=async()=>{
    const form=await connect();
    assert.equal((await post({...form,action:'simplefin-map',confirm:'1'})).statusCode,303);
    return form;
  };
  return {...t,url,bank,get,fixture,post,connect,map};
}
test('owner opt-in, server switch, malformed or foreign claim URLs, redirects and invalid access URLs fail without disclosure',async()=>{
  const t=await setup();
  process.env.PM_SIMPLEFIN='0';
  assert.equal((await t.post(claim)).statusCode,409);
  assert.equal((await t.get())('[name=simplefin_token]').length,0);
  process.env.PM_SIMPLEFIN='1';
  const staff=await memberWith(app,t,['properties.view','leases.view','books.view','money.view'],randomUUID()+'@example.org');
  assert.equal((await t.post(claim,staff.b)).statusCode,403);
  assert.equal((await t.post({...claim,confirm:''})).statusCode,400);
  for(const bad of ['http://bridge.simplefin.org/simplefin/claim/test',bridge+'/claim/../test',bridge+'/claim/x?u=1',
    bridge+'/claim/x%2fdata','https://bridge.simplefin.org.local/simplefin/claim/y','https://person@bridge.simplefin.org/simplefin/claim/x']){
    assert.equal((await t.post({...claim,simplefin_token:encode(bad)})).statusCode,400);
  }
  assert.equal(t.fixture.calls.length,0);
  for(const response of [new Response(null,{status:403}),new Response('bad',{status:302,headers:{location:'https://invalid.example/'}}),
      new Response(accessUrl+'.attacker'),new Response(accessUrl.replace('bridge.','foreign.'))]){
    t.fixture.claim=()=>response;
    const result=await t.post(claim);
    assert.ok([409,502].includes(result.statusCode));
    noSecrets(result.body);
    assert.match(result.body,/revoke|disable/i);
  }
  assert.ok(t.fixture.calls.every(c=>c.method==='POST'&&c.secure&&c.path==='/simplefin/claim/temporary-test-claim'));
});
test('mapped settled USD review, encrypted grant, overlapping refresh and correction warning in both shells',async()=>{
  const t=await setup(),form=await t.connect();
  assert.equal((await t.post({...refresh,...form})).statusCode,409);
  assert.equal((await t.post({...form,action:'simplefin-map',confirm:'1',source:'f'.repeat(64)})).statusCode,400);
  assert.equal((await t.post({...form,action:'simplefin-map',confirm:'1'})).statusCode,303);
  assert.equal((await t.post({...refresh,...form,end:'2026-05-31'})).statusCode,400);
  const read=()=>t.post({...refresh,...form});
  assert.equal((await read()).statusCode,303);
  assert.equal((await read()).statusCode,303);
  assert.ok(t.fixture.calls.every(c=>c.secure));
  assert.equal(await journalCount(t.projectId),0);
  const actual=await lines(t.projectId);
  assert.deepEqual(actual.map(l=>[Number(l.amount_cents),l.status]),[[25005,'new']]);
  const info=await one('SELECT * FROM pm_simplefin_connections WHERE workspace_id=? AND project_id=?',[t.workspaceId,t.projectId]);
  assert.ok(info.sealed);
  noSecrets(JSON.stringify(info));
  t.fixture.items=[{...transaction,amount:'250.06'}];
  assert.equal((await read()).statusCode,409);
  for(const view of ['classic','app']){
    await setView(t.workspaceId,t.userId,view);
    const $=await t.get();
    assert.ok($(view==='classic'?'[data-shell="classic"]':'[data-shell="ros"]').length);
    assert.match($('[data-simplefin]').text(),/correction/i);
    assert.match($('[data-bank-feed]').text(),/Northside deposit/);
  }
  t.fixture.currency='EUR';
  assert.equal((await read()).statusCode,409);
  assert.equal((await lines(t.projectId)).length,1);
  noSecrets(JSON.stringify(await q('SELECT action,detail FROM crm_activity WHERE workspace_id=? AND project_id=?',[t.workspaceId,t.projectId])));
  process.env.PM_SIMPLEFIN='0';
  assert.equal((await read()).statusCode,409);
  assert.equal((await t.post({...form,...stop})).statusCode,303);
  assert.equal((await one('SELECT sealed FROM pm_simplefin_connections WHERE workspace_id=? AND project_id=?',[t.workspaceId,t.projectId])).sealed,null);
});
test('no unapproved or stale fetch, no partial imports after errors, grant revocation wins over a concurrent refresh',async()=>{
  const other=await setup(),t=await setup(),form=await t.map();
  const read=()=>t.post({...refresh,...form});
  assert.equal((await other.post({...form,...refresh})).statusCode,409);
  assert.equal((await t.post({...refresh,...form,confirm:''})).statusCode,400);
  t.fixture.read=()=>Response.json({errlist:[{code:'act.missingdata',msg:accessUrl}],accounts:[]});
  const failed=await read();
  assert.equal(failed.statusCode,502);
  noSecrets(failed.body);
  t.fixture.read=async()=>{
    const stopped=await t.post({...stop,...form});
    assert.equal(stopped.statusCode,303);
    return Response.json({accounts:[{id:sourceId,currency:'USD',transactions:[transaction]}]});
  };
  assert.equal((await read()).statusCode,409);
  assert.equal((await read()).statusCode,409);
  assert.equal((await lines(t.projectId)).length,0);
});
test('request failures are sanitized, mismatched amounts are held for explicit review and a lost membership stops refresh',async()=>{
  const t=await setup(),form=await t.map();
  const read=()=>t.post({...refresh,...form});
  const review={...form,action:'simplefin-reviewed',confirm:'1'};
  assert.equal((await read()).statusCode,303);
  t.fixture.items=[{...transaction,amount:'999.05'}];
  assert.equal((await read()).statusCode,409);
  t.fixture.items=[];
  assert.equal((await read()).statusCode,303);
  const $=await t.get();
  const ack=$('[name=warning_key]').val();
  assert.match(ack,/^[0-9a-f]{64}$/);
  assert.equal((await t.post({...review,warning_key:'0'.repeat(64)})).statusCode,409);
  assert.equal((await t.post({...review,warning_key:ack})).statusCode,303);
  assert.equal((await t.get())('[name=warning_key]').length,0);
  t.fixture.items=[{...transaction,id:'bad-row',description:accessUrl}];
  assert.equal((await read()).statusCode,502);
  t.fixture.read=()=>new Response(accessUrl,{status:403});
  const denied=await read();
  assert.equal(denied.statusCode,409);
  noSecrets(denied.body);
  t.fixture.read=()=>new Response(accessUrl,{status:302,headers:{location:'https://foreign.invalid'}});
  assert.equal((await read()).statusCode,502);
  t.fixture.read=()=>new Response('/'.repeat(1024*1024+100));
  assert.equal((await read()).statusCode,502);
  assert.equal((await lines(t.projectId)).length,1);
  await q('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?',[t.workspaceId,t.userId]);
  const before=t.fixture.calls.length;
  assert.equal((await read()).statusCode,403);
  assert.equal(t.fixture.calls.length,before);
});
test('revocation is checked before committing a refresh and failed setup never stores unencrypted credentials',async()=>{
  const t=await setup(),key=process.env.CONNECTOR_ENCRYPTION_KEY;
  try{
    delete process.env.CONNECTOR_ENCRYPTION_KEY;
    assert.equal((await t.post(claim)).statusCode,409);
    assert.equal(t.fixture.calls.length,0);
  }finally{process.env.CONNECTOR_ENCRYPTION_KEY=key;}
  const form=await t.map();
  t.fixture.read=async()=>{
    await q("UPDATE workspace_apps SET status='canceled' WHERE workspace_id=? AND app='books'",[t.workspaceId]);
    return Response.json({accounts:[{id:sourceId,currency:'USD',transactions:[transaction]}]});
  };
  assert.equal((await t.post({...form,...refresh})).statusCode,403);
  assert.equal((await lines(t.projectId)).length,0);
});
