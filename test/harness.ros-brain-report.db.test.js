// Starter Brain Report — ROS route regression (Dec 22, 2026).
// The Classic download worked on launch day while the ROS twin 404'd with
// {"error":"not_found"}: GET /ros/settings/brain/starter-report.pdf was
// registered by harness-brain-plugin.js but had NO entry in the ROS scope
// policy table (src/ros/ros-request-scope.js), and a ROS route with no
// policy entry is closed (404) by design — the same defect class as the
// settings pages in harness.ros-settings-scope.test.js, one route deeper.
// This suite pins BOTH shells' scoped PDF routes through the real app:
// 200 + application/pdf for the owner with a non-empty brain.
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_ros_brain_report
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_BRAIN = '1';
process.env.STARTER_BRAIN_REPORT = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-ros-brain-report';
const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app, owner, projectId;
const cookieFor = (uid, wid) => 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  owner = await createWorkspaceWithOwner({ email: 'brain-report@example.com', password: 'owner-secret-123', workspaceName: 'Brain Report Co', plan: 'agency' });
  await setWorkspaceApps(owner.workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Brain Report Project', 'brain-report.example.com']);
  projectId = Number(p.insertId);
  // One current brain document in this project: the brain is non-empty, so
  // the report renders instead of refusing with brain_empty.
  await q("INSERT INTO brain_documents (workspace_id, project_id, collection, title, body_md, status) VALUES (?,?, 'knowledge', 'Membrane guide', 'Use the specified membrane system.', 'current')",
    [owner.workspaceId, projectId]);
});

const ownerBrowser = () => createBrowser(app, { cookie: cookieFor(owner.userId, owner.workspaceId) });

test('ROS scoped starter-report route serves the PDF (was 404 not_found)', skip, async () => {
  const res = await ownerBrowser().get(`/ros/settings/brain/starter-report.pdf?project=${projectId}`);
  assert.equal(res.statusCode, 200, String(res.body).slice(0, 200));
  assert.match(String(res.headers['content-type']), /application\/pdf/);
  const raw = Buffer.isBuffer(res.rawPayload) ? res.rawPayload : Buffer.from(String(res.body));
  assert.equal(raw.subarray(0, 4).toString('latin1'), '%PDF', 'the payload is a real PDF');
});

test('Classic scoped starter-report route serves the same PDF (parity)', skip, async () => {
  const res = await ownerBrowser().get(`/harness/brain/starter-report.pdf?project=${projectId}`);
  assert.equal(res.statusCode, 200, String(res.body).slice(0, 200));
  assert.match(String(res.headers['content-type']), /application\/pdf/);
});
