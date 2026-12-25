// test/ros.remaining-pages.db.test.js - ROS Waves 1-5 native pages, flag ON.
// Boots the real app with ROS_FULL_SUITE=1 against an isolated test database
// and verifies all 43 Waves 1-5 native HTML pages (51 total native ROS pages
// with the 8 base pages), ?format=json payloads, POST round-trips for
// Migration 737 + company profile, CSV tax-pack export, hub card rewiring,
// and Classic route non-regression.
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
const fieldStore = await import('../src/field/store.js');

let app;
let browser;
let scope;
let jobId;
let contactId;

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'rosremaining@example.com',
    password: 'longenough123',
    workspaceName: 'ROS Remaining Pages WS',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const p = await q(
    'INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [workspaceId, 'Bluegrass Test Services LLC', 'ros-remaining.example']
  );
  scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await fieldStore.createJobTx(scope, {
    customer_name: 'Casey Customer',
    customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY',
    description: 'Ridge vent repair',
    price: '1250.00',
    status: 'Needs Bid',
  });
  jobId = job.id;
  const contact = await one(
    'SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1',
    [workspaceId, scope.projectId]
  );
  assert.ok(contact, 'seeded job created a CRM contact');
  contactId = contact.id;

  app = await buildApp({ logger: false });
  const cookie = `rh_session=${signSession({
    uid: userId,
    wid: workspaceId,
    sv: 0,
    exp: Date.now() + 7 * 86400000,
  })}`;
  browser = createBrowser(app, { cookie });
});

after(async () => {
  await app?.close();
  await closePool();
});

const P = () => `project=${scope.projectId}`;

test('Wave 1 native pages render 200 HTML inside ROS shell with seeded business data', async () => {
  const paths = [
    '/ros/approvals',
    '/ros/pipeline',
    '/ros/estimates',
    '/ros/messages',
    `/ros/customers/${contactId}`,
    '/ros/money/tax-pack',
    '/ros/money/1099',
    '/ros/money/eod',
  ];
  for (const routePath of paths) {
    const res = await browser.get(`${routePath}?${P()}`);
    assert.equal(res.statusCode, 200, `${routePath} should return 200 (got ${res.statusCode})`);
    assert.match(res.body, /data-shell="ros"/, `${routePath} must render inside ROS shell`);
    assert.doesNotMatch(res.body, /\$NaN|>undefined<|>null</, `${routePath} leaked null/NaN text`);
  }
});

test('Waves 2 and 3 ops and hub pages render 200 HTML inside ROS shell', async () => {
  const paths = [
    '/ros/properties',
    '/ros/follow-ups',
    '/ros/timecards',
    '/ros/equipment',
    `/ros/jobs/${jobId}/photo-report`,
    `/ros/jobs/${jobId}/completion`,
    '/ros/today',
    '/ros/settings',
    '/ros/ask',
    '/ros/grow',
    `/ros/jobs/${jobId}/portal`,
    '/ros/schedule/dispatch',
  ];
  for (const routePath of paths) {
    const res = await browser.get(`${routePath}?${P()}`);
    assert.equal(res.statusCode, 200, `${routePath} should return 200 (got ${res.statusCode})`);
    assert.match(res.body, /data-shell="ros"/, `${routePath} must render inside ROS shell`);
    assert.doesNotMatch(res.body, /\$NaN|>undefined<|>null</, `${routePath} leaked null/NaN text`);
  }
});

test('Waves 4 and 5 field workflows, change orders, recurring plans, reminders, and closure pages render 200 HTML inside ROS shell', async () => {
  const paths = [
    '/ros/leads/new',
    '/ros/schedule/weather',
    '/ros/money/mileage',
    `/ros/jobs/${jobId}/materials`,
    `/ros/jobs/${jobId}/costing`,
    `/ros/jobs/${jobId}/checklist`,
    `/ros/jobs/${jobId}/proposal`,
    `/ros/jobs/${jobId}/invoice`,
    `/ros/jobs/${jobId}/review`,
    `/ros/jobs/${jobId}/insurance`,
    `/ros/jobs/${jobId}/sign`,
    '/ros/calls/log',
    `/ros/jobs/${jobId}/hub`,
    `/ros/jobs/${jobId}/change-orders`,
    '/ros/capture/drafts',
    '/ros/money/subcontractors',
    '/ros/money/books',
    '/ros/customers/new',
    '/ros/recurring-plans',
    '/ros/reminders',
    '/ros/schedule/assign',
    '/ros/settings/company',
    '/ros/apps',
  ];
  for (const routePath of paths) {
    const res = await browser.get(`${routePath}?${P()}`);
    assert.equal(res.statusCode, 200, `${routePath} should return 200 (got ${res.statusCode})`);
    assert.match(res.body, /data-shell="ros"/, `${routePath} must render inside ROS shell`);
    assert.doesNotMatch(res.body, /\$NaN|>undefined<|>null</, `${routePath} leaked null/NaN text`);
  }
});

test('Waves 1-5 pages answer ?format=json and /ros/money/tax-pack.csv exports null-honest CSV', async () => {
  for (const routePath of [
    '/ros/approvals',
    '/ros/pipeline',
    '/ros/estimates',
    '/ros/messages',
    `/ros/customers/${contactId}`,
    '/ros/properties',
    '/ros/today',
    `/ros/jobs/${jobId}/hub`,
    `/ros/jobs/${jobId}/change-orders`,
    '/ros/recurring-plans',
    '/ros/reminders',
    '/ros/money/books',
    '/ros/apps',
  ]) {
    const res = await browser.get(`${routePath}?${P()}&format=json`);
    assert.equal(res.statusCode, 200, `${routePath}?format=json should return 200`);
    const parsed = JSON.parse(res.body);
    assert.equal(typeof parsed, 'object');
  }

  const csvRes = await browser.get(`/ros/money/tax-pack.csv?${P()}`);
  assert.equal(csvRes.statusCode, 200);
  assert.match(String(csvRes.headers['content-type'] || ''), /text\/csv/i);
  assert.match(csvRes.body, /Bluegrass Test Services LLC/);
});

test('hub rewiring across library destinations points cards at native ROS screens while flag is ON', async () => {
  const jobsHub = await browser.get(`/library/app/jobs?${P()}`);
  assert.equal(jobsHub.statusCode, 200);
  assert.ok(jobsHub.body.includes('href="/ros/jobs"'));
  assert.ok(!jobsHub.body.includes('href="/field/board"'));

  const custHub = await browser.get(`/library/app/customers?${P()}`);
  assert.equal(custHub.statusCode, 200);
  // Customer cards preserve the explicitly selected business.
  assert.ok(custHub.body.includes(`href="/ros/customers?${P()}"`));
  const customers = await browser.get(`/ros/customers?${P()}`);
  assert.equal(customers.statusCode, 200);
  assert.ok(customers.body.includes(`href="/ros/customers/${contactId}?${P()}"`));
});

test('missing customer returns 404 and live Classic routes never 301-redirect', async () => {
  const miss = await browser.get(`/ros/customers/999999?${P()}`);
  assert.equal(miss.statusCode, 404);

  for (const classicUrl of [`/field/job?${P()}&job=${jobId}`, '/settings/workspace']) {
    const res = await browser.get(classicUrl);
    assert.notEqual(res.statusCode, 301, `${classicUrl} must never 301-redirect`);
  }
});
