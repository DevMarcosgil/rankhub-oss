// test/ros.pages.db.test.js - ROS native pages (Claude, 2026-12-11).
// Boots the real app with ROS_FULL_SUITE=1 against its own test database and
// proves the native pages render the suite fragments with the seeded
// project's real data (not stubs, not Classic), and that the ROS hub cards
// point at the native pages while the flag is on.
// Run alone with its own database:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_rospages
//     node scripts/quiet.mjs -- node --test test/ros.pages.db.test.js
process.env.ROS_FULL_SUITE = '1'; // must be set before src/config.js is imported (helpers/app load lazily below)
process.env.UI_APP_LIBRARY = '1'; // the /library/app/* hubs only exist in library mode (as in production)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const fieldStore = await import('../src/field/store.js');
const pay = await import('../src/crm/payments.js');

let app; let browser; let scope; let jobId; let photoId; let contactId;

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'rospages@example.com', password: 'longenough123', workspaceName: 'ROS Pages WS' });
  await setWorkspaceApps(workspaceId, APP_KEYS); // a provisioned workspace, like production: the hubs only offer entitled apps
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Pages Sandbox Co', 'ros-pages.example']);
  scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await fieldStore.createJobTx(scope, {
    customer_name: 'Casey Customer', customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY', description: 'Roof repair',
    price: '1000.00', status: 'Needs Bid',
  });
  jobId = job.id;
  const contact = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1', [workspaceId, scope.projectId]);
  assert.ok(contact, 'seeded job created a CRM contact');
  contactId = contact.id;
  const inv = async (amount, due) => {
    const d = await pay.createDocument(scope, { kind: 'invoice', contact_id: contact.id, title: 'Roof repair invoice', due_date: due, field_job_id: jobId });
    await pay.addLine(scope, { document_id: d.id, description: 'Repair work', quantity: '1', unit_price: amount });
    await pay.finalize(scope, { document_id: d.id });
    return d.id;
  };
  await inv('500.00', '2030-01-01'); // open, not overdue
  await inv('250.00', '2020-01-01'); // open + overdue
  // ROS displays the Eastern business day, even after midnight UTC.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  await q('INSERT INTO field_calendar_events (workspace_id, project_id, type, title, location, job_id, start_at, end_at) VALUES (?,?,?,?,?,?,?,?)',
    [workspaceId, scope.projectId, 'job', 'Roof start', '12 Main St, Richmond, KY', jobId, `${today} 12:00:00`, `${today} 14:00:00`]);
  await q('INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, direction, note) VALUES (?,?,?,?,?)',
    [workspaceId, scope.projectId, contactId, 'inbound', 'Asked about the roof quote']);
  const ph = await q('INSERT INTO field_photos (workspace_id, project_id, job_id, caption, stage, mime, client_uuid) VALUES (?,?,?,?,?,?,?)',
    [workspaceId, scope.projectId, jobId, 'Front elevation', 'before', 'image/jpeg', '11111111-2222-3333-4444-555555555555']);
  photoId = ph.insertId;
  app = await buildApp({ logger: false });
  const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 })}`;
  browser = createBrowser(app, { cookie });
});
after(async () => { await app?.close(); await closePool(); });

const P = () => `project=${scope.projectId}`;

test('GET /ros/jobs renders the native list with the seeded job, linked to native detail', async () => {
  const res = await browser.get(`/ros/jobs?${P()}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /data-ros-job-card/);
  assert.match(res.body, /Casey Customer/);
  assert.match(res.body, /\$1,000\.00/);
  assert.ok(res.body.includes(`href="/ros/jobs/${jobId}?project=${scope.projectId}"`), 'job card links to the native job detail');
  assert.ok(!res.body.includes('/field/job?id='), 'no Classic job-detail ejection');
});

test('Start a Job stays in ROS (quick intake creates the job); the Classic board form still works', async () => {
  const list = await browser.get('/ros/jobs?' + P());
  assert.ok(list.body.includes('href="/ros/leads/new?' + P() + '">Start a Job</a>'), 'native new job shortcut');
  assert.ok(!list.body.includes('href="/field/board'), 'no Classic board ejection from the ROS jobs list');
  assert.equal((await browser.get('/ros/leads/new?' + P())).statusCode, 200);
  const path = '/field/board?' + P() + '&new=1';
  const board = await browser.get(path);
  assert.equal(board.statusCode, 200);
  const form = board.body.match(/<details[^>]*id="new-job"[^>]*open[^>]*>[\s\S]*?<\/form>/)?.[0] || '';
  assert.match(form, /method="post" action="\/field\/board"/);
  assert.ok(form.includes('name="project" value="' + scope.projectId + '"'));
  assert.match(form, /name="action" value="create"/);
  assert.match(form, /name="customer_name" required/);
});

test('GET /ros/jobs/:id renders the native detail fragment with money + photo', async () => {
  const res = await browser.get(`/ros/jobs/${jobId}?${P()}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /ros-job-detail/);
  assert.match(res.body, /Casey Customer/);
  assert.match(res.body, /\$1,000\.00/);
  // The photo tile's <img> uses the /thumb URL (JPEG bytes). Until 2026-12-12
  // it used /original, which redirects Drive-backed photos to the Drive
  // viewer page — undecodable in an <img>, so ROS photos rendered blank.
  assert.ok(res.body.includes(`/api/v1/field/photos/${photoId}/thumb`), 'photo tile serves the real photo bytes');
});

test('GET /ros/money shows figures on the page (unpaid total across both invoices)', async () => {
  const res = await browser.get(`/ros/money?${P()}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Unpaid Invoices/);
  assert.match(res.body, /\$750\.00/);
  assert.match(res.body, /ros-money-tabs/);
});

test('GET /ros/money/invoices is the native A/R view with overdue flagged', async () => {
  const res = await browser.get(`/ros/money/invoices?${P()}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Invoices &amp; Money Owed/);
  assert.match(res.body, /\$750\.00/);
  assert.match(res.body, /Overdue/);
  assert.match(res.body, /\$250\.00/);
  assert.ok(res.body.includes(`href="/ros/jobs/${jobId}?project=${scope.projectId}"`), 'invoice row links to the native job detail');
});

test('GET /ros/schedule renders the day list with the seeded event', async () => {
  const res = await browser.get(`/ros/schedule?${P()}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Roof start/);
  assert.match(res.body, /Casey Customer/);
  assert.ok(res.body.includes(`href="/ros/jobs/${jobId}?project=${scope.projectId}"`), 'schedule stop links to the native job detail');
});

test('GET /ros/customers renders customer cards with truthful summary', async () => {
  const res = await browser.get(`/ros/customers?${P()}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Casey Customer/);
  assert.match(res.body, /Money &amp; Jobs Summary/);
  assert.match(res.body, /\$750\.00/); // balance owed across the two open invoices
});

test('GET /ros/calls renders the calls hub with the seeded call', async () => {
  const res = await browser.get(`/ros/calls?${P()}&tab=all`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /ros-calls-hub/);
  assert.match(res.body, /Casey Customer/);
});

test('GET /ros/capture renders the hub + recent photo gallery', async () => {
  const res = await browser.get(`/ros/capture?${P()}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /ros-capture-hub/);
  assert.match(res.body, /Front elevation/);
  // Gallery <img> uses the /thumb URL (JPEG bytes) since 2026-12-12 — see
  // the job-detail photo assertion above for why /original broke Drive photos.
  assert.ok(res.body.includes(`/api/v1/field/photos/${photoId}/thumb`), 'gallery serves the real photo bytes');
});

test('GET /ros/jobs?stage= switches the list view to that stage', async () => {
  const all = await browser.get(`/ros/jobs?${P()}`);
  assert.equal(all.statusCode, 200);
  assert.match(all.body, /stage=Needs%20Bid/, 'stage pills render as links to filtered views');
  const other = await browser.get(`/ros/jobs?${P()}&stage=${encodeURIComponent('Bid Submitted')}`);
  assert.equal(other.statusCode, 200);
  assert.ok(!other.body.includes('Casey Customer'), 'the Needs Bid job leaves the Bid Submitted view');
  assert.match(other.body, /No jobs in Bid Submitted/, 'an empty stage view says so plainly');
  const mine = await browser.get(`/ros/jobs?${P()}&stage=${encodeURIComponent('Needs Bid')}`);
  assert.ok(mine.body.includes('Casey Customer'), 'the job shows in its own stage view');
  assert.match(mine.body, /1 in Needs Bid/, 'the header names the active view');
});

test('pages answer ?format=json with the same view models as the v2 APIs', async () => {
  const res = await browser.get(`/ros/jobs?${P()}&format=json`);
  assert.equal(res.statusCode, 200);
  const view = JSON.parse(res.body);
  assert.equal(view.count, 1);
  assert.equal(view.jobs[0].customer_name, 'Casey Customer');
});

test('hub wiring: the Jobs hub card points at the native list while the flag is on', async () => {
  const res = await browser.get('/library/app/jobs');
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes('href="/ros/jobs"'), 'Jobs hub lead card rewired to /ros/jobs');
  assert.ok(!res.body.includes('href="/field/board"'), 'Jobs hub no longer points at the Classic board');
});

test('hub wiring: the Money hub cards point at the native money pages', async () => {
  const res = await browser.get('/library/app/money');
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes('href="/ros/money/invoices"'), 'Invoices card rewired to native A/R');
  assert.ok(!res.body.includes('href="/crm/payments"'), 'Money hub no longer points at Classic payments');
});

test('owner saves all three follow-ups through real routes, then reopens in a fresh browser', async () => {
  const project = scope.projectId;
  const entry = await browser.get('/ros/service-plans?' + P() + '&job=' + jobId);
  assert.equal(entry.statusCode, 200);
  assert.match(entry.body, /name="csrf-token"/);
  assert.match(entry.body, /data-service-form="change_order"/);
  const actions = [
    ['jobs/' + jobId + '/change-orders', 'change_order', { description: 'Extra edge metal', amount_cents: 4301, request_id: 'de73be70-2ce2-4076-81a3-32ff0e85be59' }],
    ['recurring/plans', 'plan', { customer_id: contactId, title: 'Inspect decking', next_due_date: '2028-02-29', cadence: 'annual', price_cents: 10309 }],
    ['customers/maintenance-reminder', 'reminder', { customer_id: contactId, job_id: jobId, topic: 'Check vent cap', interval_months: 6 }],
  ];
  const ids = {};
  for (const [path, name, data] of actions) {
    const result = await browser.post('/api/ros/v2/' + path, { ...data, project });
    assert.equal(result.statusCode, 200, result.body);
    assert.ok(result.json()[name].id > 0);
    ids[name] = result.json()[name].id;
  }
  const reopened = createBrowser(app, { cookie: browser.cookie() });
  const url = '/ros/service-plans?' + P() + '&job=' + jobId;
  const html = await reopened.get(url);
  assert.equal(html.statusCode, 200);
  for (const term of ['Extra edge metal', 'Inspect decking', 'Check vent cap', '$103.09', '$43.01']) {
    assert.ok(html.body.includes(term), term);
  }
  for (const [path, key] of actions) {
    const list = await reopened.get('/api/ros/v2/' + (key === 'reminder' ? path + 's' : path) + '?' + P());
    assert.equal(list.statusCode, 200, path);
    assert.equal(list.json().items[0].id, ids[key]);
  }
  const due = await reopened.get('/api/ros/v2/recurring/due?' + P() + '&through=2028-02-29');
  assert.equal(due.json().items[0].id, ids.plan);
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [scope.workspaceId, 'Other', 'other-pages.example']);
  const conflict = await browser.post('/api/ros/v2/recurring/plans?project=' + other.insertId, { ...actions[1][2], project });
  assert.equal(conflict.statusCode, 404);
  const missing = await browser.get('/ros/service-plans?project=' + other.insertId + '&job=' + jobId);
  assert.equal(missing.statusCode, 404);
  const cookieOnly = await browser.get('/ros/service-plans?format=json', { cookie: 'rh_project=' + project });
  assert.equal(cookieOnly.json().plans[0].id, ids.plan);
});

test('assigned crew and owner in one project get independent job, photo, price and schedule access', async () => {
  const { workspaceId, projectId } = scope;
  const member = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?, 'member',NOW())",
    [workspaceId, 'crew@ros.example', 'disabled', 'Test Crew']);
  const userId = member.insertId;
  const role = await q('INSERT INTO field_roles (workspace_id,name,permissions) VALUES (?,?,?)',
    [workspaceId, 'ROS assigned crew', JSON.stringify(['jobs.view', 'jobs.assigned_only', 'documents.view', 'time.edit'])]);
  await q('INSERT INTO field_user_roles (workspace_id,user_id,role_id) VALUES (?,?,?)', [workspaceId, userId, role.insertId]);
  const crew = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
  const detailPath = '/ros/jobs/' + jobId + '?' + P();
  assert.equal((await crew.get(detailPath)).statusCode, 404);
  for (const url of ['/ros/jobs', '/ros/schedule', '/ros/capture']) {
    const page = await crew.get(url + '?' + P());
    assert.equal(page.statusCode, 200, url);
    assert.ok(!page.body.includes('Start a Job'), 'read-only crew cannot start jobs');
    assert.doesNotMatch(page.body, /Casey Customer|Roof start|Front elevation/);
  }
  await q('INSERT INTO field_job_assignments (workspace_id,project_id,job_id,user_id) VALUES (?,?,?,?)',
    [workspaceId, projectId, jobId, userId]);
  const [protectedJob, ownerJob] = await Promise.all([crew.get(detailPath), browser.get(detailPath)]);
  assert.equal(protectedJob.statusCode, 200);
  assert.match(protectedJob.body, /Casey Customer/);
  assert.doesNotMatch(protectedJob.body, /\$1,000|\$500|data-ros-note-form|data-ros-star-toggle/);
  assert.match(ownerJob.body, /\$1,000/);
  assert.equal((await crew.get('/ros/money?' + P())).statusCode, 403);
  assert.equal((await crew.post('/api/ros/v2/jobs/' + jobId + '/star', { project: projectId, starred: true })).statusCode, 403);
  assert.equal((await crew.post('/api/ros/v2/recurring/plans', { project: projectId, customer_id: contactId, title: 'Crew visit', next_due_date: '2027-05-11' })).statusCode, 403);
});

test('native jobs connect star and business switching to persisted endpoints', async () => {
  const result = await browser.get('/ros/jobs?' + P());
  assert.match(result.body, /data-ros-star-toggle/);
  assert.doesNotMatch(result.body, /data-ros-star-btn/);
  assert.match(result.body, /action="\/library\/view"/);
  assert.match(result.body, /name="view" value="classic"/);
  assert.match(result.body, /name="project"/);
});

test('service plan customers, unlinked reminders and saves follow job assignments', async () => {
  const { workspaceId, projectId } = scope;
  const member = await q("INSERT INTO users (workspace_id,email,password_hash,name,role,email_verified_at) VALUES (?,?,?,?,'member',NOW())",
    [workspaceId, 'planner@ros.example', 'disabled', 'Assigned planner']);
  const userId = member.insertId;
  const role = await q('INSERT INTO field_roles (workspace_id,name,permissions) VALUES (?,?,?)',
    [workspaceId, 'ROS planner', JSON.stringify(['jobs.view', 'jobs.edit', 'jobs.assigned_only'])]);
  await q('INSERT INTO field_user_roles (workspace_id,user_id,role_id) VALUES (?,?,?)', [workspaceId, userId, role.insertId]);
  const crew = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
  const other = await fieldStore.createJobTx(scope, { customer_name: 'Separate client', address: '46 South St', status: 'Sold' });
  const plan = { project: projectId, customer_id: other.contact_id, title: 'Annual cleanup', next_due_date: '2030-02-01' };
  const reminder = { project: projectId, customer_id: other.contact_id, topic: 'Call in July', interval_months: 6 };
  const create = '/api/ros/v2/recurring/plans';
  const remind = '/api/ros/v2/customers/maintenance-reminder';
  assert.equal((await browser.post(create, plan)).statusCode, 200);
  assert.equal((await browser.post(remind, reminder)).statusCode, 200);
  const list = async () => {
    const r = await crew.get('/ros/service-plans?format=json&' + P());
    assert.equal(r.statusCode, 200);
    return r.json();
  };
  const empty = await list();
  assert.deepEqual(empty.customers, []);
  assert.deepEqual(empty.plans, []);
  assert.deepEqual(empty.reminders, []);
  assert.equal((await crew.post(create, plan)).statusCode, 404);
  assert.equal((await crew.post(remind, reminder)).statusCode, 404);
  await q('INSERT INTO field_job_assignments (workspace_id,project_id,job_id,user_id) VALUES (?,?,?,?)',
    [workspaceId, projectId, other.id, userId]);
  const assigned = await list();
  assert.deepEqual(assigned.customers.map(c => c.name), ['Separate client']);
  assert.deepEqual(assigned.plans.map(p => p.title), [plan.title]);
  assert.deepEqual(assigned.reminders.map(r => r.topic), [reminder.topic]);
  assert.equal((await crew.post(create, { ...plan, customer_id: contactId })).statusCode, 404);
  assert.equal((await crew.post(remind, { ...reminder, topic: 'Second visit' })).statusCode, 200);
  await q('DELETE FROM field_job_assignments WHERE workspace_id=? AND project_id=? AND job_id=? AND user_id=?',
    [workspaceId, projectId, other.id, userId]);
  for (const path of [create, remind + 's', '/api/ros/v2/recurring/due?through=2031-01-01']) {
    const r = await crew.get(path + (path.includes('?') ? '&' : '?') + P());
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json().items, [], path);
  }
});
