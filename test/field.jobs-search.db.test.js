// test/field.jobs-search.db.test.js - jobs word search (Marcos, Dec 14 2026):
// typing "hvac" on the Jobs board / ROS jobs list must surface every job that
// references the word. One server-side search in field/store.listJobs feeds
// both surfaces (Classic /field/board passes ?search=, the ROS adapter passes
// args.search for /ros/jobs?q=). The match is a case-insensitive substring
// across customer_name, job_code, description, address and job type, scoped
// to the project, and it composes with the board's stage filter (the route
// runs board-view.filterJobs over the searched rows).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const fieldStore = await import('../src/field/store.js');
const bv = await import('../src/field/board-view.js');
const { createRosStoreAdapter } = await import('../src/ros/ros-store-adapter.js');

before(async () => { assert.ok(ok, 'test database must be available'); await resetTables(); });
after(async () => { await closePool(); });

let seq = 0;
async function setup() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `jobsearch${seq}@example.com`, password: 'longenough123', workspaceName: `Job Search WS ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Search Biz', 'job-search.example']);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId, role: 'owner' } };
}

const seed = (t, over = {}) => fieldStore.createJobTx(t.scope, {
  customer_name: 'Plain Customer', address: '1 Plain St, Richmond, KY',
  description: 'General work', type: 'Repair', price: '100.00', status: 'Needs Bid', ...over,
});
const ids = rows => rows.map(r => Number(r.id)).sort((a, b) => a - b);

test('search matches description and type, not just code / address / customer', async () => {
  const t = await setup();
  const byDesc = await seed(t, { description: 'Replace the HVAC rooftop unit' });
  const byType = await seed(t, { type: 'Reroof', description: 'Shingle tear off' });
  const plain = await seed(t, {});

  assert.deepEqual(ids(await fieldStore.listJobs(t.scope, { search: 'hvac' })), [Number(byDesc.id)], 'description match');
  assert.deepEqual(ids(await fieldStore.listJobs(t.scope, { search: 'reroof' })), [Number(byType.id)], 'type match');
  assert.deepEqual(ids(await fieldStore.listJobs(t.scope, { search: 'HVAC' })), [Number(byDesc.id)], 'case-insensitive');
  assert.ok(!ids(await fieldStore.listJobs(t.scope, { search: 'hvac' })).includes(Number(plain.id)), 'plain job stays out');
});

test('search still matches customer, address and job code, across every stage', async () => {
  const t = await setup();
  const byCustomer = await seed(t, { customer_name: 'Zephyr Builders' });
  const byAddress = await seed(t, { address: '44 Quail Run Rd, Lexington, KY' });
  const byDescOtherStage = await seed(t, { description: 'Second HVAC tune-up', status: 'Bid Submitted' });
  const byDesc = await seed(t, { description: 'First HVAC install' });

  assert.deepEqual(ids(await fieldStore.listJobs(t.scope, { search: 'zephyr' })), [Number(byCustomer.id)]);
  assert.deepEqual(ids(await fieldStore.listJobs(t.scope, { search: 'QUAIL' })), [Number(byAddress.id)]);
  assert.deepEqual(ids(await fieldStore.listJobs(t.scope, { search: byDesc.job_code })), [Number(byDesc.id)], 'job code match');
  const hvac = await fieldStore.listJobs(t.scope, { search: 'hvac' });
  assert.deepEqual(ids(hvac), ids([byDesc, byDescOtherStage]), 'all stages searched, not one column');
  // The board route narrows the searched rows with the stage filter: search composes with the stage view.
  const narrowed = bv.filterJobs(hvac, { stages: ['Bid Submitted'] }, { today: '2026-12-14' });
  assert.deepEqual(ids(narrowed), [Number(byDescOtherStage.id)], 'stage filter narrows search results');
});

test('search is scoped to the project and feeds the ROS jobs list', async () => {
  const t = await setup();
  const mine = await seed(t, { description: 'HVAC in this project' });
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other Biz', 'job-search-2.example']);
  const scope2 = { ...t.scope, projectId: p2.insertId };
  await seed({ scope: scope2 }, { description: 'HVAC in the other project' });

  assert.deepEqual(ids(await fieldStore.listJobs(t.scope, { search: 'hvac' })), [Number(mine.id)], 'other project never leaks in');
  const store = createRosStoreAdapter(t.scope);
  const rosRows = await store.listJobs({ projectId: t.projectId, search: 'hvac' });
  assert.deepEqual(ids(rosRows), [Number(mine.id)], 'ROS /ros/jobs?q= sees the same matches');
});
