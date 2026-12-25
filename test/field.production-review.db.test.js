import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');
const { businessDay, fromBusinessTime } = await import('../src/field/store.js');
const { productionReview } = await import('../src/field/production-review.js');
let app;
before(async () => { await resetTables(); app = await buildApp({logger:false}); });
after(async () => { await app?.close(); await closePool(); });

async function business(name) {
  const {workspaceId,userId} = await createWorkspaceWithOwner({
    email:name+'@example.org',password:'temporary1!test',workspaceName:name,plan:'pro',
  });
  await setWorkspaceApps(workspaceId,['field','crm']);
  const add = async label => (await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')",[workspaceId,label])).insertId;
  const projectId = await add(name);
  const login = uid => createBrowser(app,{cookie:'rh_session='+signSession({uid,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
  return {workspaceId,userId,projectId,add,login,b:login(userId),url:'/ros/grow/production?project='+projectId};
}

test('production aggregates separate time and task counts, excludes other projects and omits private text', async () => {
  const me = await business('production');
  const ids = [me.workspaceId,me.projectId];
  const sibling = await me.add('Different');
  const date = businessDay().date;
  const started = fromBusinessTime(date,'07:00');
  const finished = fromBusinessTime(date,'08:30');
  const yesterday = new Date(Date.now()-2*86400000);
  const j = (await q("INSERT INTO field_jobs(workspace_id,project_id,job_code,status,status_changed_at,crew,lead_source,sales_rep,type,address,description) VALUES (?,?,'=job','In Progress',?,'<West>','Ad','Sam','Repair','Private address','Hidden note')",
    [...ids,new Date(Date.now()-20*86400000)])).insertId;
  await q("INSERT INTO field_jobs(workspace_id,project_id,job_code,status,archived_at) VALUES (?,?,'archived','Sold',NOW()),(?,?,'outside','Sold',NULL),(?,?,'lead','Needs Bid',NULL)", [...ids,me.workspaceId,sibling,...ids]);
  await q("INSERT INTO field_jobs(workspace_id,project_id,job_code,status,date_contract,date_completed) VALUES (?,?,'J2','Completed',?,?)",[...ids,date,date]);
  const w = (await q("INSERT INTO field_workers(workspace_id,project_id,name) VALUES (?,?,'Private worker')",ids)).insertId;
  await q('INSERT INTO field_time_entries(workspace_id,project_id,job_id,worker_id,started_at,ended_at,minutes) VALUES (?,?,?,?,?,?,90),(?,?,?,?,?,NULL,NULL)',
    [...ids,j,w,started,finished,...ids,j,w,finished]);
  const task = (await q("INSERT INTO crm_tasks(workspace_id,project_id,job_id,title,due_at,is_blocking) VALUES (?,?,?,'Private task',?,1)",[...ids,j,yesterday])).insertId;
  await q("INSERT INTO crm_tasks(workspace_id,project_id,job_id,title,due_at,completed_at) VALUES (?,?,?,'Due today',?,NULL),(?,?,?,'Done',?,NOW())",
    [...ids,j,started,...ids,j,yesterday]);
  await q("INSERT INTO field_blocking_tasks(workspace_id,project_id,field_job_id,task_id,status) VALUES (?,?,?,?,'open'),(?,?,?,NULL,'open'),(?,?,?,NULL,'waived')",
    [...ids,j,task,...ids,j,...ids,j]);
  const json = await me.b.get(me.url+'&format=json');
  assert.equal(json.statusCode,200,json.body.slice(0,180));
  assert.match(json.headers['cache-control'], /no-store/);
  assert.doesNotMatch(json.body,/outside|archived|Private|Hidden note/);
  const r = json.json();
  assert.equal(r.total,2);
  assert.equal(r.summary.active,1);
  assert.equal(r.summary.completed,1);
  assert.equal(r.rows[0].minutes,90);
  assert.equal(r.rows[0].blockers,2);
  assert.equal(r.rows[0].openTasks,2);
  assert.equal(r.rows[0].lateTasks,1);
  assert.equal(r.rows[0].stageDays,20);
  const csv = await me.b.get(me.url+'&view=late&format=csv');
  assert.equal(csv.statusCode,200);
  assert.match(csv.headers['content-disposition'],/attachment; filename="production/);
  assert.match(csv.body,/'=job/);
  assert.doesNotMatch(csv.body,/J2|outside|Private|Hidden note/);

  for (const view of ['classic','app']) {
    await setView(me.workspaceId,me.userId,view);
    const page = await me.b.get(me.url+'&source=Ad&view=late&crew=%3CWest%3E');
    assert.equal(page.statusCode,200,page.body.slice(0,170));
    assert.match(page.body,view==='classic'?/id="classic-navigation"/:/data-shell="ros"/);
    const $ = load(page.body);
    assert.equal($('.production-review h1').text().trim(),'Production efficiency');
    assert.equal($('.production-review a[data-job]').attr('href'), view==='classic'
      ? '/field/job?project='+me.projectId+'&job='+j : '/ros/jobs/'+j+'?project='+me.projectId);
    assert.equal($('.production-review select[name=crew]').val(),'<West>');
    assert.doesNotMatch(page.body,/<West>|Private task|Hidden note/);
    const exportLink = $('.production-review a[download]').attr('href');
    assert.match(exportLink,/format=csv/);
    assert.match(exportLink,/view=late/);
    assert.match(exportLink,/source=Ad/);
  }
});

test('only direct full owners may read or export a production review',async () => {
  const me = await business('production-owner');
  const other = await business('production-other');
  const member = (await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,'production-team@example.org','Team','disabled','member')",[me.workspaceId])).insertId;
  const team = me.login(member);
  for (const suffix of ['', '&format=json','&format=csv']) {
    assert.equal((await other.b.get(me.url+suffix)).statusCode,404);
    assert.ok([403,404].includes((await team.get(me.url+suffix)).statusCode));
  }
  await assert.rejects(productionReview({...me,forceCrmOwn:true}),{statusCode:403});
  for (const bad of ['&days=8','&days=7&days=90','&format=xlsx','&staleDays=-7','&view=constructor']) {
    assert.equal((await me.b.get(me.url+bad)).statusCode,400,bad);
  }
});

test('both shells compare an active job against matching completions even in a filtered job list', async () => {
  const me = await business('production-reference');
  const ids = [me.workspaceId,me.projectId];
  const date = businessDay().date;
  const started = fromBusinessTime(date,'07:00');
  const worker = (await q("INSERT INTO field_workers(workspace_id,project_id,name) VALUES (?,?,'Builder')",ids)).insertId;
  for (const [index,mins] of [60,120,180,240].entries()) {
    const active = index===3;
    const job = (await q("INSERT INTO field_jobs(workspace_id,project_id,job_code,type,status,date_completed) VALUES (?,?,?,'Repair',?,?)",
      [...ids,'LAB'+index,active?'In Progress':'Completed',active?null:date])).insertId;
    const start = new Date(started.getTime()+index*4*3600000);
    await q('INSERT INTO field_time_entries(workspace_id,project_id,job_id,worker_id,started_at,ended_at,minutes) VALUES (?,?,?,?,?,?,?)',
      [...ids,job,worker,start,new Date(start.getTime()+mins*60000),mins]);
  }
  for (const view of ['classic','app']) {
    await setView(me.workspaceId,me.userId,view);
    const page = await me.b.get(me.url+'&view=unplanned');
    assert.equal(page.statusCode,200,page.body.slice(0,170));
    const $ = load(page.body);
    const text = $('.production-review .pr-reference').text().replace(/\s+/g,' ').trim();
    assert.match(text,/Typical labor · 2 h median across 3 other Repair jobs/);
    assert.match(text,/2 h above the median so far/);
  }
});

test('only a complete and unique locked estimate supplies planned hours, independent of old revisions and customer approval',async () => {
  const est = await import('../src/field/estimating.js');
  const me = await business('production-estimate');
  const ids = [me.workspaceId,me.projectId];
  const job = (await q("INSERT INTO field_jobs(workspace_id,project_id,job_code,status) VALUES (?,?,'LAB','Sold')",ids)).insertId;
  const worker = (await q("INSERT INTO field_workers(workspace_id,project_id,name) VALUES (?,?,'Builder')",ids)).insertId;
  const started = fromBusinessTime(businessDay().date,'07:00');
  await q('INSERT INTO field_time_entries(workspace_id,project_id,job_id,worker_id,started_at,ended_at,minutes) VALUES (?,?,?,?,?,?,?)',
    [...ids,job,worker,started,new Date(started.getTime()+240*60000),240]);
  const read = async () => (await productionReview(me)).rows[0];
  assert.equal((await read()).estimateState,'none');
  const plan = await est.createEstimate(me,{job_id:job,name:'Private plan'});
  const saved = await est.saveItems(me,{id:plan.id,revision:plan.revision,items:[
    {kind:'title',description:'Work'},
    {kind:'item',description:'Private material',quantity:2,labor_hours_per_unit:1.5,unit:'EA'},
  ]});
  assert.equal((await read()).estimateState,'draft');
  const locked = await est.setLocked(me,{id:plan.id,revision:saved.revision},true);
  const row = await read();
  assert.equal(row.estimateState,'locked');
  assert.equal(row.estimateLines,1);
  assert.equal(row.estimatedMinutes,180);
  assert.equal(row.estimateDeltaMinutes,60);
  for(const view of ['classic','app']){
    await setView(me.workspaceId,me.userId,view);
    const page = await me.b.get(me.url);
    assert.equal(page.statusCode,200,page.body.slice(0,170));
    assert.doesNotMatch(page.body,/Private material|Private plan/);
    const text = load(page.body)('.pr-plan').text().replace(/\s+/g,' ');
    assert.match(text,/3 h planned/);
    assert.match(text,/1 h above/);
  }
  const child = await est.createRevision(me,{id:plan.id,revision:locked.revision});
  assert.equal((await read()).estimateState,'draft');
  const partial = await est.saveItems(me,{id:child.id,revision:child.revision,item:{
    kind:'item',description:'Additional line',quantity:2,unit:'EA',
  }});
  await est.setLocked(me,{id:child.id,revision:partial.revision},true);
  const missing = await read();
  assert.equal(missing.estimateState,'incomplete');
  assert.equal(missing.estimateLines,2);
  assert.equal(missing.estimatedLines,1);
  assert.equal(missing.estimatedMinutes,null);
  await est.createEstimate(me,{job_id:job,name:'Alternative'});
  assert.equal((await read()).estimateState,'ambiguous');
  assert.equal((await read()).estimateDeltaMinutes,null);
});
