// test/ros.job-start-invoice.db.test.js - ROS job Start invoice (owner ask, Dec 14).
// Proves store.startJobInvoice creates a real draft CRM invoice document
// linked to the job, is idempotent (a second tap reuses the same invoice),
// and stays inside the caller's project scope.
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
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `jobstart${setupSeq}@example.com`, password: 'longenough123', workspaceName: `Job Start WS ${setupSeq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Start Biz', 'job-start.example']);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const store = createRosStoreAdapter(scope);
  return { scope, store, workspaceId, projectId: p.insertId };
}

async function seedJob(t) {
  const job = await fieldStore.createJobTx(t.scope, {
    customer_name: 'Casey Customer', customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY', description: 'Roof repair',
    price: '1000.00', status: 'Needs Bid',
  });
  const row = await one('SELECT id, contact_id FROM field_jobs WHERE id=?', [job.id]);
  return { id: Number(job.id), contact_id: row?.contact_id };
}

test('startJobInvoice creates a draft invoice document linked to the job', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const out = await t.store.startJobInvoice({ project: t.projectId, job_id: job.id });
  assert.equal(out.existing, false);
  assert.ok(Number.isInteger(out.invoice_id) && out.invoice_id > 0);
  const doc = await one('SELECT * FROM crm_documents WHERE id=?', [out.invoice_id]);
  assert.equal(doc.kind, 'invoice');
  assert.equal(doc.status, 'draft');
  assert.equal(Number(doc.field_job_id), job.id);
  assert.equal(Number(doc.contact_id), Number(job.contact_id));
  assert.equal(Number(doc.workspace_id), t.workspaceId);
  assert.equal(Number(doc.project_id), t.projectId);
  const params = { projectId: t.projectId, jobId: job.id };
  const view = await createRosStoreAdapter({ ...t.scope, canStartInvoice: true }).getJobDetail(params);
  assert.equal(Number(view.draft_invoice_id), out.invoice_id);
  assert.deepEqual(view.invoices, []);
  assert.equal((await t.store.getJobDetail(params)).draft_invoice_id, null);
});

test('startJobInvoice is idempotent: a second tap reuses the same invoice', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const first = await t.store.startJobInvoice({ project: t.projectId, job_id: job.id });
  const second = await t.store.startJobInvoice({ project: t.projectId, job_id: job.id });
  assert.equal(second.existing, true);
  assert.equal(second.invoice_id, first.invoice_id);
  const count = await one("SELECT COUNT(*) AS n FROM crm_documents WHERE workspace_id=? AND project_id=? AND field_job_id=? AND kind='invoice'",
    [t.workspaceId, t.projectId, job.id]);
  assert.equal(Number(count.n), 1);
});

test('startJobInvoice refuses a job from another project', async () => {
  const t = await setup();
  const other = await setup();
  const job = await seedJob(t);
  await assert.rejects(
    () => other.store.startJobInvoice({ project: other.projectId, job_id: job.id }),
    (err) => Number(err.statusCode) === 404
  );
});
