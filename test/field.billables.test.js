import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const available = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const pay = await import('../src/crm/payments.js');
const billables = await import('../src/field/billables.js');
let app;

before(async () => { assert.ok(available, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Field', `${email.split('@')[0]}.example`])).insertId);
  const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  const browser = createBrowser(app, { cookie });
  const scope = { workspaceId, projectId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Billable Customer' });
  const worker = await field.createWorker(scope, { name: 'Roofer A', rate: '25' });
  const time = await field.addTimeEntry(scope, { job_id: job.id, worker_id: worker.id, date: '2026-10-12', minutes: '120', note: 'Install ridge cap' });
  const cost = await field.addCost(scope, { job_id: job.id, cost_date: '2026-10-12', materials: '100', materials_text: 'Shingles and cap nails' });
  const post = payload => browser.post(`/field/job?format=json&project=${projectId}&job=${job.id}&tab=estimates`, payload);
  return { workspaceId, projectId, userId, scope, browser, job, worker, time, cost, post };
}

test('draft invoice bills selected time at an explicit customer rate and selected costs with markup', async () => {
  const a = await tenant('billables-a@example.com');
  const before = await billables.unbilledForJob(a.scope, a.job.id);
  assert.equal(before.time.length, 1);
  assert.equal(before.costs.length, 1);
  assert.equal(before.time[0].cost_cents, undefined, 'the worker pay rate is never exposed as the bill rate');

  const missingRate = await a.post({ action: 'draft-from-unbilled', job_id: a.job.id, time_ids: [a.time.id] });
  assert.equal(missingRate.statusCode, 400);
  assert.match(missingRate.json().flash || missingRate.json().error || '', /customer hourly bill rate/i);

  const created = await a.post({ action: 'draft-from-unbilled', job_id: a.job.id,
    time_ids: [a.time.id], cost_ids: [a.cost.id], hourly_bill_rate: '120.00', cost_markup_pct: '10' });
  assert.equal(created.statusCode, 200, created.body);
  const docId = created.json().result.document_id;
  const doc = await pay.readDocument(a.scope, docId);
  assert.equal(doc.kind, 'invoice');
  assert.equal(doc.status, 'draft', 'the new invoice is never issued or sent');
  assert.equal(Number(doc.total_cents), 35000);
  assert.deepEqual(doc.lines.map(line => [line.field_source_type, Number(line.unit_price_cents)]), [['time', 12000], ['cost', 11000]]);
  assert.equal(Number((await one('SELECT billed_document_id FROM field_time_entries WHERE id=?', [a.time.id])).billed_document_id), Number(docId));
  assert.equal(Number((await one('SELECT billed_document_id FROM field_costs WHERE id=?', [a.cost.id])).billed_document_id), Number(docId));
  assert.equal((await billables.unbilledForJob(a.scope, a.job.id)).time.length, 0);

  await assert.rejects(billables.draftInvoiceFromUnbilled(a.scope, { job_id: a.job.id, time_ids: [a.time.id], hourly_bill_rate: '120' }), /already billed|refresh/i);
});

test('removing a generated draft line or voiding the invoice releases its source exactly once', async () => {
  const a = await tenant('billables-b@example.com');
  const made = await billables.draftInvoiceFromUnbilled(a.scope, { job_id: a.job.id, time_ids: [a.time.id], cost_ids: [a.cost.id], hourly_bill_rate: '90', cost_markup_pct: '0' });
  const doc = await pay.readDocument(a.scope, made.document_id);
  await pay.removeLine(a.scope, { document_id: doc.id, line_id: doc.lines.find(x => x.field_source_type === 'cost').id });
  assert.equal((await one('SELECT billed_document_id FROM field_costs WHERE id=?', [a.cost.id])).billed_document_id, null);
  assert.equal((await one('SELECT billed_document_id FROM field_time_entries WHERE id=?', [a.time.id])).billed_document_id, Number(doc.id));
  await pay.voidDocument(a.scope, { document_id: doc.id });
  assert.equal((await one('SELECT billed_document_id FROM field_time_entries WHERE id=?', [a.time.id])).billed_document_id, null);
  assert.deepEqual((await billables.unbilledForJob(a.scope, a.job.id)).time.map(x => x.id), [a.time.id]);
  assert.deepEqual((await billables.unbilledForJob(a.scope, a.job.id)).costs.map(x => x.id), [a.cost.id]);
});

test('billed source rows cannot be edited or removed while their invoice remains active', async () => {
  const a = await tenant('billables-c@example.com');
  const made = await billables.draftInvoiceFromUnbilled(a.scope, { job_id: a.job.id, time_ids: [a.time.id], cost_ids: [a.cost.id], hourly_bill_rate: '90' });
  const revision = Number((await one('SELECT revision FROM field_jobs WHERE id=?', [a.job.id])).revision);
  await assert.rejects(field.updateTimeEntry(a.scope, { entry_id: a.time.id, date: '2026-10-12', minutes: '180' }), /draft or issued invoice/i);
  await assert.rejects(field.removeTimeEntry(a.scope, { entry_id: a.time.id }), /draft or issued invoice/i);
  await assert.rejects(field.editLine(a.scope, { line: 'cost', id: a.cost.id, job_id: a.job.id, revision, materials: '120' }), /draft or issued invoice/i);
  await assert.rejects(field.removeLine(a.scope, { line: 'cost', id: a.cost.id }), /draft or issued invoice/i);
  await pay.deleteInvoice(a.scope, { document_id: made.document_id, confirm: '1' });
  assert.equal((await one('SELECT billed_document_id FROM field_time_entries WHERE id=?', [a.time.id])).billed_document_id, null);
  assert.equal((await one('SELECT billed_document_id FROM field_costs WHERE id=?', [a.cost.id])).billed_document_id, null);
});
