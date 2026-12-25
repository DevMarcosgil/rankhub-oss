// test/books-qbo.test.js — QuickBooks parity (2026-12-14): shared open-A/R cohesion, sales tax,
// payroll posting, purchase orders, sales receipts, dunning drafts.
import './ros-env.js';
import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { dbAvailable, resetTables } from './helpers.js';
import { emptyBook, seedBook } from './books-fixture.js';
import * as qbo from '../src/books/qbo.js';
import * as shared from '../src/books/open-ar-shared.js';
import * as ledger from '../src/books/ledger.js';
import { tx } from '../src/crm/store.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(closePool);

test('shared open-invoice definition: one status set for every surface', () => {
  assert.deepEqual(shared.OPEN_INVOICE_STATUSES, ['issued', 'partial']);
  assert.equal(shared.isOpenInvoice('issued', 500), true);
  assert.equal(shared.isOpenInvoice('partial', 1), true);
  assert.equal(shared.isOpenInvoice('paid', 500), false);
  assert.equal(shared.isOpenInvoice('draft', 500), false);
  assert.equal(shared.isOpenInvoice('issued', 0), false);
  const t = shared.openInvoiceTotal([{ status: 'issued', balance_cents: 700 }, { status: 'paid', balance_cents: 900 }, { status: 'partial', balance_cents: 300 }]);
  assert.equal(t.count, 2); assert.equal(t.balance_cents, 1000);
});

test('cohesion: openTotals on the seeded book matches the fixture balances', async () => {
  const t = await seedBook(app, 'qbo-cohesion@example.com');
  const ar = await qbo.openTotals(t.s, 'ar', '2026-03-10');
  // Fixture: invoice 2,120 paid 1,000 -> 1,120 open; field A/R 700 paid in full -> 0.
  assert.equal(ar.balance_cents, 112000);
  assert.equal(ar.count, 1);
  assert.ok(ar.tie, 'ledger tie-out carried');
  const page = await t.read('receivables');
  assert.equal(page.state, 'ok');
});

test('sales tax: receipt collects tax, report reads it from the ledger, period closes', async () => {
  const t = await emptyBook(app, 'qbo-tax@example.com');
  const r = await qbo.createSalesReceipt(t.s, { party: 'Cash Customer', receipt_date: '2026-02-03', amount: '1000', tax: '60' });
  assert.equal(r.total_cents, 106000);
  const rep = await qbo.taxReport(t.s, { from: '2026-02-01', to: '2026-02-28' });
  assert.equal(rep.collected_cents, 6000);
  assert.equal(rep.owed_cents, 6000);
  const p = await qbo.openTaxPeriod(t.s, { agency: 'Kentucky', period_start: '2026-02-01', period_end: '2026-02-28' });
  assert.equal(p.collected_cents, 6000);
  await qbo.closeTaxPeriod(t.s, { id: p.id, paid: '60', filed_on: '2026-03-15' });
  const rep2 = await qbo.taxReport(t.s, {});
  assert.equal(rep2.periods[0].status, 'closed');
  const page = await t.read('tax');
  assert.equal(page.state, 'ok');
});

test('payroll: a posted run balances in the ledger (wages + taxes = liabilities + net)', async () => {
  const t = await emptyBook(app, 'qbo-payroll@example.com');
  const run = await qbo.createPayrollRun(t.s, { run_date: '2026-02-06', lines: [{ payee_name: 'Crew One', gross: '2000', withholding: '300', employer_tax: '153' }] });
  assert.equal(run.gross_cents, 200000); assert.equal(run.net_cents, 170000);
  const posted = await qbo.postPayrollRun(t.s, { id: run.id });
  assert.ok(posted.journal_id > 0);
  const entry = await tx((db) => ledger.liveEntry(db, t.s, 'manual', posted.journal_id));
  assert.ok(entry, 'journal entry exists');
  const lines = await q('SELECT debit_cents, credit_cents FROM books_journal_lines WHERE journal_id=?', [posted.journal_id]);
  const dr = lines.reduce((a, l) => a + BigInt(l.debit_cents), 0n);
  const cr = lines.reduce((a, l) => a + BigInt(l.credit_cents), 0n);
  assert.equal(dr, cr);
  assert.equal(dr, 215300n); // 2000 gross + 153 employer tax
  await assert.rejects(() => qbo.postPayrollRun(t.s, { id: run.id }), /already posted/);
  const page = await t.read('payroll');
  assert.equal(page.state, 'ok');
});

test('purchase orders: create, total, convert to a bill exactly once', async () => {
  const t = await emptyBook(app, 'qbo-po@example.com');
  const po = await qbo.createPo(t.s, { supplier: 'ABC Supply', po_date: '2026-02-05', lines: [{ description: 'Shingles', qty: 10, unit: '45' }, { description: 'Felt', qty: 2, unit: '25' }] });
  assert.equal(po.total_cents, 50000);
  const results = await Promise.allSettled([1,2].map(() => qbo.convertPoToBill(t.s, { id: po.id })));
  const winners = results.filter(r => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /already a bill/);
  const conv = winners[0].value;
  assert.ok(conv.bill.id > 0);
  await assert.rejects(() => qbo.convertPoToBill(t.s, { id: po.id }), /already a bill/);
  const page = await t.read('purchase-orders');
  assert.equal(page.state, 'ok');
});

test('ROS money books page carries the native Books tiles', async () => {
  const t = await emptyBook(app, 'qbo-ros@example.com');
  const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
  await setWorkspaceApps(t.workspaceId, APP_KEYS, { source: 'owner' });
  const r = await t.b.get(`/ros/money/books?format=json&project=${t.projectId}`);
  assert.equal(r.statusCode, 200, r.body);
  const view = r.json();
  const labels = (view.books_native || []).map((x) => x.label);
  for (const want of ['Sales Tax', 'Payroll', 'Purchase Orders', 'Sales Receipts', 'Credit Memos', 'Reminders']) assert.ok(labels.includes(want), `missing tile ${want}`);
});

test('dunning: drafts come from open A/R and nothing is marked sent by building them', async () => {
  const t = await seedBook(app, 'qbo-dunning@example.com');
  const built = await qbo.buildDunningQueue(t.s);
  assert.ok(built.made >= 1);
  const rows = await qbo.listDunning(t.s);
  assert.ok(rows.every((r) => r.status === 'draft'));
  const page = await t.read('dunning');
  assert.equal(page.state, 'ok');
  const cm = await t.read('credit-memos');
  assert.equal(cm.state, 'ok');
  const sr = await t.read('sales-receipts');
  assert.equal(sr.state, 'ok');
});
