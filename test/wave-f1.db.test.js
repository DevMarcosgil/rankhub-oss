// test/wave-f1.db.test.js — Wave F1 parity fixes (2026-12-18): B4 invoice-number collisions,
// B8 ROS-native draft invoice editing, B10 ROS job detail Field A/R merge, B18 call->job link,
// B2 job notebook surfacing. Run alone with its own TEST_DATABASE_URL (repo rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const fieldStore = await import('../src/field/store.js');
const pay = await import('../src/crm/payments.js');
const calls = await import('../src/crm/calls.js');
const cx = await import('../src/crm/contacts-extra.js');
const { createRosStoreAdapter } = await import('../src/ros/ros-store-adapter.js');
const { nativeNotes, jobNotebookNotes } = await import('../src/integrations/rankhub-notes.js');

before(async () => { assert.ok(ok, 'test database must be available'); await resetTables(); });
after(async () => { await closePool(); });

let seq = 0;
async function setup() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `f1-${seq}@example.com`, password: 'longenough123', workspaceName: `F1 WS ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'F1 Biz', `f1-${seq}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  return { scope, workspaceId, projectId, userId, store: createRosStoreAdapter(scope) };
}
async function seedJob(t, over = {}) {
  const job = await fieldStore.createJobTx(t.scope, {
    customer_name: 'Dana Sample', customer_phone: '859-555-0142',
    address: '808 Barnwood Dr', description: 'Flat roof repair', price: '1000.00', status: 'Needs Bid', ...over,
  });
  const row = await one('SELECT id, contact_id, job_code FROM field_jobs WHERE id=?', [job.id]);
  return { id: Number(job.id), contact_id: Number(row.contact_id), job_code: row.job_code };
}

test('B4: finalize never reuses a number already carried by another document', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const a = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: job.contact_id, title: 'First' });
  await pay.addLine(t.scope, { document_id: a.id, description: 'Work', quantity: 1, unit_price: 10 });
  const fa = await pay.finalize(t.scope, { document_id: a.id });
  assert.equal(fa.number, 'INV-0001');
  // An import/hand edit rewinds the counter so its next candidate is the taken INV-0001.
  await q('UPDATE crm_doc_counters SET next_number=1 WHERE project_id=? AND kind=?', [t.projectId, 'invoice']);
  const b = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: job.contact_id, title: 'Second' });
  await pay.addLine(t.scope, { document_id: b.id, description: 'Work', quantity: 1, unit_price: 20 });
  const fb = await pay.finalize(t.scope, { document_id: b.id });
  assert.equal(fb.number, 'INV-0002', 'the second invoice must skip the taken number');
});

test('B4: a Field A/R number that collides with a CRM invoice number is qualified in merged money rows', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const doc = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: job.contact_id, title: 'CRM one' });
  await pay.addLine(t.scope, { document_id: doc.id, description: 'Work', quantity: 1, unit_price: 10 });
  await pay.finalize(t.scope, { document_id: doc.id }); // INV-0001
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, amount_cents, paid_cents) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, job.id, 'INV-0001', 48500000, 48500000]);
  const money = await t.store.getMoneyData({ project: t.projectId });
  const crmRow = money.invoices.find((i) => i.source !== 'field_ar' && i.invoice_number === 'INV-0001');
  const arRow = money.invoices.find((i) => i.source === 'field_ar');
  assert.ok(crmRow, 'CRM invoice row present with its plain number');
  assert.ok(arRow, 'Field A/R row present');
  assert.match(arRow.invoice_number, /INV-0001 · A\/R/, 'the A/R row is qualified so the two INV-0001s cannot be confused');
});

test('B8+B10: ROS draft invoice is editable + issuable in ROS, and Field A/R shows on the job detail', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const started = await t.store.startJobInvoice({ project: t.projectId, job_id: job.id });
  assert.equal(started.existing, false);
  await t.store.addJobInvoiceLine({ project: t.projectId, job_id: job.id, description: 'Membrane patch', quantity: 2, unit_price_dollars: 150 });
  const scoped = createRosStoreAdapter({ ...t.scope, canStartInvoice: true });
  const detail = await scoped.getJobDetail({ projectId: t.projectId, jobId: job.id });
  assert.ok(detail.draft_invoice, 'draft invoice rides the detail payload');
  assert.equal(detail.draft_invoice.lines.length, 1);
  assert.equal(detail.draft_invoice.total_cents, 30000);
  const issued = await t.store.issueJobInvoice({ project: t.projectId, job_id: job.id });
  assert.ok(issued.number, 'issuing assigns a number');
  const afterDetail = await scoped.getJobDetail({ projectId: t.projectId, jobId: job.id });
  assert.equal(afterDetail.draft_invoice, null);
  assert.equal(afterDetail.invoices.length, 1);
  // B10: a job whose money lives only in Field A/R still shows its invoice on the detail.
  const job2 = await seedJob(t, { customer_name: 'Second Job' });
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, amount_cents, paid_cents) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, job2.id, 'AR-77', 125000, 125000]);
  const d2 = await scoped.getJobDetail({ projectId: t.projectId, jobId: job2.id });
  assert.equal(d2.invoices.length, 1);
  assert.equal(d2.invoices[0].source, 'field_ar');
  assert.equal(d2.invoices[0].invoice_number, 'AR-77');
  assert.equal(d2.job.has_recorded_payments, true);
});

test('B18: a logged call can be linked to one of the contact jobs, and only theirs', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const other = await seedJob(t, { customer_name: 'Someone Else' });
  const logged = await calls.logCall(t.scope, { contact_id: job.contact_id, direction: 'outbound', note: 'Discussed the roof', job_id: job.id });
  const row = await one('SELECT job_id FROM crm_call_logs WHERE id=?', [logged.id]);
  assert.equal(Number(row.job_id), job.id);
  const report = await calls.callReport(t.scope, {});
  const mine = report.calls.find((c) => Number(c.id) === Number(logged.id));
  assert.equal(mine.job_code, job.job_code);
  await assert.rejects(() => calls.logCall(t.scope, { contact_id: job.contact_id, job_id: other.id }), /Job not found/);
  // ROS manual log path validates the same way.
  const rosLogged = await t.store.logManualCall({ project: t.projectId, caller_name: 'Dana Sample', phone: '859-555-0142', outcome: 'answered', notes: 'ROS call', job_id: job.id });
  assert.equal(Number(rosLogged.job_id), job.id);
});

test('B2: a note saved in the job notebook surfaces via the helper and on the contact feed', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const made = await nativeNotes({ workspaceId: t.workspaceId, userId: t.userId, projectId: t.projectId, jobId: job.id,
    method: 'POST', input: { request_id: '11111111-2222-4333-8444-555555555555', title: 'Access note', body: 'Gate code on the side door.' } });
  assert.equal(made.status, 201);
  const listed = await jobNotebookNotes({ workspaceId: t.workspaceId, userId: t.userId, projectId: t.projectId, jobId: job.id });
  assert.equal(listed.total, 1);
  assert.equal(listed.notes[0].title, 'Access note');
  const feed = await cx.contactFeed(t.scope, job.contact_id, { kind: 'note' });
  const hit = feed.find((i) => String(i.text || '').includes('Gate code on the side door'));
  assert.ok(hit, 'the notebook note appears on the CRM contact feed');
  assert.equal(Number(hit.job_id), job.id);
});

test('B2 (ROS half): a note added on the job shows on the ROS job detail without a stale read', async () => {
  const t = await setup();
  const job = await seedJob(t);
  await t.store.addJobNote({ project: t.projectId, job_id: job.id, body: 'ROS note: gate code 4416' });
  const scoped = createRosStoreAdapter({ ...t.scope, canStartInvoice: true });
  const detail = await scoped.getJobDetail({ projectId: t.projectId, jobId: job.id });
  const bodies = (detail.notes || []).map((n) => n.body); // adapter top level; the suite maps it to view.job.notes
  assert.ok(bodies.some((b) => String(b).includes('gate code 4416')), 'the saved note is on the very next detail read');
});

test('B14: a job update without a revision token lands; a stale token still 409s', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const updated = await fieldStore.updateJob(t.scope, { job_id: job.id, address: '900 New St' });
  assert.equal(updated.address, '900 New St', 'API/chat-style callers no longer 409 on a fresh read');
  await assert.rejects(() => fieldStore.updateJob(t.scope, { job_id: job.id, address: '901 New St', revision: 999999 }), /changed|409/);
});
