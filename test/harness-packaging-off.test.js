// Harness packaging with HARNESS_PACKAGING unset (the default): zero change. Base plan labels stand, the
// brain plan row stays off the classic plan table, the meter API and the ROS plan page 404, and the MCP
// harness_activity tool is not listed. Needs MariaDB on its own database.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
delete process.env.HARNESS_PACKAGING;
const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { PLANS } = await import('../src/plans.js');
const ent = await import('../src/harness/entitlements.js');
const { config } = await import('../src/config.js');
const { toolVisible } = await import('../src/api/mcp-tools.js');
const { httpFlagOn } = await import('../src/api/mcp-catalog.js');

let app, owner, projectId;

before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
// resetTables wipes the fixtures too, so the owner/workspace/project are rebuilt after every reset.
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  owner = await createWorkspaceWithOwner({ name: 'Off', email: 'pack-off@example.com', password: 'owner-secret-123', workspaceName: 'Pack Off', plan: 'pro' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Off Project', 'pack-off.example.com']);
  projectId = Number(p.insertId);
});

test('flag is off by default', () => {
  assert.equal(config.harnessPackagingEnabled, false);
  assert.equal(ent.packagingEnabled(), false);
});

test('base labels stand with the flag off', () => {
  assert.equal(PLANS.pro.label, 'Pro');
  assert.equal(PLANS.agency.label, 'Agency');
  assert.equal(ent.displayLabel('pro'), 'Pro');
  assert.equal(ent.displayLabel('agency'), 'Agency');
});

test('the MCP harness_activity tool is hidden with the flag off', () => {
  assert.equal(toolVisible('harness_activity', httpFlagOn), false);
});

test('meter API 404s with the flag off', skip, async () => {
  const key = await createKey({ workspaceId: owner.workspaceId, userId: owner.userId, name: 'off-key', scopes: ['read'] });
  const res = await app.inject({ method: 'GET', url: '/api/v1/harness/activity', headers: { authorization: `Bearer ${key.raw}` } });
  assert.equal(res.statusCode, 404, res.body);
});

test('ROS plan page 404s with the flag off', skip, async () => {
  const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
  const res = await browser.get(`/ros/settings/plan?project=${projectId}`);
  assert.equal(res.statusCode, 404);
});

test('classic plan page is unchanged: Pro label, no brain row', skip, async () => {
  const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
  const res = await browser.get('/settings/plan');
  assert.equal(res.statusCode, 200, res.body.slice(0, 400));
  assert.match(res.body, /<td>Pro<\/td>/);
  assert.doesNotMatch(res.body, /Harness \+ Brain/);
  assert.doesNotMatch(res.body, /<td>Tools<\/td>/);
});
