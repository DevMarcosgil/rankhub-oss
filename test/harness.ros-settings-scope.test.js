// ROS settings scope fix: the per-wave harness settings pages (/ros/settings/ai-permissions,
// /ros/settings/sops, /ros/settings/brain) were registered by their plugins but had NO entry in
// src/ros/ros-request-scope.js, and a route with no policy entry is closed (404) by design — so
// the pages were unreachable in ROS while their Classic twins worked. This suite pins the fix:
// explicit allow() entries (GET = field, POST = field + admin, mirroring /ros/settings/api-mcp
// and /ros/settings/harness) make the pages reachable for the owner, the plugins' own owner
// preHandler stays the second gate, non-admin POSTs are refused, and a route with no policy
// entry still 404s.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_ros_scope
// (repo AGENTS.md rule 12: one file, own database).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-ros-scope';
const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app, owner, member, projectId;
const cookieFor = (uid, wid) => 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

const PAGES = [
  { path: '/ros/settings/ai-permissions', marker: /AI permissions/, classic: '/harness/ai-permissions', post: { action: 'save_policy', sends: 'confirm', approve_above_usd: '', daily_send_cap: '' } },
  { path: '/ros/settings/sops', marker: /SOP binder/, classic: '/harness/sops', post: { action: 'save_settings', stale_days: '30', archive_days: '90' } },
  { path: '/ros/settings/brain', marker: /The Brain/, classic: '/harness/brain', post: { action: 'connect', type: 'upload', name: 'Scope probe', mode: 'snapshot', on_revoke: 'retain', scope_json: '{}' } },
];

before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  owner = await createWorkspaceWithOwner({ email: 'scope-owner@example.com', password: 'owner-secret-123', workspaceName: 'Scope Co', plan: 'agency' });
  await setWorkspaceApps(owner.workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Scope Project', 'scope.example.com']);
  projectId = Number(p.insertId);
  const m = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [owner.workspaceId, 'scope-member@example.com', hashPassword('longenough123'), 'Scope Member', 'member']);
  member = { userId: Number(m.insertId), workspaceId: owner.workspaceId };
});

const ownerBrowser = () => createBrowser(app, { cookie: cookieFor(owner.userId, owner.workspaceId) });
const memberBrowser = () => createBrowser(app, { cookie: cookieFor(member.userId, member.workspaceId) });

for (const page of PAGES) {
  test(`owner GET ${page.path} renders in ROS (was 404 before the scope entries)`, skip, async () => {
    const res = await ownerBrowser().get(`${page.path}?project=${projectId}`);
    assert.equal(res.statusCode, 200, res.body.slice(0, 400));
    assert.match(res.body, page.marker);
  });

  test(`member GET ${page.path} is refused by the plugin owner gate (403), not the scope gate (404)`, skip, async () => {
    const res = await memberBrowser().get(`${page.path}?project=${projectId}`);
    assert.equal(res.statusCode, 403, res.body.slice(0, 200));
  });

  test(`owner POST ${page.path} reaches the handler (303 redirect), member POST is refused (403)`, skip, async () => {
    const asOwner = await ownerBrowser().post(`${page.path}?project=${projectId}`, page.post);
    assert.equal(asOwner.statusCode, 303, asOwner.body.slice(0, 200));
    const asMember = await memberBrowser().post(`${page.path}?project=${projectId}`, page.post);
    assert.equal(asMember.statusCode, 403, asMember.body.slice(0, 200));
  });

  test(`Classic twin ${page.classic} still serves the owner`, skip, async () => {
    const res = await ownerBrowser().get(`${page.classic}?project=${projectId}`);
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  });
}

test('a registered ROS route with no policy entry still 404s (closed by design intact)', skip, async () => {
  const res = await ownerBrowser().get(`/ros/work-log/ai-activity?project=${projectId}`);
  assert.equal(res.statusCode, 404, res.body.slice(0, 200));
});
