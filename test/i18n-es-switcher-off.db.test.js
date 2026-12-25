// I18N_ES off (default env), with a database: no switcher renders in either shell, so a deploy cannot expose a
// half-translated UI — but the preference plumbing stays live: a person can still save a language on the
// Language settings page and it persists on users.language.
process.env.ROS_FULL_SUITE = '1'; // ROS native pages mount under the full-suite flag in the test env
process.env.UI_APP_LIBRARY = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `esoff${seq}@example.com`, password: 'longenough123', workspaceName: `WS esoff ${seq}` });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `esoff${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId), b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}

test('flag off: no language switcher in the Classic shell or the ROS shell', async () => {
  const t = await workspace();
  const classic = await t.b.get(`/crm/contacts?project=${t.projectId}`);
  assert.equal(classic.statusCode, 200, classic.body.slice(0, 200));
  assert.doesNotMatch(classic.body, /lang-switcher/);
  const ros = await t.b.get(`/ros/jobs?project=${t.projectId}`);
  assert.equal(ros.statusCode, 200, ros.body.slice(0, 200));
  assert.doesNotMatch(ros.body, /lang-switcher/);
});

test('flag off: the preference plumbing still persists a saved language', async () => {
  const t = await workspace();
  const r = await t.b.post('/settings/language/me?format=json', { language: 'es' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.equal((await q('SELECT language FROM users WHERE id=?', [t.userId]))[0].language, 'es');
});
