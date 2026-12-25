// test/ros.flipon-smoke.db.test.js - ROS v11 flip-on smoke (Claude, 2026-12-11).
// Boots the real app with ROS_FULL_SUITE=1 against its own test database and
// exercises the mounted suite over HTTP (owner session + CSRF handshake via
// createBrowser): Today / Job detail / Money / Customers reads must return the
// seeded rows (not stubs, not 500s), and the star + record-payment writes must
// land in field_jobs / crm_documents, proven by direct read-back.
// Run alone with its own database:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_rosflipon
//     node scripts/quiet.mjs -- node --test test/ros.flipon-smoke.db.test.js
process.env.ROS_FULL_SUITE = '1'; // must be set before src/config.js is imported (helpers/app load lazily below)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { buildApp } = await import('../src/app.js');
const fieldStore = await import('../src/field/store.js');
const pay = await import('../src/crm/payments.js');
const { createRosStoreAdapter } = await import('../src/ros/ros-store-adapter.js');

let app; let browser; let scope; let jobId; let invoiceId;

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'rosflipon@example.com', password: 'longenough123', workspaceName: 'ROS Flip-on Smoke WS' });
  // A new free workspace has SEO only. Explicitly enable the apps used here.
  await setWorkspaceApps(workspaceId, ['field', 'crm', 'books']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Flip-on Sandbox Co', 'ros-flipon.example']);
  scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const store = createRosStoreAdapter(scope);
  await store.seedDefaultBooks({ projectId: scope.projectId });
  const job = await fieldStore.createJobTx(scope, {
    customer_name: 'Casey Customer', customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY', description: 'Roof repair',
    price: '1000.00', status: 'Needs Bid',
  });
  jobId = job.id;
  const contact = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1', [workspaceId, scope.projectId]);
  assert.ok(contact, 'seeded job created a CRM contact');
  const d = await pay.createDocument(scope, { kind: 'invoice', contact_id: contact.id, title: 'Roof repair invoice', due_date: '2030-01-01', field_job_id: jobId });
  await pay.addLine(scope, { document_id: d.id, description: 'Repair work', quantity: '1', unit_price: '500.00' });
  await pay.finalize(scope, { document_id: d.id });
  invoiceId = d.id;
  app = await buildApp({ logger: false });
  const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 })}`;
  browser = createBrowser(app, { cookie });
});
after(async () => { await app?.close(); await closePool(); });

const P = () => `project=${scope.projectId}`;

test('GET /api/ros/v2/today returns the seeded project data', async () => {
  const res = await browser.get(`/api/ros/v2/today?${P()}`);
  console.log('TODAY', res.statusCode, String(res.body).slice(0, 400));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Casey Customer|Flip-on Sandbox Co/);
});

test('GET /api/ros/v2/jobs/:id returns the seeded job', async () => {
  const res = await browser.get(`/api/ros/v2/jobs/${jobId}?${P()}`);
  console.log('JOB', res.statusCode, String(res.body).slice(0, 400));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Casey Customer/);
});

test('GET /api/ros/v2/money returns the seeded invoice', async () => {
  const res = await browser.get(`/api/ros/v2/money?${P()}`);
  console.log('MONEY', res.statusCode, String(res.body).slice(0, 400));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Roof repair invoice|Casey Customer/);
});

test('GET /api/ros/v2/customers returns the seeded customer', async () => {
  const res = await browser.get(`/api/ros/v2/customers?${P()}`);
  console.log('CUSTOMERS', res.statusCode, String(res.body).slice(0, 400));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Casey Customer/);
});

test('POST /api/ros/v2/jobs/:id/star lands in field_jobs.starred', async () => {
  const res = await browser.post(`/api/ros/v2/jobs/${jobId}/star?${P()}`, { project: scope.projectId, starred: true });
  console.log('STAR', res.statusCode, String(res.body).slice(0, 200));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /"ok":true/);
  const row = await one('SELECT starred FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]);
  assert.equal(Number(row.starred), 1, 'star read-back from field_jobs');
});

test('POST /api/ros/v2/payments/record lands in crm_documents.paid_cents', async () => {
  const beforeDoc = await one('SELECT paid_cents FROM crm_documents WHERE id=?', [invoiceId]);
  assert.equal(Number(beforeDoc.paid_cents), 0);
  const res = await browser.post(`/api/ros/v2/payments/record?${P()}`, { invoice_id: invoiceId, project: scope.projectId, amount_cents: 20000, method: 'check', note: 'Flip-on smoke payment' });
  console.log('PAYMENT', res.statusCode, String(res.body).slice(0, 300));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /"ok":true/);
  const afterDoc = await one('SELECT paid_cents FROM crm_documents WHERE id=?', [invoiceId]);
  assert.equal(Number(afterDoc.paid_cents), 20000, 'payment read-back from crm_documents ($200.00 of the $500.00 invoice)');
});

test('retrying a payment reuses the same receipt, and a replay with a different amount is refused', async () => {
  const payload = { project: scope.projectId, invoice_id: invoiceId, amount_cents: 4321, method: 'check',
    note: 'Check 201', request_id: '4bc7dcd8-6fc2-43ca-8612-997ac9695189' };
  const path = '/api/ros/v2/payments/record';
  const first = await browser.post(path, payload);
  const retry = await browser.post(path, payload);
  assert.equal(first.statusCode, 200);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().payment.replay, true);
  assert.equal((await browser.post(path, { ...payload, amount_cents: 4000 })).statusCode, 409);
  const row = await one('SELECT COUNT(*) AS n FROM crm_manual_payments WHERE workspace_id=? AND project_id=? AND document_id=? AND request_key=?',
    [scope.workspaceId, scope.projectId, invoiceId, payload.request_id]);
  assert.equal(row.n, 1);
});

test('a job button cannot settle accounts, invent a scheduled visit or move a stale job', async () => {
  const path = '/api/ros/jobs/' + jobId + '/next-step';
  for (const current_stage of ['invoiced', 'approved', 'scheduled']) {
    const res = await browser.post(path, { project: scope.projectId, current_stage });
    assert.equal(res.statusCode, 409, current_stage);
  }
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [jobId])).status, 'Needs Bid');
});

test('assigning a sold job creates one calendar event and moves the board together', async () => {
  const job = await fieldStore.createJobTx(scope, { customer_name: 'Schedule Test', address: '2 Demo Street', status: 'Sold' });
  const payload = { project: scope.projectId, job_id: job.id, date: '2027-05-12', start_time: '08:00', end_time: '12:00', crew_note: 'East gate' };
  const path = '/api/ros/v2/schedule/assign';
  for (const bad of [{start_time: '25:00', end_time: '26:00'}, {date: '2027-02-29'}]) {
    assert.equal((await browser.post(path, { ...payload, ...bad })).statusCode, 400);
  }
  const first = await browser.post(path, payload);
  assert.equal(first.statusCode, 200, first.body);
  const second = await browser.post(path, payload);
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(second.json().schedule.id, first.json().schedule.id);
  const row = await one('SELECT status FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(row.status, 'Scheduled');
  const calendar = await browser.get('/ros/schedule?date=2027-05-12&format=json&' + P());
  assert.equal(calendar.json().day_events.filter(e => e.job_id === job.id).length, 1);
  assert.equal(calendar.json().unscheduled_jobs.some(j => j.id === job.id), false);
});

test('native job actions open the correct schedule and payment forms, then reflect settlement', async () => {
  const sold = await fieldStore.createJobTx(scope, { customer_name: 'Alex Example', address: '99 North', status: 'Sold' });
  const path = '/ros/jobs/' + sold.id + '?' + P();
  const schedule = await browser.get(path);
  assert.ok(schedule.body.includes('/ros/schedule?project=' + scope.projectId + '&amp;view=unscheduled&amp;job=' + sold.id));
  const next = await browser.get('/ros/schedule?' + P() + '&view=unscheduled&job=' + sold.id);
  assert.match(next.body, /<details open>/);
  await q("UPDATE field_jobs SET status='Invoiced' WHERE workspace_id=? AND project_id=? AND id=?", [scope.workspaceId, scope.projectId, jobId]);
  const jobPath = '/ros/jobs/' + jobId + '?' + P();
  const invoicePath = '/ros/money/invoices?' + P() + '&job=';
  for (const url of [jobPath, '/ros/jobs?' + P()]) {
    const html = (await browser.get(url)).body;
    assert.ok(html.includes('/ros/money/invoices?project=' + scope.projectId + '&amp;job=' + jobId));
    assert.doesNotMatch(html, /data-current-stage="invoiced"/);
  }
  const wrong = await browser.get(invoicePath + sold.id + '&format=json');
  assert.deepEqual(wrong.json().invoices, []);
  assert.equal((await browser.get(invoicePath + 'bad')).statusCode, 400);
  const invoice = await browser.get(invoicePath + jobId + '&format=json');
  assert.deepEqual(invoice.json().invoices.map(i => i.id), [invoiceId]);
  const amount = invoice.json().owed_total_cents;
  const result = await browser.post('/api/ros/v2/payments/record', {
    project: scope.projectId, invoice_id: invoiceId, amount_cents: amount, method: 'cash',
    request_id: '74875ac8-bb9e-4a1a-8524-f01de5fc61f4',
  });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal((await browser.get(jobPath + '&format=json')).json().jobView.stage, 'paid');
  const list = (await browser.get('/ros/jobs?' + P() + '&format=json')).json();
  assert.equal(list.jobs.find(j => j.id === jobId).stage, 'paid');
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [jobId])).status, 'Invoiced', 'display only, no synthetic A/R payment');
});

test('ROS clock action uses the signed-in worker even when another worker is named Owner', async () => {
  const payload = { project: scope.projectId, job_id: jobId, action: 'clock_in' };
  const path = '/api/ros/v2/timecards/clock';
  await fieldStore.createWorker(scope, { name: 'Owner' });
  assert.equal((await browser.post(path, payload)).statusCode, 409);
  const worker = await fieldStore.createWorker(scope, { name: 'Morgan', user_id: scope.userId });
  const punch = await browser.post(path, payload);
  assert.equal(punch.statusCode, 200);
  assert.equal(punch.json().entry.worker_id, worker.id);
  const summary = await browser.get('/api/ros/v2/timecards/summary?' + P());
  assert.equal(summary.statusCode, 200);
  assert.deepEqual(summary.json().open_shifts.map(e => e.worker_name), ['Morgan']);
  const done = await browser.post(path, { ...payload, action: 'clock_out' });
  assert.equal(done.statusCode, 200);
  assert.equal(done.json().entry.id, punch.json().entry.id);
});

test('converting the same call twice opens one job, including concurrent taps', async () => {
  const project = scope.projectId;
  const saved = await browser.post('/api/ros/calls/manual', { project, caller_name: 'Pat Lee', phone: '859-555-0124', outcome: 'missed' });
  assert.equal(saved.statusCode, 200, saved.body);
  const call = saved.json().call;
  const endpoint = '/api/ros/v2/calls/' + call.id + '/to-job';
  const input = { project, title: 'Estimate for Pat' };
  const sibling = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [scope.workspaceId, 'Other company', 'other.example']);
  const wrong = await browser.post(endpoint, { ...input, project: sibling.insertId });
  assert.equal(wrong.statusCode, 404, wrong.body);
  const pair = await Promise.all([browser.post(endpoint, input), browser.post(endpoint, input)]);
  for (const res of pair) assert.equal(res.statusCode, 200, res.body);
  const id = pair[0].json().job.id;
  assert.ok(id > 0);
  assert.equal(pair[1].json().job.id, id);
  const list = await browser.get('/ros/calls?tab=all&format=json&' + P());
  assert.equal(list.json().all_calls.find(c => c.id === call.id).job_id, id);
  const html = await browser.get('/ros/calls?tab=all&' + P());
  assert.ok(html.body.includes('/ros/jobs/' + id + '?' + P()));
});

test('a staff approval request opens the real scoped review without writing a signature', async () => {
  const { seedRoofr } = await import('./field.roofr3.fixture.js');
  const { createProposal } = await import('../src/field/proposals.js');
  const f = await seedRoofr({ ...scope, must: (_tool, input) => fieldStore.createJobTx(scope, input) });
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE workspace_id=? AND project_id=? AND id=? AND cost_cents IS NULL',
    [scope.workspaceId, scope.projectId, f.catalog['Ridge vent']]);
  const draft = await createProposal(scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const payload = { project: scope.projectId, entity_type: 'proposal', entity_id: draft.id,
    amount_cents: 10000, signer_name: 'Pat Example', signature_data_url: 'data:image/png;base64,iVBORw0KGgo=' };
  const path = '/api/ros/v2/approvals/sign';
  const missing = await browser.post(path, { ...payload, entity_id: draft.id + 10000 });
  assert.equal(missing.statusCode, 404, missing.body);
  const result = await browser.post(path, payload);
  assert.equal(result.statusCode, 409, result.body);
  assert.equal(result.json().ok, false);
  assert.equal(result.json().review_url, '/field/proposal/' + draft.id + '/preview?' + P());
  const preview = await browser.get(result.json().review_url);
  assert.equal(preview.statusCode, 200, preview.body.slice(0, 550));
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_signatures WHERE workspace_id=? AND project_id=?',
    [scope.workspaceId, scope.projectId])).n, 0);
  assert.equal((await one('SELECT status FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?',
    [draft.id, scope.workspaceId, scope.projectId])).status, 'draft');
});
