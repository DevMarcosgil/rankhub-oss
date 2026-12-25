import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { weekOf, fromBusinessTime, businessDay } = await import('../src/field/store.js');
const today = businessDay().date;
const current = weekOf().start;
const last = weekOf().prev;
const prior = weekOf(last).prev;
const path = '/ros/grow/scorecard';
let app;
before(async () => { await resetTables(); app = await buildApp({ logger:false }); });
after(async () => { await app?.close(); await closePool(); });

async function owner(name) {
  const { userId,workspaceId } = await createWorkspaceWithOwner({ email:name+'@example.com', password:'verylongpassword', workspaceName:name });
  await setWorkspaceApps(workspaceId,['crm','field']);
  const browser = createBrowser(app, { cookie:'rh_session='+signSession({ uid:userId,wid:workspaceId,sv:0,exp:Date.now()+3600000 }) });
  const business = async label => (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,'')", [workspaceId,label])).insertId;
  const project = await business(name);
  const url = path+'?project='+project;
  const json = async () => {
    const res = await browser.get(url+'&format=json');
    assert.equal(res.statusCode,200,res.body.slice(0,100));
    return res.json();
  };
  return { userId,workspaceId,project,business,browser,json,url,ids:[workspaceId,project],
    read:async key => (await json()).metrics.find(m => m.key===key),
    write:body => browser.post(url+'&format=json',{ project,...body }) };
}
const goal = { action:'goal',metric:'won',version:0,week:prior,owner:'Jen <manager>',target:'2',direction:'at_least' };

test('13 completed weeks and a separate current week combine scoped CRM, jobs, job costing, time, tasks and reviews',async () => {
  const a = await owner('sources');
  const first = await a.json();
  assert.equal(first.weeks.length,13);
  assert.equal(first.current.start,current);
  assert.ok(first.metrics.every(m => m.cells.every(c => c.actual == null)));
  const other = await a.business('Different');
  const contact = async (pid,day,sample=0) => (await q("INSERT INTO crm_contacts (workspace_id,project_id,name,created_at,is_sample) VALUES (?,?,'Client',?,?)",
    [a.workspaceId,pid,fromBusinessTime(day,'01:00'),sample])).insertId;
  const id = await contact(a.project,prior);
  await contact(other,last);
  await contact(a.project,last,1);
  await contact(a.project,current);
  const deal = async (status,cents) => q("INSERT INTO crm_opportunities (workspace_id,project_id,contact_id,stage_id,title,status,amount_cents,closed_at,closed_at_source) VALUES (?,?,?,1,'Estimate',?,?,?,'event')",
    [...a.ids,id,status,cents,fromBusinessTime(weekOf(last).end,'23:59')]);
  await deal('won',50005);
  await deal('lost',12000);
  const j = (await q("INSERT INTO field_jobs (workspace_id,project_id,contact_id,job_code,status,price_cents,date_contract,date_completed) VALUES (?,?,?,'J1','Paid',20000,?,?)",
    [...a.ids,id,prior,last])).insertId;
  await q('INSERT INTO field_costs (workspace_id,project_id,job_id,materials_cents,sub_labor_cents) VALUES (?,?,?,?,?)',[...a.ids,j,2500,12500]);
  const worker = (await q("INSERT INTO field_workers (workspace_id,project_id,name) VALUES (?,?,'Crew member')",a.ids)).insertId;
  for (const day of weekOf(last).days.slice(0,5)) {
    await q('INSERT INTO field_time_entries (workspace_id,project_id,job_id,worker_id,started_at,ended_at,minutes) VALUES (?,?,?,?,?,?,?)',
      [...a.ids,j,worker,fromBusinessTime(day,'08:00'),fromBusinessTime(day,'17:00'),540]);
  }
  await q("INSERT INTO crm_tasks (workspace_id,project_id,title,completed_at) VALUES (?,?,'Follow up',?)",[...a.ids,fromBusinessTime(last,'15:00')]);
  for (const [rating,spam] of [[5,''],[2,''],[1,'spam']]) {
    await q("INSERT INTO crm_reviews (workspace_id,project_id,source,external_id,author,rating,body,reviewed_at,spam_status) VALUES (?,?,'manual',?,'Client',?,'Thanks',?,?)",
      [...a.ids,String(rating),rating,last,spam]);
  }
  const fresh = await a.json();
  const by = Object.fromEntries(fresh.metrics.map(m=>[m.key,m]));
  const expect = { contacts:0,won:1,booked:50005,close_rate:5000,completed:1,margin:2500,cycle:700,hours:4500,overtime:500,tasks:1,reviews:2,five_star:5000 };
  for (const [key,n] of Object.entries(expect)) assert.equal(by[key].cells[0].actual,n,key);
  assert.equal(by.contacts.cells[1].actual,1);
  assert.equal(by.contacts.cells[2].actual,null);
  assert.equal(by.contacts.current.actual,1);
  assert.equal(by.hours.current.actual,null);
  assert.equal(by.won.current.actual,0);
  await deal('won',0);
  assert.equal((await a.read('booked')).cells[0].actual,null);
});

test('effective dated targets, corrections and follow-up events retain history and reject stale edits', async () => {
  const a = await owner('manager');
  const read = () => a.read('won');
  assert.equal((await a.write(goal)).statusCode,200);
  assert.equal((await a.write(goal)).statusCode,409);
  const actual = { action:'actual',metric:'won',week:last,value:0,why:'Closed without wins',version:1 };
  const racer = await Promise.all([a.write(actual),a.write(actual)]);
  assert.deepEqual(racer.map(r=>r.statusCode).sort(),[200,409]);
  const currentGoal = { ...goal,week:current,version:2,owner:'Sam',direction:'at_most',target:'1' };
  assert.equal((await a.write(currentGoal)).statusCode,200);
  const m = await read();
  assert.equal(m.current.goal.owner,'Sam');
  assert.equal(m.cells[0].goal.owner,goal.owner);
  assert.equal(m.cells[0].result,'miss');
  assert.equal(m.cells[0].actual,0);
  assert.equal(m.cells[0].observed,null);
  assert.equal(m.cells[1].result,'missing');
  assert.equal(m.misses,1);
  assert.equal(m.streak,1);
  const follow = { action:'followup',metric:'won',week:last,version:3,note:'Call the leads who asked for a quote',owner:'Sam',due:today };
  assert.equal((await a.write(follow)).statusCode,200);
  const open = await a.json();
  assert.equal(open.actions.length,1);
  assert.equal(open.actions[0].owner,'Sam');
  const change = { action:'resolve',week:last,metric:'won',version:4,note:'Spoke to both leads' };
  assert.equal((await a.write(change)).statusCode,200);
  assert.equal((await a.json()).actions.length,0);
  assert.equal((await a.write({ ...change,action:'reopen',version:5 })).statusCode,200);
  assert.equal((await a.json()).actions.length,1);
  assert.equal((await a.write({ ...actual,version:6,action:'reset',why:'Import is complete' })).statusCode,200);
  const after = await read();
  assert.equal(after.cells[0].actual,null);
  assert.equal(after.history.length,7);
  const page = await a.browser.get(a.url+'&metric=won&week='+last);
  assert.equal(page.statusCode,200,page.body.slice(0,100));
  assert.match(page.body,/Jen &lt;manager&gt;/);
  assert.match(page.body,/Call the leads/);
  assert.match(page.headers['cache-control'],/no-store/);
  assert.equal((await one('SELECT COUNT(*) n FROM crm_tasks WHERE workspace_id=? AND project_id=?',a.ids)).n,0);
});

test('only a direct owner with both apps can read the page, export or change goals and actuals',async () => {
  const a = await owner('primary'), other = await owner('secondary');
  const fresh = await a.browser.get(a.url);
  assert.equal(fresh.statusCode,200);
  assert.match(fresh.body,/Weekly scorecard/);
  assert.equal((await other.browser.get(a.url)).statusCode,404);
  assert.equal((await other.browser.post(a.url,{ ...goal,project:a.project })).statusCode,404);
  assert.equal((await a.write({ ...goal,project:other.project })).statusCode,404);
  const missing = await app.inject({ method:'POST',url:a.url,headers:{ cookie:a.browser.cookie() },payload:{ ...goal,project:a.project }});
  assert.equal(missing.statusCode,403);
  for (const bad of [{ target:'-1' },{ owner:'' },{ metric:'__proto__' },{ direction:'sideways' },
    { week:'2020-01-01' },{ week:weekOf().next },{ version:'0x0' },{ action:'actual',value:1,why:'' },
    { action:'followup',owner:'Jen',note:'do work',due:'2031-02-29' }]) {
    assert.equal((await a.write({ ...goal,...bad })).statusCode,400,JSON.stringify(bad));
  }
  assert.equal((await a.write({ ...goal,owner:'=HYPERLINK("test")' })).statusCode,200);
  assert.equal((await other.read('won')).version,0);
  const csv = await a.browser.get(a.url+'&format=csv');
  assert.equal(csv.statusCode,200);
  assert.match(csv.body,/'=HYPERLINK/);
  assert.equal(csv.body.trim().split('\n').length,157);
  await setWorkspaceApps(a.workspaceId,['crm'],{ status:'canceled' });
  assert.equal((await a.browser.get(a.url+'&format=csv')).statusCode,403);
  assert.equal((await a.write(goal)).statusCode,403);
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?",[other.workspaceId,other.userId]);
  assert.equal((await other.browser.get(other.url+'&format=json')).statusCode,403);
  assert.equal((await other.write(goal)).statusCode,403);
});

test('meeting records reject stale figures, keep the original numbers and flag later corrections',async () => {
  const a = await owner('meeting');
  const snapshot = async () => (await a.json()).review;
  const review = { action:'review',week:last,note:'Focus on booking five estimates', fingerprint:(await snapshot()).fingerprint };
  assert.equal((await a.write(review)).statusCode,409);
  await a.write(goal);
  await a.write({ action:'actual',week:last,metric:'won',version:1,value:1,why:'One signed contract' });
  assert.equal((await a.write(review)).statusCode,409);
  review.fingerprint = (await snapshot()).fingerprint;
  assert.equal((await a.write({ ...review, week:current })).statusCode,400);
  assert.equal((await a.write(review)).statusCode,200);
  assert.equal((await a.write(review)).statusCode,409);
  assert.equal((await snapshot()).changed,false);
  await a.write({ action:'actual',week:last,metric:'won',version:2,value:2,why:'Another sale signed' });
  const changed = await snapshot();
  assert.equal(changed.changed,true);
  assert.equal(changed.saved.items.find(m=>m.key==='won').actual,1);
  const page = await a.browser.get(a.url);
  assert.equal(page.statusCode,200);
  assert.match(page.body,/Focus on booking five estimates/);
  assert.match(page.body,/changed since/);
});
