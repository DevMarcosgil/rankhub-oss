// GHL parity W7.2 (GHL-334): with CRM_MESSAGING_ANALYTICS off (the default) the page is not mounted and the Reporting menu has no
// Messaging analytics entry. Database test (CI).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { allTools } = await import('../src/ia.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('GHL-334 off: the Reporting menu lists no Messaging analytics entry', () => {
  assert.equal(allTools().some((t) => t.slug === 'messaging-analytics'), false);
});

test('GHL-334 off: the page is not mounted, so the request gets the same not-found main gives', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w72maoff@example.com', password: 'longenough123', workspaceName: 'WS off' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'maoff.example'])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const r = await b.get(`/crm/messaging-analytics?format=json&project=${projectId}`);
  assert.equal(r.statusCode, 404, r.body);
});
