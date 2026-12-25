// test/books-p7-recurring.test.js — Books PR 7a Task 4: recurring bills, expenses and journals. Scheduled ones post on
// their dates (catch-up, idempotent), reminders never post by themselves, unscheduled only on Create now; the closing
// date refuses an occurrence without losing it; edits and resumes never back-post; rule refusals; the daily job.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const rec = await import('../src/books/recurring.js');
const { makeBook, rows, count, balanced, net, newJob, closeThrough } = await import('./books-p7-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const row = (id) => one('SELECT * FROM books_recurring WHERE id=?', [id]);
const day = (v) => (v == null ? null : new Date(v).toISOString().slice(0, 10));
const rent = async (t, extra = {}) => rec.createRecurring(t.s, { name: 'Shop rent', kind: 'expense', mode: 'scheduled', start_on: '2026-03-01', freq: 'MONTHLY', bymonthday: '1', supplier: 'Landlord LLC', amount: '1200', account_id: String(await t.acct('6500')), ...extra });

test('scheduled expense: nothing before its date, one post on it (paid on entry, [both]), idempotent, catch-up in order', async () => {
  const t = await makeBook('rec-sched@example.com');
  const { id, next_on } = await rent(t);
  assert.equal(next_on, '2026-03-01');
  assert.deepEqual(await rec.runDue(t.s, { today: '2026-02-27' }), { posted: 0, reminders_due: 0, errors: [] });
  assert.deepEqual(await rec.runDue(t.s, { today: '2026-03-01' }), { posted: 1, reminders_due: 0, errors: [] });
  const run = await one('SELECT * FROM books_recurring_runs WHERE recurring_id=?', [id]);
  assert.deepEqual([day(run.occurrence_on), run.record_kind], ['2026-03-01', 'expense']);
  assert.deepEqual(await rows(t.projectId, 'expense', run.record_id), [['6500', 120000, 0, 'both'], ['1000', 0, 120000, 'both']]);
  const e = await one('SELECT invoice_date, paid_at, supplier FROM field_company_expenses WHERE id=?', [run.record_id]);
  assert.deepEqual([day(e.invoice_date), day(e.paid_at), e.supplier], ['2026-03-01', '2026-03-01', 'Landlord LLC']);
  assert.deepEqual([day((await row(id)).next_on), day((await row(id)).last_run_on)], ['2026-04-01', '2026-03-01']);
  assert.equal((await rec.runDue(t.s, { today: '2026-03-01' })).posted, 0, 'running twice the same day makes nothing');
  assert.equal((await rec.runDue(t.s, { today: '2026-06-15' })).posted, 3, 'April, May and June');
  assert.equal(day((await row(id)).next_on), '2026-07-01');
  assert.equal(await count('SELECT COUNT(*) AS n FROM field_company_expenses WHERE project_id=?', [t.projectId]), 4);
  assert.equal(await net(t.projectId, '1000'), -480000);
  await balanced(t.projectId);
});

test('a reminder never posts by itself; Create now makes the unpaid bill; Skip moves on without making anything', async () => {
  const t = await makeBook('rec-remind@example.com');
  const { id } = await rec.createRecurring(t.s, { name: 'Insurance', kind: 'bill', mode: 'reminder', start_on: '2026-03-10', freq: 'MONTHLY', bymonthday: '10', supplier: 'Insurer Co', amount: '100', account_id: String(await t.acct('6250')), due_days: '10' });
  assert.deepEqual(await rec.runDue(t.s, { today: '2026-03-31' }), { posted: 0, reminders_due: 1, errors: [] });
  assert.equal(await count('SELECT COUNT(*) AS n FROM field_company_expenses WHERE project_id=?', [t.projectId]), 0);
  assert.equal(day((await row(id)).next_on), '2026-03-10');
  const made = await rec.createNow(t.s, { id }, { today: '2026-03-31' });
  assert.deepEqual([made.occurrence_on, made.record_kind, made.next_on], ['2026-03-10', 'expense', '2026-04-10']);
  const e = await one('SELECT invoice_date, due_date, paid_at FROM field_company_expenses WHERE id=?', [made.record_id]);
  assert.deepEqual([day(e.invoice_date), day(e.due_date), e.paid_at], ['2026-03-10', '2026-03-20', null]);
  assert.deepEqual(await rows(t.projectId, 'expense', made.record_id), [['6250', 10000, 0, 'accrual'], ['2000', 0, 10000, 'accrual']]);
  assert.deepEqual(await rec.skipNext(t.s, { id }), { id, next_on: '2026-05-10' });
  assert.equal(await count('SELECT COUNT(*) AS n FROM field_company_expenses WHERE project_id=?', [t.projectId]), 1);
});

test('a bill on a job: field_ap on the job, due by the vendor terms, posted Dr materials Cr A/P', async () => {
  const t = await makeBook('rec-job@example.com');
  const job = await newJob(t);
  const { id } = await rec.createRecurring(t.s, { name: 'Dumpster', kind: 'bill', mode: 'scheduled', start_on: '2026-03-02', freq: 'WEEKLY', supplier: 'Haul Co', amount: '45', job_id: String(job.id) });
  assert.equal((await rec.runDue(t.s, { today: '2026-03-02' })).posted, 1);
  const run = await one('SELECT * FROM books_recurring_runs WHERE recurring_id=?', [id]);
  assert.equal(run.record_kind, 'ap');
  const ap = await one('SELECT job_id, invoice_date, due_date FROM field_ap WHERE id=?', [run.record_id]);
  assert.deepEqual([Number(ap.job_id), day(ap.invoice_date), day(ap.due_date)], [Number(job.id), '2026-03-02', '2026-04-01']);
  assert.deepEqual(await rows(t.projectId, 'bill', run.record_id), [['5000', 4500, 0, 'accrual'], ['2000', 0, 4500, 'accrual']]);
  assert.equal(day((await row(id)).next_on), '2026-03-09');
});

test('rules: 31st refused, last day across February; a journal posts as a manual entry', async () => {
  const t = await makeBook('rec-rule@example.com');
  const lines = { line_account_0: String(await t.acct('6050')), line_debit_0: '15', line_account_1: String(await t.acct('1000')), line_credit_1: '15' };
  await assert.rejects(rec.createRecurring(t.s, { name: 'Fees', kind: 'journal', mode: 'scheduled', start_on: '2026-01-31', freq: 'MONTHLY', ...lines }), /would skip shorter months/);
  const { id, next_on } = await rec.createRecurring(t.s, { name: 'Fees', kind: 'journal', mode: 'scheduled', start_on: '2026-01-31', freq: 'MONTHLY', bymonthday: '-1', memo: 'Bank fees', ...lines });
  assert.equal(next_on, '2026-01-31');
  assert.deepEqual(rec.datesBetween(await row(id), '2026-01-01', '2026-04-30'), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
  assert.equal((await rec.runDue(t.s, { today: '2026-03-01' })).posted, 2);
  assert.equal(await count("SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind='manual' AND reversal_of_id=0", [t.projectId]), 2);
  assert.equal(await net(t.projectId, '1000'), -3000);
  assert.equal(day((await row(id)).next_on), '2026-03-31');
  await assert.rejects(rec.createRecurring(t.s, { name: 'Bad', kind: 'journal', mode: 'unscheduled', ...lines, line_credit_1: '14' }), /Unbalanced/);
  await assert.rejects(rent(t, { amount: '0' }), /Amount must be more than \$0.00/);
  await assert.rejects(rent(t, { kind: 'invoice' }), /Type is bill, expense or journal/);
  await assert.rejects(rent(t, { freq: 'HOURLY' }), /daily, weekly, monthly or yearly/);
  await assert.rejects(rent(t, { end_on: '2026-02-01' }), /Ends on is before Starts on/);
});

test('closing date: nothing posts, the reason is kept, Skip moves on and the next date posts', async () => {
  const t = await makeBook('rec-close@example.com');
  const { id } = await rent(t);
  await closeThrough(t, '2026-03-31');
  const r = await rec.runDue(t.s, { today: '2026-04-02' });
  assert.equal(r.posted, 0);
  assert.equal(r.errors.length, 1);
  const cur = await row(id);
  assert.match(cur.last_error, /closed through 2026-03-31/);
  assert.equal(day(cur.next_on), '2026-03-01');
  assert.equal(await count('SELECT COUNT(*) AS n FROM field_company_expenses WHERE project_id=?', [t.projectId]), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM books_recurring_runs WHERE recurring_id=?', [id]), 0);
  await rec.skipNext(t.s, { id });
  assert.equal((await rec.runDue(t.s, { today: '2026-04-02' })).posted, 1);
  assert.equal((await row(id)).last_error, '');
});

test('resume and rule edits never back-post; unscheduled posts only on Create now, once per date; a book not started refuses', async () => {
  const t = await makeBook('rec-resume@example.com');
  const { id } = await rent(t, { start_on: '2026-01-01' });
  await rec.setActive(t.s, { id }, false, { today: '2026-01-15' });
  assert.equal((await rec.runDue(t.s, { today: '2026-05-20' })).posted, 0, 'paused');
  await assert.rejects(rec.createNow(t.s, { id }, { today: '2026-05-20' }), /paused/);
  assert.deepEqual(await rec.setActive(t.s, { id }, true, { today: '2026-05-20' }), { id, active: true, next_on: '2026-06-01' });
  const upd = await rec.updateRecurring(t.s, { id, name: 'Shop rent', mode: 'scheduled', start_on: '2026-01-01', freq: 'WEEKLY', byday: 'MO', supplier: 'Landlord LLC', amount: '300', account_id: String(await t.acct('6500')) }, { today: '2026-05-20' });
  assert.equal(upd.next_on, '2026-05-25');
  assert.equal(await count('SELECT COUNT(*) AS n FROM field_company_expenses WHERE project_id=?', [t.projectId]), 0);
  const u = await rec.createRecurring(t.s, { name: 'Supplies run', kind: 'expense', mode: 'unscheduled', supplier: 'Hardware Store', amount: '60' });
  assert.equal(u.next_on, null);
  assert.equal((await rec.runDue(t.s, { today: '2026-05-20' })).posted, 0);
  const made = await rec.createNow(t.s, { id: u.id, on: '2026-05-19' }, { today: '2026-05-20' });
  assert.deepEqual([made.occurrence_on, made.next_on], ['2026-05-19', null]);
  await assert.rejects(rec.createNow(t.s, { id: u.id, on: '2026-05-19' }, { today: '2026-05-20' }), /already created for 2026-05-19/);
  const cold = await makeBook('rec-cold@example.com', { live: false });
  const c = await rec.createRecurring(cold.s, { name: 'Phone', kind: 'expense', mode: 'unscheduled', supplier: 'Telco', amount: '80' });
  await assert.rejects(rec.createNow(cold.s, { id: c.id }, { today: '2026-05-20' }), /Start this book first/);
});

test('a reminder switched to scheduled with the same rule restarts on or after today and never back-posts', async () => {
  const t = await makeBook('rec-remind-sched@example.com');
  const base = { name: 'Insurance', kind: 'bill', start_on: '2026-03-10', freq: 'MONTHLY', bymonthday: '10', supplier: 'Insurer Co', amount: '100', account_id: String(await t.acct('6250')), due_days: '10' };
  const { id } = await rec.createRecurring(t.s, { ...base, mode: 'reminder' });
  assert.equal(day((await row(id)).next_on), '2026-03-10');
  const upd = await rec.updateRecurring(t.s, { id, ...base, mode: 'scheduled' }, { today: '2026-10-12' });
  assert.equal(upd.next_on, '2026-11-10');
  assert.equal((await rec.runDue(t.s, { today: '2026-10-12' })).posted, 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM field_company_expenses WHERE project_id=?', [t.projectId]), 0);
});

test('runAll covers every started book with the app; the daily job is enqueued once per Eastern day', async () => {
  const t = await makeBook('rec-all@example.com');
  await rent(t);
  const cold = await makeBook('rec-all-cold@example.com', { live: false });
  await rec.createRecurring(cold.s, { name: 'Rent', kind: 'expense', mode: 'scheduled', start_on: '2026-03-01', freq: 'MONTHLY', bymonthday: '1', supplier: 'Landlord', amount: '10' });
  assert.deepEqual(await rec.runAll({ today: '2026-03-01' }), { books: 1, posted: 1, errors: 0 });
  const now = new Date('2026-03-01T15:00:00Z');
  assert.ok(await rec.enqueueRecurringRun({ now }));
  assert.equal(await rec.enqueueRecurringRun({ now }), null);
});
