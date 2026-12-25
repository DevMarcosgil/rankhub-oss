// test/books-p5-bills.test.js — Books PR 5 Task 2: a job bill (field_ap) gets its vendor (found or created by name), a
// due date from the vendor's terms unless one is typed, the vendor's default expense account unless one is picked; its
// ledger lines carry the vendor; editing the supplier relinks the vendor; the A/P list shows vendor and approval.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const fstore = await import('../src/field/store.js');
const vendors = await import('../src/books/vendors.js');
const items = await import('../src/books/open-items.js');
const { makeBook, newJob, rows, balanced } = await import('./books-p5-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const apRow = (id) => one('SELECT * FROM field_ap WHERE id=?', [id]);
const iso = (d) => (d == null ? null : new Date(d).toISOString().slice(0, 10));
const lineVendors = async (projectId, kind, id) => (await q('SELECT DISTINCT l.vendor_id FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id WHERE j.project_id=? AND j.source_kind=? AND j.source_id=? AND j.reversal_of_id=0', [projectId, kind, id])).map((r) => (r.vendor_id == null ? null : Number(r.vendor_id)));

test('a job bill gets its vendor, due date = invoice date + terms, and the vendor default account; typed values win', async () => {
  const t = await makeBook('bills@example.com');
  const job = await newJob(t);
  const { id: vid } = await vendors.createVendor(t.s, { name: 'Roof Depot', terms_days: '15', default_account_id: await t.acct('5100') });
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'roof depot', amount: '200', invoice_date: '2026-03-01', invoice_no: 'RD-1' });
  let r = await apRow(a.id);
  assert.deepEqual([Number(r.vendor_id), iso(r.due_date), Number(r.account_id), r.approval, r.kind], [vid, '2026-03-16', await t.acct('5100'), 'none', 'bill']);
  assert.deepEqual(await rows(t.projectId, 'bill', a.id), [['5100', 20000, 0, 'accrual'], ['2000', 0, 20000, 'accrual']], 'Dr the vendor default account, Cr A/P');
  assert.deepEqual(await lineVendors(t.projectId, 'bill', a.id), [vid], 'every line carries the vendor');

  const b = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Roof Depot', amount: '50', invoice_date: '2026-03-01', due_date: '2026-04-30', account_id: await t.acct('5000') });
  r = await apRow(b.id);
  assert.deepEqual([iso(r.due_date), Number(r.account_id)], ['2026-04-30', await t.acct('5000')], 'a typed due date and account win');

  const c = await fstore.addAp(t.s, { job_id: job.id, supplier: 'New Lumber Co', amount: '75', invoice_date: '2026-03-10', source: 'chat' });
  r = await apRow(c.id);
  const nv = await one('SELECT * FROM books_vendors WHERE project_id=? AND name=?', [t.projectId, 'New Lumber Co']);
  assert.deepEqual([Number(r.vendor_id), iso(r.due_date), r.account_id], [Number(nv.id), '2026-04-09', null], 'a new name makes a vendor with 30-day terms; no account = the materials default at posting');
  assert.deepEqual(await rows(t.projectId, 'bill', c.id), [['5000', 7500, 0, 'accrual'], ['2000', 0, 7500, 'accrual']]);

  const d = await fstore.addAp(t.s, { job_id: job.id, vendor_id: String(vid), amount: '10' });
  r = await apRow(d.id);
  assert.deepEqual([r.supplier, Number(r.vendor_id), r.due_date], ['Roof Depot', vid, null], 'vendor picked by id names the supplier; no invoice date, no due date');

  await assert.rejects(fstore.addAp(t.s, { job_id: job.id, supplier: 'X', amount: '1', account_id: await t.acct('1000') }), /expense account/);
  const e = await fstore.addAp(t.s, { job_id: job.id, supplier: 'X', amount: '1', receipt_id: '99' });
  assert.equal((await apRow(e.id)).receipt_id, null, 'a request body cannot set receipt_id');
  await balanced(t.projectId);
});

test('the bill payment carries the vendor; editing the supplier relinks the vendor', async () => {
  const t = await makeBook('bills-pay@example.com');
  const job = await newJob(t);
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '120', invoice_date: '2026-02-01' });
  await fstore.markApPaid(t.s, { id: a.id, paid_at: '2026-02-20' });
  const abc = Number((await apRow(a.id)).vendor_id);
  assert.deepEqual(await lineVendors(t.projectId, 'bill_payment', a.id), [abc]);
  const j = await one('SELECT revision FROM field_jobs WHERE id=?', [job.id]);
  await fstore.editLine(t.s, { line: 'ap', id: a.id, job_id: job.id, revision: j.revision, supplier: 'XYZ Roofing Supply' });
  const xyz = await one('SELECT id FROM books_vendors WHERE project_id=? AND name=?', [t.projectId, 'XYZ Roofing Supply']);
  assert.equal(Number((await apRow(a.id)).vendor_id), Number(xyz.id));
  // Review fix: the posted lines follow the relinked vendor (same amounts, so nothing is re-posted: the tag is updated).
  assert.deepEqual(await lineVendors(t.projectId, 'bill', a.id), [Number(xyz.id)], 'the bill lines carry the new vendor');
  assert.deepEqual(await lineVendors(t.projectId, 'bill_payment', a.id), [Number(xyz.id)], 'the payment lines carry the new vendor');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind='bill' AND source_id=?", [t.projectId, a.id])).n), 1, 'not re-posted');
  await balanced(t.projectId);
});

test('the A/P list carries vendor and approval and filters by vendor', async () => {
  const t = await makeBook('bills-list@example.com');
  const job = await newJob(t);
  await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '30', invoice_date: '2026-02-01' });
  await fstore.addAp(t.s, { job_id: job.id, supplier: 'Roof Depot', amount: '40', invoice_date: '2026-02-01' });
  const rd = await one('SELECT id FROM books_vendors WHERE project_id=? AND name=?', [t.projectId, 'Roof Depot']);
  const list = await items.listOpenItems(t.s, 'ap', { vendor_id: String(rd.id) }, '2026-06-30');
  assert.deepEqual(list.rows.map((r) => [r.party, r.vendor, r.vendor_id, r.approval, r.due_date]), [['Roof Depot', 'Roof Depot', Number(rd.id), 'none', '2026-03-03']]);
  assert.equal((await items.listOpenItems(t.s, 'ap', {}, '2026-06-30')).tie.matched, true);
});

// Review fix: the due date follows the invoice date and the vendor's terms when they are edited on the job page, unless
// someone typed a due date of their own (it no longer matches the old invoice date + terms).
test('editing the invoice date or supplier recomputes a due date that came from the terms; a typed due date stays', async () => {
  const t = await makeBook('bills-due@example.com');
  const job = await newJob(t);
  await vendors.createVendor(t.s, { name: 'Roof Depot', terms_days: '15' });
  const rev = async () => (await one('SELECT revision FROM field_jobs WHERE id=?', [job.id])).revision;
  const edit = async (id, input) => fstore.editLine(t.s, { line: 'ap', id, job_id: job.id, revision: await rev(), ...input });
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '10', source: 'chat' });
  assert.equal((await apRow(a.id)).due_date, null, 'no invoice date, no due date');
  await edit(a.id, { invoice_date: '2026-08-01' });
  assert.equal(iso((await apRow(a.id)).due_date), '2026-08-31', 'a date added later sets the due date (30-day default)');
  await edit(a.id, { invoice_date: '2026-09-01' });
  assert.equal(iso((await apRow(a.id)).due_date), '2026-10-01', 'a corrected invoice date moves it');
  await edit(a.id, { supplier: 'Roof Depot' });
  assert.equal(iso((await apRow(a.id)).due_date), '2026-09-16', 'a new vendor brings its terms');
  await edit(a.id, { invoice_date: '' });
  assert.equal((await apRow(a.id)).due_date, null, 'invoice date cleared, due date cleared');
  const b = await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '10', invoice_date: '2026-03-01', due_date: '2026-06-30' });
  await edit(b.id, { invoice_date: '2026-03-05' });
  assert.equal(iso((await apRow(b.id)).due_date), '2026-06-30', 'a typed due date is kept');
  await balanced(t.projectId);
});
