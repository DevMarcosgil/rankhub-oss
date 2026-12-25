// GTM Harness — both shells through the real app (Dec 23, 2026).
// Classic: the catalog tool page at /apps/gtm-harness (the merged App
// Factory home since Dec 24, 2026; /grow/gtm-harness 301s there). ROS:
// the native page at /ros/grow/gtm-harness. Both read src/gtm/store.js.
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_<name>
//     node scripts/quiet.mjs -- node --test test/gtm-harness.routes.db.test.js
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.GTM_HARNESS = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, me;
const cookieFor = (u) => 'rh_session=' + signSession({ uid: u.userId, wid: u.workspaceId, sv: 0, exp: Date.now() + 3600000 });

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const user = await createWorkspaceWithOwner({ email: 'gtm@example.org', password: 'test-password-123', workspaceName: 'GTM Co' });
  await setWorkspaceApps(user.workspaceId, APP_KEYS);
  const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, 'GTM HQ'])).insertId;
  me = { ...user, project, browser: createBrowser(app, { cookie: cookieFor(user) }) };
});
after(async () => { await app?.close(); await closePool(); });

test('Classic: the tool page renders the app home', async () => {
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project);
  assert.equal(res.statusCode, 200, String(res.body).slice(0, 200));
  assert.match(String(res.body), /GTM Harness/);
});

test('Classic: seeding the launch campaign through the tool action makes it the hero', async () => {
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, { action: 'seed-launch', run: '1' });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project);
  assert.match(String(res.body), /Finish RankHub — HarnessBiz Launch/);
  assert.match(String(res.body), /Needs You/);
  assert.match(String(res.body), /Stripe pastes/);
});

test('Classic: the campaign detail shows the five layers with gate states', async () => {
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign');
  assert.equal(res.statusCode, 200);
  const body = String(res.body);
  for (const name of ['Foundation', 'Data', 'Orchestration', 'Activation', 'Measurement']) assert.match(body, new RegExp(name));
  assert.match(body, /PAID_SIGNUP/);
});

test('Classic: the coverage calculator computes from its inputs', async () => {
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=tools&tam=3500&contacts=3&inboxes=30&sends=25');
  assert.equal(res.statusCode, 200);
  assert.match(String(res.body), /14\s*days|14<\/|in 14/);
});

test('ROS: the native page renders the same campaign from the same store', async () => {
  const res = await me.browser.get('/ros/grow/gtm-harness?project=' + me.project);
  assert.equal(res.statusCode, 200, String(res.body).slice(0, 200));
  assert.match(String(res.body), /Finish RankHub — HarnessBiz Launch/);
  assert.match(String(res.body), /Foundation/);
});

test('ROS: a locked-layer completion is refused through the page too', async () => {
  const rows = await q('SELECT i.id FROM gtm_items i JOIN gtm_layers l ON l.id = i.layer_id WHERE i.workspace_id = ? AND l.layer_no = 2 AND i.done = 0 ORDER BY i.sort LIMIT 1', [me.workspaceId]);
  const itemId = rows[0].id;
  const res = await me.browser.post('/ros/grow/gtm-harness?project=' + me.project + '&format=json', { action: 'toggle', item: String(itemId), done: '1' });
  assert.equal(res.statusCode, 409, String(res.body).slice(0, 200));
  const row = await q('SELECT done FROM gtm_items WHERE id = ?', [itemId]);
  assert.equal(Number(row[0].done), 0);
});
