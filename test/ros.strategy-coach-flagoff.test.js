import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
// STRATEGY_COACH deliberately unset: the coach route must not exist.
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, browser, project;
before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const user = await createWorkspaceWithOwner({ email: 'coachflagoff@example.org', password: 'test-password-123', workspaceName: 'coachflagoff' });
  await setWorkspaceApps(user.workspaceId, APP_KEYS);
  project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, 'flagoff HQ'])).insertId;
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });

test('(d) flag off: strategy coach route is absent (404)', async () => {
  assert.equal((await browser.get('/ros/grow/strategy-coach?project=' + project)).statusCode, 404);
  assert.equal((await browser.get('/ros/grow/strategy-coach?project=' + project + '&format=json')).statusCode, 404);
});
