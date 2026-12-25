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

test('live evidence is project-scoped, time is net of stopped entries and forecasts subtract tracked work from signed jobs', async () => {
  const x = await owner('lens'), other = await x.project('different');
  const live = await x.json();
  assert.equal(live.statusCode, 200);
  assert.match(live.headers['cache-control'], /no-store/);
  const month = live.json().live.months[0].month;
  const job = async (project, code, status, date) => (await q('INSERT INTO field_jobs (workspace_id,project_id,job_code,status,date_build_start) VALUES (?,?,?,?,?)',
    [x.workspaceId,project,code,status,date])).insertId;
  const j = await job(x.p,'1','Scheduled',month+'-05');
  await job(x.p,'2','Bid Submitted',month+'-01');
  await job(x.p,'3','In Progress',null);
  await job(other,'4','Scheduled',month+'-01');
  await job(x.p,'5','Canceled',month+'-02');
  const w = (await q("INSERT INTO field_workers (workspace_id,project_id,name) VALUES (?,?,'Person One')", x.ids)).insertId;
  const week = weekOf().prev;
  const entry = async (started, minutes) => q('INSERT INTO field_time_entries (workspace_id,project_id,job_id,worker_id,started_at,ended_at,minutes) VALUES (?,?,?,?,?,?,?)',
    [...x.ids,j,w,fromBusinessTime(started,'07:00'),minutes ? fromBusinessTime(started,'16:00') : null, minutes]);
  for (const day of weekOf(week).days.slice(0,5)) await entry(day,540);
  await entry(today,null);
  const evidence = (await x.json()).json().live;
  assert.equal(evidence.signed,2);
  assert.equal(evidence.undated,1);
  assert.equal(evidence.bids,1);
  assert.equal(evidence.active,1);
  assert.equal(evidence.weeks.at(-1).overtime,300);
  assert.equal(evidence.observedWeeks,1);
  const res = await x.post(assumptions);
  assert.equal(res.statusCode,200,res.body.slice(0,180));
  const { plan } = (await x.json('&plan=' + res.json().id)).json();
  assert.equal(plan.forecast.options.hire.rows[0].incoming, (18*60+15)*60);
  assert.equal(plan.forecast.options.hire.rows[1].incoming,18*60*60);
  assert.equal(plan.forecast.inputs.revenue,8550);
  const html = await x.browser.get(x.url);
  assert.equal(html.statusCode,200, html.body.slice(0,120));
  assert.match(html.body,/Lead &lt;installer&gt;/);
  assert.doesNotMatch(html.body,/<installer>/);
  assert.match(html.body,/Subcontract/);
  assert.match(html.body,/Review date/);
  assert.ok(!JSON.stringify(plan).includes('Person One'));
  const csv = await x.browser.get(x.url + '&format=csv');
  assert.equal(csv.statusCode,200);
  assert.match(csv.headers['content-type'],/text\/csv/);
  assert.equal(csv.body.trim().split('\n').length,37);
  assert.doesNotMatch(csv.body,/Person One/);
  await job(x.p,'6','Sold',month+'-05');
  const after = (await x.json()).json();
  assert.equal(after.live.signed,3);
  assert.equal(after.plan.forecast.observed.signed,2);
});

test('sequential, scoped owner decisions persist, stale tabs conflict and a reviewed snapshot stays immutable', async () => {
  const x = await owner('workflow');
  const fresh = await x.browser.get(x.url);
  assert.equal(fresh.statusCode,200);
  assert.match(fresh.body,/Hiring forecast/);
  assert.match(fresh.body,/name="request_id"/);
  const saved = await x.post(assumptions);
  assert.equal(saved.statusCode,200,saved.body.slice(0,100));
  const plan = saved.json().id;
  assert.equal((await x.post(assumptions)).json().id,plan);
  assert.equal((await x.post({ ...assumptions, count:2 })).statusCode,409);
  assert.equal((await x.post({ ...assumptions, cash:'', request_id:randomUUID() })).statusCode,400);
  assert.equal((await x.post({ action:'milestone', plan, version:0, index:0, done:1 })).statusCode,409);
  const decide = { action:'decide',plan,version:0,choice:'contract',review,why:'Cover the spring rush' };
  for (const invalid of [{ review:'2030-02-31' }, { review:'2000-01-01' }, { choice:'injected' }, { why:'' }]) {
    assert.equal((await x.post({ ...decide,...invalid })).statusCode,400);
  }
  const results = await Promise.all([x.post(decide), x.post(decide)]);
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
  const check = { action:'milestone',plan,index:0,done:1,version:1 };
  assert.equal((await x.post({ ...check,index:999 })).statusCode,400);
  assert.equal((await x.post(check)).statusCode,200);
  assert.equal((await x.post(check)).statusCode,409);
  const detail = () => x.json('&plan=' + plan).then(r => r.json().plan);
  const selected = await detail();
  assert.equal(selected.version,2);
  assert.equal(selected.choice,'contract');
  assert.equal(selected.steps[0].done,true);
  assert.equal(selected.history.length,2);
  assert.equal((await x.post({ ...check,done:0,version:2 })).statusCode,200);
  assert.equal((await detail()).steps[0].done,false);
  const html = await x.browser.get(x.url);
  assert.equal(html.statusCode,200);
  assert.match(html.body,/Cover the spring rush/);
  const outcome = { action:'outcome',plan,version:3,why:'Partner delivered',actual_hours:42,actual_cash:'54321.65',month:1 };
  assert.equal((await x.post(outcome)).statusCode,400);
  assert.equal((await x.post({ ...outcome,month:0 })).statusCode,200);
  assert.equal((await detail()).outcome.cash,5432165);
  assert.equal((await x.post({ ...check,version:4 })).statusCode,409);
  assert.equal((await x.browser.get(x.url)).statusCode,200);
  const copy = await x.browser.get(x.url + '&plan=' + plan + '&edit=1');
  assert.match(copy.body,/value="85.50"/);
  assert.equal((await one('SELECT COUNT(*) n FROM field_workers WHERE workspace_id=? AND project_id=?', x.ids)).n,0);
});

test('project, permission, ownership and CSRF checks apply to snapshots, history and exports', async () => {
  const a = await owner('only'), b = await owner('other');
  const id = (await a.post(assumptions)).json().id;
  assert.ok(id);
  const project = await a.project('empty');
  assert.equal((await a.browser.get(path+'?project='+project+'&plan='+id)).statusCode,404);
  assert.equal((await a.browser.get(path+'?project='+b.p)).statusCode,404);
  assert.equal((await b.json('&plan='+id)).statusCode,404);
  assert.equal((await b.browser.get(b.url+'&format=csv&plan='+id)).statusCode,404);
  assert.equal((await b.post({ action:'decide', plan:id,version:0,choice:'hire',review,why:'ignore' })).statusCode,404);
  assert.equal((await a.post({ ...assumptions, project })).statusCode,404);
  const missing = await app.inject({ url:a.url,method:'POST',headers:{ cookie:a.browser.cookie() },payload:{ project:a.p,...assumptions } });
  assert.equal(missing.statusCode,403);
  await setWorkspaceApps(a.workspaceId,['crm'], { status:'canceled' });
  assert.equal((await a.json()).statusCode,403);
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?", [b.workspaceId,b.userId]);
  assert.equal((await b.json()).statusCode,403);
  assert.equal((await b.post(assumptions)).statusCode,403);
});
