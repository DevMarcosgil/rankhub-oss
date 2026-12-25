import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync,sign} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {makeBook,bankFor,lines,manual,memberWith,journalCount,csv,importCsv}=await import('./books-p4-fixture.js');
const {deleteImport}=await import('../src/books/bank-import.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
const first={id:'TX01',posted_on:'2026-03-03',amount_cents:12345,payee:'North Street',memo:'Deposit'};
const second={id:'TX02',posted_on:'2026-03-10',amount_cents:-1275,payee:'South Street'};
const keys=()=>generateKeyPairSync('ed25519');
async function setup(enroll=true){
  process.env.PM_BANK_PUSH=enroll?'1':'0';
  const t=await makeBook(randomUUID()+'@example.org',{app});
  await setWorkspaceApps(t.workspaceId,['pm'],{source:'owner'});
  const bank=await bankFor(t);
  const url='/pm/bank-feed?project='+t.projectId+'&bank='+bank;
  const pair=keys(),settings={action:'connect',public_key:pair.publicKey.export({format:'der',type:'spki'}).toString('base64'),confirm:'1'};
  const post=(fields,b=t.b)=>b.post(url,{project:String(t.projectId),bank:String(bank),...fields});
  const ids=[t.workspaceId,t.projectId,bank];
  const connect=async()=>{
    assert.equal((await post(settings)).statusCode,303);
    return (await one('SELECT feed_id FROM pm_bank_feeds WHERE workspace_id=? AND project_id=? AND bank_account_id=?',ids)).feed_id;
  };
  const feed=enroll?await connect():null;
  const payload={workspace:t.workspaceId,project:t.projectId,bank,feed,delivery:'batch-1',currency:'USD',transactions:[first]};
  const push=(extra={},key=pair.privateKey,stamp=Math.floor(Date.now()/1000),tamper=false)=>{
    const body=JSON.stringify({...payload,...extra});
    const signature=sign(null,Buffer.from('rankhub-bank-v1\n'+stamp+'\n'+body),key).toString('base64');
    return app.inject({method:'POST',url:'/hooks/pm-bank',payload:body+(tamper?' ':''),
      headers:{'content-type':'application/json','x-rankhub-signature':signature,'x-rankhub-timestamp':String(stamp)}});
  };
  return {...t,settings,url,ids,payload,post,connect,push,feed,bank};
}
test('switch, authority, exact signature, stale timestamp, scope, deactivation and revocation',async()=>{
  const s=await setup(false);
  assert.match((await s.b.get(s.url)).body,/Signed feeds are off/);
  assert.equal((await s.post(s.settings)).statusCode,409);
  assert.equal((await s.push()).statusCode,404);
  process.env.PM_BANK_PUSH='1';
  const staff=await memberWith(app,s,['properties.view','leases.view','money.view','books.view'],randomUUID()+'@example.org');
  assert.equal((await s.post(s.settings,staff.b)).statusCode,403);
  assert.equal((await s.post({...s.settings,public_key:'bad'})).statusCode,400);
  const feed=await s.connect(),t=await setup();
  for(const reply of [
    await s.push({feed},keys().privateKey),
    await s.push({feed},undefined,1_700_000_000),
    await s.push({feed},undefined,undefined,true),
    await s.push({feed,bank:t.bank}),
    await s.push({feed,project:t.projectId})
  ])assert.equal(reply.statusCode,401);
  assert.equal((await s.push({feed,transactions:[first,{...second,amount_cents:1.2}]})).statusCode,400);
  assert.equal((await s.push({feed,currency:'GBP'})).statusCode,400);
  assert.equal((await s.push({feed,transactions:[first,first]})).statusCode,400);
  await q('UPDATE users SET deactivated_at=NOW(3) WHERE workspace_id=? AND id=?',[s.workspaceId,s.userId]);
  assert.equal((await s.push({feed})).statusCode,403);
  await q('UPDATE users SET deactivated_at=NULL WHERE workspace_id=? AND id=?',[s.workspaceId,s.userId]);
  assert.equal((await s.post({action:'disconnect',feed,confirm:'1'})).statusCode,303);
  assert.equal((await s.push({feed})).statusCode,401);
  const replacement=await s.connect();
  assert.notEqual(replacement,feed);
  assert.equal((await s.push({feed})).statusCode,401);
  await q('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?',[s.workspaceId,s.userId]);
  assert.equal((await s.push({feed:replacement})).statusCode,403);
  assert.deepEqual(await lines(s.projectId),[]);
});
test('concurrent redelivery, overlapping batches, changed transaction IDs and deleted imports never post or silently duplicate',async()=>{
  const t=await setup();
  const both=await Promise.all([t.push(),t.push()]);
  assert.deepEqual(both.map(r=>r.statusCode),[200,200]);
  assert.deepEqual(both.map(r=>r.json().replay).sort(),[false,true]);
  const got=await t.push({delivery:'batch-2',transactions:[first,second]});
  assert.equal(got.statusCode,200);
  assert.equal(got.json().added,1);
  assert.equal(got.json().duplicates,1);
  assert.equal((await t.push({transactions:[second]})).statusCode,409);
  assert.equal((await t.push({delivery:'batch-3',transactions:[{...first,amount_cents:1337}]})).statusCode,409);
  assert.deepEqual((await lines(t.projectId)).map(l=>[Number(l.amount_cents),l.status]),[[12345,'new'],[-1275,'new']]);
  assert.equal(await journalCount(t.projectId),0);
  const row=(await lines(t.projectId))[0];
  await deleteImport(t.s,{import_id:row.import_id});
  assert.equal((await t.push({delivery:'batch-4'})).statusCode,409);
  assert.equal((await lines(t.projectId)).length,1);
  assert.match((await t.b.get(t.url)).body,/removed from Books/);
  const audit=await q('SELECT * FROM pm_bank_feed_deliveries WHERE workspace_id=? AND project_id=? AND bank_account_id=?',t.ids);
  assert.equal(audit.length,2);
  assert.doesNotMatch(JSON.stringify(audit),/North Street|South Street|TX01/);
});
test('both shells offer real Books ledger matches, reject payment actions and report open reconciliations',async()=>{
  const t=await setup();
  await manual(t,'2026-03-03','Owner contribution','1000','3100',12345);
  assert.equal((await t.push()).statusCode,200);
  const line=(await lines(t.projectId))[0];
  let candidate;
  for(const mode of ['classic','app']){
    await setView(t.workspaceId,t.userId,mode);
    const page=await t.b.get(t.url);
    assert.equal(page.statusCode,200);
    const $=load(page.body);
    assert.ok($(mode==='classic'?'[data-shell="classic"]':'[data-shell="ros"]').length);
    assert.match($('[data-bank-feed]').text(),/North Street/);
    assert.ok($('a[href*="bank-reconcile"]').length);
    candidate=$('[name="candidate"]').first().val();
    assert.match(candidate,/^ledger:[0-9]+$/);
  }
  const match={action:'match',line:String(line.id),candidate};
  assert.equal((await t.post({...match,candidate:'bill:1'})).statusCode,400);
  assert.equal((await t.post(match)).statusCode,303);
  assert.equal((await lines(t.projectId))[0].status,'matched');
  assert.equal(await journalCount(t.projectId),1);
  assert.equal((await t.post({action:'begin',statement_end_on:'2026-03-31',ending_balance:'123.45'})).statusCode,303);
  const {startReconciliation}=await import('../src/books/bank-reconcile.js');
  await assert.rejects(startReconciliation(t.s,{bank_account_id:t.bank,statement_end_on:'2026-04-01',ending_balance:'321.00'},
    {requireNew:true}),e=>e.statusCode===409);
  const statement=await t.b.get(t.url);
  assert.match(statement.body,/Statement difference/);
  assert.match(statement.body,/2026-03-31/);
});
test('existing CSV reference is recognized without creating a false missing line, feed rules are suggestions only',async()=>{
  const t=await setup();
  await importCsv(t,t.bank,csv([[first.posted_on,first.payee,'123.45',first.id]]));
  await q(`INSERT INTO books_bank_rules (workspace_id,project_id,bank_account_id,name,account_id,auto_add)
    VALUES (?,?,?,'Review only',?,1)`,[...t.ids,await t.acct('6150')]);
  const result=await t.push({transactions:[first,second]});
  assert.equal(result.statusCode,200);
  assert.equal(result.json().duplicates,1);
  assert.equal(result.json().added,1);
  assert.doesNotMatch((await t.b.get(t.url)).body,/removed from Books/);
  const got=await lines(t.projectId);
  assert.equal(got.length,2);
  assert.ok(got[1].rule_id);
  assert.equal(got[1].status,'new');
  assert.equal(await journalCount(t.projectId),0);
});
