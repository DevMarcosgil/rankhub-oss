// Roofr L5 review, round 3 (2026-11-27): Speed to lead leaves out property work, finds a status renamed twice; a bulk
// edit writes one line per real change; 8 jobs trashed at once do not hang the 6-connection pool. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const field = await import('../src/field/store.js');
const boards = await import('../src/field/boards.js');
const reports = await import('../src/field/reports.js');
const crm = await import('../src/crm/store.js');
const pm = await import('../src/pm/properties.js');
const seeds = await import('../src/pm/seeds.js');
const ins = await import('../src/pm/inspections.js');
const { performanceData } = await import('../src/field/performance.js');
const org = await import('../src/field/jobs-org.js');

before(() => assert.ok(ok, 'test database must be available'));
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

async function tenant(email, apps) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  if (apps) await setWorkspaceApps(workspaceId, apps, { source: 'owner' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, projectId: p.insertId, userId, role: 'owner' };
}
const speed = async a => { const s = (await performanceData(a, { range: 'last_3_months' })).period.speed_to_lead; return { jobs: s.jobs, waiting: s.waiting }; };


const linesAfter = async (jobId, from) => (await q('SELECT kind, said FROM field_log WHERE job_id=? AND id>? ORDER BY id', [jobId, from])).map(r => [r.kind, r.said]);
const lastLogId = async jobId => Number((await q('SELECT COALESCE(MAX(id),0) AS n FROM field_log WHERE job_id=?', [jobId]))[0].n);

test("a roofer's own board for job type Inspection still counts its leads", async () => {
  const a = await tenant('r3-p1@example.com');
  await field.listStatuses(a);
  await boards.createWorkflow(a, { name: 'Roof inspections', job_type: 'Inspection' });
  await field.createJobTx(a, { customer_name: 'Free Inspection Lead', type: 'Inspection' });
  assert.deepEqual(await speed(a), { jobs: 0, waiting: 1 });
});

test('a property inspection job (on a property, Default board) is not a sales lead', async () => {
  const a = await tenant('r3-p2@example.com', ['pm']);
  await seeds.seedPropertyManagement(a);
  const p = await pm.createProperty(a, { name: 'Sample Duplex', unit_labels: 'A', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const owner = await crm.createContactTx(a, { name: 'Olive Owner', email: 'olive.owner@example.com' });
  await pm.addOwner(a, { property_id: p.id, contact_id: owner.id, pct: '100' });
  const units = (await pm.readProperty(a, p.id)).units;
  await ins.scheduleInspection(a, { unit_id: units[0].id, kind: 'move_in', performed_on: '2026-09-01' });
  assert.deepEqual(await speed(a), { jobs: 0, waiting: 0 });
});

test('a status-only bulk edit into Completed writes one status line (the stamped date rides with it)', async () => {
  const a = await tenant('r3-p3@example.com');
  await field.listStatuses(a);
  const j = await field.createJobTx(a, { customer_name: 'Bulk Done' });
  await field.moveJob(a, { job_id: j.id, status: 'In Progress', expected_status: 'Needs Bid' });
  const cur = (await q('SELECT revision FROM field_jobs WHERE id=?', [j.id]))[0];
  const from = await lastLogId(j.id);
  await reports.bulkEditJobs(a, { items: [`${j.id}:${cur.revision}`], status: 'Completed' });
  assert.deepEqual(await linesAfter(j.id, from), [['status', 'Status: In Progress → Completed']]);
  assert.ok((await q('SELECT date_completed FROM field_jobs WHERE id=?', [j.id]))[0].date_completed, 'Date Completed is still stamped');
});

test('a bulk edit naming the same Sales Rep in another case does not log a change', async () => {
  const a = await tenant('r3-p4@example.com');
  await field.listStatuses(a);
  const j = await field.createJobTx(a, { customer_name: 'Bulk Case', sales_rep: 'Sam Rep' });
  const cur = (await q('SELECT revision FROM field_jobs WHERE id=?', [j.id]))[0];
  const from = await lastLogId(j.id);
  await reports.bulkEditJobs(a, { items: [`${j.id}:${cur.revision}`], status: 'Sold', sales_rep: 'sam rep' });
  assert.equal((await q('SELECT sales_rep FROM field_jobs WHERE id=?', [j.id]))[0].sales_rep, 'Sam Rep');
  assert.deepEqual(await linesAfter(j.id, from), [['status', 'Status: Needs Bid → Sold']]);
});

test('a custom first status renamed twice still counts the lead that left it', async () => {
  const a = await tenant('r3-p5@example.com');
  await field.listStatuses(a);
  const wf = (await boards.listWorkflows(a))[0];
  const st = await boards.addStatus(a, { workflow_id: wf.id, label: 'New lead', kind: 'open', journey_step: 'new_lead' });
  await boards.moveStatus(a, { status_id: st.id, order: String(st.id) });
  await boards.updateStatus(a, { status_id: st.id, label: 'Fresh lead' });
  const j = await field.createJobTx(a, { customer_name: 'Twice' });
  assert.equal(j.status, 'Fresh lead');
  await field.moveJob(a, { job_id: j.id, status: 'Needs Bid', expected_status: 'Fresh lead' });
  // Incoming is a seeded roofing stage. This custom stage must have a distinct label.
  await boards.updateStatus(a, { status_id: st.id, label: 'Referral received' });
  assert.deepEqual(await speed(a), { jobs: 1, waiting: 0 });
});

test('eight jobs moved to the trash at once finish (pool has 6)', async () => {
  const a = await tenant('r3-trash@example.com');
  const jobs = [];
  for (let i = 0; i < 8; i++) jobs.push(await field.createJobTx({ ...a }, { customer_name: `Trash ${i}` }));
  const done = await Promise.race([
    Promise.all(jobs.map(j => org.trashJob({ ...a }, { job_id: j.id }))),
    new Promise((_, rej) => setTimeout(() => rej(new Error('trashing hung')), 30000)),
  ]);
  assert.equal(done.length, 8);
});
