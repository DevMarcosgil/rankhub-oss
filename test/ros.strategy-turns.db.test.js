import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
let app, me, other;
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
  async function owner(name) {
    const user=await createWorkspaceWithOwner({email:name+'@example.org',password:'test-password-123',workspaceName:name});
    await setWorkspaceApps(user.workspaceId,APP_KEYS);
    const add=async suffix=>(await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')",[user.workspaceId,name+suffix])).insertId;
    const browser=createBrowser(app,{cookie:'rh_session='+signSession({uid:user.userId,wid:user.workspaceId,sv:0,exp:Date.now()+3600000})});
    const project=await add(' HQ'), sibling=await add(' new');
    const url='/ros/grow/strategy?project='+project;
    const board='/ros/grow/territories?project='+project;
    const post=(data,vertical='services')=>browser.post(url+'&format=json&vertical='+vertical,data);
    const read=async(vertical='services')=>(await browser.get(url+'&format=json&vertical='+vertical)).json();
    return {browser,project,sibling,url,board,post,read,...user};
  }
  me=await owner('frontier');
  other=await owner('separate');
});
after(async()=>{await app?.close(); await closePool();});
const budget={action:'allocate',revision:0,cash:'200',hours:10,aim:'growth'};
const plan={action:'queue',play:'reach-1',owner:'Campaign lead',hours:6,cash:100,baseline:1,target:5,days:7,note:'Measure a repeatable set of queries'};
const finish={action:'resolve',hours:4,cash:'60.08',actual:6,evidence:'Matched grid evidence in March'};
test('a solo founder can choose an industry, set a budget and inspect the playbook without making any external change',async()=>{
 const {browser,url,read,board,post}=me;
 const base=await read();
 assert.ok(base.tracks.length>=14);
 assert.equal(base.revision,0);
 assert.equal((await other.browser.get(url)).statusCode,404);
 assert.equal((await browser.get(url+'&vertical=x')).statusCode,400);
 for(const vertical of ['realty','services']) {
   const page=await browser.get(url+'&vertical='+vertical);
   assert.equal(page.statusCode,200,page.body.slice(0,150));
   assert.match(page.body,/Strategy turns/);
   assert.ok(page.body.includes('Before you commit'));
   for(const tool of ['stock','fleet','hiring']) assert.ok(page.body.includes('/ros/grow/'+tool+'?project='+me.project));
   assert.match((await browser.get(board+'&vertical='+vertical)).body,/Strategy turns/);
 }
 assert.equal((await post({...plan,revision:0})).statusCode,409);
 assert.equal((await post(budget)).statusCode,200);
 assert.equal((await post(budget)).statusCode,409);
 assert.equal((await read('realty')).revision,0);
});
test('only one racing commitment is accepted, and improvements unlock the next moves',async()=>{
 const {post,read,url,browser}=me;
 assert.equal((await post({...plan,play:'reach-3',revision:1})).statusCode,409);
 assert.equal((await post({...plan,play:'property-1',revision:1})).statusCode,400);
 assert.equal((await post({...plan,cash:201,revision:1})).statusCode,409);
 assert.equal((await post({...plan,target:1,revision:1})).statusCode,400);
 const result=await Promise.all([post({...plan,revision:1}),post({...plan,revision:1})]);
 assert.deepEqual(result.map(r=>r.statusCode).sort(),[200,409]);
 const a=await read();
 assert.equal(a.cashLeft,10000);
 assert.equal(a.hoursLeft,400);
 const id=a.active[0].id;
 assert.equal((await post({...plan,play:'reach-2',revision:2})).statusCode,409);
 assert.equal((await post({...finish,id,revision:2,evidence:''})).statusCode,400);
 assert.equal((await post({...finish,id,revision:2})).statusCode,200);
 const b=await read();
 assert.equal(b.cashLeft,13992);
 assert.equal(b.hoursLeft,600);
 assert.equal(b.active.length,0);
 assert.equal(b.earned.length,1);
 assert.ok(b.earned.includes('reach-1'));
 assert.ok(b.available.includes('reach-3'));
 assert.equal((await post({...finish,id,revision:3})).statusCode,409);
 assert.equal((await browser.get(url+'&track=reach')).statusCode,200);
 assert.match((await browser.get(url)).body,/Matched grid evidence/);
 assert.doesNotMatch((await other.browser.get(other.url)).body,/Matched grid evidence/);
});
test('an overrun holds the next move and cannot award a milestone',async()=>{
 const {post,read}=me;
 assert.equal((await post({...plan,revision:3,play:'reach-3'})).statusCode,200);
 const id=(await read()).active[0].id;
 assert.equal((await post({...finish,id,revision:4,cash:180})).statusCode,200);
 const a=await read();
 assert.ok(a.cashLeft<0);
 assert.ok(!a.earned.includes('reach-3'));
 assert.equal((await post({...plan,play:'reach-2',cash:0,hours:1,revision:5})).statusCode,409);
 assert.equal((await post({...budget,revision:5,cash:300,reason:'Board approval recorded'})).statusCode,200);
 assert.equal((await read()).cashLeft,5992);
 assert.equal((await one('SELECT COUNT(*) n FROM usage_ledger WHERE workspace_id=?',[me.workspaceId])).n,0);
});

test('role mastery requires both branches, a reversal withdraws dependent awards and season boundaries preserve prior work',async()=>{
 const {post,read,browser,url}=other;
 const send=async b=>{
   const res=await post({...b,revision:(await read()).revision});
   assert.equal(res.statusCode,200,res.body.slice(0,124));
   return res.json();
 };
 await send({...budget,cash:900,hours:55});
 const played=[];
 for(let i=1;i<=5;i++){
   const play='reach-'+i;
   const entry=await send({...plan,play});
   played.push(entry.id);
   await send({...finish,id:entry.id});
 }
 assert.deepEqual((await read()).victories,['growth']);
 const page=await browser.get(url);
 assert.equal(page.statusCode,200);
 assert.match(page.body,/◆ Market reach/);
 await send({...finish,id:played[0],action:'correct',actual:2,reason:'Wrong sample'});
 await send({...finish,id:played[2],action:'correct',actual:7,reason:'Checked sample'});
 await send({...finish,id:played[4],action:'correct',actual:7,reason:'Leadership check'});
 const edited=await read();
 assert.equal(edited.victories.length,0);
 assert.deepEqual(edited.earned.sort(),['reach-2','reach-4']);
 await send({...budget,action:'next',reason:'Season complete'});
 const next=await read();
 assert.equal(next.season,2);
 assert.equal(next.hoursLeft,1000);
 assert.deepEqual(next.earned.sort(),['reach-2','reach-4']);
 assert.equal(next.closed.length,0);
 assert.match((await browser.get(url)).body,/Wrong sample/);
});
test('an owner can release a slot without claiming success and cannot archive a live area',async()=>{
 const {post,read,browser,board}=other;
 const id=(await browser.post(board+'&format=json',{action:'claim',name:'Brickyard',lat:'39',lon:'-84',radiusKm:2})).json().id;
 const queued=await post({...plan,area:id,revision:(await read()).revision});
 assert.equal(queued.statusCode,200);
 assert.equal((await browser.post(board+'&format=json',{action:'archive',id})).statusCode,409);
 assert.match((await browser.get(board)).body,/Campaign lead/);
 const release=await post({action:'stop',id:queued.json().id,revision:(await read()).revision,hours:0,cash:0,evidence:'Service unavailable'});
 assert.equal(release.statusCode,200);
 assert.equal((await read()).hoursLeft,1000);
 assert.equal((await browser.post(board+'&format=json',{action:'archive',id})).statusCode,200);
});

test('zero remaining hours offers a new budget instead of an impossible reservation',async()=>{
 const {browser,url,post,read}=other;
 const revision=(await read()).revision;
 const row=await post({...plan,revision,hours:10});
 assert.equal(row.statusCode,200);
 const page=await browser.get(url+'&play=reach-2');
 assert.match(page.body,/No hours left/);
 assert.doesNotMatch(page.body,/Reserve and start this move/);
});
test('changing the objective in a territory preserves the area and selects the new role',async()=>{
 const {board,browser,url,read}=me;
 const id=(await browser.post(board+'&format=json',{action:'claim',name:'Woodland',lat:'38',lon:'-84',radiusKm:4})).json().id;
 const res=await browser.post(url+'&area='+id+'&track=reach',{...budget,cash:500,reason:'New focus',aim:'transfer',revision:(await read()).revision});
 assert.equal(res.statusCode,303);
 const link=new URL(res.headers.location,'https://example.org');
 assert.equal(link.searchParams.get('area'),String(id));
 const page=await browser.get(res.headers.location);
 assert.match(page.body,/Finance lead · Transfer readiness/);
 assert.match(page.body,new RegExp('value="'+id+'" selected>Woodland'));
});
test('an older season can be retrieved for evidence without crossing businesses',async()=>{
 const archive=other.url+'&archive=1';
 const r=await other.browser.get(archive);
 assert.equal(r.statusCode,200);
 assert.equal(r.headers['content-type'].split(';')[0],'application/json');
 assert.equal(r.json().moves.length,5);
 assert.match(r.body,/Matched grid evidence/);
 assert.equal((await me.browser.get(archive)).statusCode,404);
 assert.equal((await other.browser.get(archive+'&vertical=realty')).statusCode,404);
 assert.equal((await other.browser.get(other.url+'&archive=2')).statusCode,404);
});
test('divisible units and count metrics have distinct validation',async()=>{
 const {post,read}=me;
 const revision=(await read()).revision;
 assert.equal((await post({...plan,hours:1,play:'prospect-1',target:'1.1',revision})).statusCode,400);
 assert.equal((await post({...plan,hours:1,play:'sales-1',baseline:'11.25',target:'7.2',revision})).statusCode,200);
});
test('field counts and tools disappear if Field access is removed',async()=>{
 await setWorkspaceApps(other.workspaceId,['field'],{status:'canceled'});
 const page=await other.browser.get(other.url);
 assert.equal(page.statusCode,200);
 assert.doesNotMatch(page.body,/Before you commit|\/ros\/grow\/(stock|fleet|hiring)\?/);
});
