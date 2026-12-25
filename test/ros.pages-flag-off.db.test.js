// test/ros.pages-flag-off.db.test.js - ROS native pages, flag OFF (Claude, 2026-12-11).
// Companion to ros.pages.db.test.js: with ROS_FULL_SUITE unset the native
// page routes must not exist (404) and the ROS hub cards must keep their
// Classic targets — behavior exactly as before the native pages were built.
// Run alone with its own database:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_rospagesoff
//     node scripts/quiet.mjs -- node --test test/ros.pages-flag-off.db.test.js
process.env.UI_APP_LIBRARY = '1'; // hubs exist in library mode (as in production); ROS_FULL_SUITE stays unset
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const fieldStore = await import('../src/field/store.js');

let app; let browser; let scope;

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'rospagesoff@example.com', password: 'longenough123', workspaceName: 'ROS Pages Flag-Off WS' });
  await setWorkspaceApps(workspaceId, APP_KEYS); // a provisioned workspace, like production: the hubs only offer entitled apps
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Flag-Off Sandbox Co', 'ros-pages-off.example']);
  scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  await fieldStore.createJobTx(scope, {
    customer_name: 'Casey Customer', customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY', description: 'Roof repair',
    price: '1000.00', status: 'Needs Bid',
  });
  app = await buildApp({ logger: false });
  const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 })}`;
  browser = createBrowser(app, { cookie });
});
after(async () => { await app?.close(); await closePool(); });

test('flag off: native page routes are not mounted', async () => {
  for (const path of ['/ros/capture/gallery', '/ros/grow/resources', '/ros/grow/hiring', '/ros/grow/market', '/ros/grow/board', '/ros/grow/board/calendar.ics', '/ros/customers/1', '/ros/pipeline', '/ros/estimates', '/ros/messages', '/ros/approvals',
    '/ros/money/eod', '/ros/money/tax-pack', '/ros/money/1099', '/ros/service-plans', '/api/ros/v2/recurring/plans', '/api/ros/v2/customers/maintenance-reminders', '/ros/jobs', '/ros/money', '/ros/money/invoices', '/ros/schedule', '/ros/customers', '/ros/calls', '/ros/capture']) {
    const res = await browser.get(`${path}?project=${scope.projectId}`);
    assert.equal(res.statusCode, 404, `${path} must 404 with ROS_FULL_SUITE off`);
  }
});

test('flag off: the Jobs hub card keeps its Classic board target', async () => {
  const res = await browser.get('/library/app/jobs');
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes('href="/field/board"'), 'Jobs hub still points at /field/board');
  assert.ok(!res.body.includes('href="/ros/jobs"'), 'no native rewiring with the flag off');
});

test('flag off: the Money hub card keeps its Classic payments target', async () => {
  const res = await browser.get('/library/app/money');
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes('href="/crm/payments"'), 'Money hub still points at /crm/payments');
  assert.ok(!res.body.includes('href="/ros/money/invoices"'), 'no native rewiring with the flag off');
});
