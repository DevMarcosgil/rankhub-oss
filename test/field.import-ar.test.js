// test/field.import-ar.test.js — the Accounts Receivable tab of the sheet import (tab=ar): one receivable per sheet
// row, every row tied to a job, idempotent re-paste, and Job Profit picking the payments up. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const { previewSheetImport, applySheetImport } = await import('../src/field/import.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, projectId: p.insertId, userId };
}
const HEADER = 'Job ID,Date,Status,Billing Company,Total Contract Price,First Payment,Deductible,Final Payment,Balance Due';
const arCsv = (rows, header = HEADER) => [header, ...rows].join('\r\n');
const master = ['Job ID,Customer Name,Status,Repair Price', '26-10-Thistle,Rosemary Thistle,Completed,"$9,000.00"', '26-11-Fennimore,Walter Fennimore,Invoiced,"$2,500"', '26-12-Ames,Paula Ames,Sold,'].join('\n');
async function seeded(email) {
  const s = await scopeFor(email);
  await applySheetImport(s, { tab: 'master', csv: master });
  return s;
}
const jobId = async code => (await one('SELECT id FROM field_jobs WHERE job_code=?', [code])).id;
const arOf = async code => (await q('SELECT a.* FROM field_ar a JOIN field_jobs j ON j.id=a.job_id WHERE j.job_code=? ORDER BY a.id', [code]))
  .map(r => ({ invoice_no: r.invoice_no, date: field.fmtDate(r.invoice_date), due: r.due_date, amount: Number(r.amount_cents), paid: Number(r.paid_cents) }));
const logOf = async code => (await q("SELECT l.said, l.source, l.kind FROM field_log l JOIN field_jobs j ON j.id=l.job_id WHERE j.job_code=? AND l.said LIKE 'Imported from Accounts Receivable%' ORDER BY l.id", [code]));
const count = async () => Number((await one('SELECT COUNT(*) n FROM field_ar')).n);

test('A/R: preview writes nothing; apply writes billed, paid and date per row; Billing Company is listed ignored', async () => {
  const s = await seeded('ar1@example.com');
  const csv = arCsv([
    '26-10-Thistle,9/14/2025,Paid in Full,Fake Mutual Insurance,"$9,000.00","$4,000.00","$1,000.00","$4,000.00",$0.00',
    '26-11-Fennimore,10/1/2025,Deposit received,,"$2,500","$1,000",,,"$1,500"',
  ]);
  const p = await previewSheetImport(s, { tab: 'ar', csv });
  assert.deepEqual(p.counts, { create: 2, skip: 0, rejected: 0 });
  assert.deepEqual(p.ignored, ['Billing Company']);
  assert.equal(await count(), 0, 'preview writes nothing');
  const a = await applySheetImport(s, { tab: 'ar', csv });
  assert.deepEqual(a.counts, p.counts, 'preview matches apply');
  assert.deepEqual(a.rows, [{ row: 2, job_code: '26-10-Thistle', disposition: 'create' }, { row: 3, job_code: '26-11-Fennimore', disposition: 'create' }]);
  assert.deepEqual(await arOf('26-10-Thistle'), [{ invoice_no: 'Books A/R: Paid in Full', date: '2025-09-14', due: null, amount: 900000, paid: 900000 }]);
  assert.deepEqual(await arOf('26-11-Fennimore'), [{ invoice_no: 'Books A/R: Deposit received', date: '2025-10-01', due: null, amount: 250000, paid: 100000 }]);
  const log = await logOf('26-10-Thistle');
  assert.deepEqual(log.map(l => [l.said, l.source, l.kind]), [['Imported from Accounts Receivable row 2', 'import', 'update_job']]);
  const rec = await field.readJob(s, await jobId('26-11-Fennimore'));
  assert.equal(rec.totals.billed, 250000);
  assert.equal(rec.totals.balance_due, 150000);
  assert.equal(rec.ar.length, 1);
});

test('A/R: the raw sheet headers are accepted as aliases; a blank Status gives the bare marker; a long Status is cut to 60', async () => {
  const s = await seeded('ar2@example.com');
  const raw = 'Job ID,Column 4,Status,Billing Company,Total Contract Price,First Payment / ACV Received,Deductible Collected,Final Payment / Depreciation,Balance Due';
  const long = 'x'.repeat(80);
  const a = await applySheetImport(s, { tab: 'ar', csv: arCsv(['26-10-Thistle,9/14/2025,,,"$9,000.00","$4,000.00","$1,000.00",,"$4,000.00"', `26-11-Fennimore,,${long},,100,,,,100`], raw) });
  assert.deepEqual(a.counts, { create: 2, skip: 0, rejected: 0 });
  assert.deepEqual(a.ignored, ['Billing Company']);
  assert.deepEqual(await arOf('26-10-Thistle'), [{ invoice_no: 'Books A/R', date: '2025-09-14', due: null, amount: 900000, paid: 500000 }]);
  const [f] = await arOf('26-11-Fennimore');
  assert.equal(f.invoice_no.length, 60);
  assert.ok(f.invoice_no.startsWith('Books A/R: xxx'));
  assert.equal(f.date, null, 'Date is nullable');
});

test('A/R: a blank Total Contract Price with payments bills the payments and says so in the row note and the Job Log', async () => {
  const s = await seeded('ar3@example.com');
  const a = await applySheetImport(s, { tab: 'ar', csv: arCsv(['26-12-Ames,8/2/2026,Partial,,,"$300.00",,"$200.50",$0.00']) });
  assert.deepEqual(a.counts, { create: 1, skip: 0, rejected: 0 });
  assert.equal(a.rows[0].note, 'no contract price; billed set to payments');
  assert.deepEqual(await arOf('26-12-Ames'), [{ invoice_no: 'Books A/R: Partial', date: '2026-08-02', due: null, amount: 50050, paid: 50050 }]);
  assert.deepEqual((await logOf('26-12-Ames')).map(l => l.said), ['Imported from Accounts Receivable row 2 (no contract price; billed set to payments)']);
});

test('A/R: each reject reason, with the good rows still imported', async () => {
  const s = await seeded('ar4@example.com');
  await field.archiveJob(s, { job_id: await jobId('26-12-Ames') });
  const csv = arCsv([
    ',,,Fake Mutual Insurance,,,,,', // row 2: no Job ID and no money (an all-empty line is dropped by the CSV reader before it gets here)
    ',,Paid in Full,,"$1,000",,,,', // row 3: money, no Job ID
    '26-99-Nobody,9/1/2025,Paid,,"$500",,,,', // row 4: unknown job
    '26-11-Fennimore,9/1/2025,Open,Fake Mutual,,,,,"$2,500"', // row 5: a job, but no contract price and no payment (Balance Due alone is not money)
    '26-12-Ames,9/1/2025,Paid,,"$100",,,,', // row 6: archived job
    '26-10-Thistle,9/1/2025,Paid,,about nine grand,,,,', // row 7: bad amount text
    '26-10-Thistle,Sept 1,Paid,,"$9,000",,,,', // row 8: bad date text
    '26-10-Thistle,9/1/2025,Paid,,"$9,000","$9,000",,,0', // row 9: fine
    'Total,,,,"$12,000",,,,', // row 10: a totals line: money with a non-job Job ID
  ]);
  const p = await previewSheetImport(s, { tab: 'ar', csv });
  const a = await applySheetImport(s, { tab: 'ar', csv });
  assert.deepEqual(a.counts, { create: 1, skip: 0, rejected: 8 });
  assert.deepEqual(p.counts, a.counts, 'preview matches apply');
  const at = n => a.rows.find(r => r.row === n);
  assert.match(at(2).error, /^Blank row/);
  assert.equal(at(2).job_code, null);
  assert.match(at(3).error, /^Blank Job ID/);
  assert.match(at(4).error, /^No job 26-99-Nobody/);
  assert.match(at(5).error, /^No money on row/);
  assert.match(at(6).error, /archived/);
  assert.match(at(7).error, /Total Contract Price must be a dollar amount/);
  assert.match(at(8).error, /Date must be a date/);
  assert.equal(at(9).disposition, 'create');
  assert.match(at(10).error, /^No job Total/);
  assert.equal(await count(), 1);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM field_company_expenses")).n), 0, 'A/R never lands in company expenses');
});

test('A/R: a Balance Due that disagrees with price minus payments is a note on the row and the Job Log, never a rejection; one cent is tolerated', async () => {
  const s = await seeded('ar5@example.com');
  const csv = arCsv([
    '26-10-Thistle,9/14/2025,Paid,,"$9,000.00","$4,000.00",,"$4,000.00",$0.00', // sheet says 0, math says 1,000
    '26-11-Fennimore,9/14/2025,Open,,"$2,500","$1,000",,,"$1,500.01"', // off by a cent: fine
    '26-12-Ames,9/14/2025,Open,,,"$300",,,"$300"', // no contract price: billed = paid, so a 300 balance differs
  ]);
  const a = await applySheetImport(s, { tab: 'ar', csv });
  assert.deepEqual(a.counts, { create: 3, skip: 0, rejected: 0 });
  assert.equal(a.rows[0].note, 'balance in sheet $0.00 differs');
  assert.equal(a.rows[1].note, undefined);
  assert.equal(a.rows[2].note, 'no contract price; billed set to payments; balance in sheet $300.00 differs');
  assert.deepEqual((await logOf('26-10-Thistle')).map(l => l.said), ['Imported from Accounts Receivable row 2 (balance in sheet $0.00 differs)']);
  assert.deepEqual(await arOf('26-10-Thistle'), [{ invoice_no: 'Books A/R: Paid', date: '2025-09-14', due: null, amount: 900000, paid: 800000 }], 'the sheet balance is never written; billed and paid are');
});

test('A/R: re-pasting the tab is idempotent; identical rows match one-for-one; an app-typed receivable never hides a sheet row; two overlapping applies insert one set', async () => {
  const s = await seeded('ar6@example.com');
  const csv = arCsv([
    '26-10-Thistle,9/14/2025,Paid,,"$9,000","$9,000",,,0',
    '26-11-Fennimore,10/1/2025,Partial,,"$2,500","$1,000",,,"$1,500"',
    '26-11-Fennimore,10/1/2025,Partial,,"$2,500","$1,000",,,"$1,500"', // a genuine duplicate line in the sheet
  ]);
  assert.deepEqual((await applySheetImport(s, { tab: 'ar', csv })).counts, { create: 3, skip: 0, rejected: 0 });
  assert.equal(await count(), 3, 'two identical lines both import the first time');
  const p = await previewSheetImport(s, { tab: 'ar', csv });
  const again = await applySheetImport(s, { tab: 'ar', csv });
  assert.deepEqual(again.counts, { create: 0, skip: 3, rejected: 0 });
  assert.deepEqual(p.counts, again.counts, 'preview matches apply');
  assert.ok(again.rows.every(r => r.note === 'already imported'));
  assert.equal(await count(), 3, 'second apply adds nothing');
  assert.equal((await logOf('26-11-Fennimore')).length, 2, 'a skipped row writes no Job Log line');
  // the sheet moved on: a later status with more paid is a new line, not a duplicate
  const moved = arCsv(['26-11-Fennimore,10/1/2025,Paid in Full,,"$2,500","$1,000",,"$1,500",0']);
  assert.deepEqual((await applySheetImport(s, { tab: 'ar', csv: moved })).counts, { create: 1, skip: 0, rejected: 0 });
  // a receivable typed in the app is not an imported one, so it does not hide an identical sheet row
  await field.addAr(s, { job_id: await jobId('26-12-Ames'), amount: '400', paid: '400', invoice_date: '2026-08-02' });
  const typed = arCsv(['26-12-Ames,8/2/2026,Paid,,400,400,,,0']);
  assert.deepEqual((await applySheetImport(s, { tab: 'ar', csv: typed })).counts, { create: 1, skip: 0, rejected: 0 });
  assert.equal(await count(), 6);
  // overlapping applies of a fresh paste insert one set
  const fresh = arCsv(['26-10-Thistle,1/5/2026,Paid,,"$50","$50",,,0', '26-10-Thistle,1/5/2026,Paid,,"$50","$50",,,0', '26-10-Thistle,1/6/2026,Paid,,"$60","$60",,,0']);
  const [x, y] = await Promise.all([applySheetImport(s, { tab: 'ar', csv: fresh }), applySheetImport(s, { tab: 'ar', csv: fresh })]);
  assert.equal(x.counts.create + y.counts.create, 3);
  assert.equal(x.counts.skip + y.counts.skip, 3);
  assert.equal(await count(), 9);
});

test('A/R: Job Profit picks the import up (received, billed, outstanding change); the board Open value and job prices do not', async () => {
  const s = await seeded('ar7@example.com');
  const boardOpen = async () => (await field.listJobs(s)).filter(j => !['Paid', 'Canceled'].includes(j.status)).reduce((acc, j) => acc + Number(j.price_cents || 0), 0);
  const before = await field.jobProfit(s);
  const openBefore = await boardOpen();
  assert.equal(openBefore, 900000 + 250000);
  assert.deepEqual([before.totals.received_cents, before.totals.billed_cents, before.totals.outstanding_cents], [0, 0, 1150000]);
  const a = await applySheetImport(s, { tab: 'ar', csv: arCsv([
    '26-10-Thistle,9/14/2025,Paid in Full,,"$9,000.00","$4,000.00","$1,000.00","$4,000.00",$0.00',
    '26-11-Fennimore,10/1/2025,Deposit,,"$2,500","$1,000",,,"$1,500"',
    '26-12-Ames,10/2/2025,Deposit,,,"$300",,,0',
  ]) });
  assert.deepEqual(a.counts, { create: 3, skip: 0, rejected: 0 });
  const after = await field.jobProfit(s);
  assert.deepEqual([after.totals.received_cents, after.totals.billed_cents, after.totals.outstanding_cents], [900000 + 100000 + 30000, 900000 + 250000 + 30000, 1150000 - 1000000]);
  const row = code => after.rows.find(r => r.job_code === code);
  assert.deepEqual([row('26-10-Thistle').received_cents, row('26-10-Thistle').outstanding_cents], [900000, 0]);
  assert.deepEqual([row('26-11-Fennimore').received_cents, row('26-11-Fennimore').outstanding_cents], [100000, 150000]);
  assert.deepEqual([row('26-12-Ames').received_cents, row('26-12-Ames').outstanding_cents, row('26-12-Ames').needs_price, row('26-12-Ames').price_source], [30000, 0, false, 'ar'], 'a job with no bid or Repair Price takes the A/R contract as its price');
  assert.equal(await boardOpen(), openBefore, 'board Open value unchanged');
  // The stored Repair Price never moves; only the unpriced job's report price now comes from its A/R contract.
  assert.deepEqual((await q('SELECT price_cents FROM field_jobs ORDER BY id')).map(r => r.price_cents == null ? null : Number(r.price_cents)), [900000, 250000, null], 'no stored job price changes');
  assert.deepEqual(after.rows.map(r => r.price_source), ['job', 'job', 'ar']);
  assert.deepEqual((await q('SELECT job_code, status FROM field_jobs ORDER BY id')).map(r => r.status), ['Completed', 'Invoiced', 'Sold'], 'no job status changes');
});

test('A/R: imports are scoped to the caller project', async () => {
  const a = await seeded('ar8@example.com');
  const b = await scopeFor('ar9@example.com');
  const csv = arCsv(['26-10-Thistle,9/14/2025,Paid,,"$9,000","$9,000",,,0']);
  const r = await applySheetImport(b, { tab: 'ar', csv });
  assert.deepEqual(r.counts, { create: 0, skip: 0, rejected: 1 });
  assert.match(r.rows[0].error, /^No job 26-10-Thistle/);
  assert.equal(await count(), 0);
  assert.equal((await applySheetImport(a, { tab: 'ar', csv })).counts.create, 1);
  // the same paste into a second project that has its own copy of the job imports its own line
  await applySheetImport(b, { tab: 'master', csv: master });
  assert.equal((await applySheetImport(b, { tab: 'ar', csv })).counts.create, 1, 'another project does not see the first project\'s lines');
  assert.equal(await count(), 2);
  assert.equal((await field.jobProfit(b)).totals.received_cents, 900000);
  assert.equal((await field.jobProfit(a)).totals.received_cents, 900000);
});
