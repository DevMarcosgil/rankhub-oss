// ROS Home business center (2026-12-19 redesign, ROS_HOME_CENTER flag):
// /library renders the business-center Home (real sections, no games, no
// stray links, Home-first dock), Edit screens is the in-place editor, a saved
// screen round-trips onto Home, and Today renders the day view.
// Run one file at a time with a dedicated test DB.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { APP_KEYS, setWorkspaceApps } = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.ui.appLibrary = false; config.rosHomeCenter = false; config.ui.appLibraryPreview = ''; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.ui.appLibrary = true; config.rosHomeCenter = true; config.ui.appLibraryPreview = ''; });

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
  return { get, post };
}

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, APP_KEYS, { source: 'owner' });
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const token = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { workspaceId, userId, browser: browser({ rh_session: token }) };
}

test('home: business center renders real sections, no games, no stray links, Home-first dock', async () => {
  const t = await tenant('center-home@example.com');
  const home = await t.browser.get('/library');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Money/, 'money strip renders');
  assert.match(home.body, /Pipeline/, 'pipeline strip renders');
  assert.match(home.body, /Quick Actions/, 'default screen 1 renders');
  assert.match(home.body, /Edit screens/, 'edit screens entry renders');
  assert.doesNotMatch(home.body, /Market Campaign/, 'game cards stay off Home');
  assert.doesNotMatch(home.body, /Jump to tasks/, 'stray jump link is gone');
  assert.doesNotMatch(home.body, /pm-home-link/, 'stray property-management link is gone');
  const dockAt = home.body.indexOf('lib-dock');
  const homeAt = home.body.indexOf('>Home<', dockAt);
  const todayAt = home.body.indexOf('>Today<', dockAt);
  assert.ok(dockAt > -1 && homeAt > -1 && todayAt > homeAt, 'dock starts with Home, then Today');
  assert.doesNotMatch(home.body.slice(dockAt), />Edit</, 'dock Edit link leaves the bar under the flag');
});

test('edit screens: in-place editor replaces the list form; a saved screen round-trips onto Home', async () => {
  const t = await tenant('center-edit@example.com');
  const edit = await t.browser.get('/library/shelf');
  assert.equal(edit.statusCode, 200);
  assert.match(edit.body, /rhc-editor/, 'in-place editor renders');
  assert.match(edit.body, /Add to this screen/, 'add tray renders');
  assert.doesNotMatch(edit.body, />Earlier</, 'the Earlier/Later list form is gone');
  assert.match(edit.body, /"id":"notes"/, 'Notes app is offered in the picker (ungated in F2)');

  const save = await t.browser.post('/library/shelf', {
    pages_json: JSON.stringify([{ name: 'Morning', apps: ['calls', 'jobs'] }]),
  });
  assert.equal(save.statusCode, 302);

  const home = await t.browser.get('/library');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Morning/, 'custom screen renders on Home after reload');
  assert.match(home.body, /Apps · 1 of 1/, 'pager count reflects the saved layout');
});

test('today: day view renders schedule, due tasks and calls sections', async () => {
  const t = await tenant('center-today@example.com');
  const today = await t.browser.get('/library/app/today');
  assert.equal(today.statusCode, 200);
  assert.match(today.body, /Today&#39;s Schedule/);
  assert.match(today.body, /Due Tasks/);
  assert.match(today.body, /Calls/);
  assert.doesNotMatch(today.body, /Market Campaign/, 'game cards stay off Today');
});
