// Exercise related ROS screens using the same session, project selection and stores as production.
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { createJobTx } = await import('../src/field/store.js');
const { createEstimate, listEstimates } = await import('../src/field/estimating.js');
const { createPipeline, createOpportunityTx } = await import('../src/crm/store.js');
const { openConversation, logInbound } = await import('../src/crm/messaging.js');
const { setupBook } = await import('../src/books/charts.js');
const pay = await import('../src/crm/payments.js');
let app, browser, scope, project, other, contact, job, thread, pipeline;
before(async () => {
  assert.ok(ok);
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'related@example.com', password: 'longenough123', workspaceName: 'Related pages',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const create = async (name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [workspaceId, name, name + '.example'])).insertId;
  project = await create('First');
  other = await create('Second');
  scope = { workspaceId, projectId: project, userId, role: 'owner' };
  await setupBook(scope, { chart: 'contractor' });
  job = (await createJobTx(scope, { customer_name: 'Riley Moss', customer_phone: '859-555-0112',
    address: '18 Oak St', description: 'Kitchen tile', price: '620.00', status: 'Needs Bid' })).id;
  contact = (await one('SELECT contact_id FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?', [workspaceId, project, job])).contact_id;
  await createEstimate(scope, { job_id: job, name: 'Tile pricing' });
  const inv = await pay.createDocument(scope, { kind: 'invoice', contact_id: contact, field_job_id: job, title: 'Tile invoice', due_date: '2028-01-01' });
  await pay.addLine(scope, { document_id: inv.id, description: 'Tile', quantity: '1', unit_price: '430.17' });
  await pay.finalize(scope, { document_id: inv.id });
  await pay.recordPayment(scope, { document_id: inv.id, method: 'check', amount: '123.45', request_key: crypto.randomUUID(), received_on: '2026-07-08' });
  pipeline = (await createPipeline(scope, { name: 'Residential' })).id;
  const stage = await one('SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position LIMIT 1', [workspaceId, pipeline]);
  await createOpportunityTx(scope, { stage_id: stage.id, title: 'Sunroom bid', contact_id: contact, amount_cents: 412300 });
  thread = (await openConversation(scope, { contact_id: contact, channel: 'sms' })).id;
  await logInbound(scope, { conversation_id: thread, body: 'Tile <blue> & gray' });
  app = await buildApp({ logger: false });
  const cookie = 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 86400000 });
  browser = createBrowser(app, { cookie });
});
after(async () => { await app?.close(); await closePool(); });

async function get(path, extra = '', pid = project, expected = 200) {
  const r = await browser.get('/ros/' + path + '?project=' + pid + extra);
  assert.equal(r.statusCode, expected, path + ' ' + r.body.slice(0, 180));
  return r.body;
}

test('customers link to the scoped profile, its jobs and the open balance', async () => {
  assert.ok((await get('customers')).includes('/ros/customers/' + contact + '?project=' + project));
  const page = await get('customers/' + contact);
  assert.ok(page.includes('/ros/jobs/' + job + '?project=' + project));
  assert.ok(page.includes('Riley Moss') && page.includes('$306.72'));
  assert.ok(page.includes('action="/ros/customers"'));
  await get('customers/' + contact, '', other, 404);
  await get('customers/0', '', project, 404);
});

test('messages use live scoped previews and render escaped text without changing unread state', async () => {
  const calls = await get('calls');
  assert.ok(calls.includes('/ros/messages?project=' + project));
  const page = await get('messages', '&c=' + thread + '&kind=texts&q=Tile');
  assert.ok(page.includes('Riley Moss') && page.includes('Tile &lt;blue&gt; &amp; gray'));
  assert.ok(!page.includes('Tile <blue>'));
  const read = await one('SELECT last_read_id FROM crm_conversation_reads WHERE workspace_id=? AND project_id=? AND conversation_id=? AND user_id=?',
    [scope.workspaceId, project, thread, scope.userId]);
  assert.equal(read, null);
  await get('messages', '&c=' + thread, other, 404);
  assert.doesNotMatch(await get('messages', '&kind=emails'), /Riley Moss/);
});

test('jobs lead to project-specific deals, field estimates and owner approvals', async () => {
  const jobs = await get('jobs');
  for (const path of ['pipeline', 'estimates', 'approvals']) assert.ok(jobs.includes('/ros/' + path + '?project=' + project), path);
  const page = await get('pipeline', '&pipeline=' + pipeline);
  assert.ok(page.includes('Residential') && page.includes('Sunroom bid') && page.includes('$4,123.00'));
  await get('pipeline', '&pipeline=' + pipeline, other, 404);
  const before = await one('SELECT COUNT(*) AS n FROM crm_pipelines WHERE workspace_id=? AND project_id=?', [scope.workspaceId, other]);
  assert.doesNotMatch(await get('pipeline', '', other), /Sunroom bid/);
  assert.deepEqual(await one('SELECT COUNT(*) AS n FROM crm_pipelines WHERE workspace_id=? AND project_id=?', [scope.workspaceId, other]), before);
  assert.match(await get('estimates'), /Tile pricing/);
  assert.doesNotMatch(await get('estimates', '', other), /Tile pricing/);
  assert.match(await get('approvals'), /\/pm\/approvals\?project=/);
});

const postStart = (fields) => browser.post('/ros/estimates/start',
  new URLSearchParams(fields).toString(), { 'content-type': 'application/x-www-form-urlencoded' });

test('POST /ros/estimates/start starts a draft estimate from the ROS screen and lands on its editor', async () => {
  const page = await get('estimates');
  assert.match(page, /action="\/ros\/estimates\/start"/, 'the estimates page carries the start form');
  const before = await listEstimates(scope, { job_id: job });
  const r = await postStart({
    project: String(project), job_id: String(job), name: 'Porch roof', kind: 'structure',
  });
  assert.equal(r.statusCode, 303, r.body.slice(0, 200));
  assert.match(r.headers.location, new RegExp('/field/estimate\\?project=' + project + '&id=\\d+'), 'lands on the new estimate in the Classic editor');
  const after = await listEstimates(scope, { job_id: job });
  assert.equal(after.length, before.length + 1, 'exactly one estimate was created');
  const created = after.find((e) => e.name === 'Porch roof');
  assert.ok(created, 'the new estimate is on the job');
  assert.equal(created.status, 'draft');
});

test('POST /ros/estimates/start refuses a job from another project', async () => {
  const foreign = (await createJobTx({ ...scope, projectId: other }, {
    customer_name: 'Foreign Job', customer_phone: '859-555-0199', address: '1 Elsewhere Rd',
    description: 'Not yours', price: '10.00', status: 'Needs Bid',
  })).id;
  const before = await listEstimates(scope, { job_id: job });
  const r = await postStart({
    project: String(project), job_id: String(foreign), name: 'Nope', kind: 'structure',
  });
  // The request-scope hook verifies any job_id in a ROS form body against
  // the request's project before the handler runs (ros-request-scope.js).
  assert.equal(r.statusCode, 404, r.body.slice(0, 200));
  assert.match(r.body, /job_not_found/, 'the scope hook refuses the foreign job');
  const after = await listEstimates(scope, { job_id: job });
  assert.equal(after.length, before.length, 'nothing was created');
});

test('money shows only receipts for the selected day and separates unconfigured books', async () => {
  const hub = await get('money');
  for (const path of ['eod', 'tax-pack', '1099']) assert.ok(hub.includes('/ros/money/' + path + '?project=' + project), path);
  assert.match(await get('money/eod', '&date=2026-07-08'), /\$123\.45/);
  assert.doesNotMatch(await get('money/eod', '&date=2026-07-07'), /\$123\.45/);
  await get('money/eod', '&date=2026-02-30', project, 400);
  for (const path of ['money/tax-pack', 'money/1099']) {
    assert.match(await get(path, '&year=2025'), /2025/);
    await get(path, '&year=202x', project, 400);
    assert.match(await get(path, '', other), /Set up Books/);
  }
});

test('phone pipeline can focus a stage, search deals and open the matching customer', async () => {
  const stage = await one('SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position LIMIT 1', [scope.workspaceId, pipeline]);
  const path = '&pipeline=' + pipeline + '&stage=' + stage.id;
  const result = await get('pipeline', path + '&q=Moss');
  assert.match(result, /Sunroom bid/);
  assert.ok(result.includes('/ros/customers/' + contact + '?project=' + project));
  assert.doesNotMatch(await get('pipeline', path + '&q=nobody'), /Sunroom bid/);
  assert.match(await get('pipeline', path + '&q=room'), /Sunroom bid/);
  await get('pipeline', '&pipeline=' + pipeline + '&stage=0', project, 400);
  await get('pipeline', '&pipeline=' + pipeline + '&stage=99999999', project, 404);
});
