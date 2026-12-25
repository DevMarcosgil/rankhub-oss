import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {load} from 'cheerio';
import { ensureTestDb,resetTables,createBrowser } from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {buildApp}=await import('../src/app.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps,APP_KEYS}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
let app,me,other,student;
before(async()=>{
 await resetTables();
 app=await buildApp({logger:false});
 async function make(name){
  const u=await createWorkspaceWithOwner({email:name+'@example.org',password:'temporary1!test',workspaceName:name,plan:'internal'});
  await setWorkspaceApps(u.workspaceId,APP_KEYS);
  const add=async label=>(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?, '')",[u.workspaceId,label])).insertId;
  return {...u,projectId:await add(name),sibling:await add(name+' Two')};
 }
 function open(u){
  const b=createBrowser(app,{cookie:'rh_session='+signSession({uid:u.userId,wid:u.workspaceId,sv:0,exp:Date.now()+3600000})});
  const url='/ros/grow/learn?project='+u.projectId;
  const read=(track='shop')=>b.get(url+'&track='+track+'&format=json').then(r=>{assert.equal(r.statusCode,200,r.body.slice(0,170));return r.json();});
  const post=(action,revision,args={})=>b.post(url+'&track=shop&format=json',{action,revision,...args});
  return {...u,b,url,read,post};
 }
 me=open(await make('Study'));
 other=open(await make('Another'));
 const member=await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Training Partner','disabled','member')",[me.workspaceId,'partner@example.org']);
 student=open({...me,userId:member.insertId});
});
after(async()=>{await app?.close();await closePool();});
test('the school uses the active project and refuses forged project IDs, cross-tenant links and unsupported downloads',async()=>{
 const page=await me.b.get(me.url);
 assert.equal(page.statusCode,200,page.body.slice(0,130));
 assert.match(page.body,/Play &amp; Learn/);
 assert.equal((await other.b.get(me.url)).statusCode,404);
 assert.equal((await me.b.get(me.url+'&track=constructor')).statusCode,400);
 assert.equal((await me.b.get(me.url+'&download=..%2Ffoo')).statusCode,400);
 assert.equal((await me.post('start',0,{project:other.projectId})).statusCode,404);
 assert.equal((await me.b.get('/ros/grow/learn')).statusCode,404);
 assert.equal((await me.b.get('/ros/learn?project='+me.projectId)).statusCode,200);
 assert.equal((await me.b.get('/ros/grow?project='+me.projectId)).body.includes('/ros/grow/learn?project='),true);
});
test('staff can download fictional practice from Games and Workbooks in each shell without owner access',async()=>{
 const before=await student.read();
 for(const view of ['classic','app']){
  await setView(student.workspaceId,student.userId,view);
  for(const path of ['/ros/learn','/ros/grow/learn']){
   const home=path+'?project='+student.projectId+'&path=realty';
   for(const tab of ['','&tab=print','&track=roof&tab=print']){
    const page=await student.b.get(home+tab);
    assert.equal(page.statusCode,200,page.body.slice(0,160));
    assert.match(page.body,view==='classic'?/id="classic-navigation"/:/data-shell="ros"/);
    const $=load(page.body);
    const link=$('a[download="market-campaign.html"]');
    assert.equal(link.length,1);
    assert.equal(link.text().trim(),'Download offline game');
    assert.equal(link.attr('href'),home+'&download=field');
    assert.equal($('.pl-campaign-link').length,0);
    assert.match($('.pl').text(),/Chrome or Edge/);
   }
   const game=await student.b.get(home+'&download=field');
   assert.equal(game.statusCode,200);
   assert.match(game.headers['content-type'],/^application\/octet-stream/);
   assert.equal(game.headers['x-content-type-options'],'nosniff');
   assert.equal(game.headers['content-disposition'],'attachment; filename="market-campaign.html"');
   assert.match(game.headers['cache-control'],/no-store/);
   assert.match(game.body,/<!doctype html>/i);
   assert.doesNotMatch(game.body,/partner@example\.org|Training Partner|rh_session/);
  }
 }
 assert.equal((await student.b.get(student.url+'&tab=market')).statusCode,403);
 assert.equal((await other.b.get(student.url+'&download=field')).statusCode,404);
 assert.deepEqual(await student.read(),before);
});
test('only one submission advances the round, choices are server-checked and courses resume separately',async()=>{
 const v=await me.read(); assert.equal(v.revision,0); assert.equal(v.game,null);
 assert.equal((await me.post('choose',0,{choice:'interviews'})).statusCode,409);
 assert.equal((await me.post('start',0)).statusCode,200);
 assert.equal((await me.post('choose',1,{choice:'fake'})).statusCode,400);
 const race=await Promise.all([1,2].map(()=>me.post('choose',1,{choice:'interviews',score:1000000})));
 assert.deepEqual(race.map(x=>x.statusCode).sort(),[200,409]);
 const next=await me.read();assert.equal(next.revision,2);assert.equal(next.game.round,2);
 assert.equal((await me.read('roof')).game,null);
 assert.equal((await other.read()).game,null);
 const sibling=await me.b.get('/ros/grow/learn?project='+me.sibling+'&track=shop&format=json');
 assert.equal(sibling.json().game,null);
 assert.equal((await me.post('start',2)).statusCode,409);
 assert.equal((await me.post('restart',2)).statusCode,400);
 assert.equal((await me.post('choose',1,{choice:'generic'})).statusCode,409);
});
test('finish, review the ledger, replay the same scenario, and answer knowledge checks with feedback',async()=>{
 for(const choice of ['original','proof','single','search','faq','pair','repeat']){
   const r=await me.post('choose',(await me.read()).revision,{choice});assert.equal(r.statusCode,200,r.body.slice(0,100));
 }
 const final=await me.read();
 assert.ok(final.result.won);assert.equal(final.journal.length,8);assert.equal(final.sessions,1);
 assert.equal((await me.post('choose',final.revision,{choice:'repeat'})).statusCode,409);
 assert.equal((await me.post('replay',final.revision)).statusCode,200);
 const replay=await me.read();assert.equal(replay.seed,final.seed);assert.equal(replay.game.round,1);
 assert.equal(replay.history[0].score,final.result.score);
 const {lessons}=await import('../src/learn/lessons.js');
 for(const lesson of lessons.shop){
   const bad=lesson.choices.find(c=>c.id!==lesson.answer);
   assert.equal((await me.post('answer',(await me.read()).revision,{lesson:lesson.id,choice:bad.id})).statusCode,200);
   assert.equal((await me.read()).checks[lesson.id].passed,false);
   assert.equal((await me.post('answer',(await me.read()).revision,{lesson:lesson.id,choice:lesson.answer})).statusCode,200);
   assert.equal((await me.read()).checks[lesson.id].passed,true);
 }
 assert.equal((await me.read()).complete,true);
 assert.equal((await one('SELECT COUNT(*) n FROM field_jobs')).n,0);
});
test('all simulations are playable and downloadable workbooks use a closed catalog',async()=>{
 for(const track of ['runway','roof','realty','studio','shop']){
   const url=me.url+'&track='+track;
   const page=await me.b.get(url);assert.equal(page.statusCode,200);
   if(track!=='shop'){
    const r=await me.b.post(url+'&format=json',{action:'start',revision:0,workshop:'yes'});
    assert.equal(r.statusCode,200,r.body.slice(0,125));assert.ok((await me.read(track)).game.choices.length);assert.equal((await me.read(track)).seed,17);
   }
   for(const size of ['letter','a4']){
    const r=await me.b.get(url+'&download='+size);
    assert.equal(r.statusCode,200);assert.equal(r.rawPayload.subarray(0,4).toString(),'%PDF');
    assert.match(r.headers['cache-control'],/no-store/);
   }
 }
 const zip=await me.b.get(me.url+'&download=collection');
 assert.equal(zip.rawPayload.subarray(0,2).toString(),'PK');
 const log=await me.b.get(me.url+'&track=shop&download=report');
 assert.match(log.body,/interviews/i);
});
test('team results are opt-in, owner-only and withdrawable',async()=>{
 const before=await student.read();
 assert.equal(before.game,null);
 assert.equal((await student.b.get(student.url+'&tab=team')).statusCode,403);
 assert.equal((await student.post('share',before.revision,{share:'yes'})).statusCode,200);
 const team=await me.b.get(me.url+'&tab=team');
 assert.match(team.body,/Training Partner/);
 const assigned=await me.post('assign',1,{member:student.userId,due:'2030-08-31'});
 assert.equal(assigned.statusCode,200,assigned.body.slice(0,135));assert.equal((await student.read()).due,'2030-08-31');
 assert.equal((await student.post('share',2,{share:'no'})).statusCode,200);
 assert.doesNotMatch((await me.b.get(me.url+'&tab=team')).body,/Training Partner/);
 assert.equal((await me.post('assign',3,{member:student.userId,due:'2030-08-31'})).statusCode,404);
});
test('bookmarks stay private even during sharing, reject untrusted domains and discard Drive sharing parameters',async()=>{
 const file='synthetic_drive_file_0192';
 const args={link:'https://drive.google.com/file/d/'+file+'/view?usp=sharing&key=private',label:'<private & budget>'};
 const save=(action,args)=>student.read().then(r=>student.post(action,r.revision,args));
 assert.equal((await save('bookmark',{...args,link:args.link.replace('.com/','.com.example.org/')})).statusCode,400);
 assert.equal((await save('bookmark',args)).statusCode,200);
 assert.equal((await save('bookmark',args)).statusCode,409);
 assert.deepEqual((await student.read()).books,[{label:args.label,file}]);
 assert.equal((await save('share',{share:'yes'})).statusCode,200);
 const links=await student.b.get(student.url+'&track=shop&tab=print');
 assert.match(links.body,/&lt;private &amp; budget&gt;/);
 assert.ok(!links.body.includes('key=private'));
 const visible=await me.b.get(me.url+'&tab=team&format=json');
 assert.equal(visible.json().length,1);
 assert.ok(!visible.body.includes(file));
 assert.equal((await student.b.get(student.url+'&download=seller')).statusCode,403);
 assert.equal((await me.b.get(me.url+'&download=seller')).statusCode,200);
 assert.equal((await student.b.get(student.url+'&download=instructor')).statusCode,403);
 assert.equal((await me.b.get(me.url+'&download=instructor')).statusCode,200);
 assert.equal((await save('remove',{file})).statusCode,200);
 assert.deepEqual((await student.read()).books,[]);
 assert.equal((await save('share',{share:'no'})).statusCode,200);
});
test('all tracks can finish and replay in both native routes without changing the live business',async()=>{
 const {courses}=await import('../src/learn/session.js');
 const {lessons}=await import('../src/learn/lessons.js');
 for (const c of courses) {
  const url=other.url+'&track='+c.id;
  const field='/ros/learn?project='+other.projectId+'&track='+c.id;
  let step=await other.read(c.id);
  const send=async args=>{
   const response=await other.b.post(field+'&format=json',{revision:step.revision,...args});
   assert.equal(response.statusCode,200,response.body.slice(0,160));
   step=response.json();
  };
  await send({action:'start',workshop:'yes'});
  for(let i=0;i<c.rounds&&!step.result;i++){
   const choice=step.game.choices.find(k=>!k.disabled);
   assert.ok(choice);
   await send({action:'choose',choice:choice.id});
  }
  assert.ok(step.result);assert.equal(step.history.length,1);
  const html=await other.b.get(url);
  assert.equal(html.statusCode,200);assert.doesNotMatch(html.body,/NaN|\[object Object\]/);
  for(const l of lessons[c.id]) await send({action:'answer',lesson:l.id,choice:l.answer});
  assert.equal((await other.read(c.id)).complete,true);
  await send({action:'replay'});
  assert.equal(step.seed,17);assert.equal(step.game.round,1);
  assert.ok(!step.result);
  await send({action:'choose',choice:step.game.choices.find(k=>!k.disabled).id});
  assert.deepEqual(step.journal[0],step.history[0].journal[0]);
 }
 assert.equal((await one('SELECT COUNT(*) n FROM field_jobs')).n,0);
});
test('every track appears on a career path, and Across town exposes district choices without inventing unknown results',async()=>{
 const hub=await me.b.get(me.url);
 for(const id of ['agency','dispatch','districts'])assert.match(hub.body,new RegExp('track='+id));
 for(const path of ['services','seller','realty']){
   const page=await me.b.get(me.url+'&tab=path&path='+path);
   assert.equal(page.statusCode,200);
   assert.match(page.body,/Training path/);
 }
 const url=me.url+'&track=districts';
 const start=await me.b.post(url+'&format=json',{action:'start',workshop:'yes',revision:0});
 assert.equal(start.statusCode,200);
 const districts=start.json().game.districts;
 assert.equal(districts.length,6);
 const html=(await me.b.get(url)).body;
 assert.match(html,/District map/);
 assert.equal((html.match(/data-district="/g)||[]).length,6);
 for(const district of districts.filter(d=>!d.known)){
   assert.equal(district.total,null);
   assert.equal(district.leader,null);
 }
});
test('private field exercise can be reviewed in Strategy, with no automatic commitment or team disclosure',async()=>{
 const action={play:'product-1',vertical:'services',baseline:2,target:6,days:10,note:'Check <four> private samples. Stop after one hour.'};
 const strategy='/ros/grow/strategy?project='+me.projectId+'&vertical=services';
 const draft=strategy+'&track=product&play=product-1&practice=shop';
 const save=async(op,body)=>me.post(op,(await me.read()).revision,body);
 const view=await me.b.get(me.url+'&track=shop&tab=apply');
 assert.equal(view.statusCode,200);
 assert.match(view.body,/Field exercise/);
 assert.equal((await student.post('plan',(await student.read()).revision,action)).statusCode,409);
 assert.equal((await save('plan',action)).statusCode,200);
 assert.equal((await save('plan',action)).statusCode,409);
 assert.equal((await save('share',{share:'yes'})).statusCode,200);
 const shared=await me.b.get(me.url+'&tab=team&format=json');
 for(const secret of ['private samples','"plan"','"reviews"'])assert.ok(!shared.body.includes(secret));
 assert.equal((await student.read()).plan,null);
 const cal=await me.b.get(me.url+'&download=calendar');
 assert.equal(cal.statusCode,200);assert.match(cal.body,/BEGIN:VEVENT/);assert.doesNotMatch(cal.body,/private samples/);
 const initial=await me.b.get(draft);
 assert.equal(initial.statusCode,200);
 assert.match(initial.body,/practice=shop/);
 assert.equal((await one('SELECT COUNT(*) n FROM strategy_moves')).n,0);
 const allocated=await me.b.post(draft,{action:'allocate',revision:'0',cash:'30',hours:'5',aim:'growth'});
 assert.equal(allocated.statusCode,303);
 assert.match(allocated.headers.location,/practice=shop/);
 const prefilled=await me.b.get(allocated.headers.location);
 assert.match(prefilled.body,/Check &lt;four&gt; private samples/);
 assert.match(prefilled.body,/name="target"[^>]*value="6"/);
 assert.doesNotMatch((await me.b.get(draft.replace('product-1','product-2'))).body,/private samples/);
 assert.doesNotMatch((await other.b.get(draft.replace('project='+me.projectId,'project='+other.projectId))).body,/private samples/);
 assert.equal((await one('SELECT COUNT(*) n FROM strategy_moves')).n,0);
 assert.equal((await save('review',{actual:'4',decision:'adjust',evidence:'Three weeks of comparable tests'})).statusCode,200);
 const state=await me.read();assert.equal(state.plan,null);
 assert.equal(state.reviews[0].hit,false);
 assert.doesNotMatch((await me.b.get(draft)).body,/private samples/);
 assert.doesNotMatch((await me.b.get(me.url+'&download=calendar')).body,/BEGIN:VEVENT/);
 assert.match((await me.b.get(me.url+'&track=shop&tab=apply')).body,/Three weeks of comparable tests/);
 assert.equal((await one('SELECT COUNT(*) n FROM strategy_moves')).n,0);
});
