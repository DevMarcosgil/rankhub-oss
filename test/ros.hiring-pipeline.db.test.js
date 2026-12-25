import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { signSession, createWorkspaceWithOwner } = await import('../src/auth.js');
const { businessDay, weekOf, fromBusinessTime } = await import('../src/field/store.js');

const path = '/ros/grow/hiring';
const today = businessDay().date;
const review = new Date(Date.parse(today) + 30 * 86400000).toISOString().slice(0,10);
const assumptions = {
  action:'forecast', request_id:randomUUID(), role_name:'Lead <installer>', jobs:18, hours:60, carry:0, crew:30, cash:'50000', reserve:15000,
  receivables:0, overhead:4500, revenue:'85.50', variable:17, lag:0, count:1, wage:24, burden:25, benefits:200,
  tools:1500, weekly:40, utilization:80, ramp:50, lead:1, contract:55, contract_hours:140,
};
let app;
before(async () => { await resetTables(); app = await buildApp({ logger:false }); });
after(async () => { await app?.close(); await closePool(); });

async function owner(name) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email:name + '@example.com', password:'longtestpassword', workspaceName:name, plan:'pro' });
  await setWorkspaceApps(workspaceId, ['field','crm']);
  const cookie = 'rh_session=' + signSession({ uid:userId, wid:workspaceId, sv:0, exp:Date.now()+3600000 });
  const browser = createBrowser(app, { cookie });
  const project = async label => (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,'')", [workspaceId,label])).insertId;
  const p = await project(name);
  const url = path + '?project=' + p;
  return { workspaceId, userId, project, browser, p, url, ids:[workspaceId,p],
    json: async (qs='') => browser.get(url + '&format=json' + qs),
    post: async (body, qs='') => browser.post(url + '&format=json' + qs, { project:p, ...body }),
  };
}

const {afterDays}=await import('../src/ros/hiring-model.js');
const open={action:'open',skill:'service',budget:1};
const score={action:'score',accuracy:3,process:2,handoff:4};
const time=days=>afterDays(today,days);
async function hire(name,choice='hire',inputs={}) {
  const x=await owner(name);
  const plan=(await x.post({...assumptions,...inputs})).json().id;
  let version=0;
  async function send(data,status=200) {
    const r=await x.post({plan,version,...data});
    assert.equal(r.statusCode,status,JSON.stringify(data)+' '+r.body.slice(0,180));
    if (status!==200) return;
    version=r.json().version;
    return r.json();
  }
  await send({action:'decide',choice,review,why:'Cover scheduled calls'});
  const worker=async(label,id=x.p)=>(await q('INSERT INTO field_workers (workspace_id,project_id,name) VALUES(?,?,?)',[x.workspaceId,id,label])).insertId;
  const card=async()=> (await x.json('&plan='+plan)).json().workforce;
  const html=async()=> {
    const r=await x.browser.get(x.url+'&plan='+plan);
    assert.equal(r.statusCode,200,r.body.slice(0,180));
    return r.body;
  };
  return {...x,plan,send,worker,card,html};
}
async function offered(x) {
  const {applicant}=await x.send({action:'admit'});
  await x.send({...score,applicant});
  await x.send({action:'offer',applicant,reason:'sample'});
  return applicant;
}

test('positions come from a hire budget and require human confirmation, including a downside reserve warning',async()=>{
  const defer=await hire('wait','defer');
  await defer.send(open,409);
  const x=await hire('budget','hire',{cash:1});
  await x.send({action:'admit'},409);
  await x.send({...open,budget:0},400);
  await x.send({...open,skill:'Bad'},400);
  await x.send(open,400);
  await x.send({...open,risk:'1'});
  await x.send({...open,risk:'1'},409);
  const c=await x.card();
  assert.equal(c.skill,'service');
  assert.equal(c.available,1);
  assert.match(await x.html(),/Work sample/);
  await x.send({action:'admit',name:'Secret applicant',email:'private@example.com'},400);
  await x.send({action:'admit',why:'sensitive'},400);
  assert.equal((await x.card()).people.length,0);
});

test('only a scored applicant can receive an offer, the last seat is serialized, and a decline frees it',async()=>{
  const x=await hire('interviews');
  await x.send(open);
  const a=(await x.send({action:'admit'})).applicant;
  const b=(await x.send({action:'admit'})).applicant;
  assert.notEqual(a,b);
  await x.send({action:'offer',applicant:a,reason:'sample'},409);
  await x.send({...score,accuracy:0,applicant:a},400);
  await x.send({...score,process:5,applicant:a},400);
  await x.send({...score,applicant:a});
  await x.send({...score,applicant:b});
  await x.send({action:'offer',applicant:a,reason:'personal'},400);
  assert.equal((await x.card()).available,1);
  const offer=applicant=>({plan:x.plan,action:'offer',applicant,reason:'sample',version:6});
  const results=await Promise.all([x.post(offer(a)),x.post(offer(b))]);
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
  const card=await x.card();
  assert.equal(card.available,0);
  const picked=card.people.find(p=>p.stage==='offered').id;
  const other=picked===a?b:a;
  await x.send({...offer(other),version:7},409);
  await x.send({action:'decline',applicant:picked,version:7});
  assert.equal((await x.card()).available,1);
  await x.send({action:'remove',applicant:picked});
  assert.equal((await x.card()).people.length,1);
  assert.doesNotMatch(await x.html(),/Secret applicant/);
  await x.send({action:'pass',applicant:other,reason:'sample'});
  await x.send({action:'stop'});
  await x.send({action:'admit'},409);
});

test('onboarding links active project workers, protects privacy and requires observed training before handover',async()=>{
  const x=await hire('start');
  await x.send(open);
  const applicant=await offered(x);
  const submit=(action,v={},status)=>x.send({action,applicant,...v},status);
  const worker=await x.worker('A <person>');
  const backup=await x.worker('Teammate');
  const other=await x.worker('Reserved',await x.project('Foreign project'));
  await submit('assign',{worker,backup},409);
  await submit('accept',{start:'2025-02-29'},400);
  await submit('accept',{start:time(-10)});
  await submit('assign',{worker:other,backup},404);
  await submit('assign',{worker,backup:other},404);
  await submit('assign',{worker,backup:worker},400);
  await submit('assign',{worker,backup});
  assert.equal((await x.card()).people[0].ratings,null);
  assert.match(await x.html(),/A &lt;person&gt;/);
  assert.doesNotMatch(await x.html(),/Reserved|A <person>/);
  assert.doesNotMatch((await x.browser.get(x.url+'&format=csv')).body,/person|Teammate|applicant/i);
  await submit('signoff',{step:'handoff'},409);
  for(const step of ['setup','safety','practice','handoff']) {
    await submit('signoff',{step});
    await submit('signoff',{step},409);
  }
  await submit('signoff',{step:'review30'},409);
  const job=(await q("INSERT INTO field_jobs (workspace_id,project_id,job_code,status) VALUES (?,?,'1','Scheduled')",x.ids)).insertId;
  for(const [days,minutes] of [[-3,125],[-15,11]]) {
    await q('INSERT INTO field_time_entries (workspace_id,project_id,job_id,worker_id,started_at,ended_at,minutes) VALUES (?,?,?,?,?,?,?)',
      [...x.ids,job,worker,fromBusinessTime(time(days),'07:00'),fromBusinessTime(time(days),'10:00'),minutes]);
  }
  const [p]=(await x.card()).people;
  assert.equal(p.ready,true);
  assert.equal(p.minutes,125);
  await q('UPDATE field_workers SET active=0 WHERE workspace_id=? AND project_id=? AND id=?',[...x.ids,backup]);
  assert.equal((await x.card()).people[0].ready,false);
  await submit('backup',{backup:0});
  assert.equal((await x.card()).people[0].ready,false);
  await submit('signoff',{step:'handoff'});
  await submit('retrain',{step:'practice'});
  assert.equal((await x.card()).people[0].ready,false);
  await submit('signoff',{step:'practice'});
  await submit('signoff',{step:'handoff'});
  assert.match(await x.html(),/Onboarding handoff verified/);
  await x.send({action:'stop'});
  await x.send({action:'outcome',why:'Review now',actual_cash:10000,actual_hours:42,month:0});
  await submit('exit',{confirmed:1});
  assert.equal((await x.card()).people[0].stage,'exited');
  assert.equal((await one('SELECT active FROM field_workers WHERE workspace_id=? AND project_id=? AND id=?',[...x.ids,worker])).active,1);
});

test('owner scope, CSRF, training dates and retention survive project switches and stale tabs',async()=>{
  const a=await hire('pipeline'), b=await hire('outside');
  await a.send(open); await b.send(open);
  const applicant=await offered(a);
  await b.send({...score,applicant},404);
  await a.send({action:'stop'},409);
  await a.send({action:'accept',applicant,start:time(4)});
  await a.send({action:'assign',applicant,worker:await a.worker('Trainee'),backup:0});
  await a.send({action:'signoff',applicant,step:'setup'},409);
  const missing=await app.inject({url:a.url,method:'POST',headers:{cookie:a.browser.cookie()},payload:{project:a.p,plan:a.plan,action:'admit',version:7}});
  assert.equal(missing.statusCode,403);
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?",[a.workspaceId,a.userId]);
  assert.equal((await a.json()).statusCode,403);
  await a.send({action:'admit'},403);
});
test('training guides are bilingual, printable, scoped and free of applicant and financial evidence',async()=>{
  const x=await hire('guide');
  const get=lang=>x.browser.get(x.url+'&plan='+x.plan+'&format=guide&lang='+lang);
  assert.equal((await get('es')).statusCode,404);
  await x.send(open);
  const applicant=await offered(x);
  await x.send({action:'accept',applicant,start:today});
  await x.send({action:'assign',applicant,worker:await x.worker('Private trainee'),backup:0});
  const es=await get('es');
  assert.equal(es.statusCode,200);
  assert.match(es.body,/lang="es"/);
  assert.match(es.body,/Primera semana/);
  assert.match(es.body,/orden de trabajo/);
  assert.match(es.headers['cache-control'],/no-store/);
  assert.doesNotMatch(es.body,/Private trainee|<installer>|50,000|24\.00|Lead|Cover scheduled|Reference #|Worker #|Rated|payroll reserve|@example/);
  assert.match((await get('en')).body,/First week/);
  assert.equal((await get('fr')).statusCode,400);
  const other=await owner('guideother');
  assert.equal((await other.browser.get(other.url+'&plan='+x.plan+'&format=guide&lang=es')).statusCode,404);
});

test('cross-training is observed in sequence and coverage follows the active backup across forecasts',async()=>{
  const x=await hire('coach');
  await x.send(open);
  const applicant=await offered(x);
  const act=(action,data={},status=200)=>x.send({action,applicant,...data},status);
  await act('accept',{start:time(-95)});
  const worker=await x.worker('Trainee');
  await act('assign',{worker,backup:0});
  const goal={skill:'dispatch',due:time(30)};
  await act('learn',goal,409);
  for(const step of ['setup','safety','practice','handoff','review30','review60','review90']) await act('signoff',{step});
  await act('learn',{...goal,due:time(-1)},400);
  await act('learn',{...goal,skill:'service'},400);
  await act('learn',goal);
  await act('learn',goal,409);
  await act('advance',{skill:'dispatch',level:3},409);
  for (const level of [1,2,3]) await act('advance',{skill:'dispatch',level});
  await act('advance',{skill:'dispatch',level:3},409);
  assert.match(await x.html(),/Can train a teammate/);
  const another=(await x.post({...assumptions,request_id:randomUUID(),role_name:'Repair tech'})).json().id;
  const {coverage}= (await x.json('&plan='+another)).json();
  assert.equal(coverage.active,1);
  assert.equal(coverage.ownerBackup,1);
  assert.equal(coverage.ready,1);
  assert.equal(coverage.skills.dispatch.independent,1);
  assert.equal(coverage.skills.dispatch.trainers,1);
  assert.equal(coverage.roles[0].plan,x.plan);
  await act('retrain',{step:'safety'});
  const after=(await x.json('&plan='+another)).json().coverage;
  assert.equal(after.ready,0);
  assert.equal(after.skills.dispatch.independent,0);
  const other=await owner('elsewhere');
  assert.equal((await other.json()).json().coverage.active,0);
});

test('multi-seat recruiting excludes inactive workers and prevents duplicate assignments across the business',async()=>{
  const x=await hire('twoseats','hire',{count:2,cash:150000});
  await x.send(open);
  const a=await offered(x), b=await offered(x);
  assert.equal((await x.card()).available,0);
  for (const applicant of [a,b]) await x.send({action:'accept',applicant,start:today});
  const worker=await x.worker('One employee');
  await x.send({action:'assign',worker,applicant:a,backup:0});
  await x.send({action:'assign',worker,applicant:b,backup:0},409);
  await q('UPDATE field_workers SET active=0 WHERE workspace_id=? AND project_id=? AND id=?',[...x.ids,worker]);
  await x.send({action:'assign',worker,applicant:b,backup:0},404);
  await x.send({action:'withdraw',applicant:b});
  assert.equal((await x.card()).available,1);
  await x.send({action:'outcome',why:'early',month:0,actual_cash:10,actual_hours:5},409);
  assert.equal((await x.json('&group=team')).json().workforce.people.length,1);
  assert.equal((await x.json('&group=archive')).json().workforce.people.length,1);
});

test('onboarding excludes revoked and deactivated logins while retaining the original handoff as history',async()=>{
  const x=await hire('assignmentstatus');
  const visitor=await owner('otherlogin');
  const worker=await x.worker('Active trainee'), backup=await x.worker('Linked teammate');
  await q('UPDATE field_workers SET user_id=? WHERE workspace_id=? AND project_id=? AND id=?',
    [visitor.userId,...x.ids,backup]);
  await x.send(open);
  const applicant=await offered(x);
  await x.send({action:'accept',applicant,start:time(-40)});
  const assign={action:'assign',applicant,worker,backup};
  const review=async()=> (await x.json('&plan='+x.plan)).json();
  await x.send(assign,404);
  await q('INSERT INTO workspace_members (user_id,workspace_id,role) VALUES (?,?,?)',
    [visitor.userId,x.workspaceId,'member']);
  await x.send(assign);
  for (const step of ['setup','safety','practice','handoff']) await x.send({action:'signoff',applicant,step});
  assert.equal((await review()).coverage.ready,1);
  const page=await x.html();
  assert.match(page,/Onboarding handoff verified/);
  assert.match(page,/href="#training"/);
  assert.doesNotMatch(page,/Ready for handoff/);
  await q('UPDATE users SET deactivated_at=NOW() WHERE workspace_id=? AND id=?',[visitor.workspaceId,visitor.userId]);
  const off=await review();
  assert.equal(off.coverage.ready,0);
  assert.equal(off.coverage.uncovered,1);
  assert.equal(off.workforce.people[0].ready,false);
  assert.ok(off.workforce.people[0].training.handoff);
  assert.ok(!off.workforce.workers.some(w=>w.id===backup));
  await x.send({action:'signoff',applicant,step:'review30'},404);
  await q('UPDATE users SET deactivated_at=NULL WHERE workspace_id=? AND id=?',[visitor.workspaceId,visitor.userId]);
  await q('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?',[x.workspaceId,visitor.userId]);
  assert.equal((await review()).coverage.ready,0);
  await x.send({action:'signoff',applicant,step:'review30'},404);
  await x.send({action:'backup',applicant,backup:0});
  await x.send({action:'signoff',applicant,step:'handoff'});
  assert.equal((await review()).coverage.ready,1);
});
