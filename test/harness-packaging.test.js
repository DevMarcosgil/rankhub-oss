// Harness packaging (HARNESS_PACKAGING, Appendix C of the harness spec), DB half: the transparency meter
// ("What your AI did") reads only records that already exist — usage_ledger, per-key spend reservations,
// va_work_log — scoped to the caller's workspace; the ROS plan page and the classic plan page render the
// new catalog. Needs MariaDB on its own database. Fixtures are rebuilt after every resetTables, per the
// house pattern (resetTables wipes workspaces too).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_PACKAGING = '1';
const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');

let app, a, b, projectA;
const cookieFor = (u) => 'rh_session=' + signSession({ uid: u.userId, wid: u.workspaceId, sv: 0, exp: Date.now() + 3600000 });

before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  a = await createWorkspaceWithOwner({ name: 'A', email: 'pack-a@example.com', password: 'owner-secret-123', workspaceName: 'Pack A', plan: 'agency' });
  b = await createWorkspaceWithOwner({ name: 'B', email: 'pack-b@example.com', password: 'owner-secret-123', workspaceName: 'Pack B', plan: 'free' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'A Project', 'pack-a.example.com']);
  projectA = Number(p.insertId);
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [b.workspaceId, 'B Project', 'pack-b.example.com']);
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached) VALUES (?, ?, ?, 0)', [a.workspaceId, 'dfs/pack-a-endpoint', 1.25]);
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached) VALUES (?, ?, ?, 0)', [b.workspaceId, 'dfs/pack-b-endpoint', 9.5]);
  await q('INSERT INTO va_work_log (workspace_id, project_id, actor_type, actor_label, category, summary_text) VALUES (?, ?, ?, ?, ?, ?)',
    [a.workspaceId, projectA, 'ai', 'Claude', 'test', 'Seeded activity for A']);
  await q('INSERT INTO va_work_log (workspace_id, project_id, actor_type, actor_label, category, summary_text) VALUES (?, ?, ?, ?, ?, ?)',
    [b.workspaceId, 0, 'ai', 'Claude', 'test', 'Seeded activity for B']);
});

test('meter API: a workspace sees its own spend and activity, never another workspace\'s', skip, async () => {
  const keyA = await createKey({ workspaceId: a.workspaceId, userId: a.userId, name: 'a-key', scopes: ['read'] });
  const keyB = await createKey({ workspaceId: b.workspaceId, userId: b.userId, name: 'b-key', scopes: ['read'] });
  const resA = await app.inject({ method: 'GET', url: '/api/v1/harness/activity', headers: { authorization: `Bearer ${keyA.raw}` } });
  assert.equal(resA.statusCode, 200, resA.body);
  const bodyA = JSON.parse(resA.body);
  assert.equal(bodyA.plan, 'agency');
  assert.equal(bodyA.display_label, 'Harness');
  assert.deepEqual(bodyA.harness.features, ['brief', 'worklog', 'policy', 'sops']);
  assert.equal(bodyA.harness.worklog_retention_days, 90);
  assert.ok(Math.abs(bodyA.month_spend_usd - 1.25) < 1e-9, `month spend ${bodyA.month_spend_usd}`);
  assert.ok(bodyA.last_30_days.some((r) => r.endpoint === 'dfs/pack-a-endpoint'));
  assert.ok(bodyA.recent_activity.some((r) => r.summary_text === 'Seeded activity for A'));
  assert.ok(!bodyA.recent_activity.some((r) => r.summary_text === 'Seeded activity for B'));
  assert.ok(bodyA.keys.some((k) => k.name === 'a-key'));

  const resB = await app.inject({ method: 'GET', url: '/api/v1/harness/activity', headers: { authorization: `Bearer ${keyB.raw}` } });
  assert.equal(resB.statusCode, 200, resB.body);
  const bodyB = JSON.parse(resB.body);
  assert.equal(bodyB.plan, 'free');
  assert.deepEqual(bodyB.harness.features, []);
  assert.ok(!bodyB.last_30_days.some((r) => r.endpoint === 'dfs/pack-a-endpoint'));
  assert.ok(!bodyB.recent_activity.some((r) => r.summary_text === 'Seeded activity for A'));
});

test('ROS plan page renders the new catalog for the owner', skip, async () => {
  const browser = createBrowser(app, { cookie: cookieFor(a) });
  const res = await browser.get(`/ros/settings/plan?project=${projectA}`);
  assert.equal(res.statusCode, 200, res.body.slice(0, 400));
  assert.match(res.body, /Harness \+ Brain/);
  assert.match(res.body, /\$299/);
  assert.match(res.body, />Tools</);
  assert.match(res.body, />Harness</);
});

test('classic plan page shows the new labels and the brain row while the flag is on', skip, async () => {
  const browser = createBrowser(app, { cookie: cookieFor(a) });
  const res = await browser.get('/settings/plan');
  assert.equal(res.statusCode, 200, res.body.slice(0, 400));
  assert.match(res.body, /Harness \+ Brain/);
  assert.match(res.body, /<td>Tools<\/td>/);
});
