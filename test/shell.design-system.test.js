import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function browser(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: 'WS' });
  return createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
}

test('each app has a design-system page under its own skin', async () => {
  const b = await browser('ds1@test.local');
  for (const a of ['seo', 'crm', 'field']) {
    const r = await b.get(`/${a}/design-system`);
    assert.equal(r.statusCode, 200, a);
    assert.match(r.body, new RegExp(`<body class="app classic-unified" data-app="${a}"`));
    assert.match(r.body, /class="ds-tokens"/);
    assert.match(r.body, /--accent/);
    assert.match(r.body, /class="btn"/);
    assert.match(r.body, /table class="data"/);
  }
});

test('an unknown app key is a 404, and the page needs a login', async () => {
  const b = await browser('ds2@test.local');
  assert.equal((await b.get('/ads/design-system')).statusCode, 404);
  assert.equal((await b.get('/nope/design-system')).statusCode, 404);
  const anon = createBrowser(app);
  const r = await anon.get('/seo/design-system');
  assert.ok([302, 303, 401].includes(r.statusCode), `anonymous got ${r.statusCode}`);
});
