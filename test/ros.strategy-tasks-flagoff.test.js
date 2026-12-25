import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
// STRATEGY_TASKS deliberately unset: the bridge routes must not exist, like sibling dark flags.
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, browser, project;
before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const user = await createWorkspaceWithOwner({ email: 'flagoff@example.org', password: 'test-password-123', workspaceName: 'flagoff' });
  await setWorkspaceApps(user.workspaceId, APP_KEYS);
  project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, 'flagoff HQ'])).insertId;
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });

test('(e) flag off: bridge routes are absent (404) like sibling Grow tools', async () => {
  const url = '/ros/grow/strategy-tasks?project=' + project;
  assert.equal((await browser.get(url)).statusCode, 404);
  assert.equal((await browser.post(url + '&format=json', { action: 'spawn', move_id: 1 })).statusCode, 404);
});
