import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.MARKET_PRACTICE_OFFLINE = '0';
process.env.MARKET_FIRECRAWL = '1';
process.env.FIRECRAWL_API_KEY = 'fixture-only';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { marketJobKey, saveMarketSchedule } = await import('../src/seo/market-history.js');
const { monthKey, decode } = await import('../src/seo/market-evidence.js');
const { refreshStatus, requestRefresh } = await import('../src/learn/market-refresh.js');

before(resetTables);
after(closePool);
const watched = 'ridge.example.org';
const ids = s => [s.workspaceId, s.projectId];
async function owner(name) {
  const s = await createWorkspaceWithOwner({workspaceName:name, email:name+'@example.org', password:'fixture-password-123'});
  await setWorkspaceApps(s.workspaceId, ['seo']);
  const projectId = (await q("INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,'')", [s.workspaceId,name])).insertId;
  await q('INSERT INTO competitor_watch(project_id,domain) VALUES (?,?)', [projectId,watched]);
  return {...s, projectId, canManageTeam:true, role:'owner'};
}

const form = ({revision,month,watchStamp}, source='monthly') => ({source,confirm:'yes',revision:String(revision),month,watchStamp});
const schedule = s => saveMarketSchedule(s, {action:'schedule',revision:0});
const count = async s => Number((await one('SELECT COUNT(*) n FROM jobs WHERE workspace_id=?',[s.workspaceId])).n);
// Every submit uses a test double. No job handlers, network calls or live queue.
function fakeQueue(s) {
  const calls = [];
  const send = body => requestRefresh(s,body,async (...args) => calls.push(args));
  return {calls,send};
}

test('the owner can request a free one-time watchlist read independently of monthly reports', async () => {
  const s = await owner('free-refresh');
  const {calls,send} = fakeQueue(s);
  const status = await refreshStatus(s);
  assert.deepEqual(status.domains,[watched]);
  assert.deepEqual([status.available,status.sitemaps.available,status.monthly.available,status.revision],[true,true,false,0]);
  const body = form(status,'sitemaps');
  assert.equal(await count(s),0);
  await assert.rejects(send(form(status)),{statusCode:409});
  await assert.rejects(send({...body,confirm:['yes']}),{statusCode:400});
  await assert.rejects(send({...body,source:'rank_check'}),{statusCode:400});
  await assert.rejects(send({...body,revision:['0']}),{statusCode:409});
  const result = await send({...body,projectId:0,domains:['injected.example.org'],once:false,key:'bad'});
  assert.equal(result.jobId,1);
  assert.deepEqual(calls, [['competitor_sitemaps',{key:'competitor-sitemaps:'+s.projectId,projectId:s.projectId,once:true},
    {workspaceId:s.workspaceId,dedupe:true}]]);
  await q('INSERT INTO competitor_watch(project_id,domain) VALUES (?,?)',[s.projectId,'new.example.org']);
  await assert.rejects(send(body),/watchlist/i);
  await q("INSERT INTO competitor_watch(project_id,domain) VALUES (?,'localhost')",[s.projectId]);
  assert.equal((await refreshStatus(s)).sitemaps.available,false);
  await q('DELETE FROM competitor_watch WHERE project_id=?',[s.projectId]);
  assert.equal((await refreshStatus(s)).available,false);
  assert.equal(calls.length,1);
  assert.equal(await count(s),0);
});

test('monthly uses the scheduler key for exactly the last closed month and declines stale, paused or saved requests', async () => {
  const s = await owner('scheduled-refresh');
  const {calls,send} = fakeQueue(s);
  await schedule(s);
  const status = await refreshStatus(s);
  const body = form(status);
  assert.equal(status.monthly.available,true);
  assert.equal(status.month,monthKey(new Date(),-1));
  await assert.rejects(send({...body,month:monthKey()}),{statusCode:409});
  await assert.rejects(send({...body,revision:'0'}),{statusCode:409});
  await send(body);
  const payload = {key:marketJobKey(...ids(s),status.month,1), projectId:s.projectId, month:status.month, revision:1};
  assert.deepEqual(calls,[['market_month',payload,{workspaceId:s.workspaceId,dedupe:true}]]);
  await q('INSERT INTO market_reports(workspace_id,project_id,report_month,report_json) VALUES(?,?,?,?)',
    [...ids(s),status.month,JSON.stringify({rows:[],frozen:true})]);
  await assert.rejects(send(body),/saved/i);
  assert.equal(decode((await one('SELECT report_json FROM market_reports WHERE workspace_id=? AND project_id=?',ids(s))).report_json).frozen,true);
  await saveMarketSchedule(s,{action:'pause',revision:1});
  await assert.rejects(send(body),{statusCode:409});
  await assert.rejects(send(form(await refreshStatus(s))),/schedule|paused/i);
  assert.equal(calls.length,1);
});

test('queued and running work is visible, exhausted monthly jobs stay closed until a new schedule revision', async () => {
  const s = await owner('prior-refresh');
  await schedule(s);
  const {send,calls} = fakeQueue(s);
  const body = form(await refreshStatus(s));
  // Fixtures have a future run date. They model existing queue state only.
  const prior = async (type,key) => (await q(`INSERT INTO jobs(workspace_id,type,payload,state,run_after)
    VALUES(?,?,?,'queued',DATE_ADD(NOW(),INTERVAL 1 YEAR))`, [s.workspaceId,type,JSON.stringify({key,projectId:s.projectId})])).insertId;
  const previous = await prior('market_month',marketJobKey(...ids(s),body.month,1));
  const scan = await prior('competitor_sitemaps','competitor-sitemaps:'+s.projectId);
  const state = (id,value) => q('UPDATE jobs SET state=? WHERE workspace_id=? AND id=?',[value,s.workspaceId,id]);
  assert.equal((await refreshStatus(s)).available,false);
  await assert.rejects(send({...body,source:'sitemaps'}),/queued/i);
  await state(scan,'done');
  assert.equal((await refreshStatus(s)).sitemaps.available,true);
  for (const value of ['queued','running','failed','done']) {
    await state(previous,value);
    await assert.rejects(send(body),{statusCode:409});
  }
  await saveMarketSchedule(s,{action:'schedule',revision:1});
  await assert.rejects(send(body),{statusCode:409});
  await send(form(await refreshStatus(s)));
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].revision,2);
});

test('Firecrawl must already be authorized, still available and independently confirmed for the listed sites', async () => {
  const s = await owner('render-refresh');
  const {send,calls} = fakeQueue(s);
  await q("INSERT INTO launch_dark_flags(workspace_id,project_id,flag_key,is_enabled,staging_verified) VALUES(?,?,'firecrawl_live',1,1)",ids(s));
  await saveMarketSchedule(s,{action:'schedule',revision:0,render:'1',confirm:'yes',domains:[watched]});
  const status = await refreshStatus(s);
  assert.deepEqual(status.renderDomains,[watched]);
  const body = form(status);
  await assert.rejects(send(body),/Firecrawl/);
  await assert.rejects(send({...body,firecrawl:['yes']}),/Firecrawl/);
  await send({...body,firecrawl:'yes',domains:['other.example.org']});
  assert.deepEqual(Object.keys(calls[0][1]).sort(),['key','month','projectId','revision']);
  await q("UPDATE launch_dark_flags SET staging_verified=0 WHERE workspace_id=? AND project_id=? AND flag_key='firecrawl_live'",ids(s));
  assert.equal((await refreshStatus(s)).monthly.available,false);
  await assert.rejects(send({...body,firecrawl:'yes'}),{statusCode:409});
  await q("UPDATE competitor_watch SET domain='changed.example.org' WHERE project_id=?",[s.projectId]);
  assert.equal((await refreshStatus(s)).monthly.available,false);
  assert.equal(calls.length,1);
  assert.equal(await count(s),0);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM market_render_slots WHERE workspace_id=? AND project_id=?',ids(s))).n),0);
});

test('offline staging, project boundaries and revoked owner or SEO access prevent submission', async () => {
  const s = await owner('offline-refresh'), other = await owner('second-refresh');
  const {send,calls} = fakeQueue(s);
  const body = form(await refreshStatus(s),'sitemaps');
  process.env.MARKET_PRACTICE_OFFLINE = '1';
  try {
    assert.equal((await refreshStatus(s)).available,false);
    await assert.rejects(send(body),/offline/i);
  } finally { process.env.MARKET_PRACTICE_OFFLINE = '0'; }
  await assert.rejects(refreshStatus({...s,projectId:other.projectId}),{statusCode:404});
  await assert.rejects(refreshStatus({...s,userId:other.userId}),{statusCode:403});
  await assert.rejects(refreshStatus({...s,role:'admin'}),{statusCode:403});
  await assert.rejects(refreshStatus({...s,canManageTeam:false}),{statusCode:403});
  await setWorkspaceApps(s.workspaceId,['seo'],{status:'canceled'});
  await assert.rejects(send(body),{statusCode:403});
  await setWorkspaceApps(s.workspaceId,['seo']);
  await q("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND user_id=?",[s.workspaceId,s.userId]);
  await assert.rejects(send(body),{statusCode:403});
  assert.equal(calls.length,0);
});
