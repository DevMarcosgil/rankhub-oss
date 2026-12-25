// test/r12-jobs.workers.test.js — round 12 track 2, BUG-057 (worker half): Timesheets "Delete" removes a worker nothing
// points at (Job Log line written); a worker with time, a commission, a work order of its login's crew or a job
// assignment of its login is refused with the reason and keeps Deactivate. Needs time.edit. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, act, must, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS workers' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'workers.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
const exists = async id => !!(await one('SELECT id FROM field_workers WHERE id=?', [id]));

test('BUG-057: an unused worker is deleted (Job Log line); a used one is refused with the reason and stays', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Wren Worker', address: '1 Fake St' });
  const unused = await t.must('timesheets', { action: 'add-worker', name: 'Typo Tom', rate: '20' });
  const timed = await t.must('timesheets', { action: 'add-worker', name: 'Busy Bea', rate: '20' });
  await t.must('job', { action: 'add-time', job_id: job.id, worker_id: timed.id, date: '2026-09-29', start: '08:00', end: '10:00' });
  // A reminder for the unused worker goes with it.
  await q("INSERT INTO field_time_reminders (workspace_id, project_id, worker_id, kind, at_time) VALUES (?,?,?,'clock_out','17:00:00')", [t.workspaceId, t.projectId, unused.id]);

  const refused = await t.act('timesheets', { action: 'delete-worker', worker_id: timed.id });
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.json().error, /Busy Bea cannot be deleted: 1 time entry on jobs/);
  assert.match(refused.json().error, /Deactivate instead/);
  assert.ok(await exists(timed.id), 'the used worker stays');

  await t.must('timesheets', { action: 'delete-worker', worker_id: unused.id });
  assert.equal(await exists(unused.id), false, 'the unused worker is gone');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_time_reminders WHERE worker_id=?', [unused.id])).n), 0);
  const log = await one("SELECT said, job_id FROM field_log WHERE said LIKE 'Worker deleted:%'");
  assert.match(log.said, /Worker deleted: Typo Tom/);
  assert.equal(log.job_id, null);

  // The Timesheets page offers Delete beside Deactivate.
  const html = await t.b.get(`/field/timesheets?project=${t.projectId}`);
  assert.match(html.body, /name="action" value="delete-worker"/);
  assert.match(html.body, /name="action" value="deactivate-worker"/);
});

test('BUG-057: commissions, a crew work order or a job assignment of the linked login also block the delete', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Cara Comm', address: '2 Fake St' });
  const rep = await t.must('timesheets', { action: 'add-worker', name: 'Rex Rep' });
  await q('INSERT INTO field_commission_plans (workspace_id, project_id, name, basis, rate_bp) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 'Plan', 'price', 500]);
  const plan = await one('SELECT id FROM field_commission_plans WHERE workspace_id=?', [t.workspaceId]);
  await q('INSERT INTO field_commissions (workspace_id, project_id, job_id, worker_id, plan_id, basis_cents, computed_cents) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, job.id, rep.id, plan.id, 100000, 5000]);
  const r1 = await t.act('timesheets', { action: 'delete-worker', worker_id: rep.id });
  assert.equal(r1.statusCode, 409);
  assert.match(r1.json().error, /1 commission\b/);

  // A worker tied to a login: that login's job assignment and its crew's work order block it.
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Cy Crew', 'member']);
  const linked = await t.must('timesheets', { action: 'add-worker', name: 'Cy Crew' });
  await q('UPDATE field_workers SET user_id=? WHERE id=?', [u.insertId, linked.id]);
  await team.assign(t.scope, { job_id: job.id, user_id: u.insertId });
  const crew = await q('INSERT INTO field_crews (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Roof crew']);
  await q('INSERT INTO field_crew_members (workspace_id, project_id, crew_id, user_id, name) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, crew.insertId, u.insertId, 'Cy Crew']);
  await q('INSERT INTO field_work_orders (workspace_id, project_id, job_id, crew_id, title) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, job.id, crew.insertId, 'Tear off']);
  const r2 = await t.act('timesheets', { action: 'delete-worker', worker_id: linked.id });
  assert.equal(r2.statusCode, 409);
  assert.match(r2.json().error, /1 job assignment of the linked login, 1 work order of a crew the linked login is in/);
  assert.ok(await exists(linked.id));
});

test('BUG-057: deleting a worker needs time.edit; another project\'s worker is not found', async () => {
  const t = await tenant();
  const w = await t.must('timesheets', { action: 'add-worker', name: 'Vic View' });
  const viewer = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'view@example.com', hashPassword('longenough123'), 'Val Viewer', 'member']);
  const role = await team.createRole(t.scope, { name: 'Viewer', permissions: ['jobs.view'] });
  await team.setUserRole(t.scope, { user_id: viewer.insertId, role_id: role.id });
  const v = client(viewer.insertId, t.workspaceId, t.projectId);
  const denied = await v.act('timesheets', { action: 'delete-worker', worker_id: w.id });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.ok(await exists(w.id));
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other', 'other.example']);
  const o = client(t.userId, t.workspaceId, other.insertId);
  assert.equal((await o.act('timesheets', { action: 'delete-worker', worker_id: w.id })).statusCode, 404);
  assert.ok(await exists(w.id));
});
