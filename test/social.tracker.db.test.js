import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';

await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
await import('../src/tools/index.js');
const { deps } = await import('../src/tools/social.js');
const { getTool } = await import('../src/tools/registry.js');
const { executeReport, reportSchema } = await import('../src/api/reports.js');
const { runTool } = await import('../src/api/tools.js');
const name = 'social/tracker';
const keyNames = ['YOUTUBE_API_KEY','GOOGLE_API_KEY','PSI_API_KEY'];
const saved = keyNames.map(k=>process.env[k]);
let calls = 0;
before(async () => {
  await resetTables();
  for (const key of keyNames) delete process.env[key];
  deps.youtubeHttp = async url => {
    calls++;
    throw new Error('Unexpected upstream response at '+url);
  };
});
after(async () => {
  deps.youtubeHttp = undefined;
  keyNames.forEach((k,i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  await closePool();
});
async function tenant(label) {
  const {workspaceId:id,userId} = await createWorkspaceWithOwner({
    workspaceName:label, email:label+'@example.org', password:'only-fixture-password',
  });
  await setWorkspaceApps(id,['seo']);
  const workspace = {id,plan:'free'};
  const project = (await q("INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,'')",[id,label])).insertId;
  const auth = {kind:'api-key',apiKeyId:1,scopes:['read'],user:{id:userId,role:'owner'},workspace};
  const channel = (await q('INSERT INTO youtube_channels(project_id,channel_ref,ours) VALUES(?,?,1)',[project,'@'+label])).insertId;
  return {auth,workspace,project,channel};
}
const snapshot = (id,subs,hidden,videos,views,date) => q(`INSERT INTO youtube_channel_stats
  (channel_ref_id,subscribers,subscribers_hidden,videos,views,fetched_at) VALUES(?,?,?,?,?,?)`,[id,subs,hidden,videos,views,date]);
const report = (s,params={}) => executeReport({auth:s.auth,name,params:{project:s.project,...params}});
const tracker = (s,project=s.project) => getTool(name).handler({
  workspace:s.workspace,project:{id:project},input:{run:true},
  req:{auth:s.auth,method:'POST',query:{action:'youtube'}},
});

test('the report reads only saved project snapshots without credentials, including after key removal',async()=>{
  const s = await tenant('first-tracker'), other = await tenant('other-tracker');
  const schema = reportSchema(name);
  assert.equal(schema.cost.class,'free');
  assert.equal((await report(s)).body.result.state,'needs');
  await snapshot(other.channel,123,0,456,98765,'2026-07-05');
  await snapshot(s.channel,99,0,6,800,'2026-07-01');
  await snapshot(s.channel,101,0,8,900,'2026-07-02');
  await snapshot(s.channel,100,0,9,999,'2026-07-03');
  const result = await report(s,{action:'youtube'});
  assert.equal(result.status,200);
  assert.equal(result.body.status,'partial');
  assert.match(result.body.partial_note,/Meta|Facebook|Instagram/i);
  const vm = result.body.result;
  assert.equal(vm.state,'ok');
  assert.equal(vm.actions.length,0);
  assert.equal(vm.source.cached,true);
  assert.equal(vm.source.cost_usd,0);
  assert.equal(vm.tables[0].rows.length,1);
  const row = vm.tables[0].rows[0];
  assert.deepEqual([row.channel,row.subscribers,row.subsChange,row.videosChange,row.viewsChange],['@first-tracker',100,-1,1,99]);
  assert.equal(new Date(row.previousFetched).toISOString().slice(0,10),'2026-07-02');
  assert.equal((await report(s,{project:other.project})).status,404);
  assert.equal((await tracker(s,other.project)).statusCode,403);
  assert.equal(calls,0);
  await setWorkspaceApps(s.workspace.id,['seo'],{status:'canceled'});
  assert.equal((await report(s)).status,403);
});

test('subscriber changes stay private if either snapshot is hidden and missing values stay unknown',async()=>{
  const s = await tenant('privacy');
  const read = async () => (await report(s)).body.result.tables[0].rows[0];
  await snapshot(s.channel,90,0,4,0,'2026-07-01');
  const first = await read();
  assert.deepEqual([first.views,first.viewsChange,first.subsChange,first.previousFetched],[0,null,null,null]);
  await snapshot(s.channel,95,1,6,null,'2026-07-02');
  const hidden = await read();
  assert.deepEqual([hidden.subscribers,hidden.subsChange,hidden.videosChange,hidden.viewsChange],[null,null,2,null]);
  await snapshot(s.channel,98,0,7,45,'2026-07-03');
  const visible = await read();
  assert.deepEqual([visible.subscribers,visible.subsChange,visible.viewsChange],[98,null,null]);
});

test('cached and dry runs never call YouTube, only a scoped refresh can run, and errors cannot disclose the key',async()=>{
  const s = await tenant('refresh-test');
  await snapshot(s.channel,10,0,1,30,'2026-07-03');
  const run = auth => runTool({auth,toolkit:'social',slug:'tracker',args:{project:s.project,run:true,action:'youtube'}});
  const allowed = {...s.auth,scopes:['read','run']};
  const unavailable = await run(allowed);
  assert.match(unavailable.body.flash,/key/i);
  assert.equal(unavailable.body.state,'ok');
  const secret='fake-youtube-fixture';
  process.env.YOUTUBE_API_KEY=secret;
  try {
    const dry = await report(s,{run:true,dry_run:true,action:'youtube'});
    assert.equal(dry.body.mode,'dry_run');
    assert.equal((await tracker(s)).statusCode,403);
    assert.equal((await tracker({...s,auth:allowed},(await tenant('foreign-channel')).project)).statusCode,403);
    const view = await report({...s,auth:allowed});
    assert.equal(view.body.result.actions[0].method,'post');
    assert.equal(calls,0);
    const refreshed = await run(allowed);
    assert.equal(calls,1);
    assert.match(refreshed.body.flash,/fail|problem/i);
    assert.ok(!JSON.stringify(refreshed.body).includes(secret));
    assert.equal(Number((await one('SELECT COUNT(*) n FROM youtube_channel_stats WHERE channel_ref_id=?',[s.channel])).n),1);
  } finally { delete process.env.YOUTUBE_API_KEY; }
});
