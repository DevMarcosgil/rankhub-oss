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
const day=n=>afterDays(today,n);
const role={action:'team_role',role:'service',extra:['safety'],required:['license']};
const skill={action:'team_verify',skill:'service',level:2,basis:'demonstration'};
const credential={action:'team_certificate',kind:'license',verified:day(-1),expires:day(31),basis:'issuer'};
async function roster(label) {
  const x=await owner(label);
  const create=async (name,project=x.p,user=null)=>(await q('INSERT INTO field_workers(workspace_id,project_id,name,user_id) VALUES (?,?,?,?)',[x.workspaceId,project,name,user])).insertId;
  const a=await create('Site <Lead>'), b=await create('Backup');
  const versions=new Map();
  const send=async (worker,data,expected=200)=>{
    const r=await x.post({worker,version:versions.get(worker) || 0,...data});
    assert.equal(r.statusCode,expected,JSON.stringify(data)+' '+r.body.slice(0,150));
    if (expected===200) versions.set(worker,r.json().version);
    return r;
  };
  const read=async (worker=a,qs='')=>(await x.json('&worker='+worker+qs)).json().training;
  const board=async()=> (await import('../src/ros/training-matrix.js')).readTrainingSummary({workspaceId:x.workspaceId,projectId:x.p});
  return {...x,a,b,read,board,create,send};
}

test('the existing roster needs no forecast, unassessed employees are visible, and the board never gets identifiable details',async()=>{
  const x=await roster('existing');
  // The Pro bundle adds SEO during account creation. Check a Field + CRM workspace without that entitlement.
  await setWorkspaceApps(x.workspaceId,['seo'],{status:'canceled'});
  const other=await x.create('Other company',await x.project('sibling'));
  const team=await x.read();
  assert.equal(team.summary.workers,2);
  assert.equal(team.summary.unassessed,2);
  assert.equal(team.selected.id,x.a);
  assert.equal(team.summary.skills.find(s=>s.key==='service').independent,0);
  assert.equal((await x.json('&worker='+other)).statusCode,404);
  const html=await x.browser.get(x.url+'&worker='+x.a);
  assert.equal(html.statusCode,200);
  assert.match(html.body,/Team training/);
  assert.ok(html.body.includes('/ros/learn?project='+x.p+'&amp;tab=team'));
  assert.equal((await x.browser.get('/ros/learn?project='+x.p+'&tab=team')).statusCode,200);
  assert.equal((await x.browser.get('/ros/grow/learn?project='+x.p)).statusCode,403);
  assert.match(html.body,/Site &lt;Lead&gt;/);
  assert.doesNotMatch(html.body,/Other company|Site <Lead>/);
  assert.deepEqual(await x.board(),team.summary);
  assert.doesNotMatch(JSON.stringify(await x.board()),/Site|user_id|worker_id|actor_id|@/);
  assert.equal((await one('SELECT COUNT(*) n FROM ros_hiring_plans WHERE workspace_id=? AND project_id=?',x.ids)).n,0);
});

test('role and backup coverage require observed skills AND valid credentials on both active workers',async()=>{
  const {a,b,send,read,board,ids,browser}=await roster('coverage');
  await setWorkspaceApps(ids[0],['seo']);
  const turns=async()=> (await browser.get('/ros/grow/strategy?project='+ids[1])).body;
  await send(a,{...role,backup:b});
  let r=await board();
  assert.equal(r.missingSkills,1);
  assert.equal(r.missingCredentials,1);
  assert.equal(r.missingBackup,1);
  assert.ok((await turns()).includes('1 without a qualified backup'));
  assert.equal(r.roles.find(k=>k.key==='service').workers,1);
  await send(a,skill);
  await send(a,{...skill,skill:'safety'});
  await send(a,credential);
  assert.equal((await read()).selected.qualified,true);
  assert.equal((await board()).ready,0);
  for (const key of ['service','safety']) await send(b,{...skill,skill:key});
  await send(b,{...credential,expires:today});
  r=await board();
  assert.equal(r.dueSoon,1);
  assert.equal(r.ready,1);
  assert.equal(r.missingBackup,0);
  assert.ok((await turns()).includes('0 without a qualified backup'));
  const service=r.skills.find(k=>k.key==='service');
  assert.equal(service.independent,2);
  assert.equal(service.required,1);
  await send(b,{action:'team_revoke',kind:'license',confirmed:1});
  assert.equal((await board()).ready,0);
  await send(b,{...credential,expires:day(30)});
  assert.equal((await board()).ready,1);
  await q('UPDATE field_workers SET active=0 WHERE workspace_id=? AND project_id=? AND id=?',[...ids,b]);
  assert.equal((await board()).ready,0);
  assert.equal((await board()).missingBackup,1);
  assert.equal((await board()).workers,1);
  await send(b,skill,404);
});

test('certificate expiry boundaries, renewals and revocation preserve the review timeline',async()=>{
  const x=await roster('renew');
  const {a,send,read,board}=x;
  await send(a,{...role,backup:0});
  await send(a,{...credential,verified:day(-30),expires:day(-1)});
  assert.equal((await board()).expired,1);
  assert.equal((await board()).dueSoon,0);
  await send(a,{...credential,verified:day(1)},400);
  await send(a,{...credential,expires:day(-10)},400);
  await send(a,{...credential,expires:'2025-02-29'},400);
  await send(a,{...credential,kind:'unknown'},400);
  await send(a,{...credential,number:'Personal ID'},400);
  await send(a,{...credential,expires:''},400);
  await send(a,{...credential,expires:day(30)});
  assert.equal((await board()).expired,0);
  assert.equal((await board()).dueSoon,1);
  await send(a,{...credential,expires:day(31)});
  assert.equal((await board()).dueSoon,0);
  await send(a,{...credential,expires:'',permanent:1});
  const current=(await read()).selected;
  assert.equal(current.certificates.license.status,'current');
  assert.equal(current.history.length,5);
  await send(a,{action:'team_revoke',kind:'license',confirmed:0},400);
  await send(a,{action:'team_revoke',kind:'license',confirmed:1});
  assert.equal((await board()).missingCredentials,1);
  const html=await x.browser.get(x.url+'&worker='+a);
  assert.match(html.body,/Credential revoked/);
});

test('training plan, skills assessment and rechecks track the person, with no automatic qualification',async()=>{
  const x=await roster('coachall');
  const {a,b,send,read,board}=x;
  await send(a,{...role,backup:b});
  const goal={action:'team_goal',skill:'service',coach:b,due:day(45),target:3};
  await send(a,{...goal,due:day(-1)},400);
  await send(a,{...goal,coach:a},400);
  await send(a,goal);
  await send(a,{...skill,level:3},409);
  await send(a,{...skill,level:1});
  await send(a,{...skill,level:3},409);
  await send(a,skill);
  await send(a,{...skill,level:3});
  assert.equal((await board()).skills.find(s=>s.key==='service').trainers,1);
  assert.equal((await read()).selected.goals.service.complete,true);
  await send(a,{action:'team_reset',skill:'service',confirmed:1});
  assert.equal((await board()).skills.find(s=>s.key==='service').trainers,0);
  assert.equal((await read()).selected.goals.service.complete,false);
  const r=await x.browser.get(x.url+'&worker='+a);
  assert.equal(r.statusCode,200);
  assert.match(r.body,/Practice with supervision/);
});

test('cross-project worker, backup and coach IDs fail closed and stale tabs cannot overwrite a sign-off',async()=>{
  const x=await roster('scopedteam'), y=await roster('isolatedteam');
  const {send,a,b}=x;
  await send(a,{...role,backup:y.a},404);
  await send(a,{...role,backup:a},400);
  await send(a,{...role,extra:['unknown'],backup:b},400);
  await send(a,{...role,backup:b,notes:'Not permitted'},400);
  await send(a,{action:'team_goal',skill:'finance',coach:y.a,due:review,target:2},404);
  await send(y.a,skill,404);
  const same=await x.create('Same login',x.p,x.userId), alias=await x.create('Alias',x.p,x.userId);
  await send(same,{...role,backup:alias},400);
  const both=await Promise.all([0,1].map(()=>x.post({...skill,version:0,worker:a})));
  assert.deepEqual(both.map(r=>r.statusCode).sort(),[200,409]);
  const blocked=await app.inject({url:x.url,method:'POST',headers:{cookie:x.browser.cookie()},payload:{...role,worker:b,version:0}});
  assert.equal(blocked.statusCode,403);
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?",[x.workspaceId,x.userId]);
  await send(b,skill,403);
  assert.equal((await x.json()).statusCode,403);
});

test('verified onboarding feeds the team without copying interviews or treating owner coverage as an independent backup',async()=>{
  const x=await roster('linked');
  const {a,b,send,read}=x;
  const plan=(await x.post(assumptions)).json().id;
  let version=0,applicant;
  const record=async body=>{
    const res=await x.post({plan,version,...(applicant?{applicant}:{}),...body});
    assert.equal(res.statusCode,200,res.body.slice(0,150));
    version=res.json().version;
    applicant=res.json().applicant;
  };
  await record({action:'decide',choice:'hire',why:'Training test',review});
  await record({action:'open',budget:1,skill:'service',risk:1});
  await record({action:'admit'});
  await record({action:'score',accuracy:3,process:3,handoff:4});
  await record({action:'offer',reason:'process'});
  await record({action:'accept',start:day(-14)});
  await record({action:'assign',worker:a,backup:0});
  const before=(await read()).selected;
  assert.equal(before.opening,plan);
  assert.equal(before.qualified,false);
  assert.doesNotMatch(JSON.stringify(before),/accuracy|applicant|interview|process/);
  for (const step of ['setup','safety','practice','handoff']) await record({action:'signoff',step});
  const linked=(await read()).selected;
  assert.equal(linked.qualified,true);
  assert.equal(linked.ready,false);
  await send(b,skill);
  const list=(await read()).choices;
  assert.equal(list.find(person=>person.id===b).eligible,true);
  await send(a,{action:'team_role',role:'service',backup:b});
  assert.equal((await read()).selected.ready,true);
  await record({action:'retrain',step:'practice'});
  assert.equal((await read()).selected.ready,false);
});

test('coverage lists show exact renewal dates, mask account IDs and support scoped worker searches and correction',async()=>{
  const x=await roster('dates');
  const {a,b,send,read}=x;
  await send(a,{...role,backup:b});
  await send(a,{...credential,expires:day(8)});
  await send(b,{...credential,expires:day(4)});
  const result=await read(a,'&team=renewals');
  assert.equal(result.total,2);
  assert.equal(result.renewals[0].id,b);
  assert.equal(result.renewals[0].expires,day(4));
  assert.doesNotMatch(JSON.stringify(result),/account|user_id|hourly_rate_cents/);
  assert.equal((await read(a,'&find=lead')).total,1);
  await send(a,{action:'team_unassign',confirmed:0},400);
  await send(a,{action:'team_unassign',confirmed:1});
  const changed=(await read()).selected;
  assert.equal(changed.role,null);
  assert.equal(changed.certificates.license.status,'due');
});

test('private calendar and resource cards use current qualifications and omit expired or completed reminders',async()=>{
  const x=await roster('trainingcalendar');
  const {a,b,send,browser,p}=x;
  await setWorkspaceApps(x.workspaceId,['seo']);
  const strategy=async()=> (await browser.get('/ros/grow/strategy?project='+p)).body;
  assert.ok((await strategy()).includes('1 area to review'));
  const rosterPage=async()=> (await browser.get('/ros/grow/resources?project='+p)).body;
  await send(a,{...role,backup:b});
  await send(a,{action:'team_goal',skill:'service',coach:b,due:day(45),target:2});
  await send(a,credential);
  assert.ok((await rosterPage()).includes('Service technician · Check skills'));
  const download=async()=>browser.get(x.url+'&format=training-calendar');
  const cal=await download();
  assert.equal(cal.statusCode,200);
  assert.match(cal.headers['content-type'],/text\/calendar/);
  assert.match(cal.headers['cache-control'],/no-store/);
  assert.equal(cal.body.match(/BEGIN:VEVENT/g)?.length,2);
  assert.doesNotMatch(cal.body,/Site|Backup|Lead|@example/);
  assert.ok(cal.body.includes('DTSTART;VALUE=DATE:'+day(31).replaceAll('-','')));
  await send(a,{...skill,level:1});
  await send(a,skill);
  assert.equal((await download()).body.match(/BEGIN:VEVENT/g)?.length,1);
  await send(a,{action:'team_revoke',kind:'license',confirmed:1});
  assert.doesNotMatch((await download()).body,/BEGIN:VEVENT/);
  assert.ok((await rosterPage()).includes('Service technician · Check credentials'));
  await setWorkspaceApps(x.workspaceId,['crm'],{status:'canceled'});
  assert.doesNotMatch(await rosterPage(),/Service technician|Check credentials/);
  assert.equal((await download()).statusCode,403);
});

test('a linked worker without membership cannot serve as backup or coach, even if Field remains active',async()=>{
  const x=await roster('gone');
  const other=await owner('different');
  const {a,b,send,board}=x;
  await send(a,{action:'team_role',role:'service',backup:b});
  await send(a,skill);
  await send(b,skill);
  assert.equal((await board()).ready,1);
  await q('UPDATE field_workers SET user_id=? WHERE workspace_id=? AND project_id=? AND id=?',[other.userId,...x.ids,b]);
  assert.equal((await board()).ready,0);
  assert.equal((await board()).missingBackup,1);
  await send(a,{action:'team_goal',skill:'finance',coach:b,due:review,target:2},404);
});
