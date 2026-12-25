// test/ios.native-mode.test.js — App Review 3.1.1 in the app: no plan, billing or buy link or page; the bridge loads.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 RankHubApp/0.1.0';
let app; let cookie; let projectId;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS native' });
  projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'native.example'])).insertId;
  cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
});
const get = (url, native = true) => app.inject({ method: 'GET', url, headers: { cookie, ...(native ? { 'user-agent': UA } : {}) } });
const BUY = /<a\b[^>]*href="\/(billing|settings\/plan)[^"]*"/i;

test('app pages: data-native, the bridge module, no billing/plan link; the browser keeps them', async () => {
  for (const url of [`/field/board?project=${projectId}`, `/seo/dashboard?project=${projectId}`, '/account', '/account/devices']) {
    const r = await get(url);
    assert.equal(r.statusCode, 200, url);
    assert.match(r.body, /<body[^>]*data-native="1"/, url);
    assert.match(r.body, /<script type="module" src="\/static\/native-bridge\.js(\?[^"]*)?"><\/script>/, url);
    assert.ok(!BUY.test(r.body), `${url} has a buy/plan link`);
    assert.ok(!/"h":"\/billing"|h: '\/billing'/.test(r.body), `${url} palette has Billing`);
  }
  const web = await get(`/field/board?project=${projectId}`, false);
  assert.ok(BUY.test(web.body));
  assert.ok(!/native-bridge\.js/.test(web.body));
});

test('plan pages answer "managed outside the app" with no link and no price; signup goes to login', async () => {
  for (const url of ['/billing', '/settings/plan']) {
    const r = await get(url);
    assert.equal(r.statusCode, 200, url);
    assert.match(r.body, /not available in the app/i);
    assert.ok(!/\$\d/.test(r.body.replace(/<script[\s\S]*?<\/script>/g, '')), `${url} shows a price`);
    assert.ok(!/https?:\/\/[^"']*centraltree/.test(r.body.replace(/<script[\s\S]*?<\/script>/g, '')), `${url} links out`);
  }
  const s = await app.inject({ method: 'GET', url: '/signup', headers: { 'user-agent': UA } });
  assert.equal(s.statusCode, 302); assert.equal(s.headers.location, '/login');
  const login = await app.inject({ method: 'GET', url: '/login', headers: { 'user-agent': UA } });
  assert.match(login.body, /data-native="1"/);
  assert.ok(!/href="\/signup"/.test(login.body));
  assert.match(login.body, /native-bridge\.js/);
});
