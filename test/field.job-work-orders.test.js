// test/field.job-work-orders.test.js - Roofr lane L4 (RX-w1-37): the Work orders panel on the job page. The panel lists this job's
// work orders only, a status change from it goes through the existing /field/work-orders action and returns to the job page,
// and a login without jobs.edit cannot change a status. Needs the test database. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const wo = await import('../src/field/work-orders.js');
const jwo = await import('../src/field/job-work-orders.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { userId, b, scope: { workspaceId, projectId, userId }, projectId };
}
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, ...client(userId, workspaceId, p.insertId) };
}
async function login(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
const panel = async (c, job) => {
  const r = await c.b.get(`/field/job?format=json&project=${c.projectId}&job=${job.id}`);
  assert.equal(r.statusCode, 200, r.body);
  return r.json().extra.job_work_orders;
};
const newJob = (t, name, addr) => field.createJobTx(t.scope, { customer_name: name, address: addr });

test("the job page panel lists this job's work orders only, from this workspace", async () => {
  const t = await tenant(); const other = await tenant('other@example.com');
  const j1 = await newJob(t, 'Jo Juniper', '1 Fake Rd, Testville KY');
  const j2 = await newJob(t, 'Kit Kale', '2 Fake Rd, Testville KY');
  const oj = await newJob(other, 'Olive Oak', '3 Fake Rd, Testville KY');
  const crew = await wo.createCrew(t.scope, { name: 'Crew A' });
  const a = await wo.createWorkOrder(t.scope, { job_id: String(j1.id), crew_id: String(crew.id), title: 'Tear-off', scheduled_start: '2027-03-01T08:00' });
  await wo.createWorkOrder(t.scope, { job_id: String(j1.id), title: 'Gutters' });
  await wo.createWorkOrder(t.scope, { job_id: String(j2.id), title: 'Other job order' });
  await wo.createWorkOrder(other.scope, { job_id: String(oj.id), title: 'Other workspace order' });

  const p = await panel(t, j1);
  assert.deepEqual(p.rows.map(r => r.title).sort(), ['Gutters', 'Tear-off']);
  const tear = p.rows.find(r => r.id === a.id);
  assert.equal(tear.assignee, 'Crew A'); assert.equal(tear.scheduled, '2027-03-01'); assert.equal(tear.status, 'draft');
  assert.equal(p.can_edit, true); assert.deepEqual(p.statuses, wo.WO_STATUSES);
  assert.equal(jwo.panelRow({ id: 1, status: 'draft', crew_lead: { name: 'Lee Lead' }, crew_name: 'Crew A' }).assignee, 'Lee Lead');
  assert.equal(jwo.panelRow({ id: 1, status: 'done' }).can_delete, false);

  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${j1.id}`)).body;
  assert.match(html, /id="job-work-orders"/);
  assert.ok(html.includes('Tear-off') && html.includes('Gutters'));
  assert.ok(!html.includes('Other job order') && !html.includes('Other workspace order'));
  assert.match(html, /name="back_job" value="\d+"/);
  assert.match(html, /work-order\.pdf\?project=/);
});

test('a job with no work orders shows the empty line and the new work order action', async () => {
  const t = await tenant();
  const j = await newJob(t, 'Jo Juniper', '1 Fake Rd, Testville KY');
  assert.deepEqual((await panel(t, j)).rows, []);
  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${j.id}`)).body;
  assert.match(html, /No work orders on this job yet/);
  assert.ok(html.includes(`/field/work-orders?project=${t.projectId}&amp;job=${j.id}#new-work-order`));
});

test('a status change from the panel runs the existing action (log, revision) and returns to the job page', async () => {
  const t = await tenant();
  const j = await newJob(t, 'Jo Juniper', '1 Fake Rd, Testville KY');
  const crew = await wo.createCrew(t.scope, { name: 'Crew A' });
  const made = await wo.createWorkOrder(t.scope, { job_id: String(j.id), crew_id: String(crew.id), title: 'Tear-off' });
  const res = await t.b.post(`/field/work-orders?project=${t.projectId}`, { action: 'set-wo-status', work_order_id: String(made.id), revision: '1', status: 'dispatched', back_job: String(j.id) });
  assert.equal(res.statusCode, 302, res.body);
  assert.equal(res.headers.location, `/field/job?project=${t.projectId}&job=${j.id}&tab=overview&saved=set-wo-status#job-work-orders`);
  const row = await one('SELECT status, revision FROM field_work_orders WHERE id=?', [made.id]);
  assert.equal(row.status, 'dispatched'); assert.equal(Number(row.revision), 2);
  const log = await q('SELECT said FROM field_log WHERE job_id=? AND kind=?', [j.id, 'work_order']);
  assert.ok(log.some(l => l.said.includes(`Work order #${made.id}`) && l.said.includes('Draft -> Sent')), 'the same job log line the work orders page writes');
  assert.equal((await panel(t, j)).rows[0].status, 'dispatched');
  // Delete from the panel also returns to the job page.
  const del = await t.b.post(`/field/work-orders?project=${t.projectId}`, { action: 'remove-wo', work_order_id: String(made.id), back_job: String(j.id) });
  assert.equal(del.statusCode, 302, del.body); assert.match(String(del.headers.location), /^\/field\/job\?/);
  assert.equal((await panel(t, j)).rows.length, 0);
  // A bad back_job is ignored: the usual work orders page.
  const m2 = await wo.createWorkOrder(t.scope, { job_id: String(j.id), title: 'Second' });
  const odd = await t.b.post(`/field/work-orders?project=${t.projectId}`, { action: 'set-wo-status', work_order_id: String(m2.id), revision: '1', status: 'canceled', back_job: 'https://evil.example' });
  assert.match(String(odd.headers.location), /^\/field\/work-orders\?/);
});

test('a login without jobs.edit sees the status as text and cannot change it', async () => {
  const t = await tenant();
  const j = await newJob(t, 'Jo Juniper', '1 Fake Rd, Testville KY');
  const made = await wo.createWorkOrder(t.scope, { job_id: String(j.id), title: 'Tear-off' });
  const viewer = await login(t, 'viewer@example.com', ['jobs.view']);
  const p = await panel(viewer, j);
  assert.equal(p.can_edit, false); assert.equal(p.rows.length, 1);
  const html = (await viewer.b.get(`/field/job?project=${t.projectId}&job=${j.id}`)).body;
  assert.ok(html.includes('id="job-work-orders"') && !html.includes('value="set-wo-status"'), 'no picker for a viewer');
  const res = await viewer.b.post(`/field/work-orders?project=${t.projectId}`, { action: 'set-wo-status', work_order_id: String(made.id), revision: '1', status: 'dispatched', back_job: String(j.id) });
  assert.equal(res.statusCode, 403, res.body);
  assert.equal((await one('SELECT status FROM field_work_orders WHERE id=?', [made.id])).status, 'draft');
  const gone = await viewer.b.post(`/field/work-orders?project=${t.projectId}`, { action: 'remove-wo', work_order_id: String(made.id), back_job: String(j.id) });
  assert.equal(gone.statusCode, 403, gone.body);
});

test('a login without money.view sees "$" amounts in work order titles masked, as on the work orders page', async () => {
  const t = await tenant();
  const j = await newJob(t, 'Mo Maple', '2 Fake Rd, Testville KY');
  await wo.createWorkOrder(t.scope, { job_id: String(j.id), title: 'Tear-off $4,200 crew bonus' });
  const viewer = await login(t, 'nomoney@example.com', ['jobs.view']);
  const p = await panel(viewer, j);
  assert.equal(p.rows.length, 1);
  assert.ok(!p.rows[0].title.includes('4,200'), p.rows[0].title);
  assert.equal(p.rows[0].title, team.maskMoneyText('Tear-off $4,200 crew bonus'));
});
