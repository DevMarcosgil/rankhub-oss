// G-07 Review velocity engine (tool surface): the Reputation Overview vm carries the velocity panel
// only while CRM_REVIEW_VELOCITY is on — both shells render from this same vm, so flag off means the
// page is exactly what it was, and flag on means both shells see the panel data.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const rep = await import('../src/crm/reputation.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.reviewVelocity = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.reviewVelocity = false; await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  await rep.settings(scope);
  await q("UPDATE crm_review_settings SET review_url='https://example.com/review' WHERE project_id=?", [p.insertId]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { scope, read: async () => { const r = await b.get(`/crm/reputation?format=json&project=${p.insertId}&tab=overview`); assert.equal(r.statusCode, 200, r.body); return r.json(); } };
}

test('flag off: no velocity block on the overview vm', async () => {
  const t = await tenant('vel-tool-off@example.com');
  const vm = await t.read();
  assert.equal(vm.extra.velocity, undefined);
});

test('flag on: the overview vm carries velocity numbers and the alert state', async () => {
  config.crm.reviewVelocity = true;
  const t = await tenant('vel-tool-on@example.com');
  for (let i = 0; i < 6; i++) await q('INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at) VALUES (?,?,?,?,?,?,?,?)',
    [t.scope.workspaceId, t.scope.projectId, 'manual', `vt-${i}`, 'Pat Example', 3, 'Fixture review text.', '2026-12-15']);
  const vm = await t.read();
  assert.ok(vm.extra.velocity, 'velocity block present');
  assert.equal(vm.extra.velocity.total, 6);
  assert.equal(vm.extra.velocity.average, 3);
  assert.equal(vm.extra.velocity.alertActive, true, '3.0 average over 6 reviews is under the 4.5 threshold');
  assert.equal(vm.extra.velocity.threshold, 4.5);
});
