import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.CONTRACTOR_ONBOARDING = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createJobTx } = await import('../src/field/store.js');
const { saveSettings } = await import('../src/crm/reputation.js');
const { setConsent } = await import('../src/crm/messaging.js');
const { buildApp } = await import('../src/app.js');
let app;
before(async () => { await resetTables(); app = await buildApp({ logger:false }); });
after(async () => { await app?.close(); await closePool(); });

async function setup(trade, tag) {
  const owner = await createWorkspaceWithOwner({ email:tag + '@example.com', password:'trade-pack-test-user', workspaceName:tag, plan:'pro' });
  const { workspaceId, userId } = owner;
  const browser = createBrowser(app, { cookie:'rh_session=' + signSession({ uid:userId, wid:workspaceId, sv:0, exp:Date.now()+3600000 }) });
  const start = await browser.post('/onboarding/contractor/start', { name:'Elm Exterior', trade, areas:'Northside' });
  assert.equal(start.statusCode, 303, start.body.slice(0, 100));
  const projectId = Number(new URL(start.headers.location, 'https://example.com').searchParams.get('project'));
  assert.ok(projectId);
  return { browser, scope:{ workspaceId, projectId, userId, role:'owner' } };
}

const endpoint = '/api/ros/v2/reviews/message';
const forged = { customerName:'Wrong Person', companyName:'Wrong Company', work:'New siding', reviewUrl:'https://wrong.example.com', consent:true };
async function fixture(tag, description, status='Paid') {
  const { browser, scope } = await setup('roofing', tag);
  const job = await createJobTx(scope, { customer_name:'Ann Example', customer_phone:'+15025550117', description, status });
  await saveSettings(scope, { review_url:'https://g.page/r/elm/review' });
  const get = () => browser.get('/ros/jobs/' + job.id + '/review?project=' + scope.projectId + '&format=json');
  const post = () => browser.post(endpoint, { project:scope.projectId, job_id:job.id, ...forged });
  const consent = status => setConsent(scope,{ contact_id:job.contact_id, channel:'sms', source:'test fixture', status });
  return { browser, scope, job, get, post, consent };
}

test('roofing pack links the first job to its own post-job review with both switches on', async () => {
  const { browser, scope, job } = await fixture('trade-link','Gutter cleaning');
  const page = await browser.get('/onboarding/contractor?project=' + scope.projectId);
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('/ros/jobs/' + job.id + '/review?project=' + scope.projectId));
  assert.doesNotMatch(page.body,/href="sms:/);
});

test('both preview surfaces require a specific customer-safe description and completed work', async () => {
  for (const [tag, work, status] of [['estimate','Roof repair near chimney','Needs Bid'],['amount','Roof repair $1400','Paid'],['placeholder','Job','Paid'],['note','Internal margin confidential','Paid']]) {
    const {get,post,consent} = await fixture('unsafe-'+tag,work,status);
    await consent('granted');
    const responsePage = await get();
    const preview = responsePage.json().review;
    assert.equal(responsePage.headers['cache-control'],'private, no-store');
    assert.doesNotMatch(responsePage.body,/1400|confidential|near chimney/i);
    assert.equal(preview.ready,false,tag);
    assert.equal(preview.sms_text,'');
    assert.equal(preview.email_body,'');
    assert.match(preview.error, tag==='estimate' ? /complete/i : /description/i);
    const response = await post();
    assert.equal(response.statusCode,400);
    assert.doesNotMatch(response.body,/wrong\.example|your project|Reply STOP/);
  }
});

test('message API uses the real contact, job, project and current consent, never caller copy', async () => {
  const {get,post,consent,scope,browser} = await fixture('consent','Roof repair near chimney');
  const invalid = await browser.post(endpoint,{project:scope.projectId,...forged});
  assert.equal(invalid.statusCode,400);
  const before = await post();
  assert.equal(before.statusCode,200);
  assert.equal(before.json().sms_text,'');
  assert.doesNotMatch(before.body,/Wrong|wrong\.example|Reply STOP/);
  await consent('granted');
  const sent = await post();
  assert.equal(sent.headers['cache-control'],'private, no-store');
  const approved = sent.json();
  assert.match(approved.sms_text,/Hi Ann.+Elm Exterior.+a repair near chimney.+g\.page.+Reply STOP/);
  assert.doesNotMatch(approved.sms_text,/five.star|if we|siding|Wrong|roof repair/i);
  assert.equal(approved.sms_text,(await get()).json().review.sms_text);
  await consent('revoked');
  assert.equal((await post()).json().sms_text,'');
  assert.equal((await one('SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=? AND project_id=?',[scope.workspaceId,scope.projectId])).n,0);
});

test('a different project cannot supply a job to the message API', async () => {
  const {scope,browser,job} = await fixture('wrong-project','Chimney flashing');
  const other = (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',[scope.workspaceId,'Other','other.example.com'])).insertId;
  const response = await browser.post(endpoint, {project:other, job_id:job.id,...forged});
  assert.ok([403,404].includes(response.statusCode), response.statusCode);
  assert.doesNotMatch(response.body,/Chimney|Ann|wrong\.example/);
});

test('facility walkthrough retains seven card groups without assigning unapproved work', async () => {
  const { browser, scope } = await setup('property_maintenance','card-only');
  const project = scope.projectId;
  const posted = await browser.post('/onboarding/contractor/job', {project,customer_name:'Facility',description:'Site walkthrough',address:'1 Example Street',checklist:'1'});
  assert.equal(posted.statusCode,303);
  const items = await q('SELECT i.text FROM field_checklists c JOIN field_checklist_items i ON c.id=i.checklist_id WHERE c.workspace_id=? AND c.project_id=? ORDER BY i.position',[scope.workspaceId,project]);
  assert.equal(items.length,7);
  for(const [index,group] of ['General','Building','Mechanical','Civil','Electrical','Equipment','Technical'].entries()){
    assert.ok(items[index].text.includes('SF'+(index+1)+' · '+group));
    assert.match(items[index].text,/only the assigned task card exactly as written/i);
    assert.match(items[index].text,/photos and notes.+Needs Bid/i);
    assert.doesNotMatch(items[index].text,/tune-up|GFCI|filter|\$/i);
  }
  const page = await browser.get('/onboarding/contractor?project='+project);
  assert.match(page.body,/no extra adjustments/i);
  assert.doesNotMatch(page.body,/Beattyville|<a[^>]+\/review\?/i);
});

test('a completed but unpaid invoice remains eligible for honest feedback', async () => {
  const { browser, scope, job, get, consent } = await fixture('unpaid','Gutter cleaning','Invoiced');
  await consent('granted');
  assert.equal((await get()).json().review.ready,false);
  await q('UPDATE field_jobs SET date_completed=CURRENT_DATE WHERE workspace_id=? AND project_id=? AND id=?',
    [scope.workspaceId,scope.projectId,job.id]);
  assert.match((await get()).json().review.sms_text,/Gutter cleaning/);
  const page = await browser.get('/onboarding/contractor?project='+scope.projectId);
  assert.ok(page.body.includes('/ros/jobs/'+job.id+'/review?project='+scope.projectId));
});
