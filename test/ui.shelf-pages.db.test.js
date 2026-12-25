// App Shelf pages DB + HTTP suite (2026-12-14, migration 807): per-user shelf layout
// persistence on ui_library_prefs, isolation, and the Edit screens routes.
// Run one file at a time with a dedicated test DB:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_shelf_pages \
//     node scripts/quiet.mjs -- node --test test/ui.shelf-pages.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { APP_KEYS, setWorkspaceApps } = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');
const store = await import('../src/ui/library.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.ui.appLibrary = false; config.ui.appLibraryPreview = ''; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.ui.appLibrary = true; config.ui.appLibraryPreview = ''; });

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

test('store: shelf layout persists per user/workspace and never clobbers view or dock', async () => {
  const a = await tenant('shelf-a@example.com');
  const b = await tenant('shelf-b@example.com');
  assert.equal((await store.getPrefs(a.workspaceId, a.userId)).shelfPages, null);

  await store.setView(a.workspaceId, a.userId, 'app');
  await store.setShelfPages(a.workspaceId, a.userId, [
    { name: 'Morning', apps: ['calls', 'jobs', 'no-such-app'] },
    { name: 'Money', apps: ['invoices'] },
  ]);
  const pa = await store.getPrefs(a.workspaceId, a.userId);
  assert.deepEqual(pa.shelfPages, [
    { name: 'Morning', apps: ['calls', 'jobs'] },
    { name: 'Money', apps: ['invoices'] },
  ]);
  assert.equal(pa.view, 'app');
  assert.deepEqual(pa.dock, ['field', 'jobs', 'schedule', 'calls']);
  assert.equal((await store.getPrefs(b.workspaceId, b.userId)).shelfPages, null, 'other tenant unaffected');

  await store.setShelfPages(a.workspaceId, a.userId, null);
  assert.equal((await store.getPrefs(a.workspaceId, a.userId)).shelfPages, null, 'reset returns to defaults');
});

test('http: Edit screens page lists real apps only; saving shows the custom screen on /library', async () => {
  const t = await tenant('shelf-http@example.com');
  const edit = await t.browser.get('/library/shelf');
  assert.equal(edit.statusCode, 200);
  assert.match(edit.body, /Edit screens/);
  assert.match(edit.body, /Quick Actions/, 'defaults offered as the starting point');
  assert.match(edit.body, /"id":"notes"/, 'Notes app is offered in the picker (ungated in F2)');

  const save = await t.browser.post('/library/shelf', {
    pages_json: JSON.stringify([{ name: 'Morning', apps: ['calls', 'jobs'] }]),
  });
  assert.equal(save.statusCode, 302);

  const home = await t.browser.get('/library');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Morning/, 'custom screen name renders on the library home');
  assert.match(home.body, /Edit screens/, 'library home links to the editor');

  const reset = await t.browser.post('/library/shelf/reset', {});
  assert.equal(reset.statusCode, 302);
  const home2 = await t.browser.get('/library');
  assert.doesNotMatch(home2.body, /aria-label="Shelf page Morning"/, 'reset restores the default screens');
});
