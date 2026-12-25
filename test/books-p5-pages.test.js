// test/books-p5-pages.test.js — Books PR 5 Task 6: Accounts Payable (the spec's /books/bills) with vendor, due date,
// approval, Add bill, approve / reject and Mark paid on company expenses; the one-bill page; the approval rule on Books
// Settings; the spec paths; money.view; an assigned-only login limited to its jobs' bills.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const fstore = await import('../src/field/store.js');
const { makeBook, memberWith, newJob, assignedOnly, rows } = await import('./books-p5-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const post = async (b, url, body) => { const r = await b.post(url, body); return { status: r.statusCode, vm: /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };

test('Accounts Payable: vendor, due date, approval; Add bill; approve; Mark paid on a company expense; the Bill page', async () => {
  const t = await makeBook('pg-ap@example.com', { app });
  const job = await newJob(t);
  const jobRow = await one('SELECT job_code FROM field_jobs WHERE id=?', [job.id]);
  await post(t.b, `/books/settings?format=json&project=${t.projectId}`, { action: 'save-approval', bill_approval_on: '1', bill_approval_min: '100', bill_approvals_needed: '1' });
  let r = await post(t.b, t.url('payables'), { action: 'add-bill', job_code: jobRow.job_code, supplier: 'ABC Supply', invoice_date: '2026-03-01', amount: '250', invoice_no: 'A-1' });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(r.vm.result.kind, 'ap');
  const apId = r.vm.result.id;
  r = await post(t.b, t.url('payables'), { action: 'add-bill', supplier: 'Office Co', invoice_date: '2026-03-02', amount: '40', account_id: String(await t.acct('6450')) });
  const exId = r.vm.result.id;
  assert.equal(r.vm.result.kind, 'expense');
  let vm = await t.read('payables', '&state=all');
  const ap = vm.extra.rows.find((x) => x.kind === 'bill' && x.id === apId);
  assert.deepEqual([ap.vendor, ap.due_date, ap.approval, ap.can_decide, ap.can_mark], ['ABC Supply', '2026-03-31', 'pending', true, false]);
  assert.equal(ap.bill_href, `/books/bill?project=${t.projectId}&kind=ap&id=${apId}`);
  assert.equal(vm.kpis.find((k) => k.label === 'To approve').value, 1);
  assert.equal((await t.read('payables', '&approval=pending')).extra.rows.length, 1, 'the approval filter');
  r = await post(t.b, t.url('payables'), { action: 'mark-paid', id: String(apId), paid_at: '2026-03-05' });
  assert.equal(r.status, 409, 'waiting for approval');
  r = await post(t.b, t.url('payables'), { action: 'approve-bill', bill_kind: 'ap', id: String(apId) });
  assert.equal(r.vm.result.approval, 'approved');
  r = await post(t.b, t.url('payables'), { action: 'mark-paid', id: String(apId), paid_at: '2026-03-05', paid_bank_account_id: String(await t.acct('2100')) });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual((await rows(t.projectId, 'bill_payment', apId)).map((x) => x[0]), ['2000', '5000', '2100']);
  r = await post(t.b, t.url('payables'), { action: 'mark-expense-paid', id: String(exId), paid_at: '2026-03-20' });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual((await rows(t.projectId, 'expense_payment', exId)).map((x) => x[0]), ['2000', '6450', '1000']);
  const html = await t.b.get(`/books/payables?project=${t.projectId}&state=all`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /ABC Supply/);
  assert.match(html.body, /Add a bill/);
  assert.doesNotMatch(html.body, /This tool hit an error/);

  const bill = await t.read('bill', `&kind=ap&id=${apId}`);
  assert.deepEqual([bill.extra.bill.supplier, bill.extra.bill.approval, bill.extra.approvals.length, bill.extra.entries.map((e) => e.source_kind)], ['ABC Supply', 'approved', 1, ['bill', 'bill_payment']]);
  r = await post(t.b, `/books/bill?format=json&project=${t.projectId}&kind=ap&id=${apId}`, { action: 'update-bill', id: String(apId), due_date: '2026-04-15', account_id: String(await t.acct('5100')) });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(await rows(t.projectId, 'bill', apId), [['5100', 25000, 0, 'accrual'], ['2000', 0, 25000, 'accrual']], 'a new account re-posts the bill');
  const billHtml = await t.b.get(`/books/bill?project=${t.projectId}&kind=expense&id=${exId}`);
  assert.equal(billHtml.statusCode, 200);
  assert.match(billHtml.body, /Office Co/);
  assert.doesNotMatch(billHtml.body, /This tool hit an error/);
});

test('the spec paths redirect; money.view is required; the approval rule needs books.close', async () => {
  const t = await makeBook('pg-paths@example.com', { app });
  const job = await newJob(t);
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '10', invoice_date: '2026-03-01' });
  for (const [path, to] of [['/books/bills', `/books/payables?project=${t.projectId}`], [`/books/bills/${a.id}`, `/books/bill?project=${t.projectId}&kind=ap&id=${a.id}`], [`/books/bills/expense-7`, `/books/bill?project=${t.projectId}&kind=expense&id=7`]]) {
    const res = await t.b.get(`${path}?project=${t.projectId}`);
    assert.equal(res.statusCode, 302, path);
    assert.equal(res.headers.location, to, path);
  }
  const reader = await memberWith(app, t, ['books.view', 'books.edit'], 'pg-reader@example.com');
  assert.equal((await reader.b.get(`/books/bill?format=json&project=${t.projectId}&kind=ap&id=${a.id}`)).statusCode, 403, 'no money.view');
  const member = await memberWith(app, t, ['books.view', 'books.edit', 'money.view'], 'pg-member@example.com');
  const r = await post(member.b, `/books/settings?format=json&project=${t.projectId}`, { action: 'save-approval', bill_approval_on: '1' });
  assert.equal(r.status, 403);
  const s = await t.read('settings');
  assert.deepEqual([s.extra.approval.on, s.extra.approval.needed], [false, 1]);
});

test('assigned-only: Payables lists its jobs\' bills only; another job\'s bill and every company expense answer 404 (review focus 5)', async () => {
  const t = await makeBook('pg-scope@example.com', { app });
  const mine = await newJob(t, 'Mine'); const theirs = await newJob(t, 'Theirs');
  const a = await fstore.addAp(t.s, { job_id: mine.id, supplier: 'ABC Supply', amount: '10', invoice_date: '2026-03-01' });
  const b = await fstore.addAp(t.s, { job_id: theirs.id, supplier: 'ABC Supply', amount: '20', invoice_date: '2026-03-01' });
  const e = await (await import('../src/crm/store.js')).tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Co', amount: '30', invoice_date: '2026-03-01' }));
  const lead = await assignedOnly(app, t, mine.id, 'pg-lead@example.com');
  const vm = (await lead.b.get(`/books/payables?format=json&project=${t.projectId}`)).json();
  assert.deepEqual(vm.extra.rows.map((x) => x.id), [Number(a.id)]);
  assert.equal(vm.extra.can_add, true, 'may add a bill on its own job');
  assert.equal((await lead.b.get(`/books/bill?format=json&project=${t.projectId}&kind=ap&id=${a.id}`)).statusCode, 200);
  for (const [kind, id] of [['ap', b.id], ['expense', e.id]]) {
    const res = await lead.b.get(`/books/bill?format=json&project=${t.projectId}&kind=${kind}&id=${id}`);
    assert.equal(res.statusCode, 404, `${kind} ${id}`);
  }
  const add = await post(lead.b, `/books/payables?format=json&project=${t.projectId}`, { action: 'add-bill', supplier: 'Office Co', amount: '5' });
  assert.equal(add.status, 404, 'no company expenses for an assigned-only login');
});
