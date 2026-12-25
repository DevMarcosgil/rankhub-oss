// Connect Email wizard with EMAIL_WIZARD unset: every wizard surface answers 404, including the OAuth callback.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
delete process.env.EMAIL_WIZARD;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, browser, projectId;
before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  app = await buildApp({ logger: false });
  const owner = await createWorkspaceWithOwner({ name: 'Off', email: 'off@example.com', password: 'owner-secret-123', workspaceName: 'Off WS' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Off Project', 'off.example.com']);
  projectId = Number(p.insertId);
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });

test('flag off: the wizard page, connect start, posts and the OAuth callback are all 404', async () => {
  const base = `/ros/settings/email-wizard?project=${projectId}`;
  assert.equal((await browser.get(base)).statusCode, 404);
  assert.equal((await browser.get(`/ros/settings/email-wizard/connect/google?project=${projectId}`)).statusCode, 404);
  assert.equal((await browser.post(base, { action: 'arm', confirm: '1' })).statusCode, 404);
  assert.equal((await browser.get('/email-wizard/callback/google?code=x&state=y')).statusCode, 404);
});
