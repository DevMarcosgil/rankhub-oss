// Project visibility (migration 926): projects.hidden removes a project from the business lists
// (Classic switcher, ROS picker, Settings company surfaces, GET /api/v1/projects) without deleting
// anything. Settings > Projects stays the management surface: it lists EVERY project with a
// Hide/Unhide control. Direct access by id (API read, /projects/select, tool pages, ROS settings
// for the active project) keeps working for a hidden project — hiding is a list-display concern.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, member, addProject } = await import('./r13-seo.fixture.js');
const { createKey } = await import('../src/api/keys.js');
const { createRosStoreAdapter } = await import('../src/ros/ros-store-adapter.js');
const { buildSettingsAdminViewModel } = await import('../src/ros/ros-settings-engine.js');
const { registerRosHubPagesRoutes } = await import('../src/ros/ros-hub-pages-plugin.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

const api = (key, method, url, body) => app.inject({ method, url, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { payload: JSON.stringify(body) } : {}) });
const hiddenOf = async (id) => Number((await one('SELECT hidden FROM projects WHERE id = ?', [id])).hidden);

test('migration 926: projects.hidden exists and defaults to 0', async () => {
  const col = await one("SELECT COLUMN_DEFAULT AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'projects' AND COLUMN_NAME = 'hidden'");
  assert.ok(col, 'projects.hidden column exists');
  const t = await tenant(app, 'hide-mig@example.com');
  assert.equal(await hiddenOf(t.projectId), 0, 'a new project starts visible');
});

test('API: the project list hides hidden projects by default; PUT toggles with the usual gates', async () => {
  const t = await tenant(app, 'hide-api@example.com');
  const shell = await addProject(t, { domain: 'zebra-shell.example', name: 'Zebra Shell Site' });
  const owner = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run', 'write', 'publish'] })).raw;
  const readOnly = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  const m = await member(app, t, 'hide-api-member@example.com', 'member');
  const memberKey = (await createKey({ workspaceId: t.workspaceId, userId: m.userId, scopes: ['read', 'run', 'write'] })).raw;
  const o = await tenant(app, 'hide-api-other@example.com');
  const otherKey = (await createKey({ workspaceId: o.workspaceId, userId: o.userId, scopes: ['read', 'run', 'write', 'publish'] })).raw;

  let r = await api(owner, 'GET', '/api/v1/projects');
  assert.equal(r.statusCode, 200, r.body);
  let list = JSON.parse(r.body);
  assert.equal(list.count, 2);
  assert.ok(list.projects.every((p) => p.hidden === false), 'rows carry hidden=false while visible');

  // Toggle gates: member 403, read-only key 403, foreign workspace 404, junk value 400.
  assert.equal((await api(memberKey, 'PUT', `/api/v1/projects/${shell}`, { hidden: true })).statusCode, 403, 'member: 403');
  assert.equal((await api(readOnly, 'PUT', `/api/v1/projects/${shell}`, { hidden: true })).statusCode, 403, 'read-only key: 403');
  assert.equal((await api(otherKey, 'PUT', `/api/v1/projects/${shell}`, { hidden: true })).statusCode, 404, 'other workspace: 404');
  assert.equal((await api(owner, 'PUT', `/api/v1/projects/${shell}`, { hidden: 'yes' })).statusCode, 400, 'hidden must be a boolean');
  assert.equal(await hiddenOf(shell), 0, 'refused writes changed nothing');

  r = await api(owner, 'PUT', `/api/v1/projects/${shell}`, { hidden: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(JSON.parse(r.body).project.hidden, true);
  assert.equal(await hiddenOf(shell), 1);

  list = JSON.parse((await api(owner, 'GET', '/api/v1/projects')).body);
  assert.equal(list.count, 1, 'the default list drops the hidden project');
  assert.equal(list.projects[0].id, t.projectId);

  list = JSON.parse((await api(owner, 'GET', '/api/v1/projects?include_hidden=1')).body);
  assert.equal(list.count, 2, 'include_hidden=1 lists everything');
  assert.equal(list.projects.find((p) => p.id === shell).hidden, true);

  // Direct access by id is not blocked by hiding.
  r = await api(owner, 'GET', `/api/v1/projects/${shell}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(JSON.parse(r.body).project.hidden, true);

  r = await api(owner, 'PUT', `/api/v1/projects/${shell}`, { hidden: false });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(await hiddenOf(shell), 0);
  list = JSON.parse((await api(owner, 'GET', '/api/v1/projects')).body);
  assert.equal(list.count, 2, 'unhide restores the list entry');
});

test('Classic: Settings > Projects lists every project with a Hide/Unhide control; the switcher drops hidden ones', async () => {
  const t = await tenant(app, 'hide-web@example.com');
  const shell = await addProject(t, { domain: 'zebra-shell.example', name: 'Zebra Shell Site' });

  let page = await t.b.get('/settings/projects');
  assert.equal(page.statusCode, 200, page.body.slice(0, 400));
  assert.match(page.body, /Acme Roofing/);
  assert.match(page.body, /Zebra Shell Site/, 'the management surface lists the shell too');
  assert.match(page.body, new RegExp(`/settings/projects/${shell}/visibility`), 'a visibility control exists for the shell');

  let chrome = await t.b.get('/projects/new');
  assert.match(chrome.body, /Zebra Shell Site/, 'the switcher lists the shell while it is visible');

  const res = await t.b.post(`/settings/projects/${shell}/visibility`, { hidden: '1' }, { accept: 'application/json' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await hiddenOf(shell), 1);

  page = await t.b.get('/settings/projects');
  assert.match(page.body, /Zebra Shell Site/, 'the management surface still lists the hidden project');
  chrome = await t.b.get('/projects/new');
  assert.doesNotMatch(chrome.body, /Zebra Shell Site/, 'the switcher no longer lists the hidden project');
  assert.match(chrome.body, /Acme Roofing/, 'visible projects stay in the switcher');

  // Gates: a member session is refused; a foreign project id is a 404; nothing changes either way.
  const m = await member(app, t, 'hide-web-member@example.com', 'member');
  const denied = await m.b.post(`/settings/projects/${shell}/visibility`, { hidden: '0' }, { accept: 'application/json' });
  assert.equal(denied.statusCode, 403, 'member session: 403');
  const o = await tenant(app, 'hide-web-other@example.com');
  const foreign = await t.b.post(`/settings/projects/${o.projectId}/visibility`, { hidden: '1' }, { accept: 'application/json' });
  assert.equal(foreign.statusCode, 404, 'foreign project: 404');
  assert.equal(await hiddenOf(shell), 1, 'refused writes changed nothing');

  const back = await t.b.post(`/settings/projects/${shell}/visibility`, { hidden: '0' }, { accept: 'application/json' });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal(await hiddenOf(shell), 0, 'unhide restores visibility');
});

test('direct access to a hidden project still works: select, field actions, tool scope', async () => {
  const t = await tenant(app, 'hide-direct@example.com');
  const shell = await addProject(t, { domain: 'zebra-shell.example', name: 'Zebra Shell Site' });
  await q('UPDATE projects SET hidden = 1 WHERE id = ?', [shell]);

  // /projects/select answers for a hidden project exactly as for a visible one.
  const sel = await t.b.post('/projects/select', { project: String(shell), back: '/seo/dashboard' });
  assert.equal(sel.statusCode, 302, `select answered ${sel.statusCode}`);

  // A field action naming the hidden project must not 404 as "Project not found".
  const bulk = await t.b.post('/field/board/bulk', { project: String(shell), bulk_action: 'noop-hidden-check' });
  assert.ok(!(bulk.statusCode === 404 && /Project not found/.test(bulk.body)), `field action answered ${bulk.statusCode}: ${bulk.body.slice(0, 200)}`);

  // The API tool scope resolver still resolves the hidden project by id.
  const owner = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run', 'write', 'publish'] })).raw;
  const r = await api(owner, 'GET', `/api/v1/projects/${shell}/keywords`);
  assert.equal(r.statusCode, 200, r.body);
});

test('ROS: settings data filters the business list, keeps the full manager list, and setProjectHidden toggles', async () => {
  const t = await tenant(app, 'hide-ros@example.com');
  const shell = await addProject(t, { domain: 'zebra-shell.example', name: 'Zebra Shell Site' });
  const store = createRosStoreAdapter({ workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId, role: 'owner' });

  let data = await store.getSettingsData({ projectId: t.projectId });
  assert.deepEqual(data.projects.map((p) => p.id), [t.projectId, shell], 'both businesses listed while visible');
  assert.deepEqual(data.allProjects.map((p) => p.id), [t.projectId, shell], 'the manager list starts complete');
  assert.ok(data.allProjects.every((p) => p.hidden === false));

  const out = await store.setProjectHidden({ projectId: t.projectId, targetProjectId: shell, hidden: true });
  assert.deepEqual(out, { project: shell, hidden: true });
  assert.equal(await hiddenOf(shell), 1);

  data = await store.getSettingsData({ projectId: t.projectId });
  assert.deepEqual(data.projects.map((p) => p.id), [t.projectId], 'the ROS business list drops the hidden project');
  assert.equal(data.allProjects.find((p) => p.id === shell).hidden, true, 'the manager list keeps it, flagged');

  const vm = buildSettingsAdminViewModel({ project: data.project, projects: data.projects, allProjects: data.allProjects });
  assert.deepEqual(vm.businesses.map((b) => b.id), [t.projectId], 'the switcher view model is filtered');
  assert.equal(vm.business_manager.find((b) => b.id === shell).hidden, true, 'the manager view model carries the flag');

  // The hidden project is still the active business when addressed directly.
  const shellStore = createRosStoreAdapter({ workspaceId: t.workspaceId, projectId: shell, userId: t.userId, role: 'owner' });
  const direct = await shellStore.getSettingsData({ projectId: shell });
  assert.equal(direct.project.id, shell, 'a hidden project still resolves as the active business');

  await assert.rejects(() => store.setProjectHidden({ projectId: t.projectId, targetProjectId: 999999, hidden: true }), /not found/i, 'a foreign target is refused');
});

test('ROS route: POST /ros/settings/business-visibility calls the store and redirects back to settings', async () => {
  const calls = [];
  const store = {
    async getSettingsData() { return { project: { id: 10, name: 'Demo Trade Co' }, projects: [{ id: 10, name: 'Demo Trade Co' }], allProjects: [{ id: 10, name: 'Demo Trade Co', hidden: false }, { id: 11, name: 'Second Co', hidden: true }] }; },
    async setProjectHidden(payload) { calls.push(payload); return { project: payload.targetProjectId, hidden: payload.hidden }; },
  };
  const routes = new Map();
  const mockApp = {
    get(p, h) { routes.set(`GET ${p}`, h); },
    post(p, h) { routes.set(`POST ${p}`, h); },
  };
  const out = registerRosHubPagesRoutes(mockApp, { enabled: true, store });
  assert.ok(out.mounted);
  const handler = routes.get('POST /ros/settings/business-visibility');
  assert.ok(handler, 'the visibility route is registered');

  const state = { statusCode: 200, redirectUrl: null };
  const reply = {
    code(c) { state.statusCode = c; return reply; },
    send(p) { state.payload = p; return p; },
    redirect(url, status = 302) { state.statusCode = status; state.redirectUrl = url; return { redirected: url, status }; },
  };
  const req = { method: 'POST', url: '/ros/settings/business-visibility', params: {}, query: { project: '10' }, body: { target: '11', hidden: '0' }, headers: {}, activeProject: { id: 10 } };
  await handler(req, reply);
  assert.equal(state.statusCode, 303, `answered ${state.statusCode}`);
  assert.match(state.redirectUrl, /^\/ros\/settings\?project=10/);
  assert.deepEqual(calls, [{ projectId: 10, targetProjectId: 11, hidden: false }]);

  const bad = { statusCode: 200 };
  const badReply = { code(c) { bad.statusCode = c; return badReply; }, send(p) { bad.payload = p; return p; }, redirect(u, s = 302) { bad.statusCode = s; return { redirected: u, status: s }; } };
  await handler({ ...req, body: { hidden: '1' } }, badReply);
  assert.equal(bad.statusCode, 400, 'a missing target is a 400');
  assert.equal(calls.length, 1, 'the store was not called for the bad request');
});
