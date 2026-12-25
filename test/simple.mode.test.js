// test/simple.mode.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { grantTestApps, dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { currentUser, COOKIE } = await import('../src/auth.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup(email = 'm@example.com') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'Mode User', workspace: 'Mode Co' } });
  assert.equal(res.statusCode, 302);
  return cookieFrom(res);
}

test('auth carries ui_mode and timezone on session and Bearer paths', async () => {
  const cookie = await signup();
  const res = await app.inject({ method: 'GET', url: '/overview', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const token = cookie.split(`${COOKIE}=`)[1]?.split(';')[0];
  assert.ok(token, 'session cookie present');
  const auth = await currentUser({ headers: {}, cookies: { [COOKIE]: token } });
  assert.ok(auth, 'session auth resolved');
  assert.equal(auth.user.ui_mode, 'simple');
  assert.equal(auth.workspace.timezone, 'America/New_York');
  // API-key path: the user built by lookupKey must carry ui_mode too.
  const { createKey } = await import('../src/api/keys.js');
  const u = await one('SELECT id, workspace_id FROM users WHERE email = ?', ['m@example.com']);
  const k = await createKey({ workspaceId: u.workspace_id, userId: u.id, scopes: ['read'] });
  const bearer = await currentUser({ headers: { authorization: `Bearer ${k.raw}` }, url: '/api/v1/me', method: 'GET', query: {} });
  assert.ok(bearer, 'bearer auth resolved');
  assert.equal(bearer.kind, 'api-key');
  assert.equal(bearer.user.ui_mode, 'simple');
  assert.equal(bearer.workspace.timezone, 'America/New_York');
});

test('migration 110 UPDATE: internal-plan workspace users become advanced, others stay simple', async () => {
  // Re-applying a single migration through migrate() is not possible (applied files are tracked), so this
  // executes the UPDATE statement read from the real migration file.
  const fs = await import('node:fs');
  const sql = fs.readFileSync(new URL('../migrations/110_ui_mode_timezone.sql', import.meta.url), 'utf8');
  const stmt = sql.split(';').map((x) => x.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim()).find((x) => /^UPDATE users/i.test(x));
  assert.ok(stmt, 'UPDATE statement found in migration file');
  await signup('free@example.com');
  await signup('staff@example.com');
  await q("UPDATE workspaces w JOIN users u ON u.workspace_id = w.id SET w.plan = 'internal' WHERE u.email = ?", ['staff@example.com']);
  await q("UPDATE users SET ui_mode = 'simple'");
  await q(stmt);
  assert.equal((await one('SELECT ui_mode FROM users WHERE email = ?', ['staff@example.com'])).ui_mode, 'advanced');
  assert.equal((await one('SELECT ui_mode FROM users WHERE email = ?', ['free@example.com'])).ui_mode, 'simple');
});

test('POST /ui/mode flips the mode, persists it, and the body carries data-mode', async () => {
  const cookie = await signup('s@example.com');
  let res = await app.inject({ method: 'GET', url: '/overview', headers: { cookie } });
  assert.match(res.body, /<body[^>]*data-mode="simple"/);
  res = await browserRequest(app, { method: 'POST', url: '/ui/mode', headers: { cookie }, payload: { mode: 'advanced', next: '/seo/dashboard' } });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/seo/dashboard');
  const u = await one('SELECT ui_mode FROM users WHERE email = ?', ['s@example.com']);
  assert.equal(u.ui_mode, 'advanced');
  res = await app.inject({ method: 'GET', url: '/seo/dashboard', headers: { cookie } });
  assert.match(res.body, /<body[^>]*data-mode="advanced"/);
  // tampered values fall back to simple, off-site next is ignored
  res = await browserRequest(app, { method: 'POST', url: '/ui/mode', headers: { cookie }, payload: { mode: 'root', next: 'https://evil.example/x' } });
  assert.equal(res.headers.location, '/overview');
  assert.equal((await one('SELECT ui_mode FROM users WHERE email = ?', ['s@example.com'])).ui_mode, 'simple');
});

test('safeNext only lets same-origin paths through', async () => {
  const { safeNext } = await import('../src/routes/simple.js');
  assert.equal(safeNext('/seo/dashboard?x=1'), '/seo/dashboard?x=1');
  for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example/x', '', undefined, '/a b']) {
    assert.equal(safeNext(bad), '/overview', String(bad));
  }
});

test('unauthenticated POST /ui/mode redirects to /login', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/ui/mode', payload: { mode: 'advanced' } });
  assert.equal(res.statusCode, 302);
  assert.ok(res.headers.location.startsWith('/login'));
});

test('a deep tool URL in Simple mode renders in the Simple frame with a Back to home link; CRM and Field homes still open', async () => {
  const cookie = await signup('d@example.com');
  const owner = await one('SELECT workspace_id FROM users WHERE email = ?', ['d@example.com']);
  await grantTestApps(owner.workspace_id, ['crm', 'field']);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'example.com', name: '', location_code: '1017874' } });
  let res = await app.inject({ method: 'GET', url: '/seo/site-audit', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  // The rail stays in the DOM and is hidden by the data-mode CSS (Task 2); layout.ejs is the camera lane's file.
  assert.match(res.body, /<body[^>]*data-mode="simple"/);
  assert.match(res.body, /class="back-home"[^>]*href="\/seo"/);
  res = await app.inject({ method: 'GET', url: '/crm/contacts', headers: { cookie } });
  assert.match(res.body, /class="back-home"[^>]*href="\/crm"/);
  for (const url of ['/crm', '/field']) { res = await app.inject({ method: 'GET', url, headers: { cookie } }); assert.ok([200, 302].includes(res.statusCode), url); }
  // Advanced mode has no Back to home link (the rail is the way home there).
  await q('UPDATE users SET ui_mode = "advanced" WHERE email = ?', ['d@example.com']);
  res = await app.inject({ method: 'GET', url: '/seo/site-audit', headers: { cookie } });
  assert.doesNotMatch(res.body, /class="back-home"/);
});

test('a viewer can switch their own mode (route permission is read); CSRF is still required; API keys cannot', async () => {
  const cookie = await signup('v@example.com');
  await q('UPDATE users SET role = "viewer" WHERE email = ?', ['v@example.com']);
  let res = await browserRequest(app, { method: 'POST', url: '/ui/mode', headers: { cookie }, payload: { mode: 'advanced', next: '/crm' } });
  assert.equal(res.statusCode, 302, 'viewer may leave Simple mode');
  assert.equal(res.headers.location, '/crm');
  assert.equal((await one('SELECT ui_mode FROM users WHERE email = ?', ['v@example.com'])).ui_mode, 'advanced');
  res = await browserRequest(app, { method: 'POST', url: '/ui/mode', headers: { cookie }, payload: { mode: 'simple' } });
  assert.equal(res.statusCode, 302);
  assert.equal((await one('SELECT ui_mode FROM users WHERE email = ?', ['v@example.com'])).ui_mode, 'simple');
  // No CSRF token: refused, nothing changes.
  res = await app.inject({ method: 'POST', url: '/ui/mode', headers: { cookie }, payload: { mode: 'advanced' } });
  assert.equal(res.statusCode, 403);
  assert.equal((await one('SELECT ui_mode FROM users WHERE email = ?', ['v@example.com'])).ui_mode, 'simple');
  // A read-scoped API key cannot flip a browser preference.
  const { createKey } = await import('../src/api/keys.js');
  const u = await one('SELECT id, workspace_id FROM users WHERE email = ?', ['v@example.com']);
  const k = await createKey({ workspaceId: u.workspace_id, userId: u.id, scopes: ['read'] });
  res = await app.inject({ method: 'POST', url: '/ui/mode', headers: { authorization: `Bearer ${k.raw}` }, payload: { mode: 'advanced' } });
  assert.ok([401, 403].includes(res.statusCode), `API key refused (got ${res.statusCode})`);
  assert.equal((await one('SELECT ui_mode FROM users WHERE email = ?', ['v@example.com'])).ui_mode, 'simple');
});

test('Simple mode keeps CRM and Field navigation: the rail renders and app.css hides it only outside crm/field', async () => {
  const cookie = await signup('n@example.com');
  const owner = await one('SELECT workspace_id FROM users WHERE email = ?', ['n@example.com']);
  await grantTestApps(owner.workspace_id, ['crm', 'field']);
  for (const [url, appKey] of [['/crm', 'crm'], ['/field', 'field']]) {
    const res = await app.inject({ method: 'GET', url, headers: { cookie } });
    const page = res.statusCode === 302 ? await app.inject({ method: 'GET', url: res.headers.location, headers: { cookie } }) : res;
    assert.equal(page.statusCode, 200, url);
    assert.match(page.body, new RegExp(`<body[^>]*data-app="${appKey}"[^>]*data-mode="simple"`), url);
    assert.match(page.body, /class="[^"]*\brail\b/, `${url} keeps its rail in the DOM`);
  }
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
  const lines = css.split(/\r?\n/);
  const hides = lines.filter((l) => /data-mode="simple"/.test(l) && /\.rail\s*\{[^}]*display:\s*none/.test(l));
  assert.ok(hides.length >= 1, 'a Simple rule hides the rail somewhere');
  const excluded = ':not(.classic-unified, [data-app="crm"], [data-app="field"], [data-app="pm"])';
  for (const l of hides) assert.ok(l.startsWith('body[data-mode="simple"]' + excluded + ' .rail {'), 'never hide Classic, CRM, Field or PM navigation');
  const grid = lines.filter((l) => /data-mode="simple"/.test(l) && /\.shell\s*\{/.test(l));
  assert.ok(grid.length >= 1, 'a Simple rule sets the shell layout');
  for (const l of grid) assert.ok(l.startsWith('body[data-mode="simple"]' + excluded + ' .shell {'), 'the single-column shell excludes Classic, CRM, Field and PM');
});
