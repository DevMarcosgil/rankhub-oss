// I18N_ES on, with a database: the "English / Español" switcher renders in BOTH shells, posting it persists the
// person's language (users.language), the return_to guard accepts any same-origin path (Classic included) and
// still refuses off-site targets, and the Classic board renders in Spanish after the switch.
process.env.I18N_ES = '1';
process.env.ROS_FULL_SUITE = '1'; // ROS native pages mount under the full-suite flag in the test env (as in test/ros.field-language.db.test.js)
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
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `es${seq}@example.com`, password: 'longenough123', workspaceName: `WS es ${seq}` });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `es${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId), b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function formPost(b, url, fields) {
  await b.get('/login');
  const csrf = decodeURIComponent(/(?:^|;\s*)rh_csrf=([^;]*)/.exec(b.cookie())?.[1] || '');
  const body = new URLSearchParams({ ...fields, _csrf: csrf }).toString();
  return b.request({ method: 'POST', url, payload: body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

test('flag on: the switcher renders in the Classic shell and in the ROS shell', async () => {
  const t = await workspace();
  const classic = await t.b.get(`/crm/contacts?project=${t.projectId}`);
  assert.equal(classic.statusCode, 200, classic.body.slice(0, 200));
  assert.match(classic.body, /lang-switcher/, 'Classic shell carries the switcher');
  assert.match(classic.body, /Español/);
  assert.match(classic.body, /English/);
  const ros = await t.b.get(`/ros/jobs?project=${t.projectId}`);
  assert.equal(ros.statusCode, 200, ros.body.slice(0, 200));
  assert.match(ros.body, /lang-switcher/, 'ROS shell carries the switcher');
  assert.match(ros.body, /Español/);
});

test('flag on: switching persists users.language and returns to a Classic path', async () => {
  const t = await workspace();
  const back = `/field/board?project=${t.projectId}`;
  const r = await formPost(t.b, '/settings/language/me', { language: 'es', return_to: back });
  assert.equal(r.statusCode, 303, r.body.slice(0, 200));
  assert.equal(r.headers.location, back);
  assert.equal((await q('SELECT language FROM users WHERE id=?', [t.userId]))[0].language, 'es');
  const board = await t.b.get(back);
  assert.equal(board.statusCode, 200, board.body.slice(0, 200));
  assert.match(board.body, /<html lang="es"/);
  assert.match(board.body, /Buscar y filtrar/, 'the Classic board chrome renders in Spanish');
  const backEn = await formPost(t.b, '/settings/language/me', { language: 'en', return_to: back });
  assert.equal(backEn.statusCode, 303);
  assert.equal((await q('SELECT language FROM users WHERE id=?', [t.userId]))[0].language, 'en');
  const boardEn = await t.b.get(back);
  assert.match(boardEn.body, /<html lang="en"/);
  assert.match(boardEn.body, /Search &amp; filters|Search & filters/);
});

test('flag on: the return_to guard still refuses off-site and protocol-relative targets', async () => {
  const t = await workspace();
  for (const evil of ['https://evil.example/x', '//evil.example/x', '/\\evil.example', 'javascript:alert(1)']) {
    const r = await formPost(t.b, '/settings/language/me', { language: 'es', return_to: evil });
    assert.equal(r.statusCode, 303, evil);
    assert.ok(!String(r.headers.location || '').includes('evil.example'), `no off-site redirect for ${evil}`);
    assert.ok(!String(r.headers.location || '').startsWith('javascript:'), `no script redirect for ${evil}`);
  }
  // The pre-existing ROS return path keeps working.
  const rosBack = `/ros/jobs?project=${t.projectId}`;
  const r2 = await formPost(t.b, '/settings/language/me', { language: 'es', return_to: rosBack });
  assert.equal(r2.headers.location, rosBack);
});
