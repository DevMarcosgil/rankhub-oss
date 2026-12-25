// test/crm.kw-wave23-goals.db.test.js - KW Wave 2 F6: CRM goal targets (actual vs target).
// Failing-first proof from the sketch: a goal with target 10 against a fixture of 4 won
// deals renders 40% and the correct pace delta. Actuals come from the tables that already
// hold the work — opportunities won, contacts created, crm_activity rows. Invented data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const goals = await import('../src/crm/goals.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const pipe = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [workspaceId, projectId, 'Sales']);
  const stage = await q('INSERT INTO crm_stages (workspace_id, pipeline_id, name, kind, position) VALUES (?,?,?,?,?)', [workspaceId, Number(pipe.insertId), 'Open', 'open', 0]);
  return { workspaceId, projectId, userId, scope, stageId: Number(stage.insertId) };
}
async function wonDeal(t, cents, whenSql) {
  const c = await tx((db) => createContact(db, t.scope, { name: `Buyer ${Math.random()}`, email: `b${Math.random()}@example.com` }));
  const o = await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status, closed_at) VALUES (?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, c.id, t.stageId, 'Deal', cents, 'won', whenSql]);
  return Number(o.insertId);
}
const iso = (d) => d.toISOString().slice(0, 10);

test('deals_won: 4 won in the period against a target of 10 reads 40%', async () => {
  const t = await tenant('f6-deals@example.com');
  const now = new Date();
  for (let i = 0; i < 4; i++) await wonDeal(t, 100_00, now);
  // One won deal last month and one still open must not count.
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 15);
  await wonDeal(t, 100_00, lastMonth);
  const c = await tx((db) => createContact(db, t.scope, { name: 'Open One', email: 'open@example.com' }));
  await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, c.id, t.stageId, 'Open deal', 500_00, 'open']);
  const g = await goals.createGoal(t.scope, { metric: 'deals_won', target: 10, period_type: 'month' });
  const [row] = await goals.listGoals(t.scope);
  assert.equal(Number(row.id), Number(g.id));
  assert.equal(row.actual, 4);
  assert.equal(row.pct, 40);
});

test('pace: a third through the period, expected-by-now is a third of the target', async () => {
  const t = await tenant('f6-pace@example.com');
  const start = new Date(Date.now() - 10 * 86400000);
  const end = new Date(Date.now() + 20 * 86400000);
  for (let i = 0; i < 4; i++) await wonDeal(t, 100_00, new Date());
  const g = await goals.createGoal(t.scope, { metric: 'deals_won', target: 30, starts_on: iso(start), ends_on: iso(end) });
  const [row] = await goals.listGoals(t.scope);
  assert.equal(Number(row.id), Number(g.id));
  assert.equal(row.actual, 4);
  assert.ok(Math.abs(row.expected - 10) <= 1, `expected ~10 by now, got ${row.expected}`);
  assert.ok(row.pace_delta <= -5 && row.pace_delta >= -7, `pace delta ~-6, got ${row.pace_delta}`);
  assert.equal(row.pace, 'behind');
});

test('won_value_cents, new_contacts and activities_done read their own tables', async () => {
  const t = await tenant('f6-metrics@example.com');
  await wonDeal(t, 250_00, new Date());
  await wonDeal(t, 150_00, new Date());
  const month = { period_type: 'month' };
  await goals.createGoal(t.scope, { metric: 'won_value_cents', target: 1000_00, ...month });
  await goals.createGoal(t.scope, { metric: 'new_contacts', target: 10, ...month });
  await goals.createGoal(t.scope, { metric: 'activities_done', target: 100, ...month });
  const rows = await goals.listGoals(t.scope);
  const byMetric = Object.fromEntries(rows.map((r) => [r.metric, r]));
  assert.equal(byMetric.won_value_cents.actual, 400_00);
  assert.equal(byMetric.won_value_cents.pct, 40);
  assert.equal(byMetric.new_contacts.actual, 2, 'the two deal contacts were created this month');
  assert.ok(byMetric.activities_done.actual >= 2, 'contact.created activity rows were written this month');
});

test('goal validation: unknown metric and a zero target are refused', async () => {
  const t = await tenant('f6-valid@example.com');
  await assert.rejects(() => goals.createGoal(t.scope, { metric: 'vibes', target: 5 }), (e) => e.crm && e.statusCode === 400);
  await assert.rejects(() => goals.createGoal(t.scope, { metric: 'deals_won', target: 0 }), (e) => e.crm && e.statusCode === 400);
  await assert.rejects(() => goals.createGoal(t.scope, { metric: 'deals_won', target: 5, starts_on: '2026-12-31', ends_on: '2026-12-01' }), (e) => e.crm && e.statusCode === 400);
});
