// src/books/qbo.js — QuickBooks parity additions (2026-12-14): sales-tax periods/report, payroll
// register, purchase orders, sales receipts, credit-memo surface and the dunning queue.
// Everything posts through src/books/ledger.js (the only journal writer) or the existing bill flow.
// Record-only by design, like the rest of Books: tax filing, payroll tax filing and payments happen
// outside RankHub and are recorded here; the pages say so.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import * as ledger from './ledger.js';
import * as bills from './bills.js';
import * as openItems from './open-items.js';

const W = (s) => [s.workspaceId, s.projectId];
const n = (v) => Number(v == null || v === '' ? 0 : v);
const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
function dayIn(v, label) {
  const s = String(v ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T12:00:00Z`))) fail(400, `${label} looks like 2026-03-31`);
  return s;
}
const dollars = (c) => (n(c) / 100).toFixed(2);

// ---------- Open A/R: the single shared total (cohesion) ----------
// Every surface that shows "open A/R" reads this: the open-items source rows (field A/R plus issued
// invoices), open balances only, with the ledger tie-out carried along. Classic Today, ROS Today,
// ROS Money and Books all consume listOpenItems; this is the totals view of that same list.
export async function openTotals(scope, side = 'ar', asOf) {
  const r = await openItems.listOpenItems(scope, side, { state: 'open' }, asOf);
  const open = r.rows.filter((x) => x.balance_cents !== 0);
  return {
    count: open.length,
    balance_cents: open.reduce((s, x) => s + x.balance_cents, 0),
    overdue_count: open.filter((x) => (x.age ?? 0) > 0).length,
    overdue_cents: open.filter((x) => (x.age ?? 0) > 0).reduce((s, x) => s + x.balance_cents, 0),
    tie: r.tie,
    rows: open,
  };
}

// ---------- Sales tax ----------
// Collected/owed comes from the ledger itself: the natural (credit) balance of the Sales Tax Payable
// account, plus the movement inside a period. Periods are a filing workflow on top: open one, record
// what was filed/paid outside RankHub, close it. Nothing is filed or paid here.
export async function taxReport(scope, { from, to } = {}) {
  const acct = await one("SELECT id, number, name FROM books_accounts WHERE workspace_id=? AND project_id=? AND detail_type='sales_tax_payable' LIMIT 1", W(scope));
  if (!acct) return { account: null, owed_cents: 0, collected_cents: 0, remitted_cents: 0, periods: [] };
  const bal = await one(`SELECT COALESCE(SUM(credit_cents),0) cr, COALESCE(SUM(debit_cents),0) dr FROM books_journal_lines
    WHERE workspace_id=? AND project_id=? AND account_id=? AND basis IN ('accrual','both')`, [...W(scope), acct.id]);
  const move = (f, t) => one(`SELECT COALESCE(SUM(credit_cents),0) cr, COALESCE(SUM(debit_cents),0) dr FROM books_journal_lines l
    JOIN books_journal j ON j.id=l.journal_id AND j.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.account_id=? AND l.basis IN ('accrual','both') AND j.entry_date>=? AND j.entry_date<=?`,
    [...W(scope), acct.id, f, t]);
  const m = from && to ? await move(from, to) : null;
  const periods = await q('SELECT * FROM books_tax_periods WHERE workspace_id=? AND project_id=? ORDER BY period_end DESC LIMIT 24', W(scope));
  return {
    account: { id: Number(acct.id), number: acct.number, name: acct.name },
    owed_cents: n(bal?.cr) - n(bal?.dr),
    collected_cents: m ? n(m.cr) : n(bal?.cr),
    remitted_cents: m ? n(m.dr) : n(bal?.dr),
    periods: periods.map((p) => ({ ...p, id: Number(p.id), period_start: day(p.period_start), period_end: day(p.period_end), filed_on: day(p.filed_on) })),
  };
}
export async function openTaxPeriod(scope, input) {
  const start = dayIn(input.period_start, 'Period start');
  const end = dayIn(input.period_end, 'Period end');
  if (end < start) fail(400, 'Period end is before its start');
  const rep = await taxReport(scope, { from: start, to: end });
  const owed = Math.max(0, rep.collected_cents - rep.remitted_cents);
  const r = await q('INSERT INTO books_tax_periods (workspace_id, project_id, agency, period_start, period_end, collected_cents, created_by) VALUES (?,?,?,?,?,?,?)',
    [...W(scope), str(input.agency, { max: 120, label: 'Agency' }), start, end, owed, scope.userId ?? null]);
  return { id: Number(r.insertId), collected_cents: owed };
}
export async function closeTaxPeriod(scope, input) {
  const id = idOf(input.id, 'Tax period');
  const row = await one('SELECT * FROM books_tax_periods WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(scope)]);
  if (!row) fail(404, 'Tax period not found');
  if (row.status === 'closed') fail(409, 'That period is already closed');
  const paid = ledger.centsIn(input.paid, 'Amount paid');
  const saved = await q("UPDATE books_tax_periods SET status='closed', paid_cents=?, filed_on=? WHERE id=? AND workspace_id=? AND project_id=? AND status<>'closed'",
    [paid.toString(), input.filed_on ? dayIn(input.filed_on, 'Filed date') : null, id, ...W(scope)]);
  if (saved.affectedRows !== 1) fail(409, 'That period is already closed');
  return { id, paid_cents: Number(paid) };
}

// ---------- Payroll register ----------
// A run is a list of payees (gross, withholding, employer tax). Posting writes ONE balanced manual
// journal: Dr Wages (gross) + Dr Payroll Taxes (employer tax), Cr Payroll Liabilities (withholding +
// employer tax), Cr Checking (net pay). Payroll tax FILING is external; this is the register + ledger.
export async function createPayrollRun(scope, input) {
  const linesIn = Array.isArray(input.lines) ? input.lines : [];
  const parsed = linesIn.map((l) => {
    const gross = ledger.centsIn(l.gross, 'Gross pay');
    const wh = ledger.centsIn(l.withholding, 'Withholding');
    const et = ledger.centsIn(l.employer_tax, 'Employer tax');
    if (gross <= 0n) fail(400, 'Each pay line needs a gross pay amount');
    if (wh > gross) fail(400, 'Withholding cannot exceed gross pay');
    return { payee_name: str(l.payee_name, { max: 160, label: 'Payee' }), job_id: l.job_id ? idOf(l.job_id, 'Job') : null, gross, wh, et, net: gross - wh };
  });
  if (!parsed.length) fail(400, 'Add at least one pay line');
  const runDate = dayIn(input.run_date || ledger.todayIso(), 'Pay date');
  const totals = parsed.reduce((a, l) => ({ gross: a.gross + l.gross, wh: a.wh + l.wh, et: a.et + l.et, net: a.net + l.net }), { gross: 0n, wh: 0n, et: 0n, net: 0n });
  return tx(async (db) => {
    const r = await db.run(`INSERT INTO books_payroll_runs (workspace_id, project_id, run_date, period_start, period_end, gross_cents, withholding_cents, employer_tax_cents, net_cents, status, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,'draft',?)`, [...W(scope), runDate, input.period_start ? dayIn(input.period_start, 'Period start') : null, input.period_end ? dayIn(input.period_end, 'Period end') : null,
      totals.gross.toString(), totals.wh.toString(), totals.et.toString(), totals.net.toString(), scope.userId ?? null]);
    const runId = Number(r.insertId);
    for (const l of parsed) await db.run('INSERT INTO books_payroll_lines (run_id, workspace_id, project_id, payee_name, job_id, gross_cents, withholding_cents, employer_tax_cents, net_cents) VALUES (?,?,?,?,?,?,?,?,?)',
      [runId, ...W(scope), l.payee_name, l.job_id, l.gross.toString(), l.wh.toString(), l.et.toString(), l.net.toString()]);
    await activity(db, scope, 'books.payroll.created', runId, `payroll run ${runDate} ${ledger.cents(totals.gross)} gross, ${parsed.length} payee(s)`);
    return { id: runId, gross_cents: Number(totals.gross), net_cents: Number(totals.net) };
  });
}
export async function postPayrollRun(scope, input) {
  const id = idOf(input.id, 'Payroll run');
  return tx(async (db) => {
    const run = await db.get('SELECT * FROM books_payroll_runs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, ...W(scope)]);
    if (!run) fail(404, 'Payroll run not found');
    if (run.status === 'posted') fail(409, 'That run is already posted');
    const accts = await ledger.accountsFor(db, scope);
    const wages = accts.need('wages'); const taxes = accts.need('payroll_taxes'); const liab = accts.need('payroll_liabilities'); const bank = accts.defaultBank;
    const lines = [
      { account_id: wages, debit: run.gross_cents, credit: 0, basis: 'both', memo: 'Gross wages' },
      { account_id: taxes, debit: run.employer_tax_cents, credit: 0, basis: 'both', memo: 'Employer payroll taxes' },
      { account_id: liab, debit: 0, credit: (BigInt(run.withholding_cents) + BigInt(run.employer_tax_cents)).toString(), basis: 'both', memo: 'Withholding + employer taxes owed' },
      { account_id: bank, debit: 0, credit: run.net_cents, basis: 'both', memo: 'Net pay' },
    ].filter((l) => BigInt(l.debit || 0) !== 0n || BigInt(l.credit || 0) !== 0n);
    const j = await ledger.post(db, scope, { kind: 'manual', date: day(run.run_date), memo: `Payroll run #${id}`, lines });
    await db.run("UPDATE books_payroll_runs SET status='posted', journal_id=? WHERE id=? AND workspace_id=? AND project_id=?", [j ? j.id : null, id, ...W(scope)]);
    await activity(db, scope, 'books.payroll.posted', id, `payroll run #${id} posted as journal #${j ? j.id : ''}`);
    return { id, journal_id: j ? j.id : null };
  });
}
export async function listPayrollRuns(scope) {
  const runs = await q('SELECT * FROM books_payroll_runs WHERE workspace_id=? AND project_id=? ORDER BY run_date DESC, id DESC LIMIT 50', W(scope));
  return runs.map((r) => ({ ...r, id: Number(r.id), run_date: day(r.run_date), period_start: day(r.period_start), period_end: day(r.period_end) }));
}

// ---------- Purchase orders ----------
// An order to a vendor, with lines. Convert-to-bill hands the total to the existing bill flow
// (job bill when the PO carries a job, company expense otherwise) and marks the PO converted.
export async function createPo(scope, input) {
  const linesIn = Array.isArray(input.lines) && input.lines.length ? input.lines : [{ description: input.description, qty: input.qty, unit: input.unit }];
  const parsed = linesIn.map((l) => {
    const qty = Number(l.qty || 1);
    if (!(qty > 0)) fail(400, 'Quantity must be positive');
    const unit = ledger.centsIn(l.unit, 'Unit price');
    const amount = BigInt(Math.round(qty * 100)) * unit / 100n;
    return { description: str(l.description, { max: 255, label: 'Description' }), qty, unit, amount };
  });
  const total = parsed.reduce((s, l) => s + l.amount, 0n);
  if (total <= 0n) fail(400, 'The order total must be positive');
  const poDate = dayIn(input.po_date || ledger.todayIso(), 'Order date');
  return tx(async (db) => {
    const r = await db.run('INSERT INTO books_purchase_orders (workspace_id, project_id, vendor_id, supplier, job_id, po_date, expected_date, total_cents, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [...W(scope), input.vendor_id ? idOf(input.vendor_id, 'Vendor') : null, str(input.supplier, { max: 160, label: 'Supplier' }), input.job_id ? idOf(input.job_id, 'Job') : null, poDate, input.expected_date ? dayIn(input.expected_date, 'Expected date') : null, total.toString(), scope.userId ?? null]);
    const poId = Number(r.insertId);
    for (const l of parsed) await db.run('INSERT INTO books_po_lines (po_id, workspace_id, project_id, description, qty, unit_cents, amount_cents) VALUES (?,?,?,?,?,?,?)',
      [poId, ...W(scope), l.description, l.qty, l.unit.toString(), l.amount.toString()]);
    await activity(db, scope, 'books.po.created', poId, `purchase order ${ledger.cents(total)}`);
    return { id: poId, total_cents: Number(total) };
  });
}
export async function convertPoToBill(scope, input) {
  const id = idOf(input.id, 'Purchase order');
  // Hold the PO lock until the bill and its source reference commit together.
  return tx(async db => {
    const po = await db.get('SELECT * FROM books_purchase_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, ...W(scope)]);
    if (!po) fail(404, 'Purchase order not found');
    if (po.status === 'converted') fail(409, 'That order is already a bill');
    const bill = await bills.enterBill(scope, { job_id: po.job_id || '', supplier: po.supplier, vendor_id: po.vendor_id || '', invoice_no: `PO-${id}`, invoice_date: day(po.po_date), amount: dollars(po.total_cents) }, db);
    await db.run("UPDATE books_purchase_orders SET status='converted', bill_kind=?, bill_id=? WHERE id=? AND workspace_id=? AND project_id=?", [bill.kind, bill.id, id, ...W(scope)]);
    return { id, bill };
  });
}
export async function listPos(scope) {
  const rows = await q('SELECT * FROM books_purchase_orders WHERE workspace_id=? AND project_id=? ORDER BY po_date DESC, id DESC LIMIT 100', W(scope));
  return rows.map((r) => ({ ...r, id: Number(r.id), po_date: day(r.po_date), expected_date: day(r.expected_date) }));
}

// ---------- Sales receipts ----------
// A cash sale that never becomes a receivable: Dr Undeposited Funds, Cr income, Cr Sales Tax Payable
// for the tax part. Posted as a manual-kind journal whose source is the receipt row itself.
export async function createSalesReceipt(scope, input) {
  const sub = ledger.centsIn(input.amount, 'Sale amount');
  if (sub <= 0n) fail(400, 'Sale amount must be positive');
  const tax = ledger.centsIn(input.tax, 'Sales tax');
  const date = dayIn(input.receipt_date || ledger.todayIso(), 'Receipt date');
  return tx(async (db) => {
    const r = await db.run('INSERT INTO books_sales_receipts (workspace_id, project_id, receipt_date, party, job_id, subtotal_cents, tax_cents, total_cents, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [...W(scope), date, str(input.party, { max: 160, label: 'Customer' }), input.job_id ? idOf(input.job_id, 'Job') : null, sub.toString(), tax.toString(), (sub + tax).toString(), scope.userId ?? null]);
    const rid = Number(r.insertId);
    const accts = await ledger.accountsFor(db, scope);
    const lines = [
      { account_id: accts.need('undeposited_funds'), debit: (sub + tax).toString(), credit: 0, basis: 'both', job_id: input.job_id ? idOf(input.job_id, 'Job') : null, memo: 'Cash sale received' },
      { account_id: accts.defaultIncome, debit: 0, credit: sub.toString(), basis: 'both', job_id: input.job_id ? idOf(input.job_id, 'Job') : null, memo: 'Cash sale income' },
    ];
    if (tax > 0n) lines.push({ account_id: accts.need('sales_tax_payable'), debit: 0, credit: tax.toString(), basis: 'both', memo: 'Sales tax collected' });
    const j = await ledger.post(db, scope, { kind: 'manual', date, memo: `Sales receipt #${rid}`, lines });
    await db.run('UPDATE books_sales_receipts SET journal_id=? WHERE id=? AND workspace_id=? AND project_id=?', [j ? j.id : null, rid, ...W(scope)]);
    await activity(db, scope, 'books.receipt.created', rid, `sales receipt ${ledger.cents(sub + tax)}`);
    return { id: rid, total_cents: Number(sub + tax), journal_id: j ? j.id : null };
  });
}
export async function listSalesReceipts(scope) {
  const rows = await q('SELECT * FROM books_sales_receipts WHERE workspace_id=? AND project_id=? ORDER BY receipt_date DESC, id DESC LIMIT 100', W(scope));
  return rows.map((r) => ({ ...r, id: Number(r.id), receipt_date: day(r.receipt_date) }));
}

// ---------- Credit memos (surface over existing CRM credit documents) ----------
export async function listCreditMemos(scope) {
  const rows = await q(`SELECT d.id, d.number, d.status, d.total_cents, d.credited_cents, d.issue_date, c.name AS party
    FROM crm_documents d LEFT JOIN crm_contacts c ON c.id=d.contact_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind='credit' ORDER BY d.id DESC LIMIT 100`, W(scope));
  return rows.map((r) => ({ ...r, id: Number(r.id), issue_date: day(r.issue_date) }));
}

// ---------- Dunning (draft-first reminder queue) ----------
// Builds reminder DRAFTS from the shared open-A/R list. Nothing is ever sent from here: a person
// reviews a draft, marks it sent only after sending it through the normal channel, or skips it.
export async function buildDunningQueue(scope, { min_age = 1 } = {}) {
  const t = await openTotals(scope, 'ar');
  let made = 0;
  for (const r of t.rows) {
    if ((r.age ?? 0) < Number(min_age)) continue;
    const res = await q(`INSERT IGNORE INTO books_dunning (workspace_id, project_id, item_kind, item_id, party, balance_cents, age_days, status, created_by)
      VALUES (?,?,?,?,?,?,?,'draft',?)`, [...W(scope), r.kind, r.id, r.party || '', r.balance_cents, r.age ?? 0, scope.userId ?? null]);
    if (res.affectedRows) made += 1;
  }
  return { made, open_cents: t.balance_cents };
}
export async function listDunning(scope) {
  const rows = await q('SELECT * FROM books_dunning WHERE workspace_id=? AND project_id=? ORDER BY age_days DESC, id DESC LIMIT 100', W(scope));
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
export async function setDunningStatus(scope, input) {
  const id = idOf(input.id, 'Reminder');
  const status = ['sent', 'skipped'].includes(input.status) ? input.status : fail(400, 'Status is sent or skipped');
  const r = await q('UPDATE books_dunning SET status=?, sent_at=IF(?=\'sent\', NOW(3), sent_at) WHERE id=? AND workspace_id=? AND project_id=?', [status, status, id, ...W(scope)]);
  if (!r.affectedRows) fail(404, 'Reminder not found');
  return { id, status };
}
