// ROS settings scope fix, flag-off half: with HARNESS_POLICY / HARNESS_SOPS / HARNESS_BRAIN off
// (the defaults), the three ROS settings pages must keep their exact pre-fix observable
// behavior — 404 for the owner — now served by the plugins' own flag check instead of the
// scope gate's missing-entry rejection. The new allow() entries must not resurrect a page
// whose wave flag is off.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_ros_scope_off
// (repo AGENTS.md rule 12: one file, own database).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
// HARNESS_POLICY, HARNESS_SOPS, HARNESS_BRAIN deliberately unset.
const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');

let app, owner, projectId;
const cookieFor = (u) => 'rh_session=' + signSession({ uid: u.userId, wid: u.workspaceId, sv: 0, exp: Date.now() + 3600000 });

before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  owner = await createWorkspaceWithOwner({ email: 'scope-off@example.com', password: 'owner-secret-123', workspaceName: 'Scope Off Co', plan: 'agency' });
  await setWorkspaceApps(owner.workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Scope Project', 'scope-off.example.com']);
  projectId = Number(p.insertId);
});

test('the three wave flags are off in this process', () => {
  assert.equal(config.harness?.policy, false);
  assert.equal(config.harness?.sops, false);
  assert.equal(config.harness?.brain, false);
});

for (const path of ['/ros/settings/ai-permissions', '/ros/settings/sops', '/ros/settings/brain']) {
  test(`owner GET ${path} is 404 while its wave flag is off (unchanged behavior)`, skip, async () => {
    const browser = createBrowser(app, { cookie: cookieFor(owner) });
    const res = await browser.get(`${path}?project=${projectId}`);
    assert.equal(res.statusCode, 404, res.body.slice(0, 200));
  });
}
