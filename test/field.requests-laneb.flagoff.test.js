// test/field.requests-laneb.flagoff.test.js: GHL parity lane B with CRM_FIELD_REQUESTS and CRM_FIELD_REQUEST_PAGE OFF (the default):
// no Requests page or menu entry, and /jr/<token> is not a public path (a logged-out visitor is sent to sign in, as for any private
// page). Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/field.requests-laneb.flagoff.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.fieldRequests = false;
config.crm.fieldRequestPage = false;
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { findTool } = await import('../src/ia.js');
const { isPublicPath } = await import('../src/security.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('flags off: no Requests tool, no menu entry, the page is a 404', async () => {
  assert.equal(findTool('field', 'requests'), null);
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'off@example.com', password: 'longenough123', workspaceName: 'WS off' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'off.example']);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const r = await b.get(`/field/requests?project=${p.insertId}`);
  assert.equal(r.statusCode, 404);
  const board = await b.get(`/field/board?project=${p.insertId}`);
  assert.ok(!board.body.includes('/field/requests'), 'the menu does not link to Requests');
});

test('flags off: /jr/<token> is not public and nothing answers there', async () => {
  const path = `/jr/${'a'.repeat(32)}`;
  assert.equal(isPublicPath(path), false);
  const r = await app.inject({ method: 'GET', url: path });
  assert.notEqual(r.statusCode, 200);
  assert.ok(!String(r.body).includes('Request page'));
});
