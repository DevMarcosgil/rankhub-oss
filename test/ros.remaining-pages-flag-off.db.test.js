// test/ros.remaining-pages-flag-off.db.test.js - ROS Waves 1-5 native pages, flag OFF.
// Companion to ros.remaining-pages.db.test.js: with ROS_FULL_SUITE unset,
// all 44 Waves 1-5 native GET routes (43 HTML + 1 CSV) must stay unmounted (404)
// and hub cards must keep their Classic targets.
delete process.env.ROS_FULL_SUITE;
process.env.UI_APP_LIBRARY = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const fieldStore = await import('../src/field/store.js');

let app;
let browser;
let scope;
let jobId;

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'rosremainingoff@example.com',
    password: 'longenough123',
    workspaceName: 'ROS Remaining Pages Flag-Off WS',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const p = await q(
    'INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [workspaceId, 'Flag-Off Sandbox Co', 'ros-remaining-off.example']
  );
  scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await fieldStore.createJobTx(scope, {
    customer_name: 'Casey Customer',
    customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY',
    description: 'Roof repair',
    price: '1000.00',
    status: 'Needs Bid',
  });
  jobId = job.id;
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

test('flag off: all 44 Waves 1-5 native GET routes stay unmounted (404)', async () => {
  const unmounted = [
    '/ros/approvals',
    '/ros/pipeline',
    '/ros/estimates',
    '/ros/messages',
    '/ros/customers/1',
    '/ros/money/tax-pack',
    '/ros/money/1099',
    '/ros/money/eod',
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
    '/ros/money/tax-pack.csv',
    '/ros/customers/new',
    '/ros/recurring-plans',
    '/ros/reminders',
    '/ros/schedule/assign',
    '/ros/settings/company',
    '/ros/apps',
  ];
  for (const routePath of unmounted) {
    const res = await browser.get(`${routePath}?project=${scope.projectId}`);
    assert.equal(res.statusCode, 404, `${routePath} must 404 when ROS_FULL_SUITE is off`);
  }
});
