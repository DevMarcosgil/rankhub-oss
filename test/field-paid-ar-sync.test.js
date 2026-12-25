// Paid ↔ A/R sync: moving a job to Paid on the board settles its open A/R lines in full; paying every A/R line moves
// the job to Paid; marking a line unpaid on a Paid job moves it back to Invoiced. Lines with no amount are left alone,
// and another workspace's A/R is never touched.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const fstore = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

async function world(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['field', 'books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Jobs', `${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { s: { workspaceId, projectId, userId }, projectId, workspaceId, b };
}
const paidOf = async (id) => Number((await one('SELECT paid_cents FROM field_ar WHERE id=?', [id])).paid_cents);
const statusOf = async (id) => (await one('SELECT status FROM field_jobs WHERE id=?', [id])).status;

test('board → A/R: moving a job to Paid marks its open A/R lines paid in full', async () => {
  const t = await world('board-paid@example.com');
  const other = await world('other-ws@example.com');
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  const a1 = await fstore.addAr(t.s, { job_id: job.id, amount: '100.00', paid: '0', invoice_date: '2026-04-01', invoice_no: 'AR-1' });
  const a2 = await fstore.addAr(t.s, { job_id: job.id, amount: '50.00', paid: '20.00', invoice_date: '2026-04-02', invoice_no: 'AR-2' });
  const otherJob = await fstore.createJobTx(other.s, { customer_name: 'Bo Ray' });
  const foreign = await fstore.addAr(other.s, { job_id: otherJob.id, amount: '75.00', paid: '0', invoice_date: '2026-04-01', invoice_no: 'X-1' });

  const moved = await t.b.post(`/field/job?format=json&project=${t.projectId}&job=${job.id}`, { action: 'move', job_id: String(job.id), status: 'Paid', expected_status: job.status });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(await statusOf(job.id), 'Paid');
  assert.equal(await paidOf(a1.id), 10000);
  assert.equal(await paidOf(a2.id), 5000);
  assert.equal(await paidOf(foreign.id), 0, 'another workspace is untouched');
  const said = await q("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'A/R:%job moved to Paid%'", [job.id]);
  assert.equal(said.length, 2);
});

test('A/R → board: paying every line moves the job to Paid; undoing one on a Paid job moves it back to Invoiced', async () => {
  const t = await world('ar-paid@example.com');
  const job = await fstore.createJobTx(t.s, { customer_name: 'Cy Doe' });
  const start = await statusOf(job.id);
  const a1 = await fstore.addAr(t.s, { job_id: job.id, amount: '100.00', paid: '0', invoice_date: '2026-04-01', invoice_no: 'AR-1' });
  const a2 = await fstore.addAr(t.s, { job_id: job.id, amount: '40.00', paid: '0', invoice_date: '2026-04-02', invoice_no: 'AR-2' });

  await fstore.markArPaid(t.s, { id: a1.id });
  assert.equal(await statusOf(job.id), start, 'one of two lines paid: the job stays where it was');
  await fstore.markArPaid(t.s, { id: a2.id, paid: '10.00' });
  assert.equal(await statusOf(job.id), start, 'a partial payment is not paid');

  const full = await t.b.post(`/books/receivables?format=json&project=${t.projectId}&state=all`, { action: 'mark-ar-paid', id: String(a2.id) });
  assert.equal(full.statusCode, 200, full.body);
  assert.equal(await statusOf(job.id), 'Paid');
  const log = await one("SELECT said FROM field_log WHERE job_id=? AND kind='status' ORDER BY id DESC LIMIT 1", [job.id]);
  assert.match(log.said, /→ Paid \(all A\/R paid\)/);

  await fstore.markArPaid(t.s, { id: a1.id, unpaid: true });
  assert.equal(await statusOf(job.id), 'Invoiced');
  assert.equal(await paidOf(a2.id), 4000, 'moving back to Invoiced does not undo the other payment');
});
