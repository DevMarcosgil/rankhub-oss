// src/books/qbo2.js — QuickBooks parity wave 2 (2026-12-15): vendor credits (a page over the
// existing credit-kind company expenses), billable charges that land on a customer invoice,
// saved reports, payroll liabilities with recorded tax deposits, owner draws/contributions,
// and the month-end close checklist. Everything posts through src/books/ledger.js or the
// existing bill/invoice flows. Record-only: deposits and filings happen outside RankHub.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import * as ledger from './ledger.js';
import * as bills from './bills.js';
import * as charts from './charts.js';
import * as pay from '../crm/payments.js';
import { openTotals } from './qbo.js';

const W = (s) => [s.workspaceId, s.projectId];
const n = (v) => Number(v == null || v === '' ? 0 : v);
const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
function dayIn(v, label) {
  const s = String(v ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T12:00:00Z`))) fail(400, `${label} looks like 2026-03-31`);
  return s;
}
const dollars = (c) => (n(c) / 100).toFixed(2);
const accountByDetail = (scope, detail) => one("SELECT id, number, name FROM books_accounts WHERE workspace_id=? AND project_id=? AND detail_type=? AND active=1 LIMIT 1", [...W(scope), detail]);
const accountBalance = async (scope, accountId, natural = 'credit') => {
  const b = await one(`SELECT COALESCE(SUM(credit_cents),0) cr, COALESCE(SUM(debit_cents),0) dr FROM books_journal_lines
    WHERE workspace_id=? AND project_id=? AND account_id=? AND basis IN ('accrual','both')`, [...W(scope), accountId]);
  return natural === 'credit' ? n(b?.cr) - n(b?.dr) : n(b?.dr) - n(b?.cr);
};

// ---------- Vendor credits (existing credit-kind company expenses, own screen) ----------
export async function listVendorCredits(scope) {
  const rows = await q(`SELECT * FROM field_company_expenses WHERE workspace_id=? AND project_id=? AND kind='credit'
    ORDER BY invoice_date IS NULL, invoice_date DESC, id DESC LIMIT 100`, W(scope));
  return rows.map((r) => ({ ...r, id: Number(r.id), invoice_date: day(r.invoice_date), paid_at: day(r.paid_at) }));
}
export async function createVendorCredit(scope, input) {
  return bills.enterBill(scope, { kind: 'credit', supplier: input.supplier, amount: input.amount, account_id: input.account_id || '', invoice_date: input.invoice_date || '', invoice_no: input.invoice_no || '' });
}

// ---------- Billable charges -> invoice ----------
export async function createCharge(scope, input) {
  const amount = ledger.centsIn(input.amount, 'Charge amount');
  if (amount <= 0n) fail(400, 'Charge amount must be positive');
  const contactId = input.contact_id ? idOf(input.contact_id, 'Customer') : null;
  let party = String(input.party || '').trim();
  if (contactId) {
    const c = await one('SELECT name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL', [contactId, ...W(scope)]);
    if (!c) fail(404, 'Customer not found');
    party = c.name || party;
  }
  if (!party) fail(400, 'Name the customer the charge is for');
  const r = await q(`INSERT INTO books_billable_charges (workspace_id, project_id, contact_id, party, job_id, description, amount_cents, charge_date, created_by)
    VALUES (?,?,?,?,?,?,?,?,?)`, [...W(scope), contactId, str(party, { max: 160, label: 'Customer' }), input.job_id ? idOf(input.job_id, 'Job') : null,
    str(input.description, { max: 255, label: 'Description' }), amount.toString(), input.charge_date ? dayIn(input.charge_date, 'Charge date') : null, scope.userId ?? null]);
  return { id: Number(r.insertId), amount_cents: Number(amount) };
}
export async function listCharges(scope, status = 'unbilled') {
  const rows = await q('SELECT * FROM books_billable_charges WHERE workspace_id=? AND project_id=? AND status=? ORDER BY id DESC LIMIT 100', [...W(scope), status]);
  return rows.map((r) => ({ ...r, id: Number(r.id), charge_date: day(r.charge_date) }));
}
export async function addChargesToInvoice(scope, input) {
  const ids = (Array.isArray(input.ids) ? input.ids : String(input.ids || '').split(',')).map((x) => idOf(x, 'Charge'));
  if (!ids.length) fail(400, 'Pick at least one charge');
  const rows = await q(`SELECT * FROM books_billable_charges WHERE workspace_id=? AND project_id=? AND status='unbilled' AND id IN (${ids.map(() => '?').join(',')})`, [...W(scope), ...ids]);
  if (rows.length !== ids.length) fail(409, 'One of those charges is already billed or missing');
  const contactId = rows[0].contact_id ? Number(rows[0].contact_id) : null;
  if (!contactId) fail(400, 'Charges need a customer record before they can go on an invoice: recreate the charge with a customer id');
  if (rows.some((r) => Number(r.contact_id || 0) !== contactId)) fail(400, 'All charges on one invoice must be for the same customer');
  const doc = await pay.createDocument(scope, { kind: 'invoice', contact_id: contactId });
  for (const r of rows) await pay.addLine(scope, { document_id: doc.id, description: r.description || 'Billable charge', quantity: '1', unit_price: dollars(r.amount_cents), taxable: '0' });
  await pay.finalize(scope, { document_id: doc.id });
  await q("UPDATE books_billable_charges SET status='billed', document_id=? WHERE workspace_id=? AND project_id=? AND id IN (" + ids.map(() => '?').join(',') + ')', [doc.id, ...W(scope), ...ids]);
  return { document_id: Number(doc.id), charges: rows.length, total_cents: rows.reduce((a, r) => a + n(r.amount_cents), 0) };
}

// ---------- Saved reports ----------
export const REPORT_SLUGS = ['profit-loss', 'profit-loss-compare', 'profit-loss-by-class', 'profit-loss-by-location', 'profit-loss-by-job', 'balance-sheet', 'cash-flow', 'ar-aging', 'ap-aging', 'sales-by-customer', 'expenses-by-vendor', 'expenses-by-account', 'trial-balance', 'general-ledger', 'journal-report', 'receivables', 'payables', 'tax', 'payroll', 'purchase-orders', 'sales-receipts', 'credit-memos', 'dunning', 'vendor-credits', 'unbilled', 'payroll-liabilities', 'owner-draws'];
export async function saveReport(scope, input) {
  const slug = String(input.report_slug || '').trim();
  if (!REPORT_SLUGS.includes(slug)) fail(400, 'Pick a report from the list');
  const params = {};
  if (input.from) params.from = dayIn(input.from, 'From date');
  if (input.to) params.to = dayIn(input.to, 'To date');
  if (input.basis) params.basis = input.basis === 'accrual' ? 'accrual' : 'cash';
  const r = await q('INSERT INTO books_saved_reports (workspace_id, project_id, name, report_slug, params_json, created_by) VALUES (?,?,?,?,?,?)',
    [...W(scope), str(input.name, { max: 160, label: 'Name' }), slug, JSON.stringify(params), scope.userId ?? null]);
  return { id: Number(r.insertId) };
}
export async function listSavedReports(scope) {
  const rows = await q('SELECT * FROM books_saved_reports WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', W(scope));
  return rows.map((r) => { let p = {}; try { p = JSON.parse(r.params_json || '{}'); } catch { p = {}; } return { ...r, id: Number(r.id), params: p }; });
}
export async function deleteSavedReport(scope, input) {
  const id = idOf(input.id, 'Saved report');
  const r = await q('DELETE FROM books_saved_reports WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(scope)]);
  if (!r.affectedRows) fail(404, 'Saved report not found');
  return { id };
}
export const reportHref = (scope, r) => {
  const qs = new URLSearchParams({ project: scope.projectId });
  for (const [k, v] of Object.entries(r.params || {})) if (v) qs.set(k, v);
  return `/books/${r.report_slug}?${qs.toString()}`;
};

// ---------- Payroll liabilities + recorded tax deposits ----------
export async function listLiabilities(scope) {
  const accts = await q("SELECT id, number, name, detail_type FROM books_accounts WHERE workspace_id=? AND project_id=? AND type='liability' AND active=1 ORDER BY number", W(scope));
  const out = [];
  for (const a of accts) out.push({ ...a, id: Number(a.id), balance_cents: await accountBalance(scope, a.id, 'credit') });
  return out;
}
export async function recordTaxDeposit(scope, input) {
  const acctId = idOf(input.account_id, 'Liability account');
  const acct = await one("SELECT id, name FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=? AND type='liability'", [acctId, ...W(scope)]);
  if (!acct) fail(404, 'Liability account not found');
  const amount = ledger.centsIn(input.amount, 'Deposit amount');
  if (amount <= 0n) fail(400, 'Deposit amount must be positive');
  const date = dayIn(input.deposit_date || ledger.todayIso(), 'Deposit date');
  return tx(async (db) => {
    const accts = await ledger.accountsFor(db, scope);
    const bankId = input.bank_account_id ? idOf(input.bank_account_id, 'Bank account') : accts.defaultBank;
    const j = await ledger.post(db, scope, { kind: 'manual', date, memo: `Tax deposit recorded: ${acct.name}`, lines: [
      { account_id: acctId, debit: amount.toString(), credit: 0, basis: 'both', memo: 'Liability paid down' },
      { account_id: bankId, debit: 0, credit: amount.toString(), basis: 'both', memo: 'Paid from bank' },
    ] });
    await activity(db, scope, 'books.tax_deposit.recorded', acctId, `tax deposit ${ledger.cents(amount)} against ${acct.name}`);
    return { journal_id: j ? j.id : null, amount_cents: Number(amount) };
  });
}

// ---------- Owner draws & contributions ----------
export async function createDraw(scope, input) {
  const kind = input.kind === 'contribution' ? 'contribution' : 'draw';
  const amount = ledger.centsIn(input.amount, 'Amount');
  if (amount <= 0n) fail(400, 'Amount must be positive');
  const date = dayIn(input.draw_date || ledger.todayIso(), 'Date');
  return tx(async (db) => {
    const accts = await ledger.accountsFor(db, scope);
    const bankId = input.bank_account_id ? idOf(input.bank_account_id, 'Bank account') : accts.defaultBank;
    const drawAcct = await db.get("SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND detail_type='owners_draw' LIMIT 1", W(scope));
    const equityAcct = await db.get("SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND detail_type='owners_equity' LIMIT 1", W(scope));
    if (!drawAcct || !equityAcct) fail(400, 'This book has no owner equity accounts');
    const lines = kind === 'draw'
      ? [{ account_id: Number(drawAcct.id), debit: amount.toString(), credit: 0, basis: 'both', memo: 'Owner draw' }, { account_id: bankId, debit: 0, credit: amount.toString(), basis: 'both', memo: 'Draw paid out' }]
      : [{ account_id: bankId, debit: amount.toString(), credit: 0, basis: 'both', memo: 'Owner contribution in' }, { account_id: Number(equityAcct.id), debit: 0, credit: amount.toString(), basis: 'both', memo: 'Owner contribution' }];
    const j = await ledger.post(db, scope, { kind: 'manual', date, memo: kind === 'draw' ? 'Owner draw' : 'Owner contribution', lines });
    const r = await db.run('INSERT INTO books_owner_draws (workspace_id, project_id, kind, amount_cents, draw_date, memo, journal_id, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [...W(scope), kind, amount.toString(), date, str(input.memo || '', { max: 255, label: 'Memo' }), j ? j.id : null, scope.userId ?? null]);
    await activity(db, scope, 'books.draw.recorded', Number(r.insertId), `${kind} ${ledger.cents(amount)}`);
    return { id: Number(r.insertId), journal_id: j ? j.id : null };
  });
}
export async function listDraws(scope) {
  const rows = await q('SELECT * FROM books_owner_draws WHERE workspace_id=? AND project_id=? ORDER BY draw_date DESC, id DESC LIMIT 100', W(scope));
  return rows.map((r) => ({ ...r, id: Number(r.id), draw_date: day(r.draw_date) }));
}

// ---------- Month-end close checklist ----------
// Every step is computed live from the ledger and settings; nothing here is stored. The close
// itself is the existing Books > Close page (closing date lock in the ledger).
export async function closeChecklist(scope) {
  const settings = await charts.settingsRow(scope);
  const unc = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(l.debit_cents - l.credit_cents),0) AS net FROM books_journal_lines l
    JOIN books_accounts a ON a.id=l.account_id AND a.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND (a.detail_type='uncategorized_costs' OR a.name LIKE 'Uncategorized%')`, W(scope));
  const uf = await accountByDetail(scope, 'undeposited_funds');
  const ufBal = uf ? await accountBalance(scope, uf.id, 'debit') : 0;
  const tb = await one(`SELECT COALESCE(SUM(debit_cents),0) dr, COALESCE(SUM(credit_cents),0) cr FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND basis IN ('accrual','both')`, W(scope));
  const ar = await openTotals(scope, 'ar').catch(() => null);
  const banks = await q('SELECT COUNT(*) AS n FROM books_accounts WHERE workspace_id=? AND project_id=? AND is_bank=1 AND active=1', W(scope));
  const steps = [
    { key: 'backfill', label: 'Back-fill start date set', ok: !!settings?.backfill_from, detail: settings?.backfill_from ? `From ${day(settings.backfill_from)}` : 'Not set: set it in Books Settings before closing', href: `/books/settings?project=${scope.projectId}` },
    { key: 'uncategorized', label: 'No uncategorized money', ok: n(unc?.n) === 0, detail: n(unc?.n) === 0 ? 'Clean' : `${n(unc?.n)} journal line(s), net ${dollars(unc?.net)} still uncategorized`, href: `/books/journal?project=${scope.projectId}` },
    { key: 'undeposited', label: 'Undeposited funds cleared', ok: ufBal === 0, detail: ufBal === 0 ? 'Nothing waiting to deposit' : `${dollars(ufBal)} still in Undeposited Funds: record the deposit`, href: `/books/deposit?project=${scope.projectId}` },
    { key: 'trial-balance', label: 'Trial balance balances', ok: n(tb?.dr) === n(tb?.cr), detail: `Debits ${dollars(tb?.dr)} / Credits ${dollars(tb?.cr)}`, href: `/books/trial-balance?project=${scope.projectId}` },
    { key: 'ar-tie', label: 'Open A/R ties to the ledger', ok: !ar || !ar.tie || ar.tie.ok !== false, detail: ar ? `${ar.count} open item(s), ${dollars(ar.balance_cents)} open` : 'Could not read A/R', href: `/books/receivables?project=${scope.projectId}` },
    { key: 'bank', label: 'Bank accounts to reconcile', ok: n(banks?.[0]?.n) > 0, detail: `${n(banks?.[0]?.n)} bank account(s) on the chart: reconcile each before closing`, href: `/books/bank?project=${scope.projectId}` },
    { key: 'closed', label: 'Period closed', ok: !!settings?.closing_date, detail: settings?.closing_date ? `Closed through ${day(settings.closing_date)}` : 'Not closed yet: finish the steps above, then close on Books > Close', href: `/books/close?project=${scope.projectId}` },
  ];
  return { steps, done: steps.filter((s) => s.ok).length, total: steps.length, closing_date: day(settings?.closing_date) };
}
