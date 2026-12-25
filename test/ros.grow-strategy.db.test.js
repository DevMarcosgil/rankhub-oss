import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app;
const hubs = ['/ros/grow', '/library/app/grow'];
const href = (tool, project) => '/ros/grow/' + tool + '?project=' + project;
async function tenant(name, apps) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: name + '@example.com', password: 'a-long-test-password', workspaceName: name });
  await setWorkspaceApps(workspaceId, apps);
  const add = async title => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [workspaceId, title, title + '.example'])).insertId;
  await add('First');
  const project = await add('Second');
  const cookie = 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { project, userId, web: createBrowser(app, { cookie }) };
}
before(async () => { await resetTables(); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

test('Grow and library use the selected business for owner strategy tools and working companions', async () => {
  const { project, web } = await tenant('all-tools', APP_KEYS);
  const tools = ['realty', 'companies', 'territories', 'scorecard', 'fleet', 'stock', 'resources', 'hiring', 'market', 'board', 'journey', 'report', 'launch', 'licenses'];
  for (const hub of hubs) {
    const page = await web.get(hub + '?project=' + project);
    assert.equal(page.statusCode, 200);
    for (const tool of tools) assert.ok(page.body.includes(href(tool, project)), hub + ' missing ' + tool);
    if (hub === '/ros/grow') {
      for (const section of ['setup', 'visibility', 'planning']) {
        assert.match(page.body, new RegExp('href="#' + section + '"'));
        assert.match(page.body, new RegExp('id="' + section + '"'));
      }
    }
  }
  for (const tool of tools) {
    const page = await web.get(href(tool, project));
    assert.equal(page.statusCode, 200, tool);
    assert.equal((page.body.match(/<main\b/g) || []).length, 1, tool);
    if (tool === 'journey') for (const target of ['hiring', 'resources', 'board']) assert.ok(page.body.includes(href(target, project)), target);
    if (tool === 'board') { assert.ok(page.body.includes(href('resources', project))); assert.ok(page.body.includes(href('territories', project))); }
    if (tool === 'market') assert.ok(page.body.includes(href('report', project)));
    if (tool === 'report') assert.ok(page.body.includes(href('market', project)));
  }
});

test('owners with only SEO can view market reports and licenses, other tools require their own grants', async () => {
  const { project, web } = await tenant('small', ['seo']);
  for (const hub of hubs) {
    const page = await web.get(hub + '?project=' + project);
    for (const tool of ['market', 'licenses', 'territories', 'realty', 'companies']) assert.ok(page.body.includes(href(tool, project)), hub + ' missing ' + tool);
    for (const tool of ['resources', 'hiring', 'board']) assert.ok(!page.body.includes(href(tool, project)), hub + ' exposed ' + tool);
  }
  for (const tool of ['resources', 'hiring', 'board']) assert.equal((await web.get(href(tool, project))).statusCode, 403);
});

test('admin seats have no owner strategy links or direct access', async () => {
  const { project, web, userId } = await tenant('admin-seat', APP_KEYS);
  await q("UPDATE users SET role='admin' WHERE id=?", [userId]);
  for (const hub of hubs) {
    const page = await web.get(hub + '?project=' + project);
    assert.equal(page.statusCode, 200);
    for (const tool of ['market', 'resources', 'hiring', 'board', 'licenses']) {
      assert.ok(!page.body.includes(href(tool, project)), hub + ' exposed ' + tool);
      assert.equal((await web.get(href(tool, project))).statusCode, 403);
    }
  }
});

test('Field without CRM exposes the resource board and keeps financial planning out of the menu', async () => {
  const { project, web } = await tenant('field-start', ['field', 'seo']);
  for (const hub of hubs) {
    const page = await web.get(hub + '?project=' + project);
    assert.ok(page.body.includes(href('resources', project)));
    for (const tool of ['hiring', 'board', 'journey']) assert.ok(!page.body.includes(href(tool, project)));
  }
  assert.equal((await web.get(href('resources', project))).statusCode, 200);
});

test('the owner board rejects internal sessions before accepting form data', async () => {
  const { registerBoardRoom } = await import('../src/ros/ros-boardroom.js');
  let post;
  const mock = { get() { }, post(path, handler) { if (path === '/ros/grow/board') post = handler; } };
  registerBoardRoom(mock, { page() { }, routes: [] });
  const reply = { header() { return this; }, code(value) { this.status = value; return this; }, send() { } };
  await post({ method: 'POST', auth: { kind: 'session', internal: true, user: { role: 'owner' }, workspace: { id: 1 } } }, reply);
  assert.equal(reply.status, 403);
});
