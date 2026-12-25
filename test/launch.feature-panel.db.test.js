import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
process.env.UI_APP_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';
process.env.CRM_WORKFLOW_SWITCHER = '1';
process.env.CRM_WORKFLOW_PANEL_RESIZE = '1';
process.env.FEATURE_TOGGLE_PANEL = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

const path = '/settings/feature-switches';
const key = 'ros_guarded_shell';
let app, a, b, second;
async function project(t, name) {
  return (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [t.workspaceId, name, name + '.example'])).insertId;
}
async function tenant(name) {
  const t = await createWorkspaceWithOwner({ email: name + '@example.com', password: 'longenough123', workspaceName: name });
  await setWorkspaceApps(t.workspaceId, APP_KEYS);
  const session = signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const cookie = 'rh_session=' + session;
  return { ...t, projectId: await project(t, name), browser: createBrowser(app, { cookie }), cookie };
}
const visit = (t, id = t.projectId) => t.browser.get(path + '?project=' + id);
const toggle = (t, payload) => t.browser.post(path, { project: t.projectId, key, expected: '0', enabled: '1', ...payload });
const events = () => q("SELECT * FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='launch.flag.changed' ORDER BY id", [a.workspaceId, a.projectId]);
const flag = () => one('SELECT * FROM launch_dark_flags WHERE workspace_id=? AND project_id=? AND flag_key=?', [a.workspaceId, a.projectId, key]);
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({ logger: false });
  a = await tenant('local-business');
  b = await tenant('other-business');
  second = await project(a, 'neighbor');
  await q('INSERT INTO launch_dark_flags (workspace_id,project_id,flag_key,is_enabled,staging_verified) VALUES (?,?,?,?,?)',
    [a.workspaceId, a.projectId, key, 0, 0]);
});
after(async () => { await app?.close(); await closePool(); });

test('direct owner sees the project, real switches, release locks and CSRF-protected forms', async () => {
  const res = await visit(a);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Feature switches/);
  assert.match(res.body, /name="_csrf"/);
  assert.match(res.body, /local-business/);
  assert.doesNotMatch(res.body, /other-business/);
  assert.match(res.body, /Waiting for staging/);
  assert.match(res.body, /Workflow switcher/);
  assert.match(res.body, /IndexNow/);
  assert.match((await a.browser.get('/settings/apps?project=' + a.projectId)).body, /\/settings\/feature-switches\?project=/);
  const csrf = await app.inject({ method: 'POST', url: path, headers: { cookie: a.cookie }, payload: { key, project: a.projectId, enabled: '1', expected: '0' } });
  assert.equal(csrf.statusCode, 403);
});

test('cross-tenant, missing, malformed, unverified and externally effective changes fail closed', async () => {
  assert.equal((await visit(b, a.projectId)).statusCode, 404);
  assert.equal((await toggle(b, { project: a.projectId })).statusCode, 404);
  for (const project of [0, null, '', '1.0', [a.projectId]]) {
    const r = await toggle(a, { project });
    assert.equal(r.statusCode, 400, JSON.stringify(project));
  }
  for (const bad of [{ key: 'unknown' }, { key: 'indexnow_push' }, { key: 'seo_fix_engine_live' }, { key: 'feature_toggle_panel' },
    { key: 'firecrawl_live' }, { enabled: 'yes' }, { expected: null }]) assert.equal((await toggle(a, bad)).statusCode, 400);
  assert.equal((await toggle(a, { stagingVerified: true })).statusCode, 409);
  assert.equal((await flag()).is_enabled, 0);
  assert.equal((await flag()).staging_verified, 0);
  assert.equal((await events()).length, 0);
});

test('admins cannot change owner-only settings', async () => {
  await q("UPDATE users SET role='admin' WHERE id=? AND workspace_id=?", [b.userId, b.workspaceId]);
  assert.equal((await visit(b)).statusCode, 403);
  assert.equal((await toggle(b, {})).statusCode, 403);
});

test('only a verified change commits and competing writes have exactly one audit entry', async () => {
  const home = id => a.browser.get('/library?project=' + id);
  assert.doesNotMatch((await home(a.projectId)).body, /data-shell="ros"/);
  assert.match((await home(second)).body, /data-shell="ros"/);
  await q('UPDATE launch_dark_flags SET staging_verified=1, staging_verified_at=NOW(), staging_verified_by_user_id=? WHERE workspace_id=? AND project_id=? AND flag_key=?',
    [a.userId, a.workspaceId, a.projectId, key]);
  const responses = await Promise.all([toggle(a, {}), toggle(a, {})]);
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [303, 409]);
  const fresh = await a.browser.get(responses.find(r => r.statusCode === 303).headers.location);
  assert.equal(fresh.statusCode, 200);
  assert.match(fresh.body, /data-flag="ros_guarded_shell" data-state="on"/);
  assert.match((await home(a.projectId)).body, /data-shell="ros"/);
  const saved = await flag();
  assert.equal(saved.is_enabled, 1);
  assert.equal(saved.flipped_by_user_id, a.userId);
  const log = await events();
  assert.equal(log.length, 1);
  assert.equal(log[0].actor_id, a.userId);
  assert.equal(log[0].entity_id, saved.id);
  assert.deepEqual(JSON.parse(log[0].detail), { key, from: false, to: true });
  assert.equal((await toggle(a, { expected: '1', enabled: '0' })).statusCode, 303);
  assert.equal((await flag()).is_enabled, 0);
  assert.equal((await events()).length, 2);
  assert.doesNotMatch((await home(a.projectId)).body, /data-shell="ros"/);
  assert.match((await home(second)).body, /data-shell="ros"/);
});

test('workflow controls affect only this business and never bypass a disabled server flag', async () => {
  const w = await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft',?,'manual')",
    [a.workspaceId, a.projectId, 'Example', JSON.stringify({ trigger: { type: 'manual', filters: {} }, steps: [] })]);
  const edit = () => a.browser.get('/crm/workflows?project=' + a.projectId + '&w=' + w.insertId);
  assert.match((await edit()).body, /"workflowSwitcher":true/);
  const name = 'crm_workflow_switcher';
  assert.equal((await toggle(a, { key: name, expected: '1', enabled: '0' })).statusCode, 303);
  const page = await edit();
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /"workflowSwitcher":true/);
  assert.match(page.body, /"workflowPanelResize":true/);
  assert.equal(config.crm.workflowSwitcher, true);
  await q('UPDATE launch_dark_flags SET staging_verified=1 WHERE workspace_id=? AND project_id=? AND flag_key=?', [a.workspaceId, a.projectId, name]);
  config.crm.workflowSwitcher = false;
  try {
    assert.equal((await toggle(a, { key: name })).statusCode, 409);
    assert.equal((await one('SELECT is_enabled FROM launch_dark_flags WHERE workspace_id=? AND project_id=? AND flag_key=?', [a.workspaceId, a.projectId, name])).is_enabled, 0);
  } finally { config.crm.workflowSwitcher = true; }
});

test('with the panel off the original screens return, no switch endpoints or project overrides', async () => {
  config.featureTogglePanel = false;
  const disabled = await buildApp({ logger: false });
  try {
    const browser = createBrowser(disabled, { cookie: a.cookie });
    assert.equal((await browser.get(path + '?project=' + a.projectId)).statusCode, 404);
    assert.equal((await browser.post(path, { project: a.projectId, key, expected: '0', enabled: '1' })).statusCode, 404);
    assert.doesNotMatch((await browser.get('/settings/apps?project=' + a.projectId)).body, /\/settings\/feature-switches/);
    assert.match((await browser.get('/library?project=' + a.projectId)).body, /data-shell="ros"/);
  } finally { await disabled.close(); config.featureTogglePanel = true; }
});
