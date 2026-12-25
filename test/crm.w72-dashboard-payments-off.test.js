// GHL parity W7.2 (D-A1-088): with CRM_DASHBOARD_PAYMENTS off (the default) the widget is not in the catalogue, cannot be added,
// and the Dashboard JSON is the one main returns. Database test (CI).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const dw = await import('../src/crm/dashboard-widgets.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

test('D-A1-088 off: the widget is not in the catalogue and cannot be added; the Dashboard JSON has no payments section', async () => {
  assert.equal(dw.WIDGET_KEYS.includes('payments_activity'), false);
  assert.equal(dw.WIDGETS.some((w) => w.key === 'payments_activity'), false);
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w72off@example.com', password: 'longenough123', workspaceName: 'WS off' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'off.example'])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = `/crm/dashboard?format=json&project=${projectId}`;
  const add = await b.post(url, { action: 'add-widget', widget: 'payments_activity' });
  assert.equal(add.statusCode, 400, add.body);
  const r = await b.get(url);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().extra.sections.some((s) => s.key === 'payments_activity'), false);
});
