import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { saveAiSettings, aiDeps, runLlm } = await import('../src/ai/llm.js');

const session = (uid, wid) => 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
let app, a, b, other, jobId;
async function tenant(name) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: name + '@example.com', workspaceName: name, password: 'test-long-enough' });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, name, name + '.example']);
  return { workspaceId, userId, projectId: p.insertId, browser: createBrowser(app, { cookie: session(userId, workspaceId) }) };
}
before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
  a = await tenant('work-log');
  b = await tenant('separate');
  other = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Other','other.example')", [a.workspaceId])).insertId;
  jobId = (await q("INSERT INTO field_jobs (workspace_id,project_id,job_code) VALUES (?,?,'TEST-131')", [a.workspaceId,a.projectId])).insertId;
});
after(async () => { await app?.close(); await closePool(); });

const brief = () => '/ros/jobs/' + jobId + '/brief';
const log = (t, more = '') => '/ros/work-log?project=' + t.projectId + more;
const payload = () => ({ project: String(a.projectId), action: 'save', revision: '0', outcome: 'Finish <flashing>', deadline: '2090-01-31',
  may_do: 'Take photos\nMeasure', ask_first: 'Change price', cadence: 'weekly' });

test('brief revisions, check-ins, Today on both surfaces, close and reopen all read the saved job', async () => {
  const url = brief() + '?project=' + a.projectId;
  const page = await a.browser.get(url);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="_csrf"/);
  assert.match((await a.browser.get('/ros/jobs/' + jobId + '?project=' + a.projectId)).body, /\/brief\?project=/);
  const saves = await Promise.all([a.browser.post(brief(), payload()), a.browser.post(brief(), payload())]);
  assert.deepEqual(saves.map(x => x.statusCode).sort(), [303,409]);
  const saved = await a.browser.get(saves.find(x => x.statusCode === 303).headers.location);
  assert.match(saved.body, /Finish &lt;flashing&gt;/);
  assert.doesNotMatch(saved.body, /<flashing>/);
  const todayPages = ['/ros/today', '/library/app/today'];
  for (const path of todayPages) {
    const today = await a.browser.get(path + '?project=' + a.projectId);
    assert.equal(today.statusCode, 200);
    assert.match(today.body, /TEST-131/);
    assert.match(today.body, /Finish &lt;flashing&gt;/);
    assert.match(today.body, /\/ros\/work-log/);
  }
  const pulse = async () => (await a.browser.get('/api/ros/v2/today?project=' + a.projectId)).json().pulse;
  assert.equal((await pulse()).items[0].job_id, jobId);
  const action = (kind, revision) => a.browser.post(brief(), { action: kind, project: a.projectId, revision, note: 'Crew arrived' });
  assert.equal((await action('checkin',1)).statusCode,303);
  assert.equal((await pulse()).items.length,0);
  assert.equal((await action('close',2)).statusCode,303);
  assert.equal((await action('reopen',3)).statusCode,303);
  const { current, history } = (await a.browser.get(url + '&format=json')).json();
  assert.equal(current.revision, 4);
  assert.equal(history.find(h => h.action === 'checkin').note, 'Crew arrived');
  assert.equal(current.may_do, 'Take photos\nMeasure');
  assert.equal((await pulse()).items.length,1);
  assert.match((await a.browser.get(log(a,'&kind=brief'))).body, /TEST-131/);
});

test('invalid, stale, cross-workspace, cross-project and CSRF writes cannot change a brief', async () => {
  const old = (await a.browser.get(brief() + '?project=' + a.projectId + '&format=json')).json().current?.revision || 0;
  for (const patch of [{deadline:'2026-02-29'}, {revision:-1}, {action:'approve'}, {cadence:'instant'}, {outcome:' '}, {may_do: 'x'.repeat(2001)}, {ask_first: ['one']}]) {
    assert.equal((await a.browser.post(brief(), {...payload(), revision: old, ...patch})).statusCode,400);
  }
  assert.equal((await a.browser.post(brief(), {...payload(), project: other})).statusCode,404);
  assert.equal((await b.browser.get(brief() + '?project=' + b.projectId)).statusCode,404);
  assert.equal((await b.browser.post(brief(), {...payload(), project: b.projectId})).statusCode,404);
  assert.equal((await app.inject({ method: 'POST', url: brief(), headers: {cookie:session(a.userId,a.workspaceId)}, payload: payload() })).statusCode,403);
  assert.equal((await a.browser.get(brief() + '?project=' + a.projectId + '&format=json')).json().current?.revision || 0, old);
});

test('work log respects permissions, distinguishes sent from delivered and omits sensitive content', async () => {
  const ids = [a.workspaceId,a.projectId];
  const msg = await q("INSERT INTO crm_messages(workspace_id,project_id,conversation_id,channel,direction,status,body) VALUES (?,?,12,'sms','outbound','queued','PRIVATE')", ids);
  await q("INSERT INTO crm_ai_suggestions(workspace_id,project_id,conversation_id,inbound_message_id,draft_message_id,kind,status,body) VALUES(?,?,12,10,?,'followup','sent','PRIVATE')", [...ids,msg.insertId]);
  await q("INSERT INTO crm_review_requests(workspace_id,project_id,contact_id,channel,due_at,status) VALUES (?,?,1,'sms',NOW(),'drafted')",ids);
  await q("INSERT INTO field_receptionist_calls(workspace_id,project_id,provider_call_sid,status,transcript) VALUES(?,?,'PRIVATE','completed','PRIVATE')",ids);
  await q("INSERT INTO seo_verification_runs(workspace_id,project_id,plan_id,target_url,overall_status,passed_count,failed_count,checks_json) VALUES(?,?,1,'PRIVATE','warn',1,2,'[]')",ids);
  await q("INSERT INTO va_work_log(workspace_id,project_id,actor_label,category,summary_text,payload_json) VALUES(?,?,'=FORMULA','test','Summary','PRIVATE'),(?,?,'other','test','Different project',NULL)", [...ids,a.workspaceId,other]);
  const feed = async () => (await a.browser.get(log(a,'&format=json'))).json();
  const data = await feed();
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE|Different project/);
  const byKind = (d,k) => d.rows.find(r=>r.kind===k);
  assert.equal(byKind(data,'followup').state, 'waiting');
  assert.equal(byKind(data,'review').state, 'waiting');
  assert.equal(byKind(data,'seo').state, 'attention');
  assert.equal(byKind(data,'call').state, 'confirmed');
  await q("UPDATE crm_messages SET status='sent' WHERE workspace_id=? AND project_id=? AND id=?", [...ids,msg.insertId]);
  assert.equal(byKind(await feed(),'followup').state, 'waiting');
  await q("UPDATE crm_messages SET provider_response='delivered' WHERE workspace_id=? AND project_id=? AND id=?", [...ids,msg.insertId]);
  assert.equal(byKind(await feed(),'followup').state, 'confirmed');
  const page = await a.browser.get(log(a));
  assert.equal(page.statusCode,200);
  assert.match(page.body,/Delivered/);
  assert.match(page.body,/id="usage"/);
  assert.doesNotMatch(page.body, /PRIVATE|Different project/);
  const csv = await a.browser.get(log(a,'&format=csv'));
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.body, /'=FORMULA/);
  assert.doesNotMatch(csv.body, /PRIVATE|Different project/);
  assert.equal((await b.browser.get(log(b,'&format=json'))).json().rows.length,0);
  assert.equal((await b.browser.get(log(a))).statusCode,404);
  for (const suffix of ['&kind=bad','&state=fake','&before=bad','&day=2025-02-29']) assert.equal((await a.browser.get(log(a,suffix))).statusCode,400);
  const member = await q("INSERT INTO users (workspace_id,email,password_hash,role,email_verified_at) VALUES (?,?,?,'member',NOW())",[a.workspaceId,'member@example.com',hashPassword('test-long-enough')]);
  const browser = createBrowser(app, {cookie:session(member.insertId,a.workspaceId)});
  assert.equal((await browser.get(log(a))).statusCode,403);
});

test('equal timestamps paginate without duplicates and the filter sticks', async () => {
  for(let i=0;i<47;i++) await q("INSERT INTO va_work_log(workspace_id,project_id,actor_label,category,summary_text,created_at) VALUES(?,?,'sample','test',?,'2026-01-01 02:03:04')",[a.workspaceId,a.projectId,'Entry '+i]);
  let url = log(a,'&kind=record&day=2026-01-01');
  const keys = new Set();
  let pages=0;
  while(url && pages++<5) {
    const page = (await a.browser.get(url+'&format=json')).json();
    for(const row of page.rows) {
      assert.equal(row.kind,'record');
      assert.ok(!keys.has(row.key));
      keys.add(row.key);
    }
    url = page.next;
  }
  assert.equal(keys.size,47);
  assert.ok(pages>1);
});

test('AI workspace cap reserves pending calls and counts uncertain charges before making another request', async () => {
  const real = aiDeps.providerConfigured;
  aiDeps.providerConfigured = () => true;
  const savedKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY='offline-test';
  try {
    await saveAiSettings(a,{enabled:true,provider:'openai',plan:'capped',monthly_cap_dollars:'0.01'});
    let calls = 0;
    const ask = () => runLlm(a,{feature:'ask',user:'offline',maxTokens:4000, fetch: async () => {
      calls++;
      await new Promise(resolve=>setTimeout(resolve,75));
      throw new Error('ambiguous offline timeout');
    }});
    await Promise.allSettled(Array.from({length:12},ask));
    assert.equal(calls,1);
    await assert.rejects(ask(),err=>err.statusCode===402);
    assert.equal(calls,1);
    const report=(await a.browser.get(log(a,'&format=json'))).json().usage;
    assert.equal(report.pendingCalls,1);
    assert.equal(report.aiCapCents,1);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM spend_reservations WHERE workspace_id=?',[b.workspaceId])).n),0);
  } finally {
    aiDeps.providerConfigured=real;
    if(savedKey===undefined)delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY=savedKey;
  }
});

test('workspace view includes its own other businesses, never the neighboring workspace', async () => {
  await q("INSERT INTO crm_ai_usage(workspace_id, project_id, feature) VALUES (?,NULL,'workspace-example'),(?,?,'private-example')",
    [a.workspaceId,b.workspaceId,b.projectId]);
  await q("INSERT INTO crm_ai_drafts(workspace_id,project_id,kind,title,body) VALUES(?,?,'sms','SENSITIVE','SENSITIVE')",[a.workspaceId,other]);
  const single = await a.browser.get(log(a,'&kind=draft&format=json'));
  assert.equal(single.statusCode,200);
  assert.equal(single.json().rows.length,0);
  const all = await a.browser.get(log(a,'&business=all&kind=draft&format=json'));
  assert.equal(all.json().rows[0].project_id,other);
  assert.match(all.json().rows[0].href, new RegExp('project='+other+'$'));
  assert.doesNotMatch(all.body,/SENSITIVE/);
  const models = await a.browser.get(log(a,'&business=all&kind=model&format=json'));
  assert.match(models.body,/workspace-example/);
  assert.doesNotMatch(models.body,/private-example/);
  assert.equal((await a.browser.get(log(a,'&business=bogus'))).statusCode,400);
});

test('read-only assigned crew see their own masked instructions and no write controls', async () => {
  const t = await tenant('crew-access');
  const project=t.projectId;
  const job = (await q("INSERT INTO field_jobs(workspace_id,project_id,job_code) VALUES (?,?,'TEST-CREW')",[t.workspaceId,project])).insertId;
  const path = '/ros/jobs/'+job+'/brief';
  const url = path+'?project='+project;
  const role = await q('INSERT INTO field_roles (workspace_id,name,permissions) VALUES (?,?,?)',
    [t.workspaceId, 'Assigned',JSON.stringify(['jobs.view','jobs.assigned_only','documents.view'])]);
  const {insertId:uid}=await q("INSERT INTO users(workspace_id,email,password_hash,role,email_verified_at) VALUES (?,?,?,'member',NOW())",
    [t.workspaceId,'crew@example.com','disabled']);
  await q('INSERT INTO field_user_roles (workspace_id,user_id,role_id) VALUES (?,?,?)',[t.workspaceId,uid,role.insertId]);
  const crew=createBrowser(app,{cookie:session(uid,t.workspaceId)});
  assert.equal((await t.browser.post(path,{...payload(),project,outcome:'Repair ($950.00)',deadline:'2021-01-01'})).statusCode,303);
  assert.equal((await crew.get(url)).statusCode,404);
  await q('INSERT INTO field_job_assignments(workspace_id,project_id,job_id,user_id) VALUES(?,?,?,?)',[t.workspaceId,project,job,uid]);
  const page = await crew.get(url);
  assert.equal(page.statusCode,200);
  assert.match(page.body,/Repair/);
  assert.doesNotMatch(page.body,/950\.00|name="revision"/);
  assert.equal((await crew.post(path,{...payload(),project,revision:1})).statusCode,403);
  assert.equal((await t.browser.get('/api/ros/v2/today?project='+project)).json().pulse.items[0].reason,'overdue');
  assert.equal((await t.browser.post(path,{project,action:'close',revision:1,note:'Done'})).statusCode,303);
  assert.equal((await t.browser.get('/api/ros/v2/today?project='+project)).json().pulse.items.length,0);
});

test('settled AI requests count once, large requests are refused, and workspace budgets stay independent', async () => {
  const t=await tenant('metered');
  const savedKey=process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY='offline-test';
  try {
    await saveAiSettings(t,{enabled:true,provider:'openai'});
    let calls=0;
    const ask = maxTokens => runLlm(t,{feature:'workflow',user:'offline',maxTokens,fetch:async()=>{
      calls++;
      return {ok:true,json:async()=>({choices:[{message:{content:'complete'}}],usage:{prompt_tokens:100,completion_tokens:100}})};
    }});
    const model=await ask(500);
    assert.equal(calls,1);
    const report=(await t.browser.get(log(t,'&format=json'))).json().usage;
    assert.equal(report.usedMicro,model.costMicro);
    assert.equal(report.pendingCalls,0);
    assert.equal(report.sharedMicro,report.usedMicro);
    assert.equal(report.requestCapCents,25);
    await assert.rejects(ask(180000),err=>err.statusCode===402);
    assert.equal(calls,1);
  } finally {
    if(savedKey===undefined)delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY=savedKey;
  }
});
