// App Library DB + HTTP suite (Phase 1, 2026-11-30; migration 534): the flag gate,
// per-user view + dock persistence, cross-user/workspace isolation, and the home
// redirects. Run one file at a time with the test DB:
//   TEST_DATABASE_URL=mysql://... node --test test/ui.library.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, internalHeaders, signSession } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { issueDeviceToken } = await import('../src/devices.js');
const { config } = await import('../src/config.js');
const { APP_KEYS, setWorkspaceApps } = await import('../src/entitlements.js');
const store = await import('../src/ui/library.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
function resetLibraryConfig() {
  config.ui.appLibrary = false;
  config.ui.appLibraryPreview = '';
}
after(async () => { resetLibraryConfig(); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetLibraryConfig(); });

function browser(seed = {}) {
  const jar = new Map(Object.entries(seed));
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const receive = (res) => {
    const set = [].concat(res.headers['set-cookie'] || []);
    for (const line of set) { const [k, ...v] = line.split(';')[0].split('='); jar.set(k, v.join('=')); }
    return res;
  };
  const get = async (url) => receive(await app.inject({ method: 'GET', url, headers: { cookie: cookie() } }));
  const post = async (url, payload = {}) => {
    const page = await get('/login');
    const token = jar.get('rh_csrf');
    assert.ok(token, `server did not issue a CSRF token (${page.statusCode})`);
    return receive(await app.inject({ method: 'POST', url, headers: { cookie: cookie(), 'x-csrf-token': decodeURIComponent(token) }, payload }));
  };
  return { get, post, cookie, jar };
}

async function tenant(email, { fullCatalog = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  // Signup includes SEO only. Full-catalog scenarios need explicit owner grants.
  if (fullCatalog) await setWorkspaceApps(workspaceId, APP_KEYS, { source: 'owner' });
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const token = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { workspaceId, userId, browser: browser({ rh_session: token }) };
}

test('store: defaults before any choice - no view, the spec dock', async () => {
  const t = await tenant('defaults@example.com');
  const prefs = await store.getPrefs(t.workspaceId, t.userId);
  assert.equal(prefs.view, null);
  assert.deepEqual(prefs.dock, ['field', 'jobs', 'schedule', 'calls']);
  assert.equal(prefs.hasRow, false);
});

test('store: view and dock persist, independently, per user and workspace', async () => {
  const a = await tenant('a@example.com');
  const b = await tenant('b@example.com');
  await store.setView(a.workspaceId, a.userId, 'classic');
  await store.setDock(a.workspaceId, a.userId, ['photos', 'calls']);
  const pa = await store.getPrefs(a.workspaceId, a.userId);
  assert.equal(pa.view, 'classic');
  assert.deepEqual(pa.dock, ['photos', 'calls']);
  // Setting one field never clobbers the other.
  await store.setView(a.workspaceId, a.userId, 'app');
  assert.deepEqual((await store.getPrefs(a.workspaceId, a.userId)).dock, ['photos', 'calls']);
  // Another workspace/user sees none of it.
  const pb = await store.getPrefs(b.workspaceId, b.userId);
  assert.equal(pb.view, null);
  assert.deepEqual(pb.dock, ['field', 'jobs', 'schedule', 'calls']);
  // The row itself is scoped: exactly one row, under a's ids.
  const rows = await q('SELECT * FROM ui_library_prefs', []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].workspace_id, a.workspaceId);
  assert.equal(rows[0].user_id, a.userId);
});

test('store: an invalid view is refused and a dirty dock is cleaned on write', async () => {
  const t = await tenant('clean@example.com');
  await assert.rejects(() => store.setView(t.workspaceId, t.userId, 'banana'));
  await store.setDock(t.workspaceId, t.userId, ['jobs', 'ghost-app', 'notes', 'jobs', 'calls', 'photos', 'camera']);
  assert.deepEqual((await store.getPrefs(t.workspaceId, t.userId)).dock, ['jobs', 'calls', 'photos', 'camera']);
});

test('flag off: the library does not exist and home is the classic overview', async () => {
  const t = await tenant('off@example.com');
  assert.equal((await t.browser.get('/library')).statusCode, 404);
  assert.equal((await t.browser.get('/library/category/money')).statusCode, 404);
  assert.equal((await t.browser.post('/library/view', { view: 'app' })).statusCode, 404);
  const root = await t.browser.get('/');
  assert.equal(root.statusCode, 302);
  assert.equal(root.headers.location, '/overview');
  const overview = await t.browser.get('/overview');
  assert.equal(overview.statusCode, 200);
  assert.ok(!overview.body.includes('/library/view'), 'no App View toggle leaks into Classic with the flag off');
});

test('a free signup cannot gain Field access by enabling ROS or pinning Photos', async () => {
  config.ui.appLibrary = true;
  const t = await tenant('free@example.com', { fullCatalog: false });
  const home = await t.browser.get('/library');
  assert.equal(home.statusCode, 200);
  assert.doesNotMatch(home.body, /href="\/field\/photos"/);
  assert.equal((await t.browser.get('/field/board')).statusCode, 403);
  await t.browser.post('/library/pins', { action: 'remove', app_id: 'schedule' });
  await t.browser.post('/library/pins', { action: 'add', app_id: 'photos' });
  assert.ok(!(await store.getPrefs(t.workspaceId, t.userId)).dock.includes('photos'));
});

test('private preview: the pilot starts in Classic with a switch and may save App View', async () => {
  const t = await tenant('pilot@example.com');
  config.ui.appLibraryPreview = `${t.workspaceId}:${t.userId}`;
  assert.equal((await t.browser.get('/')).headers.location, '/overview');
  const overview = await t.browser.get('/overview');
  assert.equal(overview.statusCode, 200);
  assert.match(overview.body, /iconrail/);
  assert.match(overview.body, /action="\/library\/view"/);
  const phone = await app.inject({ url: '/field/board', headers: { cookie: t.browser.cookie(), 'user-agent': 'RankHubApp/0.1.0' } });
  assert.equal(phone.statusCode, 200);
  assert.match(phone.body, /iconrail/);
  assert.match(phone.body, /action="\/library\/view"/);
  for (const url of ['/library', '/library/app/money', '/library/workflow/get-paid', '/library/dock']) {
    assert.equal((await t.browser.get(url)).statusCode, 200, url);
  }
  assert.match((await t.browser.get('/library')).body, /<button type="submit" name="view" value="app">ROS<\/button>/);
  assert.equal((await store.getPrefs(t.workspaceId, t.userId)).hasRow, false);

  const appView = await t.browser.post('/library/view', { view: 'app' });
  assert.equal(appView.statusCode, 302);
  assert.equal(appView.headers.location, '/library');
  assert.equal((await t.browser.get('/')).headers.location, '/library');
  assert.equal((await t.browser.get('/overview')).headers.location, '/library');
  assert.match((await t.browser.get('/field/board')).body, /class="app lib-shell"/);
  assert.equal((await t.browser.post('/library/pins', { action: 'remove', app_id: 'schedule' })).statusCode, 302);
  assert.deepEqual((await store.getPrefs(t.workspaceId, t.userId)).dock, ['field', 'jobs', 'calls']);

  const classic = await t.browser.post('/library/view', { view: 'classic', next: '/library' });
  assert.equal(classic.headers.location, '/overview');
  assert.equal((await store.getPrefs(t.workspaceId, t.userId)).view, 'classic');
  assert.equal((await t.browser.get('/')).headers.location, '/overview');
});

test('private preview: other signed-in accounts and mismatched workspaces cannot enter or change preferences', async () => {
  const pilot = await tenant('only-pilot@example.com');
  const outside = await tenant('outside@example.com');
  config.ui.appLibraryPreview = `${pilot.workspaceId}:${pilot.userId}`;
  // Even a saved selection from an earlier global enablement does not enable the other account.
  await store.setView(outside.workspaceId, outside.userId, 'app');
  assert.equal((await outside.browser.get('/')).headers.location, '/overview');
  const page = await outside.browser.get('/overview');
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /action="\/library\/view"/);
  for (const url of ['/library', '/library/app/money', '/library/workflow/get-paid', '/library/dock']) {
    assert.equal((await outside.browser.get(url)).statusCode, 404, url);
  }
  assert.equal((await outside.browser.post('/library/view', { view: 'classic' })).statusCode, 404);
  assert.equal((await outside.browser.post('/library/pins', { action: 'remove', app_id: 'schedule' })).statusCode, 404);
  const saved = await store.getPrefs(outside.workspaceId, outside.userId);
  assert.equal(saved.view, 'app');
  assert.deepEqual(saved.dock, store.DEFAULT_DOCK);

  config.ui.appLibraryPreview = `${outside.workspaceId}:${pilot.userId}`;
  assert.equal((await pilot.browser.get('/library')).statusCode, 404);
  assert.doesNotMatch((await pilot.browser.get('/field/board')).body, /action="\/library\/view"/);
});

test('private preview: same-account API, internal and device credentials cannot use the Library', async () => {
  const pilot = await tenant('pilot-credentials@example.com');
  const { workspaceId, userId } = pilot;
  config.ui.appLibraryPreview = `${workspaceId}:${userId}`;
  const internal = internalHeaders({ user: { id: userId }, workspace: { id: workspaceId } });
  assert.equal((await app.inject({ url: '/overview', headers: internal })).statusCode, 200);
  assert.equal((await app.inject({ url: '/library', headers: internal })).statusCode, 404);
  const key = await createKey({ workspaceId, userId });
  const api = { authorization: `Bearer ${key.raw}` };
  assert.equal((await app.inject({ url: '/api/v1/me', headers: api })).statusCode, 200);
  assert.equal((await app.inject({ url: '/library?format=json', headers: api })).statusCode, 404);
  const device = await issueDeviceToken({ user: { id: userId }, workspaceId, deviceName: 'Preview fixture' });
  const native = { authorization: `Bearer ${device.token}` };
  assert.equal((await app.inject({ url: '/api/v1/me', headers: native })).statusCode, 200);
  const blocked = await app.inject({ url: '/library', headers: native });
  assert.equal(blocked.statusCode, 401);
  assert.equal(blocked.json().error, 'authentication_required');
  assert.equal((await pilot.browser.get('/library')).statusCode, 200);
});

test('private preview: ROS home replaces the categories, old URLs redirect with the moved note', async () => {
  const t = await tenant('ros@example.com');
  config.ui.appLibraryPreview = `${t.workspaceId}:${t.userId}`;
  await t.browser.post('/library/view', { view: 'app' });
  const home = await t.browser.get('/library');
  assert.equal(home.statusCode, 200);
  for (const text of ['ROS', 'RankHub Operating System', 'Today', 'Jobs', 'Schedule', 'Customers', 'Calls', 'Capture', 'Money', 'Grow', 'Ask', 'All Tools']) {
    assert.ok(home.body.includes(text), `ROS home missing: ${text}`);
  }
  assert.ok(!home.body.includes('/library/category/'), 'category links are gone from the ROS home');
  const jobs = await t.browser.get('/library/app/jobs');
  assert.equal(jobs.statusCode, 200);
  assert.ok(jobs.body.includes('Estimates &amp; proposals'));
  assert.ok(jobs.body.includes('On the job'));
  const today = await t.browser.get('/library/app/today');
  assert.equal(today.statusCode, 200);
  // ROS D4 (2026-12-07): Today is the deterministic four-section view
  // (src/ros/d4.js); the old console/scorecard panel is retired.
  assert.ok(today.body.includes('Needs Attention'), 'Today shows Needs Attention');
  assert.ok(today.body.includes('Scheduled Today'), 'Today shows Scheduled Today');
  assert.ok(today.body.includes('Money Owed'), 'Today shows Money Owed');
  assert.ok(today.body.includes('What Moved'), 'Today shows What Moved');
  const ask = await t.browser.get('/library/app/ask');
  assert.equal(ask.statusCode, 200);
  assert.ok(ask.body.includes('Popular'));
  const all = await t.browser.get('/library/app/all-tools');
  assert.equal(all.statusCode, 200);
  assert.ok(all.body.includes('was in Field Ops'), 'the index carries moved signposts');
  assert.ok(all.body.includes('Roles &amp; access'), 'the owner reaches the roles admin from All Tools');
  assert.match((await t.browser.get('/field/board')).body, /href="\/library\/app\/jobs"/);
  assert.equal((await t.browser.get('/library/app/nope')).statusCode, 404);
  const moved = await t.browser.get('/library/category/money');
  assert.equal(moved.statusCode, 302);
  assert.equal(moved.headers.location, '/library/app/money?moved=money');
  const money = await t.browser.get(moved.headers.location);
  assert.equal(money.statusCode, 200);
  assert.ok(money.body.includes('Money is still Money'), 'the moved note renders on the landing app');
  assert.equal((await t.browser.get('/library/search')).headers.location, '/library/app/ask');
});

test('private preview: roles admin persists the matrix and assignments; the Owner row is locked', async () => {
  const roles = await import('../src/ui/roles.js');
  const t = await tenant('roles@example.com');
  config.ui.appLibraryPreview = `${t.workspaceId}:${t.userId}`;
  const page = await t.browser.get('/library/roles');
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('Roles &amp; access'));
  assert.ok(page.body.includes('Foreman'));
  // The access editor only changes app levels. Other stored policy fields survive the save.
  const body = {};
  for (const role of roles.ROLES) {
    if (role.key === 'owner') continue;
    for (const [dest, level] of Object.entries(role.access)) body[`access.${role.key}.${dest}`] = level;
  }
  const salesSeat = roles.roleByKey('sales-manager');
  const approvals = { ...salesSeat.approvals, discount: { mode: 'cap', capCents: 50000 } };
  await roles.setRoleAccess(t.workspaceId, salesSeat.key, { access: salesSeat.access, approvals });
  body['access.foreman.money'] = 'view';
  const saved = await t.browser.post('/library/roles', body);
  assert.equal(saved.statusCode, 302);
  assert.match((await t.browser.get(saved.headers.location)).body, /App access saved/);
  const matrix = await roles.getRoleMatrix(t.workspaceId);
  assert.equal(matrix.find((r) => r.key === 'foreman').access.money, 'view');
  assert.deepEqual(matrix.find((r) => r.key === 'sales-manager').approvals.discount, { mode: 'cap', capCents: 50000 });
  assert.ok(Object.values(matrix.find((r) => r.key === 'owner').access).every((v) => v === 'full'), 'owner row untouched');
  await assert.rejects(() => roles.setRoleAccess(t.workspaceId, 'owner', { access: {}, approvals: {} }), /locked/);
  // Assignments: a second person in the workspace can hold a role.
  await q("INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?, 'hand@example.com', 'x', 'Hand', 'member')", [t.workspaceId]);
  const hand = await one("SELECT id FROM users WHERE email = 'hand@example.com'");
  assert.equal((await t.browser.post('/library/roles/assign', { [`role.${hand.id}`]: 'foreman' })).statusCode, 302);
  assert.equal(await roles.getAssignment(t.workspaceId, hand.id), 'foreman');
  assert.equal((await t.browser.post('/library/roles/assign', { [`role.${hand.id}`]: '' })).statusCode, 302);
  assert.equal(await roles.getAssignment(t.workspaceId, hand.id), null);
});

test('flag on: home is the library, ten apps render, workflows open real tools and search includes the full catalog', async () => {
  config.ui.appLibrary = true;
  const t = await tenant('on@example.com');
  const root = await t.browser.get('/');
  assert.equal(root.headers.location, '/library');
  const home = await t.browser.get('/library');
  assert.equal(home.statusCode, 200);
  for (const text of ['Your apps', 'What do you need to do?', 'Get Paid', 'Today', 'Jobs', 'Schedule', 'Customers', 'Calls', 'Capture', 'Money', 'Grow', 'Ask', 'All Tools', 'On the job', 'Search apps and tasks']) {
    assert.ok(home.body.includes(text), `library home missing: ${text}`);
  }
  assert.match(home.body, /href="\/library\/workflow\/get-paid"/);
  assert.doesNotMatch(home.body, /<a\b[^>]*\brole="listitem"/);
  assert.ok(!home.body.includes('>Notes<'), 'ship-gated Notes must not render');
  for (const route of ['/field/camera', '/field/photos', '/field/measure', '/field/job-forms']) {
    assert.ok(home.body.includes('href="' + route + '"'), route);
  }
  const scanSearch = await t.browser.get('/library?q=room%20scan');
  assert.equal(scanSearch.statusCode, 200);
  assert.equal((scanSearch.body.match(/href="\/field\/measure"/g) || []).length, 1);

  const familySearch = await t.browser.get('/library?q=capture');
  assert.match(familySearch.body, /href="\/library\/app\/capture"/);
  for (const id of ['today', 'jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow', 'ask', 'all-tools']) {
    const link = '/library/app/' + id;
    assert.ok(home.body.includes('href="' + link + '"'), id);
    assert.equal((await t.browser.get(link)).statusCode, 200, id);
  }
  const cat = await t.browser.get('/library/category/money');
  assert.equal(cat.statusCode, 302);
  assert.ok((await t.browser.get(cat.headers.location)).body.includes('Invoices'));
  assert.equal((await t.browser.get('/library/category/nope')).statusCode, 404);
  const wf = await t.browser.get('/library/workflow/get-paid');
  assert.equal(wf.statusCode, 200);
  assert.match(wf.body, /href="\/crm\/payments"/);
  assert.match(wf.body, /Review the invoice/);
  const catalog = store.libraryModel().allApps;
  const setting = catalog.find((a) => a.settingsPage && !a.curated);
  const search = await t.browser.get('/library?q=' + encodeURIComponent(setting.name));
  assert.equal(search.statusCode, 200);
  assert.ok(search.body.includes('href="' + setting.route + '"'));
  assert.match((await t.browser.get('/library?q=unknown-app-zzzz')).body, /No matching apps or tasks/);
});

test('flag on: an app page renders in the app shell with a way back and the dock', async () => {
  config.ui.appLibrary = true;
  const t = await tenant('shell@example.com');
  const page = await t.browser.get('/field/board');
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('href="/library"'), 'app shell must link back to the library');
  assert.match(page.body, /href="\/library\/app\/jobs"/);
  assert.ok(page.body.includes('lib-dock'), 'app shell must render the dock');
  assert.ok(page.body.includes('>Jobs<'), 'dock shows the pinned Jobs app');
});

test('toggle: switching to Classic persists and restores the classic shell', async () => {
  config.ui.appLibrary = true;
  const t = await tenant('toggle@example.com');
  const sw = await t.browser.post('/library/view', { view: 'classic', next: '/field/board' });
  assert.equal(sw.statusCode, 302);
  assert.equal(sw.headers.location, '/field/board');
  assert.equal((await store.getPrefs(t.workspaceId, t.userId)).view, 'classic');
  // Home is the classic overview again, and tool pages use the classic rail.
  assert.equal((await t.browser.get('/')).headers.location, '/overview');
  const page = await t.browser.get('/field/board');
  assert.ok(page.body.includes('iconrail'), 'classic shell renders its rail');
  assert.ok(page.body.includes('/library/view'), 'classic shell carries the way back to App View');
  // And back to App View.
  const back = await t.browser.post('/library/view', { view: 'app' });
  assert.equal(back.headers.location, '/library');
  assert.equal((await t.browser.get('/')).headers.location, '/library');
});

test('pins over HTTP: add, remove and reset persist in the store', async () => {
  config.ui.appLibrary = true;
  const t = await tenant('pins@example.com');
  await t.browser.post('/library/pins', { action: 'remove', app_id: 'schedule' });
  assert.deepEqual((await store.getPrefs(t.workspaceId, t.userId)).dock, ['field', 'jobs', 'calls']);
  await t.browser.post('/library/pins', { action: 'add', app_id: 'photos' });
  assert.deepEqual((await store.getPrefs(t.workspaceId, t.userId)).dock, ['field', 'jobs', 'calls', 'photos']);
  await t.browser.post('/library/pins', { action: 'add', app_id: 'messages' }); // dock is full: capped at 4
  assert.equal((await store.getPrefs(t.workspaceId, t.userId)).dock.length, 4);
  await t.browser.post('/library/pins', { action: 'reset' });
  assert.deepEqual((await store.getPrefs(t.workspaceId, t.userId)).dock, ['field', 'jobs', 'schedule', 'calls']);
  const editor = await t.browser.get('/library/dock');
  assert.equal(editor.statusCode, 200);
  assert.ok(editor.body.includes('Your dock'));
});

test('globally enabled ROS respects an assigned seat on home, search, tasks, direct tools, and the dock', async () => {
  const roles = await import('../src/ui/roles.js');
  const t = await tenant('crew-owner@example.com');
  config.ui.appLibrary = true;
  const record = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?, 'crew-ros@example.com', 'x', 'Crew', 'member', NOW())", [t.workspaceId]);
  const uid = record.insertId;
  const crew = browser({ rh_session: signSession({ uid, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
  assert.equal((await crew.get('/library/app/money')).statusCode, 200, 'unassigned crew keep workspace access');
  await roles.setAssignment(t.workspaceId, uid, 'foreman');
  const home = await crew.get('/library');
  assert.equal(home.statusCode, 200);
  assert.doesNotMatch(home.body, /href="\/library\/app\/money"/);
  assert.equal((await crew.get('/library/app/money')).statusCode, 404);
  assert.equal((await crew.get('/library/app/all-tools')).statusCode, 404);
  assert.equal((await crew.get('/library/roles')).statusCode, 404);
  assert.doesNotMatch((await crew.get('/library?q=invoices')).body, /href="\/crm\/payments"/);
  const workflow = await crew.get('/library/workflow/get-paid');
  assert.match(workflow.body, /href="\/field\/photos"/);
  assert.doesNotMatch(workflow.body, /href="\/crm\/payments"/);
  assert.equal((await crew.get('/crm/payments')).statusCode, 404);
  assert.equal((await crew.post('/field/calendar', {})).statusCode, 403);
  await crew.post('/library/pins', { action: 'remove', app_id: 'schedule' });
  await crew.post('/library/pins', { action: 'add', app_id: 'invoices' });
  assert.ok(!(await store.getPrefs(t.workspaceId, uid)).dock.includes('invoices'));
});
