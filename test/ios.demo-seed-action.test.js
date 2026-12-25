// test/ios.demo-seed-action.test.js — the one-time operator action that creates the App Review demo workspace on the server
// (/account/demo-workspace): internal-workspace owner only, confirm box, idempotent, passwords shown once and never logged.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, verifyPassword } = await import('../src/auth.js');

let app; let logs = '';
before(async () => {
  assert.ok(ok, 'test database must be available');
  const stream = new Writable({ write(chunk, _enc, cb) { logs += chunk.toString(); cb(); } });
  app = await buildApp({ logger: { level: 'trace', stream } });
});
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); logs = ''; });

async function login(plan, role = 'owner', email = `${plan}-${role}@example.com`) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${plan} ${role}`, plan });
  if (role !== 'owner') await q('UPDATE users SET role = ? WHERE id = ?', [role, userId]);
  return createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
}
const run = (b, body) => b.request({ method: 'POST', url: '/account/demo-workspace', payload: body });
const demoCount = async () => Number((await one("SELECT COUNT(*) AS n FROM workspaces WHERE name = 'RankHub Demo Roofing'")).n);
const logins = (html) => [...html.matchAll(/<code>([^<]+)<\/code>/g)].map((m) => m[1]);

test('non-owner and non-internal sessions get 404 on the page and the action, and nothing is created', async () => {
  const free = await login('free');
  const adminInternal = await login('internal', 'admin', 'admin-internal@example.com');
  for (const b of [free, adminInternal]) {
    assert.equal((await b.request({ url: '/account/demo-workspace' })).statusCode, 404);
    assert.equal((await run(b, { confirm: '1', email: 'x@example.com' })).statusCode, 404);
  }
  assert.equal(await demoCount(), 0);
  assert.ok([302, 401, 403].includes((await app.inject({ method: 'POST', url: '/account/demo-workspace', payload: { confirm: '1' } })).statusCode), 'signed out');
});

test('a POST without the CSRF token is refused', async () => {
  const op = await login('internal');
  const res = await app.inject({ method: 'POST', url: '/account/demo-workspace', payload: { confirm: '1' }, headers: { cookie: op.cookie() } });
  assert.equal(res.statusCode, 403);
  assert.equal(await demoCount(), 0);
});

test('without the confirm box nothing is created', async () => {
  const op = await login('internal');
  const res = await run(op, { email: 'appreview-demo@ops.example.com' });
  assert.equal(res.statusCode, 400);
  assert.equal(await demoCount(), 0);
});

test('owner run creates exactly one demo workspace; passwords are shown once, stored hashed, and never logged', async () => {
  const op = await login('internal');
  const page = await op.request({ url: '/account/demo-workspace' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /appreview-demo@centraltree\.pro/);
  const res = await run(op, { email: 'AppReview-Demo@ops.example.com', confirm: '1' });
  assert.equal(res.statusCode, 200);
  assert.equal(await demoCount(), 1);
  const [ownerEmail, ownerPw, crewEmail, crewPw] = logins(res.body);
  assert.equal(ownerEmail, 'appreview-demo@ops.example.com');
  assert.ok(ownerPw.length >= 20 && crewPw.length >= 20 && ownerPw !== crewPw);
  assert.match(String(res.headers['cache-control']), /no-store/);
  const owner = await one('SELECT password_hash, workspace_id FROM users WHERE email = ?', [ownerEmail]);
  const crew = await one('SELECT password_hash FROM users WHERE email = ?', [crewEmail]);
  assert.ok(verifyPassword(ownerPw, owner.password_hash) && verifyPassword(crewPw, crew.password_hash));
  assert.equal((await one('SELECT plan FROM workspaces WHERE id = ?', [owner.workspace_id])).plan, 'free', 'the demo is not an internal workspace');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id = ?', [owner.workspace_id])).n), 6);
  // Not in any log line and not in a later page view.
  for (const secret of [ownerPw, crewPw]) {
    assert.ok(!logs.includes(secret), 'passwords must not reach the request log');
  }
  assert.ok(logs.length > 0, 'the log capture works (a request was logged)');
  const again = await op.request({ url: '/account/demo-workspace' });
  assert.ok(!again.body.includes(ownerPw) && !again.body.includes(crewPw));
  assert.match(again.body, /already exists/);
});

test('a second run does not duplicate and shows no passwords', async () => {
  const op = await login('internal');
  await run(op, { email: 'appreview-demo@ops.example.com', confirm: '1' });
  const users = Number((await one('SELECT COUNT(*) AS n FROM users')).n);
  const res = await run(op, { email: 'another@ops.example.com', confirm: '1' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /already exists/);
  assert.deepEqual(logins(res.body), []);
  assert.equal(await demoCount(), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM users')).n), users);
  assert.equal(await one("SELECT id FROM users WHERE email = 'another@ops.example.com'"), null);
});

test('an email that already has a login is refused without creating anything; a bad email too', async () => {
  const op = await login('internal');
  assert.equal((await run(op, { email: 'internal-owner@example.com', confirm: '1' })).statusCode, 409);
  assert.equal((await run(op, { email: 'not-an-email', confirm: '1' })).statusCode, 400);
  assert.equal(await demoCount(), 0);
});

test('no outbound email or customer message is queued by the action', async () => {
  const op = await login('internal');
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_messages').catch(() => ({ n: 0 }))).n);
  await run(op, { email: 'appreview-demo@ops.example.com', confirm: '1' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages').catch(() => ({ n: 0 }))).n), before);
});
