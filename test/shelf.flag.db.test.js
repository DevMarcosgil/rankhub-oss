// Shelf v1 ships dark with the MERCH flag: with MERCH unset, the /ros/shelf routes do
// not exist (404) and the Classic field/shelf tool is not registered. Own DB per run.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
delete process.env.MERCH;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');

let app, browser, owner;
before(async () => {
  assert.ok(ok);
  assert.equal(config.merchEnabled, false);
  await resetTables();
  app = await buildApp({ logger: false });
  owner = await createWorkspaceWithOwner({ name: 'Ana', email: 'shelfflag@example.com', password: 'owner-secret-123', workspaceName: 'Dark Shelf' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });

test('MERCH off: shelf routes 404 and the Classic tool is unregistered', async () => {
  const row = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [owner.workspaceId, 'Dark Project', 'darkshelf.example.com']);
  const projectId = row.insertId;
  for (const path of ['/ros/shelf', '/ros/shelf/scan', '/ros/shelf/orders', '/ros/shelf/checkout', '/ros/shelf/reports', '/ros/shelf/labels', '/ros/shelf/counts']) {
    const res = await browser.get(path + '?project=' + projectId);
    assert.equal(res.statusCode, 404, `${path} should 404 while MERCH is off, got ${res.statusCode}`);
  }
  const { getTool } = await import('../src/tools/registry.js');
  assert.equal(getTool('field/shelf'), null);
});
