// test/ros.job-status.db.test.js - ROS Jobs status switcher (2026-12-12).
// Marcos: "in ros under jobs i cant switch statuses to submitted and
// completed etc". The adapter gains setJobStatus: a free move to any
// canonical board status, guarded by the status the caller saw (409 on a
// stale screen), plus the peek data (description/type) on listJobs rows.
//   node --test test/ros.job-status.db.test.js   (own test database)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const fieldStore = await import('../src/field/store.js');
const { createRosStoreAdapter } = await import('../src/ros/ros-store-adapter.js');

before(async () => { assert.ok(ok, 'test database must be available'); await resetTables(); });
after(async () => { await closePool(); });

let setupSeq = 0;
async function setup() {
  setupSeq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `rosstatus${setupSeq}@example.com`, password: 'longenough123', workspaceName: `ROS Status WS ${setupSeq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Status Biz', 'ros-status.example']);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const store = createRosStoreAdapter(scope);
  return { scope, store, workspaceId, projectId: p.insertId };
}

async function seedJob(t, over = {}) {
  return fieldStore.createJobTx(t.scope, {
    customer_name: 'Casey Customer', customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY', description: 'Replace the pipe boot and reseal the vent stack.',
    price: '1000.00', status: 'Needs Bid', ...over,
  });
}

test('setJobStatus moves a job to Bid Submitted and the board read-back agrees', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const moved = await t.store.setJobStatus({ job_id: job.id, project: t.projectId, status: 'Bid Submitted', expected_status: 'Needs Bid' });
  assert.equal(moved.status, 'Bid Submitted');
  assert.equal(moved.stage, 'bid_submitted');
  const row = await one('SELECT status FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(row.status, 'Bid Submitted');
});

test('setJobStatus is a free move: Needs Bid straight to Completed', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const moved = await t.store.setJobStatus({ job_id: job.id, project: t.projectId, status: 'Completed', expected_status: 'Needs Bid' });
  assert.equal(moved.status, 'Completed');
});

test('setJobStatus refuses a stale screen (409) and does not move the job', async () => {
  const t = await setup();
  const job = await seedJob(t);
  await t.store.setJobStatus({ job_id: job.id, project: t.projectId, status: 'Scheduled', expected_status: 'Needs Bid' });
  await assert.rejects(
    () => t.store.setJobStatus({ job_id: job.id, project: t.projectId, status: 'Paid', expected_status: 'Needs Bid' }),
    /just moved to Scheduled/,
  );
  const row = await one('SELECT status FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(row.status, 'Scheduled');
});

test('setJobStatus to the current status is a no-op success', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const same = await t.store.setJobStatus({ job_id: job.id, project: t.projectId, status: 'Needs Bid', expected_status: 'Needs Bid' });
  assert.equal(same.status, 'Needs Bid');
});

test('setJobStatus rejects a status that is not on the board', async () => {
  const t = await setup();
  const job = await seedJob(t);
  await assert.rejects(
    () => t.store.setJobStatus({ job_id: job.id, project: t.projectId, status: 'Almost Done', expected_status: 'Needs Bid' }),
    /Unknown job status/,
  );
});

test('listJobs rows carry the peek data (description, phone, address)', async () => {
  const t = await setup();
  await seedJob(t);
  const rows = await t.store.listJobs({ projectId: t.projectId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].description, 'Replace the pipe boot and reseal the vent stack.');
  assert.equal(rows[0].phone, '859-555-0100');
  assert.equal(rows[0].address, '12 Main St, Richmond, KY');
});
