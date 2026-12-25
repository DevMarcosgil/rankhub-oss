// test/books-p7-recurring-pages.test.js — Books PR 7a Task 5: the Recurring page: add each kind from the form, the list
// with status, Create now and its record link, Skip, Pause / Resume, Delete keeps what was made, gates, HTML forms.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { makeBook, memberWith, newJob, assignedOnly, count } = await import('./books-p7-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const post = async (b, url, body) => { const r = await b.post(url, body); return { status: r.statusCode, vm: /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };

test('Recurring: add an expense, a reminder bill and a journal; list, Create now, Skip, Pause, Delete', async () => {
  const t = await makeBook('rp-flow@example.com', { app });
  const page = t.url('recurring');
  let r = await post(t.b, page, { action: 'add-recurring', kind: 'expense', name: 'Phone', mode: 'unscheduled', supplier: 'Telco', amount: '80', account_id: String(await t.acct('6650')) });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.vm.redirect, `/books/recurring?project=${t.projectId}&saved=add-recurring`);
  const phone = r.vm.result.id;
  r = await post(t.b, page, { action: 'add-recurring', kind: 'bill', name: 'Insurance', mode: 'reminder', start_on: '2026-01-10', freq: 'MONTHLY', bymonthday: '10', supplier: 'Insurer Co', amount: '100', due_days: '10' });
  assert.equal(r.status, 200, r.body);
  const ins = r.vm.result.id;
  r = await post(t.b, page, { action: 'add-recurring', kind: 'journal', name: 'Fees', mode: 'scheduled', start_on: '2030-01-31', freq: 'MONTHLY', bymonthday: '-1', memo: 'Bank fees', line_account_0: String(await t.acct('6050')), line_debit_0: '15', line_account_1: String(await t.acct('1000')), line_credit_1: '15' });
  assert.equal(r.status, 200, r.body);
  let d = await t.read('recurring');
  const by = (id) => d.extra.rows.find((x) => x.id === id);
  assert.deepEqual([by(phone).status, by(ins).status, by(ins).amount_cents], ['Create when needed', 'Due', 10000]);
  assert.equal(d.kpis.find((k) => k.label === 'Reminders due').value, 1);
  assert.deepEqual(d.tables.map((x) => x.title), ['Recurring entries', 'Created from recurring entries']);
  r = await post(t.b, t.url('recurring'), { action: 'create-now', id: String(ins) });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual([r.vm.result.occurrence_on, r.vm.result.record_kind], ['2026-01-10', 'expense']);
  d = await t.read('recurring');
  assert.equal(d.tables[1].rows[0].href, `/books/bill?project=${t.projectId}&kind=expense&id=${r.vm.result.record_id}`);
  r = await post(t.b, t.url('recurring'), { action: 'skip', id: String(ins) });
  assert.equal(r.vm.result.next_on, '2026-03-10');
  assert.equal((await post(t.b, t.url('recurring'), { action: 'pause', id: String(ins) })).status, 200);
  assert.equal((await t.read('recurring')).extra.rows.find((x) => x.id === ins).status, 'Paused');
  assert.equal((await post(t.b, t.url('recurring'), { action: 'create-now', id: String(ins) })).status, 409);
  r = await post(t.b, t.url('recurring', `&id=${ins}`), { action: 'delete-recurring' });
  assert.equal(r.status, 200, r.body);
  assert.equal(await one('SELECT id FROM books_recurring WHERE id=?', [ins]), null);
  assert.equal(await count('SELECT COUNT(*) AS n FROM field_company_expenses WHERE project_id=?', [t.projectId]), 1, 'what it made stays');
  r = await post(t.b, page, { action: 'add-recurring', kind: 'expense', name: 'Bad', mode: 'scheduled', start_on: '2026-01-31', freq: 'MONTHLY', supplier: 'X', amount: '1' });
  assert.equal(r.status, 400);
  assert.match(r.vm.error, /skip shorter months/);
});

test('edit form per kind renders; editing keeps the kind; HTML has the builder and journal lines', async () => {
  const t = await makeBook('rp-edit@example.com', { app });
  const job = await newJob(t);
  const r = await post(t.b, t.url('recurring'), { action: 'add-recurring', kind: 'bill', name: 'Dumpster', mode: 'scheduled', start_on: '2030-03-02', freq: 'WEEKLY', supplier: 'Haul Co', amount: '45', job_id: String(job.id) });
  const id = r.vm.result.id;
  const card = await t.read('recurring', `&id=${id}`);
  assert.deepEqual([card.extra.edit.kind, card.extra.edit.freq, card.extra.edit.template.amount, card.extra.edit.template.job_id], ['bill', 'WEEKLY', '45.00', Number(job.id)]);
  const u = await post(t.b, t.url('recurring', `&id=${id}`), { action: 'update-recurring', kind: 'journal', name: 'Dumpster', mode: 'scheduled', start_on: '2030-03-02', freq: 'WEEKLY', supplier: 'Haul Co', amount: '50', job_id: String(job.id) });
  assert.equal(u.status, 200, u.body);
  assert.equal((await one('SELECT kind, amount_cents FROM books_recurring WHERE id=?', [id])).kind, 'bill');
  for (const url of [`/books/recurring?project=${t.projectId}`, `/books/recurring?project=${t.projectId}&kind=journal`, `/books/recurring?project=${t.projectId}&kind=bill`, `/books/recurring?project=${t.projectId}&id=${id}`]) {
    const html = await t.b.get(url);
    assert.equal(html.statusCode, 200, url);
    assert.doesNotMatch(html.body, /This tool hit an error/, url);
  }
  assert.match((await t.b.get(`/books/recurring?project=${t.projectId}&kind=journal`)).body, /name="line_account_0"/);
  assert.match((await t.b.get(`/books/recurring?project=${t.projectId}&kind=bill`)).body, /name="bymonthday"/);
  assert.equal((await t.b.get(`/books/recurring?format=json&project=${t.projectId}&id=999999`)).statusCode, 404);
});

test('gates: books.edit to change, money.view to see, assigned-only refused', async () => {
  const t = await makeBook('rp-gates@example.com', { app });
  const viewer = await memberWith(app, t, ['books.view', 'money.view'], 'rp-viewer@example.com');
  assert.equal((await viewer.b.get(t.url('recurring'))).statusCode, 200);
  assert.equal((await post(viewer.b, t.url('recurring'), { action: 'add-recurring', kind: 'expense', name: 'X', mode: 'unscheduled', supplier: 'X', amount: '1' })).status, 403);
  const nomoney = await memberWith(app, t, ['books.view', 'books.edit'], 'rp-nomoney@example.com');
  assert.equal((await nomoney.b.get(t.url('recurring'))).statusCode, 403);
  const job = await newJob(t);
  const crew = await assignedOnly(app, t, job.id, 'rp-crew@example.com');
  assert.equal((await crew.b.get(t.url('recurring'))).statusCode, 403);
});
