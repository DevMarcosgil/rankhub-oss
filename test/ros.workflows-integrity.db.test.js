process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';
process.env.UI_APP_LIBRARY = '1';
process.env.RANKHUB_FLOWS = '1';
process.env.COMPANYCAM_PRO = '1';
process.env.AI_TWIN_STUDIO = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const fieldStore = await import('../src/field/store.js');

let app;
let ownerBrowser;
let crewBrowser;
let scope;
let doneJobId;
let soldJobId;
let checklistItemId;
let draftPhotoId;

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'wf-owner@example.com',
    password: 'longenough123',
    workspaceName: 'Workflows Integrity WS',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const proj = await q(
    'INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
    [workspaceId, 'Central Bath & Roof', 'wf-audit.example', 'crr']
  );
  scope = { workspaceId, projectId: proj.insertId, userId, role: 'owner' };

  // Create non-money Crew member
  const crewPass = await hashPassword('longenough123');
  const crewRes = await q(
    "INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?, 'member', NOW())",
    [workspaceId, 'wf-crew@example.com', 'Crew Tech', crewPass]
  );
  const crewUserId = crewRes.insertId;
  const roleRes = await q(
    'INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)',
    [workspaceId, 'Field Crew NoMoney', JSON.stringify(['jobs.view', 'documents.view'])]
  );
  await q(
    'INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)',
    [workspaceId, crewUserId, roleRes.insertId]
  );

  // Completed job with real checklist, contact, CRM invoice, field_ar, proposal
  const doneJob = await fieldStore.createJobTx(scope, {
    customer_name: 'Casey Customer',
    customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY',
    description: 'Walk-in shower conversion',
    price: '6500.00',
    status: 'Completed',
  });
  doneJobId = doneJob.id;

  const clRes = await q(
    'INSERT INTO field_checklists (workspace_id, project_id, job_id, name) VALUES (?,?,?,?)',
    [workspaceId, scope.projectId, doneJobId, 'Closeout']
  );
  await q(
    'INSERT INTO field_checklist_items (checklist_id, position, text, done) VALUES (?,1,?,1)',
    [clRes.insertId, 'Verify waterproof membrane seam']
  );
  const clItem2 = await q(
    'INSERT INTO field_checklist_items (checklist_id, position, text, done) VALUES (?,2,?,0)',
    [clRes.insertId, 'Test drain pan leak check']
  );
  checklistItemId = clItem2.insertId;

  // CRM invoice ($500 open) + field_ar ($907.50 open) => combined AR = $1,407.50
  await q(
    `INSERT INTO crm_documents (workspace_id, project_id, contact_id, field_job_id, kind, number, title, status, total_cents, paid_cents, credited_cents, issue_date, due_date)
     VALUES (?,?,?,?,'invoice','INV-1001','Shower deposit','issued',50000,0,0,CURDATE(),DATE_ADD(CURDATE(), INTERVAL 14 DAY))`,
    [workspaceId, scope.projectId, doneJob.contact_id, doneJobId]
  );
  await q(
    `INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, invoice_date, due_date, amount_cents, paid_cents)
     VALUES (?,?,?,'AR-2001',CURDATE(),DATE_ADD(CURDATE(), INTERVAL 14 DAY),90750,0)`,
    [workspaceId, scope.projectId, doneJobId]
  );

  // Sold job with zero invoices
  const soldJob = await fieldStore.createJobTx(scope, {
    customer_name: 'Taylor Homeowner',
    customer_phone: '859-555-0199',
    address: '99 Oak Ln, Lexington, KY',
    description: 'Master bath remodel',
    price: '7800.00',
    status: 'Sold',
  });
  soldJobId = soldJob.id;

  // Proposal on doneJob so /sign can link to it
  const propDoc = await q(
    `INSERT INTO crm_documents (workspace_id, project_id, contact_id, field_job_id, kind, number, title, status, total_cents)
     VALUES (?,?,?,?,'proposal','PROP-501','Shower Proposal','sent',650000)`,
    [workspaceId, scope.projectId, doneJob.contact_id, doneJobId]
  );
  await q(
    `INSERT INTO field_proposals (workspace_id, project_id, job_id, document_id, status, cover_title, options)
     VALUES (?,?,?,?,'sent','Shower Conversion Proposal','[]')`,
    [workspaceId, scope.projectId, doneJobId, propDoc.insertId]
  );

  // Unattached draft photo
  const phRes = await q(
    `INSERT INTO field_photos (workspace_id, project_id, job_id, caption, stage, mime, client_uuid)
     VALUES (?,?,NULL,'Unfiled site measurement photo','before','image/jpeg','33333333-4444-5555-6666-777777777777')`,
    [workspaceId, scope.projectId]
  );
  draftPhotoId = phRes.insertId;

  // Maintenance reminder
  await q(
    `INSERT INTO ros_service_followups (workspace_id, project_id, created_by, request_id, payload_hash, customer_id, job_id, kind, title, interval_months, due_date)
     VALUES (?,?,?,'11111111-1111-4111-8111-111111111111','hash-rem',?,?,'reminder','Annual grout check',12,CURDATE())`,
    [workspaceId, scope.projectId, userId, doneJob.contact_id, doneJobId]
  );

  config.ui.appLibrary = true;
  config.rosFullSuite.enabled = true;
  config.flows.enabled = true;
  config.companycamPro.enabled = true;

  app = await buildApp({ logger: false });
  const ownerCookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 })}`;
  const crewCookie = `rh_session=${signSession({ uid: crewUserId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 })}`;
  ownerBrowser = createBrowser(app, { cookie: ownerCookie });
  crewBrowser = createBrowser(app, { cookie: crewCookie });
  await ownerBrowser.get('/login');
  await crewBrowser.get('/login');
});

after(async () => {
  await app?.close();
  await closePool();
});

test('ROS native shell includes #ros-alert-host and hides PII placeholder on company settings', async () => {
  const jobsRes = await ownerBrowser.get(`/ros/jobs?project=${scope.projectId}`);
  assert.equal(jobsRes.statusCode, 200);
  assert.ok(jobsRes.body.includes('id="ros-alert-host"'), 'native ROS pages must expose #ros-alert-host');

  const companyRes = await ownerBrowser.get(`/ros/settings/company?project=${scope.projectId}`);
  assert.equal(companyRes.statusCode, 200);
  assert.ok(!companyRes.body.includes('010-0100'), 'company settings must not hardcode owner real phone number');
});

test('Job Hub: non-money Crew renders 200 without 500, and Sold job advance redirects cleanly to Schedule', async () => {
  const crewHub = await crewBrowser.get(`/ros/jobs/${doneJobId}/hub?project=${scope.projectId}`);
  assert.equal(crewHub.statusCode, 200, `Expected 200 for non-money Crew on /hub, got ${crewHub.statusCode}: ${crewHub.body.slice(0, 200)}`);
  assert.ok(!crewHub.body.includes('$6,500.00'), 'non-money Crew must not see dollar amounts');

  const soldHub = await ownerBrowser.get(`/ros/jobs/${soldJobId}/hub?project=${scope.projectId}`);
  assert.equal(soldHub.statusCode, 200);
  assert.ok(soldHub.body.includes('action="/ros/schedule/assign"'), 'Sold job hub Next Step should route directly to Schedule Assign');

  const advRes = await ownerBrowser.post(`/ros/jobs/${soldJobId}/advance?project=${scope.projectId}`, {
    project: String(scope.projectId),
    current_stage: 'approved',
  });
  assert.equal(advRes.statusCode, 303, `HTML form advance on Sold job should redirect cleanly, got ${advRes.statusCode}`);
  assert.ok(String(advRes.headers.location || '').startsWith('/ros/schedule/assign'), `Expected redirect to /ros/schedule/assign, got ${advRes.headers.location}`);
});

test('Checklist, Completion Record, Materials, Costing, Proposal, Invoice, Sign persist and render truthfully', async () => {
  // 1. Checklist renders real DB item IDs and toggles in DB
  const clGet = await ownerBrowser.get(`/ros/jobs/${doneJobId}/checklist?project=${scope.projectId}`);
  assert.equal(clGet.statusCode, 200);
  assert.ok(clGet.body.includes('Test drain pan leak check'), 'checklist must render real DB items');
  assert.ok(clGet.body.includes(`value="${checklistItemId}"`), 'checklist must post real numeric DB item_id');

  const clPost = await ownerBrowser.post(`/ros/jobs/${doneJobId}/checklist?project=${scope.projectId}`, {
    project: String(scope.projectId),
    item_id: String(checklistItemId),
    done: 'true',
  });
  assert.equal(clPost.statusCode, 303, `Checklist toggle must succeed with 303, got ${clPost.statusCode}`);

  // 2. Completion Record renders company, customer, address, and completed item labels
  const compGet = await ownerBrowser.get(`/ros/jobs/${doneJobId}/completion?project=${scope.projectId}`);
  assert.equal(compGet.statusCode, 200);
  assert.ok(compGet.body.includes('Central Bath &amp; Roof') || compGet.body.includes('Central Bath & Roof'), 'completion record must show company name');
  assert.ok(compGet.body.includes('Casey Customer'), 'completion record must show customer name');
  assert.ok(compGet.body.includes('12 Main St, Richmond, KY'), 'completion record must show address');
  assert.ok(compGet.body.includes('Verify waterproof membrane seam'), 'completion record must render checklist label');
  assert.ok(!compGet.body.includes('[object Object]'), 'completion record must never render [object Object]');

  // 3. Materials write -> read-back
  const matPost = await ownerBrowser.post(`/ros/jobs/${doneJobId}/materials?project=${scope.projectId}`, {
    project: String(scope.projectId),
    item: 'Synthetic Underlayment',
    qty: '4',
    unit: 'rolls',
    supplier: 'ABC Supply',
  });
  assert.equal(matPost.statusCode, 303);
  const matGet = await ownerBrowser.get(`/ros/jobs/${doneJobId}/materials?project=${scope.projectId}`);
  assert.equal(matGet.statusCode, 200);
  assert.ok(matGet.body.includes('Synthetic Underlayment'), 'materials page must read back saved material line');

  // 4. Costing write -> read-back
  const costPost = await ownerBrowser.post(`/ros/jobs/${doneJobId}/costing?project=${scope.projectId}`, {
    project: String(scope.projectId),
    category: 'materials',
    amount_dollars: '342.50',
    vendor: 'ABC Supply',
    note: 'Underlayment receipt',
  });
  assert.equal(costPost.statusCode, 303);
  const costGet = await ownerBrowser.get(`/ros/jobs/${doneJobId}/costing?project=${scope.projectId}`);
  assert.equal(costGet.statusCode, 200);
  assert.ok(costGet.body.includes('$342.50'), 'costing page must read back saved $342.50 cost');
  assert.ok(costGet.body.includes('ABC Supply'), 'costing page must display logged vendor/entry');

  // 5. Proposal shows real $6,500.00 price
  const propGet = await ownerBrowser.get(`/ros/jobs/${doneJobId}/proposal?project=${scope.projectId}`);
  assert.equal(propGet.statusCode, 200);
  assert.ok(propGet.body.includes('$6,500.00'), 'proposal page must display real $6,500.00 pricing');

  // 6. Unbilled job Invoice does NOT fabricate invoice_id = jobId
  const invSold = await ownerBrowser.get(`/ros/jobs/${soldJobId}/invoice?project=${scope.projectId}`);
  assert.equal(invSold.statusCode, 200);
  assert.ok(!invSold.body.includes(`name="invoice_id" value="${soldJobId}"`), 'unbilled job must never fabricate invoice_id === jobId');
  const payMissing = await ownerBrowser.post(`/ros/jobs/${soldJobId}/payment?project=${scope.projectId}&format=json`, {
    project: String(scope.projectId),
    amount_dollars: '100.00',
    method: 'check',
  });
  assert.equal(payMissing.statusCode, 400, 'payment without explicit invoice_id must be rejected with 400');

  // 7. Sign links to real proposal preview instead of dead-end form
  const signGet = await ownerBrowser.get(`/ros/jobs/${doneJobId}/sign?project=${scope.projectId}`);
  assert.equal(signGet.statusCode, 200);
  assert.ok(signGet.body.includes('/field/proposal/'), 'sign page must link to the real proposal preview');
});

test('AR parity ($1,407.50), Mileage labels, Reminders SMS, Capture Drafts thumbnail, Ask tools', async () => {
  // Today vs Money vs Invoices AR parity
  const [todayRes, moneyRes, invRes] = await Promise.all([
    ownerBrowser.get(`/library/app/today?project=${scope.projectId}`),
    ownerBrowser.get(`/ros/money?project=${scope.projectId}`),
    ownerBrowser.get(`/ros/money/invoices?project=${scope.projectId}`),
  ]);
  assert.equal(todayRes.statusCode, 200);
  assert.equal(moneyRes.statusCode, 200);
  assert.equal(invRes.statusCode, 200);
  assert.ok(todayRes.body.includes('$1,407.50'), 'Today must show $1,407.50 combined AR');
  assert.ok(moneyRes.body.includes('$1,407.50'), 'Money must match Today ($1,407.50 combined AR)');
  assert.ok(invRes.body.includes('$1,407.50'), 'Invoices must match Today ($1,407.50 combined AR)');

  // Mileage write -> read-back
  const milPost = await ownerBrowser.post(`/ros/money/mileage?project=${scope.projectId}`, {
    project: String(scope.projectId),
    from_place: 'Richmond Shop',
    to_place: '12 Main St',
    miles: '24.5',
    note: 'Material run',
  });
  assert.equal(milPost.statusCode, 303);
  const milGet = await ownerBrowser.get(`/ros/money/mileage?project=${scope.projectId}`);
  assert.equal(milGet.statusCode, 200);
  assert.ok(milGet.body.includes('Richmond Shop'), 'mileage must preserve origin label');
  assert.ok(milGet.body.includes('12 Main St'), 'mileage must preserve destination label');

  // Reminders SMS link
  const remGet = await ownerBrowser.get(`/ros/reminders?project=${scope.projectId}`);
  assert.equal(remGet.statusCode, 200);
  assert.ok(remGet.body.includes('href="sms:8595550100'), 'reminders must expose real sms: check-in link');

  // Capture drafts thumbnail
  const draftsGet = await ownerBrowser.get(`/ros/capture/drafts?project=${scope.projectId}`);
  assert.equal(draftsGet.statusCode, 200);
  assert.ok(draftsGet.body.includes(`/api/v1/field/photos/${draftPhotoId}/thumb`), 'capture drafts must render draft photo thumbnail');

  // Ask finds Sketch Pro
  const askGet = await ownerBrowser.get(`/ros/ask?project=${scope.projectId}&q=sketch`);
  assert.equal(askGet.statusCode, 200);
  assert.ok(askGet.body.includes('Sketch Pro'), 'Ask must match Sketch Pro tool');
  assert.ok(!askGet.body.includes('Found 0 match'), 'Ask for sketch must not return 0 matches');
});

test('Standalone /flows, /cam, /pm/owner-approvals render cleanly and mode toggle preserves context', async () => {
  // /flows must return 200 inside layout (not 500)
  const flowsRes = await ownerBrowser.get(`/flows?project=${scope.projectId}`);
  assert.equal(flowsRes.statusCode, 200, `/flows must return 200, got ${flowsRes.statusCode}`);
  assert.ok(flowsRes.body.includes('<!doctype html>') || flowsRes.body.includes('<!DOCTYPE html>'));

  // /cam must use real project ID (not 22) and accept session CSRF on POST /api/cam/jobs
  const camRes = await ownerBrowser.get(`/cam?project=${scope.projectId}`);
  assert.equal(camRes.statusCode, 200);
  assert.ok(camRes.body.includes(`data-project-id="${scope.projectId}"`), '/cam must bind active project id');
  const camJobsGet = await ownerBrowser.get(`/api/cam/jobs?project=${scope.projectId}`);
  assert.equal(camJobsGet.statusCode, 200, `GET /api/cam/jobs must return 200, got ${camJobsGet.statusCode}: ${camJobsGet.body}`);
  const camJobPost = await ownerBrowser.post(`/api/cam/jobs?project=${scope.projectId}`, {
    name: 'Test Cam Job',
    address: '10 Main St',
  });
  assert.equal(camJobPost.statusCode, 201, `POST /api/cam/jobs must return 201, got ${camJobPost.statusCode}: ${camJobPost.body}`);

  // /pm/owner-approvals must render full HTML document with DOCTYPE & CSRF meta
  const pmRes = await ownerBrowser.get(`/pm/owner-approvals?project=${scope.projectId}`);
  assert.equal(pmRes.statusCode, 200);
  assert.match(pmRes.body, /<!doctype html>/i, '/pm/owner-approvals must render full HTML document');
  assert.ok(pmRes.body.includes('name="csrf-token"'), '/pm/owner-approvals must include CSRF meta');

  // Mode toggle preserves query on long-tail ROS -> Classic and maps Classic -> ROS native route
  const ltRes = await ownerBrowser.get(`/books/receivables?project=${scope.projectId}&tab=open`);
  assert.equal(ltRes.statusCode, 200);
  assert.ok(ltRes.body.includes(`value="/books/receivables?project=${scope.projectId}&amp;tab=open"`), 'library-toggle must keep full currentUrl');

  const toRos = await ownerBrowser.post('/library/view', { view: 'app', next: `/field/board?project=${scope.projectId}` });
  assert.equal(toRos.statusCode, 302);
  assert.equal(toRos.headers.location, `/ros/jobs?project=${scope.projectId}`, 'Classic -> ROS toggle on /field/board must map to /ros/jobs?project=...');
});

test('ROS vs Classic shell separation: /notes stays in ROS, /cam has back+dock, /library/app/ask finds records, company logo has file upload, Classic toggle opens Advanced SEO/CRM', async () => {
  // Ensure owner is in ROS view and internal plan for /notes
  await ownerBrowser.post('/library/view', { view: 'app', next: `/ros/today?project=${scope.projectId}` });
  await q("UPDATE workspaces SET plan = 'internal' WHERE id = ?", [scope.workspaceId]);

  // 1. /notes in ROS must render inside layout-app (body.app.lib-shell + .lib-dock + data-shell="ros"), never eject to Classic
  const notesRes = await ownerBrowser.get(`/notes?project=${scope.projectId}`);
  assert.equal(notesRes.statusCode, 200);
  assert.match(notesRes.body, /<html\b[^>]*data-shell="ros"/, '/notes in ROS must use data-shell="ros"');
  assert.match(notesRes.body, /<body class="app lib-shell"/, '/notes in ROS must stay in ROS app shell');
  assert.ok(notesRes.body.includes('class="lib-dock"'), '/notes in ROS must render ROS dock');
  assert.ok(!notesRes.body.includes('classic-unified'), '/notes in ROS must not eject to Classic');

  // 2. Long-tail tool in ROS uses data-shell="ros" without classic-unified.css
  const booksRos = await ownerBrowser.get(`/books/receivables?project=${scope.projectId}`);
  assert.equal(booksRos.statusCode, 200);
  assert.match(booksRos.body, /<html\b[^>]*data-shell="ros"/, 'long-tail ROS page must use data-shell="ros"');
  assert.ok(!booksRos.body.includes('/static/classic-unified.css'), 'long-tail ROS page must not load classic-unified.css');

  // 3. /cam in ROS includes data-shell="ros", back link to Capture, and ROS dock
  const camRos = await ownerBrowser.get(`/cam?project=${scope.projectId}`);
  assert.equal(camRos.statusCode, 200);
  assert.match(camRos.body, /<html\b[^>]*data-shell="ros"/, '/cam in ROS must declare data-shell="ros"');
  assert.ok(camRos.body.includes(`href="/ros/capture?project=${scope.projectId}"`), '/cam in ROS must link back to /ros/capture');
  assert.ok(camRos.body.includes('class="lib-dock"'), '/cam in ROS must render ROS dock');

  // 4. /library/app/ask?q=Casey routes to unified /ros/ask search and finds Casey Customer
  const libAsk = await ownerBrowser.get(`/library/app/ask?q=Casey&project=${scope.projectId}`);
  assert.equal(libAsk.statusCode, 302, '/library/app/ask?q=... must redirect to unified /ros/ask search');
  assert.ok(String(libAsk.headers.location || '').startsWith('/ros/ask?'), `Expected /ros/ask?..., got ${libAsk.headers.location}`);
  const libAskFollow = await ownerBrowser.get(libAsk.headers.location);
  assert.equal(libAskFollow.statusCode, 200);
  assert.ok(libAskFollow.body.includes('Casey Customer'), 'Ask query must surface matching customer');

  // 5. /ros/settings/company provides a friendly PNG/JPEG file picker instead of requiring raw base64 pasting
  const compRes = await ownerBrowser.get(`/ros/settings/company?project=${scope.projectId}`);
  assert.equal(compRes.statusCode, 200);
  assert.match(compRes.body, /<input[^>]*type="file"[^>]*data-ros-logo-upload/, 'company settings must provide a file upload picker for logo');

  // 6. Switching to Classic via /library/view unlocks full Classic Advanced workstation (no Simple /seo or /crm hijack)
  const toClassic = await ownerBrowser.post('/library/view', { view: 'classic', next: `/overview?project=${scope.projectId}` });
  assert.equal(toClassic.statusCode, 302);

  const seoClassic = await ownerBrowser.get(`/seo?project=${scope.projectId}`);
  assert.equal(seoClassic.statusCode, 302, 'Classic /seo should redirect to /seo/dashboard');
  assert.ok(!String(seoClassic.headers.location || '').includes('/simple/'), `Classic /seo must not hijack to Simple setup, got ${seoClassic.headers.location}`);

  const crmClassic = await ownerBrowser.get(`/crm?project=${scope.projectId}`);
  assert.equal(crmClassic.statusCode, 302, 'Classic /crm should redirect to CRM workspace, not Simple Today');
  assert.ok(String(crmClassic.headers.location || '').startsWith('/crm/'), `Expected /crm/* redirect, got ${crmClassic.headers.location}`);

  const booksClassic = await ownerBrowser.get(`/books/receivables?project=${scope.projectId}`);
  assert.equal(booksClassic.statusCode, 200);
  assert.ok(!booksClassic.body.includes('class="back-home"'), 'Classic Books must not show Simple-mode Back to home link');

  const camClassic = await ownerBrowser.get(`/cam?project=${scope.projectId}`);
  assert.equal(camClassic.statusCode, 200);
  assert.match(camClassic.body, /<html\b[^>]*data-shell="classic"/, '/cam in Classic must declare data-shell="classic"');
  assert.ok(camClassic.body.includes(`href="/field/photos?project=${scope.projectId}"`), '/cam in Classic must link back to /field/photos');
});

test('Instant Estimator action avoids self-loop and every CLASSIC_BY_ROS_ROUTE target resolves without 404', async () => {
  await ownerBrowser.post('/library/view', { view: 'app', next: `/ros/estimates?kind=instant&project=${scope.projectId}` });
  const instantRes = await ownerBrowser.get(`/ros/estimates?kind=instant&project=${scope.projectId}`);
  assert.equal(instantRes.statusCode, 200);
  assert.ok(
    instantRes.body.includes(`href="/field/estimator?project=${scope.projectId}"`),
    'Manage links and prices must point to /field/estimator without looping back to /ros/estimates?kind=instant'
  );

  const callsRes = await ownerBrowser.get(`/ros/calls?project=${scope.projectId}`);
  assert.equal(callsRes.statusCode, 200);
  assert.ok(callsRes.body.includes(`/crm/phone?project=${scope.projectId}`), '/ros/calls Classic toggle must point to /crm/phone');
  assert.ok(!callsRes.body.includes('/crm/calls?'), '/ros/calls must never link to 404 /crm/calls');

  await ownerBrowser.post('/library/view', { view: 'classic', next: `/overview?project=${scope.projectId}` });
  const { CLASSIC_BY_ROS_ROUTE } = await import('../src/ros/ros-native-shell.js');
  const uniqueTargets = [...new Set(Object.values(CLASSIC_BY_ROS_ROUTE))];
  for (const target of uniqueTargets) {
    const res = await ownerBrowser.get(`${target}?project=${scope.projectId}`);
    assert.ok(res.statusCode < 400, `CLASSIC_BY_ROS_ROUTE target ${target} returned HTTP ${res.statusCode}`);
  }
});

test('Missing ROS customer record returns ROS HTML 404 for browsers and JSON 404 for JSON clients', async () => {
  await ownerBrowser.post('/library/view', { view: 'app', next: `/ros/customers?project=${scope.projectId}` });
  const htmlRes = await ownerBrowser.request({
    method: 'GET',
    url: `/ros/customers/99999999?project=${scope.projectId}`,
    headers: { accept: 'text/html' },
  });
  assert.equal(htmlRes.statusCode, 404);
  assert.match(htmlRes.headers['content-type'] || '', /text\/html/i, 'browser request to missing ROS customer must get HTML 404, not raw JSON');
  assert.ok(htmlRes.body.includes('data-shell="ros"'), 'HTML 404 must render inside ROS shell');
  assert.ok(htmlRes.body.includes(`/ros/customers?project=${scope.projectId}`), 'HTML 404 must link back to Customers');

  const jsonRes = await ownerBrowser.request({
    method: 'GET',
    url: `/ros/customers/99999999?project=${scope.projectId}`,
    headers: { accept: 'application/json' },
  });
  assert.equal(jsonRes.statusCode, 404);
  assert.match(jsonRes.headers['content-type'] || '', /application\/json/i);
});

test('Every ROS feature has a discoverable ROS tile and clicking ROS/tool links stays in ROS without Classic reversions', async () => {
  await ownerBrowser.post('/library/view', { view: 'app', next: `/library?project=${scope.projectId}` });
  const pid = scope.projectId;
  const surfaces = [
    `/library?project=${pid}`,
    ...['today', 'jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow', 'ask', 'all-tools'].map(
      (id) => `/library/app/${id}?project=${pid}`
    ),
    `/ros/apps?project=${pid}`,
    `/ros/today?project=${pid}`,
    `/ros/jobs?project=${pid}`,
    `/ros/schedule?project=${pid}`,
    `/ros/customers?project=${pid}`,
    `/ros/calls?project=${pid}`,
    `/ros/capture?project=${pid}`,
    `/ros/money?project=${pid}`,
    `/ros/grow?project=${pid}`,
    `/ros/settings?project=${pid}`,
  ];

  const discoveredRoutes = new Set();
  const hubHtmls = new Map();
  for (const url of surfaces) {
    const res = await ownerBrowser.get(url);
    assert.equal(res.statusCode, 200, `${url} should return 200`);
    hubHtmls.set(url.split('?')[0], res.body);
    for (const m of res.body.matchAll(/<a\b([^>]*)href="([^"]+)"/gi)) {
      const attrs = m[1];
      const href = m[2].replace(/&amp;/g, '&');
      if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/static/') || href.startsWith('/logout')) continue;
      if (/data-allow-classic/i.test(attrs)) continue;
      discoveredRoutes.add(href.split('#')[0].split('?')[0]);
    }
  }

  const requiredFeatureTiles = [
    '/ros/today',
    '/ros/jobs',
    '/ros/leads/new',
    '/ros/estimates',
    '/ros/pipeline',
    '/ros/approvals',
    '/ros/follow-ups',
    '/ros/work-log',
    '/ros/equipment',
    '/ros/schedule',
    '/ros/schedule/assign',
    '/ros/schedule/dispatch',
    '/ros/schedule/weather',
    '/ros/service-plans',
    '/ros/timecards',
    '/ros/customers',
    '/ros/customers/new',
    '/ros/recurring-plans',
    '/ros/reminders',
    '/ros/calls',
    '/ros/calls/log',
    '/ros/messages',
    '/ros/capture',
    '/ros/capture/drafts',
    '/ros/capture/gallery',
    '/ros/properties',
    '/ros/money',
    '/ros/money/invoices',
    '/ros/money/eod',
    '/ros/money/tax-pack',
    '/ros/money/1099',
    '/ros/money/subcontractors',
    '/ros/money/mileage',
    '/ros/money/books',
    '/ros/grow',
    '/ros/grow/launch',
    '/ros/grow/report',
    '/ros/grow/market',
    '/ros/grow/market-review',
    '/ros/grow/territories',
    '/ros/grow/companies',
    '/ros/grow/realty',
    '/ros/grow/strategy',
    '/ros/grow/campaigns',
    '/ros/grow/resources',
    '/ros/grow/fleet',
    '/ros/grow/stock',
    '/ros/grow/scorecard',
    '/ros/grow/hiring',
    '/ros/grow/board',
    '/ros/grow/journey',
    '/ros/grow/licenses',
    '/ros/grow/twin',
    '/ros/ask',
    '/ros/settings',
    '/ros/settings/company',
    '/ros/apps',
  ];

  for (const route of requiredFeatureTiles) {
    assert.ok(discoveredRoutes.has(route), `Missing ROS tile for ${route} across /library/app/* and ROS hubs`);
  }

  // Dedicated app hubs must surface their own ROS features directly too
  assert.ok(hubHtmls.get('/library/app/schedule')?.includes('/ros/schedule/weather'), '/library/app/schedule must include weather delay');
  assert.ok(hubHtmls.get('/ros/schedule')?.includes('/ros/schedule/weather'), '/ros/schedule must include weather delay');
  assert.ok(hubHtmls.get('/library/app/grow')?.includes('/ros/grow/market-review'), '/library/app/grow must include market-review');
  assert.ok(hubHtmls.get('/library/app/grow')?.includes('/ros/grow/twin'), '/library/app/grow must include AI Twin studio');
  assert.ok(hubHtmls.get('/ros/grow')?.includes('/ros/grow/market-review'), '/ros/grow must include market-review');

  // Tool breadcrumbs & onboarding must not link back to /overview inside ROS
  for (const toolUrl of [`/seo/writing-assistant?project=${pid}`, `/seo/on-page-checker?tab=campaign&project=${pid}`, `/onboarding?project=${pid}`]) {
    const res = await ownerBrowser.get(toolUrl);
    assert.equal(res.statusCode, 200, `${toolUrl} failed`);
    assert.ok(res.body.includes('data-shell="ros"') || res.body.includes('class="app lib-shell"'), `${toolUrl} must stay in ROS`);
    assert.ok(!/href="\/overview\b/.test(res.body), `${toolUrl} must not expose raw /overview href inside ROS`);
  }

  // Launch studio preview without brief renders friendly ROS HTML prompt for browsers while keeping 409 JSON for API
  const previewHtml = await ownerBrowser.request({
    method: 'GET',
    url: `/ros/grow/launch/preview?project=${pid}`,
    headers: { accept: 'text/html' },
  });
  assert.equal(previewHtml.statusCode, 409);
  assert.match(previewHtml.headers['content-type'] || '', /text\/html/i);
  assert.ok(previewHtml.body.includes('data-shell="ros"') && previewHtml.body.includes(`/ros/grow/launch?project=${pid}`));

  const previewJson = await ownerBrowser.request({
    method: 'GET',
    url: `/ros/grow/launch/preview?project=${pid}`,
    headers: { accept: 'application/json' },
  });
  assert.equal(previewJson.statusCode, 409);
  assert.match(previewJson.headers['content-type'] || '', /application\/json/i);

  // Signing in with a stale rh_project cookie from another workspace clears it so post-login ROS landing returns 200
  const staleLoginBrowser = createBrowser(app, { cookie: 'rh_project=99999999' });
  const loginRes = await staleLoginBrowser.post('/login', { email: 'wf-owner@example.com', password: 'longenough123' });
  assert.equal(loginRes.statusCode, 302);
  const ovRes = await staleLoginBrowser.get(loginRes.headers.location);
  assert.equal(ovRes.statusCode, 302, 'ROS user landing on /overview after login redirects to /library instead of 404ing on stale rh_project');
  assert.equal(ovRes.headers.location, '/library');
  const libRes = await staleLoginBrowser.get('/library');
  assert.equal(libRes.statusCode, 200);
  assert.ok(libRes.body.includes('data-shell="ros"'));
});

test('ROS consolidated hubs have zero duplicate tiles, keep primary view <= 10 cards, and power end-to-end deliverables on previously read-only screens', async () => {
  await ownerBrowser.post('/library/view', { view: 'app', next: `/library?project=${scope.projectId}` });
  const pid = scope.projectId;

  // 1. Every /library/app/:id hub renders <= 10 visible tiles outside <details class="ros-more-drawer"> and zero duplicate primary links
  for (const destId of ['jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow']) {
    const res = await ownerBrowser.get(`/library/app/${destId}?project=${pid}`);
    assert.equal(res.statusCode, 200);
    const outsideDrawers = res.body.replace(/<details\b[^>]*class="[^"]*\bros-more-drawer\b[\s\S]*?<\/details>/gi, '');
    const visibleTiles = [...outsideDrawers.matchAll(/<a\b[^>]*class="[^"]*\b(?:lib-tile|lib-lead--card)\b[^"]*"[^>]*href="([^"]+)"/gi)]
      .map((m) => m[1].replace(/&amp;/g, '&').split('#')[0].split('?')[0]);
    assert.ok(visibleTiles.length >= 3 && visibleTiles.length <= 10, `/library/app/${destId} should show 3..10 focused primary tiles above drawers, got ${visibleTiles.length}`);
    assert.equal(new Set(visibleTiles).size, visibleTiles.length, `/library/app/${destId} primary visible tiles must have zero duplicate routes: ${visibleTiles.join(', ')}`);
  }

  // 2. /library/app/all-tools and /library/app/ask have zero duplicate base routes in their main index
  const { canonicalRosBasePath } = await import('../src/routes/library.js');
  const allToolsRes = await ownerBrowser.get(`/library/app/all-tools?project=${pid}`);
  assert.equal(allToolsRes.statusCode, 200);
  const allToolHrefs = [...allToolsRes.body.matchAll(/<a\b[^>]*class="lib-idxrow"[^>]*href="([^"]+)"/gi)]
    .map((m) => canonicalRosBasePath(m[1]));
  assert.equal(new Set(allToolHrefs).size, allToolHrefs.length, '/library/app/all-tools must not list duplicate target routes');
  assert.ok(allToolHrefs.includes('/ros/grow/learn') && allToolHrefs.includes('/ros/grow/learn?tab=market'));

  // 3. Tax Pack exposes direct CPA CSV download and serves valid CSV; 1099 links to Subcontractor payouts
  const taxPackRes = await ownerBrowser.get(`/ros/money/tax-pack?project=${pid}`);
  assert.equal(taxPackRes.statusCode, 200);
  assert.ok(taxPackRes.body.includes('/ros/money/tax-pack.csv'), '/ros/money/tax-pack must include downloadable CPA CSV button');
  assert.ok(taxPackRes.body.includes('class="ros-unified-tabs'), '/ros/money/tax-pack must include unified Books & Tax navigation tabs');

  const sub1099Res = await ownerBrowser.get(`/ros/money/1099?project=${pid}`);
  assert.equal(sub1099Res.statusCode, 200);
  assert.ok(sub1099Res.body.includes(`/ros/money/subcontractors?project=${pid}`), '/ros/money/1099 must link to Subcontractors payout workflow');

  // 4. Customer detail links to prefilled + Start New Job (including jobsite address fallback) and GET /ros/leads/new renders prefilled values
  const [contactRow] = await q('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1', [scope.workspaceId, pid]);
  const custRes = await ownerBrowser.get(`/ros/customers/${contactRow.id}?project=${pid}`);
  assert.equal(custRes.statusCode, 200);
  assert.ok(custRes.body.includes('/ros/leads/new?project='), '/ros/customers/:id must offer + Start New Job button');
  assert.ok(custRes.body.includes('address=12+Main+St') || custRes.body.includes('address=12%20Main%20St'), '/ros/customers/:id + Start New Job link must include fallback jobsite address');
  assert.ok(custRes.body.includes('href="tel:'), '/ros/customers/:id must offer 1-tap Call button');

  const leadPrefillRes = await ownerBrowser.get(`/ros/leads/new?project=${pid}&customer_name=Casey%20Customer&phone=859-555-0100&address=12%20Main%20St`);
  assert.equal(leadPrefillRes.statusCode, 200);
  assert.ok(leadPrefillRes.body.includes('value="Casey Customer"'), '/ros/leads/new must prefill customer_name from query');
  assert.ok(leadPrefillRes.body.includes('value="859-555-0100"'), '/ros/leads/new must prefill phone from query');
  assert.ok(leadPrefillRes.body.includes('value="12 Main St"'), '/ros/leads/new must prefill address from query');

  // 5. Repeat Visits & Reminders unified tabs link /ros/service-plans, /ros/recurring-plans, and /ros/reminders
  const spRes = await ownerBrowser.get(`/ros/service-plans?project=${pid}`);
  assert.equal(spRes.statusCode, 200);
  assert.ok(spRes.body.includes(`/ros/recurring-plans?project=${pid}`) && spRes.body.includes(`/ros/reminders?project=${pid}`), 'Repeat Visits hub must link sibling tabs');

  // 6. Bid Follow-Ups surfaces 6-day-old Bid Submitted job with Call, Send Text, Copy Text, and working Log Follow-Up Note form
  const staleBid = await fieldStore.createJobTx(scope, {
    customer_name: 'Dana Homeowner',
    customer_phone: '859-555-0144',
    address: '412 Oak Ln, Lexington, KY',
    description: 'Onyx tub-to-shower remodel',
    price: '8400.00',
    status: 'Bid Submitted',
  });
  await q(
    'UPDATE field_jobs SET status_changed_at = DATE_SUB(NOW(), INTERVAL 6 DAY), updated_at = DATE_SUB(NOW(), INTERVAL 6 DAY), created_at = DATE_SUB(NOW(), INTERVAL 6 DAY) WHERE id = ?',
    [staleBid.id]
  );
  const fuRes = await ownerBrowser.get(`/ros/follow-ups?project=${pid}`);
  assert.equal(fuRes.statusCode, 200);
  assert.ok(fuRes.body.includes('Dana Homeowner'), '/ros/follow-ups must surface 6-day-old Bid Submitted job');
  assert.ok(fuRes.body.includes('Call Customer') && fuRes.body.includes('Send Text') && fuRes.body.includes('Copy Text'), '/ros/follow-ups must render 1-tap Call/SMS/Copy buttons');
  const notePost = await ownerBrowser.post(`/ros/jobs/${staleBid.id}/notes?project=${pid}`, {
    project: String(pid),
    note: 'Called Dana — reviewing Onyx colors',
  });
  assert.equal(notePost.statusCode, 303, 'Log Follow-Up Note form must save note and redirect cleanly');
});
