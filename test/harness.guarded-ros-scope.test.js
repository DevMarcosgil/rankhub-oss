// Deep Finish Phase 2 — Guarded ROS request-scope completeness & Classic <-> ROS custody parity.
// Verifies:
//   1. Every /ros/... route registered across all Harness & Agent ROS plugins has an explicit
//      policy in src/ros/ros-request-scope.js (preventing silent 404s when ROS_GUARDED_SHELL=1).
//   2. Under live ROS_GUARDED_SHELL=1 + ROS_FULL_SUITE=1, an owner session reaches:
//      - GET /ros/work-log/ai-activity?project=<pid>
//      - GET /ros/settings/harness/custody?project=<pid>
//      - GET /ros/settings/harness/custody-export?project=<pid>
//      - POST /ros/harness/chat?project=<pid> (404 when HARNESS_RUNTIME=0, 200 HTML when HARNESS_RUNTIME=1)
//   3. Classic <-> ROS parity for Stage 9 Custody Export:
//      - Classic GET /harness/custody?project=<pid> renders the custody landing card (404 when flag off)
//      - Both /harness and /ros/harness include the Custody export link in More AI settings when enabled.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ENV_ON = [
  'ROS_GUARDED_SHELL', 'ROS_FULL_SUITE', 'AGENT_LIBRARY', 'FLOWS_ROUTINES',
  'HARNESS_TAB', 'HARNESS_BRIEF', 'HARNESS_WORKLOG', 'HARNESS_POLICY',
  'HARNESS_KEYS', 'HARNESS_SOPS', 'HARNESS_DELEGATE', 'HARNESS_BRAIN',
  'HARNESS_ORG', 'HARNESS_CUSTOM_TOOLS', 'HARNESS_SEATS', 'HARNESS_CUSTODY_EXPORT',
];
for (const k of ENV_ON) process.env[k] = '1';
process.env.HARNESS_SIGNING_KEY = 'deep-guarded-ros-signing-key';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const ok = await dbAvailable();
let app;
before(async () => {
  assert.ok(ok, 'MariaDB test database must be available');
  app = await buildApp({ logger: false });
});
beforeEach(async () => {
  await resetTables();
  config.harness.custodyExport = true;
  config.harness.worklog = true;
  config.harness.runtime = false;
});
after(async () => {
  await app?.close();
  await closePool();
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

test('every /ros/... route across Harness and Agent ROS plugins has a policy in ros-request-scope.js', () => {
  const scopeSrc = fs.readFileSync(path.join(repoRoot, 'src/ros/ros-request-scope.js'), 'utf8');
  const allowed = new Set();
  const allowRx = /allow\(\s*'([A-Z]+)'\s*,\s*'([^']+)'/g;
  for (const m of scopeSrc.matchAll(allowRx)) {
    const method = m[1];
    for (const p of m[2].trim().split(/\s+/)) allowed.add(`${method} ${p}`);
  }

  const rosDir = path.join(repoRoot, 'src/ros');
  const pluginFiles = fs.readdirSync(rosDir).filter((f) => /^(harness-|agent-).*\.js$/.test(f));
  assert.ok(pluginFiles.length >= 10, `expected Harness/Agent ROS plugins, found ${pluginFiles.length}`);

  const missing = [];
  const routeRx = /\bapp\.(get|post)\(\s*'(\/ros\/[^']+)'/g;
  for (const file of pluginFiles) {
    const src = fs.readFileSync(path.join(rosDir, file), 'utf8');
    for (const m of src.matchAll(routeRx)) {
      const key = `${m[1].toUpperCase()} ${m[2]}`;
      if (!allowed.has(key)) missing.push(`${key} (${file})`);
    }
  }
  assert.deepEqual(missing, [], `Guarded ROS routes missing from ros-request-scope.js: ${missing.join(', ')}`);
});

test('Guarded ROS allows owner access to worklog AI activity, custody landing & bundle, Classic custody twin, and chat policy', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'guarded-ros-owner@example.com',
    password: 'longenoughpassword123',
    workspaceName: 'Guarded ROS Roofing',
    plan: 'agency',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS, { source: 'owner' });
  const pid = Number((await q(
    "INSERT INTO projects (workspace_id, name, domain) VALUES (?, 'Lexington Exteriors', 'lexext.example')",
    [workspaceId],
  )).insertId);

  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });

  // 1. GET /ros/work-log/ai-activity under ROS_GUARDED_SHELL=1
  const aiAct = await b.get(`/ros/work-log/ai-activity?project=${pid}`);
  assert.equal(aiAct.statusCode, 200, `expected 200 from /ros/work-log/ai-activity, got ${aiAct.statusCode}: ${aiAct.body}`);
  assert.match(aiAct.body, /AI activity/);

  // 2. GET /ros/settings/harness/custody & /ros/settings/harness/custody-export under ROS_GUARDED_SHELL=1
  const rosCustody = await b.get(`/ros/settings/harness/custody?project=${pid}`);
  assert.equal(rosCustody.statusCode, 200, `expected 200 from /ros/settings/harness/custody, got ${rosCustody.statusCode}`);
  assert.match(rosCustody.body, /Workspace custody export/);
  assert.ok(rosCustody.body.includes(`/ros/settings/harness/custody-export?project=${pid}`));

  const rosBundle = await b.get(`/ros/settings/harness/custody-export?project=${pid}`);
  assert.equal(rosBundle.statusCode, 200, `expected 200 from /ros/settings/harness/custody-export, got ${rosBundle.statusCode}`);
  const parsed = JSON.parse(rosBundle.body);
  assert.equal(parsed.format, 'rankhub-custody-export');
  assert.equal(Number(parsed.manifest?.workspace_id), workspaceId);

  // 3. Classic GET /harness/custody parity + More AI settings nav links in both shells
  const classicCustody = await b.get(`/harness/custody?project=${pid}`);
  assert.equal(classicCustody.statusCode, 200, `expected 200 from Classic /harness/custody, got ${classicCustody.statusCode}`);
  assert.match(classicCustody.body, /Workspace custody export/);
  assert.ok(classicCustody.body.includes(`/harness/custody-export?project=${pid}`));

  const classicTab = await b.get(`/harness?project=${pid}`);
  assert.equal(classicTab.statusCode, 200);
  assert.ok(classicTab.body.includes(`/harness/custody?project=${pid}`), 'Classic /harness must link to /harness/custody');

  const rosTab = await b.get(`/ros/harness?project=${pid}`);
  assert.equal(rosTab.statusCode, 200);
  assert.ok(rosTab.body.includes(`/ros/settings/harness/custody?project=${pid}`), 'ROS /ros/harness must link to /ros/settings/harness/custody');

  // Flag-off check on Classic /harness/custody
  config.harness.custodyExport = false;
  const classicCustodyOff = await b.get(`/harness/custody?project=${pid}`);
  assert.equal(classicCustodyOff.statusCode, 404, 'Classic /harness/custody must 404 when HARNESS_CUSTODY_EXPORT is off');
  config.harness.custodyExport = true;

  // 4. POST /ros/harness/chat under ROS_GUARDED_SHELL=1:
  //    - HARNESS_RUNTIME=0 -> 404 from chatEnabled()
  //    - HARNESS_RUNTIME=1 -> reaches handleChatTurn and renders 200 HTML (no ros-request-scope 404!)
  const chatOff = await b.post(`/ros/harness/chat?project=${pid}`, { message: 'Status check' });
  assert.equal(chatOff.statusCode, 404);

  config.harness.runtime = true;
  try {
    const chatOn = await b.post(`/ros/harness/chat?project=${pid}`, { message: 'Status check' });
    assert.equal(chatOn.statusCode, 200, `expected 200 HTML when HARNESS_RUNTIME=1 under Guarded ROS, got ${chatOn.statusCode}: ${chatOn.body.slice(0, 200)}`);
    assert.match(chatOn.body, /Chat with your AI/);
  } finally {
    config.harness.runtime = false;
  }
});
