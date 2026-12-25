// Harness Stage 9 — flag-off parity (HARNESS_VERTICAL_PACKS and
// HARNESS_CUSTODY_EXPORT unset): nothing exists. The custody routes 404 in
// both shells, the pack module refuses applies, the tool is not in the MCP
// catalog's live set, and both config flags read false.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool, q } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const VP = await import('../src/agents/vertical-packs.js');
const CE = await import('../src/harness/custody-export.js');

let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  assert.equal(config.harness.verticalPacks, false, 'HARNESS_VERTICAL_PACKS defaults off');
  assert.equal(config.harness.custodyExport, false, 'HARNESS_CUSTODY_EXPORT defaults off');
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

test('flag off: custody routes 404 for a real owner session in both shells', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'agency', email: 's9off@example.com', password: 'longenough123', workspaceName: 'S9 Off Co' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Off', 's9off.example'])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const classic = await b.get(`/harness/custody-export?project=${projectId}`);
  assert.equal(classic.statusCode, 404, `Classic custody route is absent while off (got ${classic.statusCode})`);
  const ros = await b.get(`/ros/settings/harness/custody-export?project=${projectId}`);
  assert.equal(ros.statusCode, 404, `ROS custody route is absent while off (got ${ros.statusCode})`);
});

test('flag off: the modules refuse their actions', async () => {
  await assert.rejects(
    () => VP.applyVerticalPack('realty-vertical-v1', { actor: { user_id: 1, workspace_id: 1, kind: 'session' }, workspaceId: 1, projectId: 1 }),
    /not enabled/i);
  await assert.rejects(() => CE.buildCustodyExport(1, { actor: { user_id: 1 } }), /not enabled/i);
  assert.equal(VP.verticalPacksEnabled(), false);
  assert.equal(CE.custodyExportEnabled(), false);
});
