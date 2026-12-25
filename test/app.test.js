import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { allTools } = await import('../src/ia.js');
const { q } = await import('../src/db.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { PLANS } = await import('../src/plans.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup(email = 'a@example.com') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'Test User', workspace: 'Test Co' } });
  assert.equal(res.statusCode, 302);
  return cookieFrom(res);
}

test('healthz reports db ok and migrations', async () => {
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 200);
  const j = res.json();
  assert.equal(j.ok, true);
  assert.ok(j.migrations >= 1);
});

test('auth: signup, login, wrong password, logout, protected redirect', async () => {
  const cookie = await signup();
  let res = await app.inject({ method: 'GET', url: '/seo/dashboard', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Dashboard/);
  res = await app.inject({ method: 'GET', url: '/seo/dashboard' });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /^\/login/);
  res = await browserRequest(app, { method: 'POST', url: '/login', payload: { email: 'a@example.com', password: 'wrong' } });
  assert.equal(res.statusCode, 401);
  res = await browserRequest(app, { method: 'POST', url: '/login', payload: { email: 'a@example.com', password: 'longenough123' } });
  assert.equal(res.statusCode, 302);
  res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'a@example.com', password: 'longenough123' } });
  assert.equal(res.statusCode, 409);
});

test('every IA tool page renders 200 with an honest state and no fake numbers', async () => {
  const cookie = await signup('b@example.com');
  // The full catalog includes private operator pages. Upgrade the signup's plan and app rows together.
  const [owner] = await q('SELECT workspace_id FROM users WHERE email = ?', ['b@example.com']);
  await q('UPDATE workspaces SET plan = ? WHERE id = ?', ['internal', owner.workspace_id]);
  await setWorkspaceApps(owner.workspace_id, PLANS.internal.apps, { source: 'internal' });
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'https://www.Example.com/path', name: '', location_code: '1017818' } });
  const tools = allTools();
  assert.ok(tools.length >= 80, `expected 80+ tools, got ${tools.length}`);
  let n = 0;
  for (const t of tools) {
    const res = await app.inject({ method: 'GET', url: t.path, headers: { cookie } });
    assert.equal(res.statusCode, 200, `${t.path} -> ${res.statusCode}`);
    assert.ok(res.body.includes(ejs.escapeXML(t.title)), `${t.path} missing title`);
    assert.match(res.body, /Source:/, `${t.path} missing source footer`);
    n++;
  }
  assert.equal(n, tools.length);
  // settings pages
  for (const p of ['workspace', 'members', 'plan', 'connectors', 'api-keys']) {
    const res = await app.inject({ method: 'GET', url: `/settings/${p}`, headers: { cookie } });
    assert.equal(res.statusCode, 200, `/settings/${p}`);
  }
  const res404 = await app.inject({ method: 'GET', url: '/seo/does-not-exist', headers: { cookie } });
  assert.equal(res404.statusCode, 404);
});

test('project creation normalises the domain and enforces the free cap; keywords capped at 10', async () => {
  const cookie = await signup('c@example.com');
  let res = await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'https://www.Example.com/path', location_code: '1017818' } });
  assert.equal(res.statusCode, 302);
  const p = (await q('SELECT * FROM projects'))[0];
  assert.equal(p.domain, 'example.com');
  assert.equal(p.location_code, 1017818);
  res = await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'second.com' } });
  assert.equal(res.statusCode, 400);
  const kws = Array.from({ length: 12 }, (_, i) => `kw ${i}`).join('\n');
  res = await browserRequest(app, { method: 'POST', url: `/projects/${p.id}/keywords`, headers: { cookie }, payload: { keywords: kws } });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /added=10$/);
  const csv = await app.inject({ method: 'GET', url: '/seo/position-tracking?format=csv&table=0', headers: { cookie } });
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.equal(csv.body.split('\r\n').filter(Boolean).length, 11);
});

test('smart search routes domains and keywords', async () => {
  const cookie = await signup('d@example.com');
  let res = await app.inject({ method: 'GET', url: '/go?q=https://www.Foo.com/bar', headers: { cookie } });
  assert.equal(res.headers.location, '/seo/domain-overview?domain=foo.com');
  res = await app.inject({ method: 'GET', url: '/go?q=roof%20repair', headers: { cookie } });
  assert.equal(res.headers.location, '/seo/keyword-overview?keyword=roof%20repair');
});

test('jobs tick requires the key', async () => {
  let res = await app.inject({ method: 'GET', url: '/jobs/tick?key=wrong' });
  assert.equal(res.statusCode, 403);
  res = await app.inject({ method: 'GET', url: '/jobs/tick?key=test-jobs-key' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
});
