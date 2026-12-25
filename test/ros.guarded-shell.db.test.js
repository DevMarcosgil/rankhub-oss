import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.UI_APP_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { APP_KEYS, setWorkspaceApps } = await import('../src/entitlements.js');
const { q, closePool } = await import('../src/db.js');
const { setView } = await import('../src/ui/library.js');
const { findTool, canonicalKey } = await import('../src/ia.js');
const { ROS_301_REDIRECTS } = await import('../src/ros/d4.js');
const { RETIRED_ROUTE_REDIRECTS } = await import('../src/ros/ros-universal-schema.js');

let app, browser, owner, projectId;
before(async () => {
  assert.ok(ok);
  await resetTables();
  owner = await createWorkspaceWithOwner({ email: 'shell@example.com', password: 'longenough123', workspaceName: 'Shell fixture' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Switch & Co', 'switch.example'])).insertId;
  app = await buildApp({ logger: false });
  const session = signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  browser = createBrowser(app, { cookie: 'rh_session=' + session });
  await browser.get('/login'); // preserve one real CSRF token across renders
});
after(async () => { await app?.close(); await closePool(); });

function assertShell(res, path) {
  assert.equal(res.statusCode, 200, path);
  assert.match(res.body, /<body[^>]*data-shell="ros"/, path);
  for (const marker of ['class="ros-topbar"', '/static/ros-universal-schema.css', '/static/ros-universal-schema.js', 'class="ros-docked-feedback-row"']) {
    assert.equal(res.body.split(marker).length - 1, 1, path + ' ' + marker);
  }
}

test('the library, Today, hubs and native pages share one shell and Classic keeps its own layout', async () => {
  for (const path of ['/library', '/library/app/today', '/library/app/jobs', '/field/board', '/ros/jobs']) {
    const res = await browser.get(path + '?project=' + projectId);
    if (path === '/field/board') {
      assert.equal(res.statusCode, 200);
      assert.doesNotMatch(res.body, /<body[^>]*data-shell="ros"|ros-universal-schema/);
      assert.match(res.body, /aria-label="App location"/);
      assert.match(res.body, /aria-current="page"/);
      continue;
    }
    assertShell(res, path);
    if (!path.startsWith('/ros/')) {
      assert.match(res.body, /action="\/library\/view"[^>]*>[\s\S]*?name="_csrf"/);
      assert.match(res.body, /value="classic"/);
    }
    if (path === '/library/app/today') assert.match(res.body, /Switch &amp; Co/);
  }
});

test('the business switcher selects the requested project and excludes other workspaces', async () => {
  const other = await createWorkspaceWithOwner({ email: 'other-shell@example.com', password: 'longenough123', workspaceName: 'Other' });
  const add = (wid, name) => q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [wid, name, name + '.example']);
  await add(other.workspaceId, 'Unrelated');
  const second = await add(owner.workspaceId, 'Second');
  for (const route of ['/library', '/library/app/today', '/library/app/jobs']) {
    const res = await browser.get(route + '?project=' + second.insertId);
    assertShell(res, route);
    assert.match(res.body, /<summary[^>]*aria-label="Switch business"/);
    assert.match(res.body, /name="project" value="\d+" aria-current="true">Second<\/button>/);
    assert.doesNotMatch(res.body, /Unrelated/);
  }
});

test('shell opt-out and both feature switches keep the original library header', async () => {
  for (const suffix of ['?mode=classic', '']) {
    const previous = config.rosFullSuite.guardedShell;
    try {
      if (!suffix) config.rosFullSuite.guardedShell = false;
      const page = await browser.get('/library' + suffix);
      assert.equal(page.statusCode, 200);
      assert.match(page.body, /class="lib-bar"/);
      assert.doesNotMatch(page.body, /data-shell="ros"|ros-universal-schema/);
    } finally { config.rosFullSuite.guardedShell = previous; }
  }
  config.rosFullSuite.enabled = false;
  try {
    assert.doesNotMatch((await browser.get('/library')).body, /data-shell="ros"|ros-universal-schema/);
  } finally { config.rosFullSuite.enabled = true; }
});

test('Classic responses stay byte-identical and D4 is the only redirect authority', async () => {
  await setView(owner.workspaceId, owner.userId, 'classic');
  const paths = new Set([...Object.keys(ROS_301_REDIRECTS), ...Object.keys(RETIRED_ROUTE_REDIRECTS), '/field/job?job=1', '/settings/workspace']);
  const retired = [];
  for (const path of paths) {
    const [, toolkit, slug] = path.split('?')[0].split('/');
    const legacy = Object.hasOwn(ROS_301_REDIRECTS, path) && !(slug && findTool(toolkit, slug));
    if (legacy) retired.push(path);
    config.rosFullSuite.guardedShell = false;
    const original = await browser.get(path);
    config.rosFullSuite.guardedShell = true;
    const actual = await browser.get(path);
    assert.equal(actual.statusCode, original.statusCode, path);
    assert.ok(actual.statusCode < 500, path);
    assert.equal(actual.headers.location, original.headers.location, path);
    if (legacy) {
      assert.equal(actual.statusCode, 301, path);
      assert.equal(actual.headers.location, ROS_301_REDIRECTS[path]);
    } else if (canonicalKey(path.slice(1)) !== path.slice(1)) {
      assert.equal(actual.statusCode, 301, path);
      assert.equal(actual.headers.location, '/' + canonicalKey(path.slice(1)), path);
    } else {
      assert.notEqual(actual.statusCode, 301, path);
      assert.doesNotMatch(actual.body, /data-shell="ros"|ros-universal-schema/, path);
    }
    assert.ok(actual.body === original.body, 'Classic HTML changed at ' + path);
  }
  assert.deepEqual(retired.sort(), ['/field/owner-approvals', '/settings']);
});
