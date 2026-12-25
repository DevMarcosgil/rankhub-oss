// test/books-p7-budget-vs-actual.test.js — Books PR 7a Task 3: budget vs actual by account (whole months of budget,
// the exact range of actuals, cash vs accrual, a job), the report page and its gates, the spec path, the pack page.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const fstore = await import('../src/field/store.js');
const budgets = await import('../src/books/budgets.js');
const pack = await import('../src/books/pack.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');
const { makeBook, memberWith, manual, grid, newJob } = await import('./books-p7-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function seeded(email) {
  const t = await makeBook(email, { app });
  await budgets.saveGrid(t.s, { year: '2026', ...(await grid(t, '4000', ['10000', '10000'])), ...(await grid(t, '6500', Array(12).fill('1200'))) });
  await manual(t, '2026-01-15', 'Jan job', '1000', '4000', 900000);
  await manual(t, '2026-02-10', 'Feb job', '1000', '4000', 1250000);
  await manual(t, '2026-01-01', 'Jan rent', '6500', '1000', 120000);
  await manual(t, '2026-02-01', 'Feb rent', '6500', '1000', 130000);
  return t;
}
const pick = (r, number) => { const l = r.lines.find((x) => x.number === number); return [l.budget, l.actual, l.diff, l.pct]; };

test('budget vs actual: per account and totals, whole months of budget, the exact range of actuals', async () => {
  const t = await seeded('bva-store@example.com');
  let r = await budgets.budgetVsActual(t.s, { from: '2026-01-01', to: '2026-02-28', basis: 'cash' });
  assert.deepEqual(pick(r, '4000'), [2000000n, 2150000n, 150000n, 107.5]);
  assert.deepEqual(pick(r, '6500'), [240000n, 250000n, 10000n, 104.1]);
  assert.deepEqual([r.totals.net.budget, r.totals.net.actual, r.totals.net.diff, r.totals.net.pct], [1760000n, 1900000n, 140000n, 107.9]);
  assert.deepEqual([r.budget_months, r.has_budget], ['2026-01 to 2026-02', true]);
  r = await budgets.budgetVsActual(t.s, { from: '2026-01-01', to: '2026-02-09', basis: 'cash' });
  assert.deepEqual(pick(r, '4000'), [2000000n, 900000n, -1100000n, 45], 'February is budgeted whole; its income on the 10th is outside the range');
  r = await budgets.budgetVsActual(t.s, { from: '2026-03-01', to: '2026-03-31', basis: 'cash' });
  assert.deepEqual(pick(r, '6500'), [120000n, 0n, -120000n, 0]);
  assert.equal(r.lines.some((l) => l.number === '4000'), false, 'no budget and no actual in March');
  const rows = budgets.bvaRows(r);
  assert.deepEqual(rows.map((x) => x.label).filter((l) => /^(Income|Expenses|Net Income|Gross Profit)$/.test(l)), ['Income', 'Gross Profit', 'Expenses', 'Net Income']);
});

test('a job: its own budget against the job-tagged lines (accrual); no budget says so', async () => {
  const t = await makeBook('bva-job@example.com', { app });
  const job = await newJob(t);
  await budgets.saveGrid(t.s, { year: '2026', job_id: String(job.id), ...(await grid(t, '4000', ['5000'])) });
  await fstore.addAr(t.s, { job_id: job.id, amount: '4000', paid: '0', invoice_date: '2026-01-20' });
  const r = await budgets.budgetVsActual(t.s, { from: '2026-01-01', to: '2026-01-31', basis: 'accrual', job_id: String(job.id) });
  assert.deepEqual([r.totals.income.budget, r.totals.income.actual, r.totals.income.diff, r.totals.income.pct], [500000n, 400000n, -100000n, 80]);
  const whole = await budgets.budgetVsActual(t.s, { from: '2026-01-01', to: '2026-01-31', basis: 'accrual' });
  assert.deepEqual([whole.has_budget, whole.totals.income.actual], [false, 400000n]);
});

test('the report page: columns, the job filter, the spec path, money hidden without money.view, HTML', async () => {
  const t = await seeded('bva-page@example.com');
  const d = await t.read('budget-vs-actual', '&from=2026-01-01&to=2026-02-28&basis=cash');
  assert.deepEqual(d.tables[0].columns.map((c) => c.label), ['Account', 'Budget $', 'Actual $', 'Over (under) budget $', '% of budget']);
  const rent = d.tables[0].rows.find((x) => x.line === '6500 Rent');
  assert.deepEqual([rent.budget, rent.actual, rent.diff, rent.pct], ['2,400.00', '2,500.00', '100.00', '104.1%']);
  assert.deepEqual(d.extra.net, { budget_cents: 1760000, actual_cents: 1900000 });
  assert.match(d.tables[0].note, /Budget counts whole months: 2026-01 to 2026-02/);
  const go = await t.b.get(`/books/reports/budget-vs-actual?project=${t.projectId}`);
  assert.equal(go.statusCode, 302);
  assert.equal(go.headers.location, `/books/budget-vs-actual?project=${t.projectId}`);
  const reader = await memberWith(app, t, ['books.view'], 'bva-reader@example.com');
  const hidden = (await reader.b.get(t.url('budget-vs-actual', '&from=2026-01-01&to=2026-02-28'))).json();
  assert.deepEqual(hidden.tables[0].columns.map((c) => c.label), ['Account']);
  const html = await t.b.get(`/books/budget-vs-actual?project=${t.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /name="job_id"/);
  assert.doesNotMatch(html.body, /This tool hit an error/);
});

test('management pack: a Budget vs Actual page when the period has a budget', async () => {
  const t = await seeded('bva-pack@example.com');
  const doc = await PDFDocument.load(await pack.packPdf(t.s, { from: '2026-01-01', to: '2026-02-28', bookName: 'Book' }));
  assert.equal(doc.getPageCount(), 7, 'cover, P&L, Balance Sheet, Cash Flow, Budget vs Actual, A/R aging, A/P aging');
  const bare = await makeBook('bva-pack-bare@example.com', { app });
  const plain = await PDFDocument.load(await pack.packPdf(bare.s, { from: '2026-01-01', to: '2026-02-28', bookName: 'Book' }));
  assert.equal(plain.getPageCount(), 6);
});

test('management pack: a period over 36 months still downloads, without the Budget vs Actual page', async () => {
  const t = await seeded('bva-pack-long@example.com');
  const doc = await PDFDocument.load(await pack.packPdf(t.s, { from: '2023-01-01', to: '2026-10-12', bookName: 'Book' }));
  assert.equal(doc.getPageCount(), 6);
  const bare = await makeBook('bva-pack-long-bare@example.com', { app });
  const plain = await PDFDocument.load(await pack.packPdf(bare.s, { from: '2022-01-01', to: '2026-10-12', bookName: 'Book' }));
  assert.equal(plain.getPageCount(), 6);
});
