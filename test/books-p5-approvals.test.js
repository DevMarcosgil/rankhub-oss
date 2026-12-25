// test/books-p5-approvals.test.js — Books PR 5 Task 4: the approval policy (off by default; app and chat bills at or
// above the minimum wait), approve / reject / reopen with approvals needed and an approver group, the guard that keeps a
// waiting bill unpaid, and the two workflow triggers (bill_created on entry, bill_due once a day for a late job bill).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const fstore = await import('../src/field/store.js');
const payables = await import('../src/books/payables.js');
const tt = await import('../src/crm/time-triggers.js');
const { makeBook, newJob, memberScope, rows } = await import('./books-p5-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const approvalOf = async (table, id) => (await one(`SELECT approval FROM ${table} WHERE id=?`, [id])).approval;
const policy = (t, input) => payables.savePolicy(t.s, input);

test('policy off: every bill is none. On: app and chat bills at or above the minimum wait; sheet, import, credits and paid-on-entry never do', async () => {
  const t = await makeBook('appr-policy@example.com', { app });
  const job = await newJob(t);
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '900', invoice_date: '2026-03-01' });
  assert.equal(await approvalOf('field_ap', a.id), 'none', 'off by default');
  await policy(t, { bill_approval_on: '1', bill_approval_min: '500.00', bill_approvals_needed: '1' });
  const big = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '500', invoice_date: '2026-03-01' });
  const small = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '499.99', invoice_date: '2026-03-01' });
  const chat = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '600', invoice_date: '2026-03-01', source: 'chat' });
  const sheet = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '600', invoice_date: '2026-03-01', source: 'sheet' });
  assert.deepEqual(await Promise.all([big, small, chat, sheet].map((x) => approvalOf('field_ap', x.id))), ['pending', 'none', 'pending', 'none']);
  const exp = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Co', amount: '700', invoice_date: '2026-03-01' }));
  const paidNow = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Co', amount: '700', invoice_date: '2026-03-01', paid_at: '2026-03-01' }));
  const credit = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Co', kind: 'credit', amount: '700', invoice_date: '2026-03-01' }));
  assert.deepEqual(await Promise.all([exp, paidNow, credit].map((x) => approvalOf('field_company_expenses', x.id))), ['pending', 'none', 'none']);
  assert.deepEqual(await rows(t.projectId, 'bill', big.id), [['5000', 50000, 0, 'accrual'], ['2000', 0, 50000, 'accrual']], 'a waiting bill is still owed: it posts to A/P');
  await assert.rejects(fstore.markApPaid(t.s, { id: big.id }), /waiting for approval/);
  await assert.rejects(policy(t, { bill_approval_on: '1', bill_approvals_needed: '6' }), /1 to 5/);
  await assert.rejects(policy(t, { bill_approval_on: '1', bill_approval_group_id: '999999' }), /Group not found/);
  const viewer = await memberScope(t, ['books.view', 'books.edit'], 'not-owner@example.com');
  await assert.rejects(payables.savePolicy(viewer.scope, { bill_approval_on: '0' }), /books\.close/);
});

test('approve, reject, approvals needed, approver group, a second decision by the same person, reopen', async () => {
  const t = await makeBook('appr-decide@example.com', { app });
  const job = await newJob(t);
  const second = await memberScope(t, ['books.view', 'books.edit', 'books.close', 'money.view'], 'second@example.com');
  await policy(t, { bill_approval_on: '1', bill_approval_min: '0', bill_approvals_needed: '2' });
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '100', invoice_date: '2026-03-01' });
  let r = await payables.decide(t.s, { bill_kind: 'ap', id: a.id, decision: 'approved' });
  assert.deepEqual([r.approval, r.approvals, r.needed], ['pending', 1, 2], 'one of two');
  await assert.rejects(payables.decide(t.s, { bill_kind: 'ap', id: a.id, decision: 'approved' }), /already decided/);
  r = await payables.decide(second.scope, { bill_kind: 'ap', id: a.id, decision: 'approved' });
  assert.equal(r.approval, 'approved');
  await fstore.markApPaid(t.s, { id: a.id, paid_at: '2026-03-10' });
  assert.equal((await rows(t.projectId, 'bill_payment', a.id)).length, 3, 'approved: Mark paid posts');
  await assert.rejects(payables.decide(t.s, { bill_kind: 'ap', id: a.id, decision: 'rejected', note: 'late' }), /already approved/);

  const b = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '100', invoice_date: '2026-03-01' });
  await assert.rejects(payables.decide(t.s, { bill_kind: 'ap', id: b.id, decision: 'rejected' }), /Say why/);
  r = await payables.decide(t.s, { bill_kind: 'ap', id: b.id, decision: 'rejected', note: 'Wrong job' });
  assert.equal(r.approval, 'rejected');
  await assert.rejects(fstore.markApPaid(t.s, { id: b.id }), /was rejected/);
  await payables.reopen(t.s, { bill_kind: 'ap', id: b.id });
  assert.equal(await approvalOf('field_ap', b.id), 'pending');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_bill_approvals WHERE bill_kind=? AND bill_id=?', ['ap', b.id])).n), 0, 'reopen clears the old decisions');
  assert.deepEqual((await payables.approvalsOf(t.s, 'ap', a.id)).map((x) => x.decision), ['approved', 'approved']);

  // Approver group: only its members (and the owner) decide; a books.close holder outside it may not.
  const g = Number((await q('INSERT INTO field_user_groups (workspace_id, name) VALUES (?,?)', [t.workspaceId, 'Bill approvers'])).insertId);
  const inGroup = await memberScope(t, ['books.view', 'books.edit', 'money.view'], 'approver@example.com');
  await q('INSERT INTO field_user_group_members (group_id, user_id) VALUES (?,?)', [g, inGroup.userId]);
  await policy(t, { bill_approval_on: '1', bill_approval_min: '0', bill_approvals_needed: '1', bill_approval_group_id: String(g) });
  const c = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '100', invoice_date: '2026-03-01' });
  await assert.rejects(payables.decide(second.scope, { bill_kind: 'ap', id: c.id, decision: 'approved' }), /approver group/);
  assert.equal((await payables.decide(inGroup.scope, { bill_kind: 'ap', id: c.id, decision: 'approved' })).approval, 'approved');
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.bill.approved'", [t.projectId]));
});

test('bill_created is raised for a new bill; bill_due fires once a day for a late unpaid job bill', async () => {
  const t = await makeBook('appr-events@example.com', { app });
  const job = await newJob(t);
  const must = async (payload) => { const r = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  for (const [name, trigger] of [['New bill', 'bill_created'], ['Late bill', 'bill_due']]) {
    const w = await must({ action: 'create-workflow', name });
    await must({ action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: trigger, filters: trigger === 'bill_due' ? { days: '7' } : {} }, steps: [{ id: 't', type: 'add_task', config: { title: name } }] }) });
    await must({ action: 'publish', workflow_id: w.id });
  }
  const late = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '250', invoice_date: '2026-08-01' }); // due 2026-08-31
  const paid = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '80', invoice_date: '2026-08-01' });
  await fstore.markApPaid(t.s, { id: paid.id, paid_at: '2026-08-15' });
  await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '80', invoice_date: '2026-08-01', source: 'sheet' });
  const created = await q("SELECT payload, job_id FROM crm_workflow_events WHERE project_id=? AND event_type='bill_created' ORDER BY id", [t.projectId]);
  assert.equal(created.length, 2, 'the app bills raise it; the sheet row does not');
  assert.deepEqual([JSON.parse(created[0].payload).bill_id, Number(created[0].job_id)], [Number(late.id), Number(job.id)]);
  const now = new Date('2026-10-04T15:00:00Z');
  assert.equal((await tt.runTimeTriggers({ now })).emitted, 2, 'two late unpaid bills (the app one and the sheet one); the paid one is out');
  assert.equal((await tt.runTimeTriggers({ now })).emitted, 0, 'same Eastern day: no second event');
  const ev = await one("SELECT payload FROM crm_workflow_events WHERE project_id=? AND event_type='bill_due' ORDER BY id LIMIT 1", [t.projectId]);
  const p = JSON.parse(ev.payload);
  assert.deepEqual([p.ap_id, p.days, p.amount_due_cents], [Number(late.id), 34, 25000]);
});

// Review fix: approval was worked out only when a bill was entered. Raising an unpaid bill's amount on the job page past
// the minimum sends it to approval (an approved bill raised past what was approved goes back to waiting, its old
// decisions cleared), so it cannot be paid in the same edit or later until approved.
test('raising a bill past the approval minimum on the job page sends it for approval; it cannot be paid until approved', async () => {
  const t = await makeBook('appr-edit@example.com', { app });
  const job = await newJob(t);
  await policy(t, { bill_approval_on: '1', bill_approval_min: '1000.00', bill_approvals_needed: '1' });
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '100', invoice_date: '2026-03-01' });
  assert.equal(await approvalOf('field_ap', a.id), 'none');
  const rev = async () => (await one('SELECT revision FROM field_jobs WHERE id=?', [job.id])).revision;
  const edit = async (input) => fstore.editLine(t.s, { line: 'ap', id: a.id, job_id: job.id, revision: await rev(), ...input });
  await assert.rejects(edit({ amount: '50000', paid_at: '2026-03-10' }), /waiting for approval/);
  const r = await one('SELECT amount_cents, paid_at, approval FROM field_ap WHERE id=?', [a.id]);
  assert.deepEqual([Number(r.amount_cents), r.paid_at, r.approval], [10000, null, 'none'], 'nothing saved');
  await edit({ amount: '50000' });
  assert.equal(await approvalOf('field_ap', a.id), 'pending');
  await assert.rejects(fstore.markApPaid(t.s, { id: a.id, paid_at: '2026-03-10' }), /waiting for approval/);
  await payables.decide(t.s, { id: a.id, decision: 'approved' });
  assert.equal(await approvalOf('field_ap', a.id), 'approved');
  await edit({ amount: '40000' });
  assert.equal(await approvalOf('field_ap', a.id), 'approved', 'lowering an approved bill keeps its approval');
  await edit({ amount: '60000' });
  assert.equal(await approvalOf('field_ap', a.id), 'pending', 'raised past what was approved: waits again');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM books_bill_approvals WHERE project_id=? AND bill_kind='ap' AND bill_id=?", [t.projectId, a.id])).n), 0, 'old decisions cleared');
  const small = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '100', invoice_date: '2026-03-01' });
  await fstore.editLine(t.s, { line: 'ap', id: small.id, job_id: job.id, revision: await rev(), amount: '999.99', paid_at: '2026-03-10' });
  assert.equal(await approvalOf('field_ap', small.id), 'none', 'still under the minimum: paid in the same edit');
});

// Security review (2026-10-11): the approval policy cannot be skipped from the request.
test('a request cannot skip the approval policy: body source is ignored on Add bill, and unpaying + raising in one edit re-asks', async () => {
  const t = await makeBook('appr-bypass@example.com', { app });
  const job = await newJob(t);
  await policy(t, { bill_approval_on: '1', bill_approval_min: '500.00', bill_approvals_needed: '1' });
  // 1. The job page's Add bill with source=sheet in the body still waits for approval.
  const r = await t.b.post(`/field/job?format=json&project=${t.projectId}`, { action: 'add-ap', job_id: String(job.id), supplier: 'ABC Supply', amount: '900', invoice_date: '2026-03-01', source: 'sheet' });
  assert.equal(r.statusCode, 200, r.body);
  const added = await one('SELECT id, source, approval FROM field_ap WHERE job_id=? ORDER BY id DESC LIMIT 1', [job.id]);
  assert.deepEqual([added.source, added.approval], ['app', 'pending'], 'a client-sent source is not trusted');
  // 2. A paid bill under the minimum, unpaid and raised past it in one edit, goes back to waiting.
  const small = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '100', invoice_date: '2026-03-01' });
  await fstore.markApPaid(t.s, { id: small.id, paid_at: '2026-03-05' });
  const rev = Number((await one('SELECT revision FROM field_jobs WHERE id=?', [job.id])).revision);
  await fstore.editLine(t.s, { line: 'ap', id: small.id, revision: rev, amount: '50000', paid_at: '', paid: '' });
  assert.equal(await approvalOf('field_ap', small.id), 'pending', 'unpay + raise in one edit is re-asked');
  await assert.rejects(fstore.markApPaid(t.s, { id: small.id, paid_at: '2026-03-06' }), /waiting for approval/);
  // 3. Raising a paid bill and unpaying it later still needs approval before it is paid again.
  const paid = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '100', invoice_date: '2026-03-01' });
  await fstore.markApPaid(t.s, { id: paid.id, paid_at: '2026-03-05' });
  const rev2 = Number((await one('SELECT revision FROM field_jobs WHERE id=?', [job.id])).revision);
  await fstore.editLine(t.s, { line: 'ap', id: paid.id, revision: rev2, amount: '50000' });
  assert.equal(await approvalOf('field_ap', paid.id), 'pending', 'a raise on a paid bill is re-asked too');
  await fstore.markApPaid(t.s, { id: paid.id, unpaid: '1' });
  await assert.rejects(fstore.markApPaid(t.s, { id: paid.id, paid_at: '2026-03-06' }), /waiting for approval/);
});
