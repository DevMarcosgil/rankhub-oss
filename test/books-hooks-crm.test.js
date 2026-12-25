// test/books-hooks-crm.test.js — Books P2 posting hooks on CRM money (spec Decision 2 + the Posting table): one
// fixture per hook asserting exactly its rows, rollback on a refused post, and the no-op before Books is live.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContactTx } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const payx = await import('../src/crm/payments-extra.js');
const charts = await import('../src/books/charts.js');
const hooks = await import('../src/books/hooks.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

async function book(email, { live = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  if (live) await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const contact = await createContactTx(s, { name: 'Ann Lee', email: 'ann@example.com' });
  return { s, projectId, contactId: contact.id };
}
// An invoice: lines [description, unit price, taxable], then discount and tax rate set directly and recomputed.
async function invoice(b, lines, { discount = 0, rateBp = 0, kind = 'invoice' } = {}) {
  const d = await pay.createDocument(b.s, { kind, contact_id: b.contactId });
  for (const [description, price, taxable] of lines) await pay.addLine(b.s, { document_id: d.id, description, quantity: '1', unit_price: price, taxable: taxable ? '1' : '0' });
  await q('UPDATE crm_documents SET discount_cents=?, tax_rate_bp=?, due_date=COALESCE(due_date, ?) WHERE id=?', [discount, rateBp, '2099-12-31', d.id]); // a due date: Record payment needs one (Roofr RX-w4-13)
  await tx(async (db) => pay.recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=?', [d.id])));
  return d.id;
}
const rows = async (projectId, kind, sourceId) => (await q(`SELECT a.number, l.debit_cents, l.credit_cents, l.basis FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id JOIN books_accounts a ON a.id=l.account_id
  WHERE j.project_id=? AND j.source_kind=? AND j.source_id=? AND j.reversal_of_id=0 ORDER BY j.id, l.id`, [projectId, kind, sourceId])).map((r) => [r.number, Number(r.debit_cents), Number(r.credit_cents), r.basis]);
const balanced = async (projectId) => {
  for (const basis of ['accrual', 'cash']) {
    const r = await one("SELECT COALESCE(SUM(debit_cents),0) AS dr, COALESCE(SUM(credit_cents),0) AS cr FROM books_journal_lines WHERE project_id=? AND basis IN (?,'both')", [projectId, basis]);
    assert.equal(Number(r.dr), Number(r.cr), `${basis} basis balances`);
  }
};
const net = async (projectId, number, basis = 'accrual') => Number((await one(`SELECT COALESCE(SUM(l.debit_cents),0) - COALESCE(SUM(l.credit_cents),0) AS n FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id
  WHERE l.project_id=? AND a.number=? AND l.basis IN (?,'both')`, [projectId, number, basis])).n);
const payKey = () => randomUUID();

test('migration 172 adds the posting-link columns', async () => {
  const want = { field_ap: ['due_date', 'vendor_id', 'account_id', 'receipt_id', 'kind', 'approval', 'paid_method', 'paid_bank_account_id', 'billed_document_id'], field_company_expenses: ['account_id', 'paid_at', 'paid_cents', 'paid_bank_account_id'], field_costs: ['account_id', 'billed_document_id'], field_time_entries: ['billed_document_id'], crm_documents: ['reminders_off', 'viewed_at', 'statement_id'], crm_document_lines: ['income_account_id'], crm_products: ['income_account_id', 'tax_category'], crm_manual_payments: ['deposit_id'], crm_tax_rates: ['agency', 'filing'], field_ar: ['account_id', 'gross_cents', 'split_cents', 'referral_cents'] };
  for (const [table, cols] of Object.entries(want)) for (const c of cols) {
    assert.ok(await one('SELECT 1 AS x FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?', [table, c]), `${table}.${c}`);
  }
});

test('invoice issued: Dr A/R total, Cr income per line account net of discount, Cr Sales Tax (accrual only)', async () => {
  const b = await book('inv@example.com');
  const id = await invoice(b, [['Roof section', '1000', true], ['Gutter repair', '500', false]], { discount: 15000, rateBp: 600 });
  const second = (await one('SELECT id FROM crm_document_lines WHERE document_id=? ORDER BY position, id LIMIT 1 OFFSET 1', [id])).id;
  await q("UPDATE crm_document_lines SET income_account_id=(SELECT id FROM books_accounts WHERE project_id=? AND number='4100') WHERE id=?", [b.projectId, second]);
  await pay.finalize(b.s, { document_id: id });
  assert.equal(Number((await one('SELECT total_cents FROM crm_documents WHERE id=?', [id])).total_cents), 140400);
  assert.deepEqual(await rows(b.projectId, 'invoice', id), [['1100', 140400, 0, 'accrual'], ['4000', 0, 90000, 'accrual'], ['4100', 0, 45000, 'accrual'], ['2200', 0, 5400, 'accrual']]);
  await balanced(b.projectId);
});

test('zero-tax invoice posts no Sales Tax line; $0 invoice posts nothing and still issues (review focus 3)', async () => {
  const b = await book('zero@example.com');
  const id = await invoice(b, [['Labor', '800', false]], { rateBp: 600 });
  await pay.finalize(b.s, { document_id: id });
  assert.deepEqual(await rows(b.projectId, 'invoice', id), [['1100', 80000, 0, 'accrual'], ['4000', 0, 80000, 'accrual']]);
  const free = await invoice(b, [['Warranty visit', '0', false]]);
  const r = await pay.finalize(b.s, { document_id: free });
  assert.equal(r.status, 'issued');
  assert.deepEqual(await rows(b.projectId, 'invoice', free), []);
});

test('two half payments recognize exactly the invoice on the cash basis (review focus 3)', async () => {
  const b = await book('pay@example.com');
  const id = await invoice(b, [['Roof section', '1000', true], ['Gutter repair', '500', false]], { discount: 15000, rateBp: 600 });
  const second = (await one('SELECT id FROM crm_document_lines WHERE document_id=? ORDER BY position, id LIMIT 1 OFFSET 1', [id])).id;
  await q("UPDATE crm_document_lines SET income_account_id=(SELECT id FROM books_accounts WHERE project_id=? AND number='4100') WHERE id=?", [b.projectId, second]);
  await pay.finalize(b.s, { document_id: id });
  await pay.recordPayment(b.s, { document_id: id, amount: '702.00', method: 'check', received_on: '2026-03-01', request_key: payKey() });
  const p1 = Number((await one('SELECT id FROM crm_manual_payments WHERE document_id=? ORDER BY id LIMIT 1', [id])).id);
  assert.deepEqual(await rows(b.projectId, 'payment', p1), [['1050', 70200, 0, 'both'], ['1100', 0, 70200, 'accrual'], ['4000', 0, 45000, 'cash'], ['4100', 0, 22500, 'cash'], ['2200', 0, 2700, 'cash']]);
  await pay.recordPayment(b.s, { document_id: id, amount: '702.00', method: 'check', received_on: '2026-03-15', request_key: payKey() });
  assert.equal(await net(b.projectId, '4000', 'cash'), -90000);
  assert.equal(await net(b.projectId, '4100', 'cash'), -45000);
  assert.equal(await net(b.projectId, '2200', 'cash'), -5400);
  assert.equal(await net(b.projectId, '1100', 'accrual'), 0, 'A/R is cleared');
  await balanced(b.projectId);
});

test('a penny payment rounds by largest remainder and the next payments catch up exactly', async () => {
  const b = await book('penny@example.com');
  const id = await invoice(b, [['Shingles', '1000', true]], { rateBp: 600 });
  await pay.finalize(b.s, { document_id: id });
  for (const amt of ['0.01', '0.01', '1059.98']) await pay.recordPayment(b.s, { document_id: id, amount: amt, method: 'cash', received_on: '2026-04-01', request_key: payKey() });
  assert.equal(await net(b.projectId, '4000', 'cash'), -100000);
  assert.equal(await net(b.projectId, '2200', 'cash'), -6000);
  await balanced(b.projectId);
});

test('payment larger than the balance posts nothing (review focus 1)', async () => {
  const b = await book('over@example.com');
  const id = await invoice(b, [['Repair', '100', false]]);
  await pay.finalize(b.s, { document_id: id });
  const before = Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [b.projectId])).n);
  await assert.rejects(pay.recordPayment(b.s, { document_id: id, amount: '100.01', method: 'cash', request_key: payKey() }), /more than the balance/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [b.projectId])).n), before);
});

test('payment reversal reverses the payment entry; a later payment still recognizes the cash exactly', async () => {
  const b = await book('rev@example.com');
  const id = await invoice(b, [['Repair', '300', false]]);
  await pay.finalize(b.s, { document_id: id });
  await pay.recordPayment(b.s, { document_id: id, amount: '300', method: 'check', received_on: '2026-05-01', request_key: payKey() });
  const p = Number((await one('SELECT id FROM crm_manual_payments WHERE document_id=? ORDER BY id LIMIT 1', [id])).id);
  await payx.reversePayment(b.s, { payment_id: p, reason: 'Bounced' });
  const j = await one("SELECT id, locked FROM books_journal WHERE project_id=? AND source_kind='payment' AND source_id=? AND reversal_of_id=0", [b.projectId, p]);
  assert.equal(Number(j.locked), 1);
  assert.ok(await one('SELECT id FROM books_journal WHERE reversal_of_id=?', [j.id]));
  assert.equal(await net(b.projectId, '1100', 'accrual'), 30000, 'A/R open again');
  await pay.recordPayment(b.s, { document_id: id, amount: '300', method: 'cash', request_key: payKey() });
  assert.equal(await net(b.projectId, '4000', 'cash'), -30000);
  await balanced(b.projectId);
});

test('credit memo posts when applied: Dr income, Cr A/R (accrual); finalizing the credit posts nothing', async () => {
  const b = await book('credit@example.com');
  const inv = await invoice(b, [['Repair', '500', false]]);
  await pay.finalize(b.s, { document_id: inv });
  const cr = await invoice(b, [['Goodwill credit', '100', false]], { kind: 'credit' });
  await pay.finalize(b.s, { document_id: cr });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind='invoice' AND source_id=?", [b.projectId, cr])).n), 0);
  await payx.applyCredit(b.s, { credit_id: cr, invoice_id: inv, amount: '40' });
  const app = Number((await one('SELECT id FROM crm_credit_applications WHERE credit_id=?', [cr])).id);
  assert.deepEqual(await rows(b.projectId, 'credit', app), [['4000', 4000, 0, 'accrual'], ['1100', 0, 4000, 'accrual']]);
  await balanced(b.projectId);
});

test('void and delete of an issued invoice reverse its entry; move payment reverses and re-posts', async () => {
  const b = await book('void@example.com');
  const a = await invoice(b, [['Repair', '200', false]]);
  await pay.finalize(b.s, { document_id: a });
  await pay.voidDocument(b.s, { document_id: a });
  assert.equal(await net(b.projectId, '1100'), 0);
  const d = await invoice(b, [['Repair', '250', false]]);
  await pay.finalize(b.s, { document_id: d });
  await pay.deleteInvoice(b.s, { document_id: d, confirm: '1' });
  assert.equal(await net(b.projectId, '1100'), 0, 'deleted invoice: A/R back to zero');
  const x = await invoice(b, [['Repair', '100', false]]);
  const y = await invoice(b, [['Repair', '100', false]]);
  await pay.finalize(b.s, { document_id: x });
  await pay.finalize(b.s, { document_id: y });
  await pay.recordPayment(b.s, { document_id: x, amount: '100', method: 'check', received_on: '2026-06-01', request_key: payKey() });
  const p = Number((await one('SELECT id FROM crm_manual_payments WHERE document_id=?', [x])).id);
  await payx.movePayment(b.s, { payment_id: p, to_document_id: y });
  assert.equal(await net(b.projectId, '1100'), 10000, 'x open again, y paid');
  await balanced(b.projectId);
});

test('void, delete, refund and bounce of post-dated records reverse on the original date, never before it', async () => {
  const b = await book('future@example.com');
  const today = new Date().toISOString().slice(0, 10);
  const ahead = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const entryDate = async (journalId) => String((await one("SELECT DATE_FORMAT(entry_date, '%Y-%m-%d') AS d FROM books_journal WHERE id=?", [journalId])).d);
  const reversalOf = async (kind, id) => {
    const j = await one('SELECT id, entry_date FROM books_journal WHERE project_id=? AND source_kind=? AND source_id=? AND reversal_of_id=0', [b.projectId, kind, id]);
    const r = await one('SELECT id FROM books_journal WHERE reversal_of_id=?', [j.id]);
    assert.ok(r, `${kind} #${id} is reversed`);
    return [await entryDate(j.id), await entryDate(r.id)];
  };
  // void of an invoice issued 30 days ahead
  const v = await invoice(b, [['Repair', '200', false]]);
  await q('UPDATE crm_documents SET issue_date=? WHERE id=?', [ahead(30), v]);
  await pay.finalize(b.s, { document_id: v });
  await pay.voidDocument(b.s, { document_id: v });
  assert.deepEqual(await reversalOf('invoice', v), [ahead(30), ahead(30)]);
  // delete of an invoice issued 45 days ahead
  const d = await invoice(b, [['Repair', '250', false]]);
  await q('UPDATE crm_documents SET issue_date=? WHERE id=?', [ahead(45), d]);
  await pay.finalize(b.s, { document_id: d });
  await pay.deleteInvoice(b.s, { document_id: d, confirm: '1' });
  assert.deepEqual(await reversalOf('invoice', d), [ahead(45), ahead(45)]);
  // refund and bounce of payments received 20 and 25 days ahead
  for (const [days, reason] of [[20, 'Refund'], [25, 'Bounced']]) {
    const inv = await invoice(b, [['Repair', '300', false]]);
    await pay.finalize(b.s, { document_id: inv });
    await pay.recordPayment(b.s, { document_id: inv, amount: '300', method: 'check', received_on: ahead(days), request_key: payKey() });
    const p = Number((await one('SELECT id FROM crm_manual_payments WHERE document_id=? ORDER BY id LIMIT 1', [inv])).id);
    await payx.reversePayment(b.s, { payment_id: p, reason });
    assert.deepEqual(await reversalOf('payment', p), [ahead(days), ahead(days)]);
  }
  // a past-dated record still reverses today
  const old = await invoice(b, [['Repair', '100', false]]);
  await q("UPDATE crm_documents SET issue_date='2026-02-01' WHERE id=?", [old]);
  await pay.finalize(b.s, { document_id: old });
  await pay.voidDocument(b.s, { document_id: old });
  assert.deepEqual(await reversalOf('invoice', old), ['2026-02-01', today]);
  assert.equal(await net(b.projectId, '1100'), 60000, 'withdrawn invoices net to zero; the two invoices whose payments reversed are open again');
  await balanced(b.projectId);
});

test('a refused post rolls the money write back (closing date in the future)', async () => {
  const b = await book('rollback@example.com');
  const id = await invoice(b, [['Repair', '100', false]]);
  await q("UPDATE books_settings SET closing_date='2099-12-31' WHERE project_id=?", [b.projectId]);
  await assert.rejects(pay.finalize(b.s, { document_id: id }), /closed through 2099-12-31/);
  const d = await one('SELECT status, number FROM crm_documents WHERE id=?', [id]);
  assert.equal(d.status, 'draft', 'the invoice did not issue');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [b.projectId])).n), 0);
});

test('a hook outside a transaction throws once Books is live, and is a no-op before (review focus 4)', async () => {
  const off = await book('off@example.com', { live: false });
  const id = await invoice(off, [['Repair', '100', false]]);
  await pay.finalize(off.s, { document_id: id });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [off.projectId])).n), 0, 'not live: the hook did nothing');
  const reader = { all: q, get: one, run: q };
  assert.equal(await hooks.invoiceIssued(reader, off.s, id), null, 'not live: no-op even outside a transaction');
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [off.projectId]);
  await assert.rejects(hooks.invoiceIssued(reader, off.s, id), /inside the caller's transaction/);
});

test('Books switched off after it went live: hooks are a no-op, so a closing date no longer refuses a CRM payment', async () => {
  const b = await book('appoff@example.com');
  const id = await invoice(b, [['Repair', '500', false]]);
  await pay.finalize(b.s, { document_id: id });
  await q("UPDATE books_settings SET closing_date='2026-03-31' WHERE project_id=?", [b.projectId]);
  await assert.rejects(pay.recordPayment(b.s, { document_id: id, amount: '100', method: 'check', received_on: '2026-02-10', request_key: payKey() }), /closed through 2026-03-31/, 'Books on: the closing date refuses it');
  const before = Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [b.projectId])).n);
  await setWorkspaceApps(b.s.workspaceId, ['books'], { status: 'canceled', source: 'owner' });
  const p = await pay.recordPayment(b.s, { document_id: id, amount: '100', method: 'check', received_on: '2026-02-10', request_key: payKey() });
  assert.ok(p, 'Books off: the payment records');
  assert.equal(Number((await one('SELECT paid_cents FROM crm_documents WHERE id=?', [id])).paid_cents), 10000);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [b.projectId])).n), before, 'Books off: nothing posted');
});
