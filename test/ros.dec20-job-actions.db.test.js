// ROS parity (Dec 20, 2026): Move to trash, Archive and Change customer for the ROS job screens.
// Before this lane ROS had none of them (audit P1/P2 + item 5 parity). The endpoints ride the same
// field stores the Classic job page uses — jobs-org trashJob / field.archiveJob /
// field.changeCustomer — so a paid job refuses with a 409 here too, a same-person change refuses,
// and the audit note lands in the job's note stream.
process.env.ROS_FULL_SUITE = '1'; // before src/config.js loads (helpers/app import lazily below)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { buildApp } = await import('../src/app.js');
const fieldStore = await import('../src/field/store.js');
const suite = await import('../src/ros/ros-jobs-suite.js');

let app; let browser; let scope; let projectId;
before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'rosdec20@example.com', password: 'longenough123', workspaceName: 'ROS Dec20 WS' });
  await setWorkspaceApps(workspaceId, ['field', 'crm', 'books']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'ROS Dec20 Co', 'ros-dec20.example']);
  projectId = p.insertId;
  scope = { workspaceId, projectId, userId, role: 'owner' };
  app = await buildApp({ logger: false });
  browser = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 })}` });
});
after(async () => { await app?.close(); await closePool(); });

const post = (path, payload) => browser.post(path, payload, { 'content-type': 'application/json' });

test('validators: trash/archive need confirmation; customer needs a target', () => {
  assert.equal(suite.validateJobTrashPayload({ job_id: 1, project: 2 }).valid, false);
  assert.equal(suite.validateJobTrashPayload({ job_id: 1, project: 2, confirmed: true }).valid, true);
  assert.equal(suite.validateJobArchivePayload({ job_id: 1, project: 2, confirmed: true }).valid, true);
  assert.equal(suite.validateJobCustomerPayload({ job_id: 1, project: 2 }).valid, false);
  assert.equal(suite.validateJobCustomerPayload({ job_id: 1, project: 2, contact_id: 9 }).valid, true);
  assert.equal(suite.validateJobCustomerPayload({ job_id: 1, project: 2, customer_name: 'New Name' }).valid, true);
});

test('trash endpoint trashes through jobs-org and the job leaves the board reads', async () => {
  const job = await fieldStore.createJobTx(scope, { customer_name: 'Trash Me' });
  const refused = await post(`/api/ros/v2/jobs/${job.id}/trash`, { project: projectId });
  assert.equal(refused.statusCode, 400, 'unconfirmed trash is refused');
  const res = await post(`/api/ros/v2/jobs/${job.id}/trash`, { project: projectId, confirmed: true });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().ok, true);
  const row = await one('SELECT deleted_at FROM field_jobs WHERE id=?', [job.id]);
  assert.ok(row.deleted_at, 'deleted_at set');
});

test('archive endpoint archives through field.archiveJob', async () => {
  const job = await fieldStore.createJobTx(scope, { customer_name: 'Archive Me' });
  const res = await post(`/api/ros/v2/jobs/${job.id}/archive`, { project: projectId, confirmed: true });
  assert.equal(res.statusCode, 200, res.body);
  const row = await one('SELECT archived_at FROM field_jobs WHERE id=?', [job.id]);
  assert.ok(row.archived_at, 'archived_at set');
});

test('unarchive endpoint restores an archived job (bulk Archive is no longer one-way)', async () => {
  const job = await fieldStore.createJobTx(scope, { customer_name: 'Archive Then Restore' });
  await fieldStore.archiveJob(scope, { job_id: job.id });
  const res = await post(`/api/ros/v2/jobs/${job.id}/unarchive`, { project: projectId, confirmed: true });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().unarchived, true);
  const row = await one('SELECT archived_at FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(row.archived_at, null, 'archived_at cleared');
  const again = await post(`/api/ros/v2/jobs/${job.id}/unarchive`, { project: projectId, confirmed: true });
  assert.equal(again.statusCode, 409, 'restoring a live job refuses');
});

test('customer endpoint reassigns, writes the audit note, and refuses the same person with its message', async () => {
  const crm = await import('../src/crm/store.js');
  const real = await crm.createContactTx(scope, { name: 'Actual Client', email: 'actual@example.com' });
  const job = await fieldStore.createJobTx(scope, { customer_name: 'Lead Sub' });
  const res = await post(`/api/ros/v2/jobs/${job.id}/customer`, { project: projectId, contact_id: real.id });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().customer_name, 'Actual Client');
  const rec = await fieldStore.readJob(scope, job.id);
  assert.equal(rec.job.customer_name, 'Actual Client');
  assert.ok(rec.log.some(l => /Customer: Lead Sub → Actual Client/.test(l.said || '')), 'the Job Log entry records the change (Customer: A → B)');

  const again = await post(`/api/ros/v2/jobs/${job.id}/customer`, { project: projectId, contact_id: real.id });
  assert.equal(again.statusCode, 409, again.body);
  assert.match(again.body, /already this job's customer/);

  const search = await browser.get(`/api/ros/v2/jobs/${job.id}/customers?project=${projectId}&q=actual`);
  assert.equal(search.statusCode, 200);
  assert.ok(search.json().customers.some(c => c.name === 'Actual Client'), 'picker search finds the contact');
});

test('ROS job pages render the new controls (card peek + detail)', async () => {
  const job = await fieldStore.createJobTx(scope, { customer_name: 'Render Ros' });
  const list = await browser.get(`/ros/jobs?project=${projectId}`);
  assert.equal(list.statusCode, 200, list.body.slice(0, 200));
  assert.match(list.body, /data-ros-note-form/, 'peek carries the note composer');
  assert.match(list.body, /data-ros-customer-form/, 'peek carries change customer');
  assert.match(list.body, /data-ros-danger-btn data-action="trash"/, 'peek carries move to trash');
  assert.match(list.body, /data-ros-danger-btn data-action="archive"/, 'peek carries archive');

  const detail = await browser.get(`/ros/jobs/${job.id}?project=${projectId}`);
  assert.equal(detail.statusCode, 200, detail.body.slice(0, 200));
  assert.match(detail.body, /data-ros-customer-form/, 'detail carries change customer');
  assert.match(detail.body, /data-ros-danger-btn data-action="trash"/, 'detail carries move to trash');
  assert.match(detail.body, /data-ros-notes-list|data-ros-notes-empty/, 'detail notes list is refresh-addressable (D6)');
});
