// test/books-qbo2.test.js — QuickBooks parity wave 2 (2026-12-15): vendor credits, billable
// charges to invoice, saved reports, payroll liabilities + tax deposits, owner draws, close checklist.
import './ros-env.js';
import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { dbAvailable, resetTables } from './helpers.js';
import { emptyBook, seedBook } from './books-fixture.js';
import * as qbo2 from '../src/books/qbo2.js';
import * as ledger from '../src/books/ledger.js';
import { tx } from '../src/crm/store.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(closePool);

test('vendor credits: created through the bill flow and listed on their own page', async () => {
  const t = await emptyBook(app, 'qbo2-vc@example.com');
  const made = await qbo2.createVendorCredit(t.s, { supplier: 'ABC Supply', amount: '125.50', invoice_date: '2026-02-20', invoice_no: 'CR-9' });
  assert.ok(made.id > 0);
  const rows = await qbo2.listVendorCredits(t.s);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].amount_cents), 12550);
  const page = await t.read('vendor-credits');
  assert.equal(page.state, 'ok');
});

test('a billable charge cannot name a customer from a second business or an archived record', async () => {
  const t = await seedBook(app, 'scope@example.org');
  const other = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Other office','')", [t.s.workspaceId])).insertId;
  const input = { contact_id:t.contactId, description:'Service', amount:'20' };
  await assert.rejects(qbo2.createCharge({...t.s, projectId:other},input), /Customer not found/);
  await q('UPDATE crm_contacts SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?',
    [t.s.workspaceId,t.s.projectId,t.contactId]);
  await assert.rejects(qbo2.createCharge(t.s,input), /Customer not found/);
});

test('unbilled charges: two charges for one customer land on one invoice and are marked billed', async () => {
  const t = await seedBook(app, 'qbo2-charges@example.com');
  const c1 = await qbo2.createCharge(t.s, { contact_id: t.contactId, description: 'Extra trip', amount: '150', charge_date: '2026-03-01' });
  const c2 = await qbo2.createCharge(t.s, { contact_id: t.contactId, description: 'Dump fee', amount: '75.25', charge_date: '2026-03-02' });
  let unbilled = await qbo2.listCharges(t.s, 'unbilled');
  assert.equal(unbilled.length, 2);
  const inv = await qbo2.addChargesToInvoice(t.s, { ids: [c1.id, c2.id] });
  assert.equal(inv.total_cents, 22525);
  const doc = await q('SELECT * FROM crm_documents WHERE id=?', [inv.document_id]);
  assert.equal(Number(doc[0].total_cents), 22525);
  unbilled = await qbo2.listCharges(t.s, 'unbilled');
  assert.equal(unbilled.length, 0);
  const billed = await qbo2.listCharges(t.s, 'billed');
  assert.equal(billed.length, 2);
  const page = await t.read('unbilled');
  assert.equal(page.state, 'ok');
});

test('saved reports: save, run href carries params, delete', async () => {
  const t = await emptyBook(app, 'qbo2-reports@example.com');
  const saved = await qbo2.saveReport(t.s, { name: 'Q1 P&L accrual', report_slug: 'profit-loss', from: '2026-01-01', to: '2026-03-31', basis: 'accrual' });
  const rows = await qbo2.listSavedReports(t.s);
  assert.equal(rows.length, 1);
  const href = qbo2.reportHref(t.s, rows[0]);
  assert.ok(href.startsWith('/books/profit-loss?'));
  assert.ok(href.includes('basis=accrual'));
  await qbo2.deleteSavedReport(t.s, { id: saved.id });
  assert.equal((await qbo2.listSavedReports(t.s)).length, 0);
  const page = await t.read('saved-reports');
  assert.equal(page.state, 'ok');
});

test('payroll liabilities: balances read the ledger and a recorded deposit pays one down', async () => {
  const t = await seedBook(app, 'qbo2-liab@example.com');
  const before_ = await qbo2.listLiabilities(t.s);
  const tax = before_.find((a) => a.detail_type === 'sales_tax_payable');
  assert.ok(tax, 'sales tax payable account listed');
  assert.equal(tax.balance_cents, 12000); // $120 tax on the seeded $2,120 invoice (accrual lines)
  const dep = await qbo2.recordTaxDeposit(t.s, { account_id: tax.id, amount: '120', deposit_date: '2026-03-15' });
  assert.ok(dep.journal_id > 0);
  const after_ = await qbo2.listLiabilities(t.s);
  assert.equal(after_.find((a) => a.id === tax.id).balance_cents, 0);
  const page = await t.read('payroll-liabilities');
  assert.equal(page.state, 'ok');
});

test('owner draws: a draw and a contribution post balanced journals to equity', async () => {
  const t = await seedBook(app, 'qbo2-draws@example.com');
  const d = await qbo2.createDraw(t.s, { kind: 'draw', amount: '500', draw_date: '2026-03-05', memo: 'Truck payment' });
  const c = await qbo2.createDraw(t.s, { kind: 'contribution', amount: '1000', draw_date: '2026-03-06' });
  const rows = await qbo2.listDraws(t.s);
  assert.equal(rows.length, 2);
  await tx(async (db) => {
    for (const jid of [d.journal_id, c.journal_id]) {
      const e = await ledger.liveEntry(db, t.s, 'manual', jid);
      assert.ok(e, 'journal exists');
      const lines = await q('SELECT debit_cents, credit_cents FROM books_journal_lines WHERE journal_id=?', [jid]);
      const dr = lines.reduce((a, l) => a + BigInt(l.debit_cents), 0n);
      const cr = lines.reduce((a, l) => a + BigInt(l.credit_cents), 0n);
      assert.equal(dr, cr);
      assert.ok(dr > 0n);
    }
  });
  const page = await t.read('owner-draws');
  assert.equal(page.state, 'ok');
});

test('close checklist: steps compute live and the page reads', async () => {
  const t = await seedBook(app, 'qbo2-close@example.com');
  const c = await qbo2.closeChecklist(t.s);
  assert.equal(c.total, 7);
  const tb = c.steps.find((x) => x.key === 'trial-balance');
  assert.equal(tb.ok, true);
  const page = await t.read('close-checklist');
  assert.equal(page.state, 'ok');
});

test('ROS money books tiles include the wave-2 pages', async () => {
  const t = await emptyBook(app, 'qbo2-ros@example.com');
  const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
  await setWorkspaceApps(t.workspaceId, APP_KEYS, { source: 'owner' });
  const r = await t.b.get(`/ros/money/books?format=json&project=${t.projectId}`);
  assert.equal(r.statusCode, 200, r.body);
  const labels = (r.json().books_native || []).map((x) => x.label);
  for (const want of ['Vendor Credits', 'Unbilled Charges', 'Saved Reports', 'Close Checklist', 'Payroll Liabilities', 'Owner Draws']) assert.ok(labels.includes(want), `missing tile ${want}`);
});
