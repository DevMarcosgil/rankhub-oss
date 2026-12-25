// src/books/hooks.js — posting hooks (spec Decision 2 and the Posting table). books_settings.accounting_basis is a
// report setting only: these hooks keep writing accrual, cash and both lines either way, so switching Cash or
// Accrual never restates the ledger. Each hook runs inside the caller's
// transaction, with the db that finalize / recordPayment / insertCost / ... already hold, and posts the rows of one
// money record. Before the owner starts the back-fill (books_settings.backfill_from, src/books/backfill.js) every hook
// is a no-op, so a project without Books never notices. Once live, a hook handed anything but a transaction throws,
// and a refused post (closed period, missing account) throws too, so the money write rolls back with it.
// Cyclic imports (payments.js / field store -> hooks -> ledger -> crm/store): use ledger.<fn> at call time only;
// never destructure an import at module top here.
import * as ledger from './ledger.js';
import { fail } from '../crm/store.js';
import { appsFor } from '../entitlements.js';

// Live = the book was started (backfill_from) AND the workspace still holds the Books app. Books switched off after it
// went live (trial ended, app disabled) makes every hook a no-op: a closing date or a missing account must not refuse
// CRM / Field money writes behind pages the user can no longer open. A later back-fill run fills the gap.
async function live(db, scope) {
  if (!(await ledger.booksOn(db, scope))) return false;
  if (!(await appsFor(scope.workspaceId)).has('books')) return false;
  ledger.requireTx(db);
  return true;
}
const postOrAgain = (db, scope, opts, e) => (opts.again ? ledger.restate(db, scope, e.kind, e.sourceId, { date: e.date, memo: e.memo, lines: e.lines }) : ledger.post(db, scope, e));
const tagOf = (doc) => ({ contact_id: doc.contact_id == null ? null : Number(doc.contact_id), job_id: doc.field_job_id == null ? null : Number(doc.field_job_id) });

// A document's money by account: each line's share of (subtotal - discount), by its income account (line, else
// product, else the book's default), plus sales tax. Sums to total_cents exactly, or refuses.
export async function invoiceComposition(db, scope, doc, acc) {
  const lines = await db.all(`SELECT l.id, l.line_total_cents, l.income_account_id, p.income_account_id AS product_income_account_id
    FROM crm_document_lines l LEFT JOIN crm_products p ON p.id=l.product_id AND p.workspace_id=l.workspace_id
    WHERE l.document_id=? AND l.workspace_id=? ORDER BY l.position, l.id`, [doc.id, scope.workspaceId]);
  const sub = lines.reduce((s, l) => s + ledger.big(l.line_total_cents), 0n);
  const net = sub - ledger.big(doc.discount_cents);
  const tax = ledger.big(doc.tax_cents);
  // W6.3 GHL-169: when prices include tax the total is the lines less the discount and the tax is INSIDE it, so income is the total less that tax.
  const inclusive = Number(doc.tax_inclusive) === 1;
  const fee = ledger.big(doc.roofr_fee_cents || 0);
  if ((inclusive ? net : net + tax) + fee !== ledger.big(doc.total_cents)) fail(409, `${doc.number || `Document #${doc.id}`}: lines ${ledger.cents(net)}${inclusive ? ' (tax included)' : ` + tax ${ledger.cents(tax)}`} do not equal the total ${ledger.cents(doc.total_cents)}. Open it and save once to recompute.`);
  const parts = sub > 0n ? ledger.allocate(inclusive ? net - tax : net, lines.map((l) => ledger.big(l.line_total_cents))) : lines.map(() => 0n);
  const by = new Map();
  lines.forEach((l, i) => {
    const a = Number(l.income_account_id || l.product_income_account_id || acc.defaultIncome);
    by.set(a, (by.get(a) || 0n) + parts[i]);
  });
  if (fee) by.set(Number(acc.defaultIncome), (by.get(Number(acc.defaultIncome)) || 0n) + fee);
  const comp = [...by.keys()].sort((x, y) => x - y).map((k) => ({ account_id: k, cents: by.get(k) }));
  if (tax > 0n) comp.push({ account_id: acc.need('sales_tax_payable'), cents: tax });
  return comp.filter((c) => c.cents !== 0n);
}

// Invoice issued: [accrual] Dr A/R total; Cr each income account; Cr Sales Tax Payable. A $0 invoice posts nothing.
// opts.again (Include again, src/books/exclusions.js): the record was removed from Books, so it has entries already;
// it posts as the next source_seq through restate() instead of being skipped.
export async function invoiceIssued(db, scope, documentId, opts = {}) {
  if (!(await live(db, scope))) return null;
  if (!opts.again && await ledger.hasAny(db, scope, 'invoice', documentId)) return null; // posted live or by the back-fill already
  const d = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [Number(documentId), scope.workspaceId, scope.projectId]);
  if (!d || d.kind !== 'invoice') return null;
  if (opts.again && !['issued', 'partial', 'paid'].includes(d.status)) return null; // voided since: nothing to post
  const acc = await ledger.accountsFor(db, scope);
  const comp = await invoiceComposition(db, scope, d, acc);
  if (!comp.length) return null;
  const total = comp.reduce((s, c) => s + c.cents, 0n);
  const tag = tagOf(d);
  return postOrAgain(db, scope, opts, {
    kind: 'invoice', sourceId: Number(d.id), date: ledger.isoDate(d.issue_date) || ledger.todayIso(), memo: `Invoice ${d.number || `#${d.id}`}`,
    lines: [{ account_id: acc.need('accounts_receivable'), debit: total, basis: 'accrual', ...tag }, ...comp.map((c) => ({ account_id: c.account_id, credit: c.cents, basis: 'accrual', ...tag }))],
  });
}
// Void or delete of an issued invoice (both refused while payments or credits exist): reverse its entry, dated today
// (or on the invoice's own date when it is post-dated; see ledger.reverseSource).
export async function invoiceWithdrawn(db, scope, documentId, why) {
  if (!(await live(db, scope))) return null;
  return ledger.reverseSource(db, scope, 'invoice', documentId, { memo: `Invoice #${documentId} ${why}` });
}

// The cash-basis lines of a payment: recognize income and tax in the invoice's own proportions. The target for
// everything received so far (posted + this amount) is allocated over the composition, and this payment posts the
// difference from what earlier payment entries of this invoice already recognized, so the cents never drift and a
// fully paid invoice recognizes exactly its lines and tax.
async function cashLines(db, scope, d, comp, amount, tag) {
  if (!comp.length) fail(409, `${d.number || `Invoice #${d.id}`} has no amount to pay`);
  const posted = await db.all(`SELECT l.account_id, SUM(l.credit_cents) - SUM(l.debit_cents) AS net FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id
    WHERE j.workspace_id=? AND j.project_id=? AND j.source_kind='payment' AND l.basis='cash'
      AND j.source_id IN (SELECT id FROM crm_manual_payments WHERE document_id=? AND workspace_id=?) GROUP BY l.account_id`, [scope.workspaceId, scope.projectId, d.id, scope.workspaceId]);
  const done = new Map(posted.map((r) => [Number(r.account_id), ledger.big(r.net)]));
  const doneTotal = [...done.values()].reduce((s, x) => s + x, 0n);
  if (doneTotal + amount < 0n) fail(409, `${d.number}: more reversed than received`);
  const target = ledger.allocate(doneTotal + amount, comp.map((c) => c.cents));
  const out = [];
  comp.forEach((c, i) => {
    const delta = target[i] - (done.get(c.account_id) || 0n);
    if (delta > 0n) out.push({ account_id: c.account_id, credit: delta, basis: 'cash', ...tag });
    else if (delta < 0n) out.push({ account_id: c.account_id, debit: -delta, basis: 'cash', ...tag });
  });
  return out;
}
// Where a received payment lands (migration 173): Undeposited Funds until a deposit (src/books/deposits.js) moves it to
// the bank, or straight to the default bank when Books Settings says "Payments go straight to Checking". A payment that
// already posted keeps the account it posted to when it restates, so turning the setting on never moves history.
async function receiptAccount(db, scope, acc, kind, id) {
  const live = await ledger.liveEntry(db, scope, kind, id);
  if (live) {
    const l = await db.get("SELECT account_id FROM books_journal_lines WHERE journal_id=? AND basis='both' AND debit_cents>0 ORDER BY id LIMIT 1", [live.id]);
    if (l) return Number(l.account_id);
  }
  return Number(acc.cfg.payments_to_bank) ? acc.defaultBank : acc.need('undeposited_funds');
}
// Payment recorded: [both] Dr Undeposited Funds (or the bank, see receiptAccount); [accrual] Cr A/R; [cash] Cr income and Sales Tax Payable pro-rata.
export async function paymentRecorded(db, scope, paymentId, opts = {}) {
  if (!(await live(db, scope))) return null;
  if (!opts.again && await ledger.hasAny(db, scope, 'payment', paymentId)) return null;
  const p = await db.get('SELECT * FROM crm_manual_payments WHERE id=? AND workspace_id=? AND project_id=?', [Number(paymentId), scope.workspaceId, scope.projectId]);
  if (!p || p.reversal_of != null || ledger.big(p.amount_cents) <= 0n) return null; // a reversal row posts through paymentReversed
  if (opts.again && await db.get('SELECT id FROM crm_manual_payments WHERE reversal_of=? AND workspace_id=?', [p.id, scope.workspaceId])) return null; // refunded or moved since
  const d = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [p.document_id, scope.workspaceId]);
  const acc = await ledger.accountsFor(db, scope);
  const comp = await invoiceComposition(db, scope, d, acc);
  const amount = ledger.big(p.amount_cents);
  const tag = tagOf(d);
  return postOrAgain(db, scope, opts, {
    kind: 'payment', sourceId: Number(p.id), date: ledger.isoDate(p.received_on), memo: `Payment on ${d.number || `#${d.id}`}: ${p.method}${p.reference ? ` ${p.reference}` : ''}`.slice(0, 255),
    lines: [{ account_id: await receiptAccount(db, scope, acc, 'payment', p.id), debit: amount, basis: 'both', ...tag }, { account_id: acc.need('accounts_receivable'), credit: amount, basis: 'accrual', ...tag }, ...await cashLines(db, scope, d, comp, amount, tag)],
  });
}
// Payment reversal (refund, bounced check, the "from" half of a move): reverses the payment entry.
export async function paymentReversed(db, scope, paymentId, { date = null } = {}) {
  if (!(await live(db, scope))) return null;
  return ledger.reverseSource(db, scope, 'payment', paymentId, { date: date ? ledger.isoDate(date) : null, memo: `Payment #${paymentId} reversed` });
}
// Credit memo applied to an invoice: [accrual] Dr the credit's income accounts (and Sales Tax Payable for its tax
// share), Cr A/R. The cash basis is untouched: no money moved.
export async function creditApplied(db, scope, applicationId, opts = {}) {
  if (!(await live(db, scope))) return null;
  if (!opts.again && await ledger.hasAny(db, scope, 'credit', applicationId)) return null;
  const a = await db.get('SELECT * FROM crm_credit_applications WHERE id=? AND workspace_id=? AND project_id=?', [Number(applicationId), scope.workspaceId, scope.projectId]);
  if (!a) return null;
  const credit = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [a.credit_id, scope.workspaceId]);
  const inv = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [a.invoice_id, scope.workspaceId]);
  const acc = await ledger.accountsFor(db, scope);
  const comp = await invoiceComposition(db, scope, credit, acc);
  const amount = ledger.big(a.amount_cents);
  if (!comp.length || amount <= 0n) return null;
  const parts = ledger.allocate(amount, comp.map((c) => c.cents));
  const tag = tagOf(inv);
  return postOrAgain(db, scope, opts, {
    kind: 'credit', sourceId: Number(a.id), date: ledger.isoDate(a.created_at) || ledger.todayIso(), memo: `Credit ${credit.number || `#${credit.id}`} applied to ${inv.number || `#${inv.id}`}`,
    lines: [...comp.map((c, i) => ({ account_id: c.account_id, debit: parts[i], basis: 'accrual', ...tag })), { account_id: acc.need('accounts_receivable'), credit: amount, basis: 'accrual', ...tag }],
  });
}

// ---- Field money (src/field/store.js, sheet-sync, insurance) ----
// Field rows can change after they post (sheet sync edits amounts, A/P is marked paid and unpaid), so these hooks
// restate: the live entry is compared with what the row says now and only a difference re-posts.
// The date a Field row posts on (Books Home fix, 2026-10-08). Its own date column when filled. A sheet or import row
// with a blank date used to post on created_at, the day of the import (2026-10-03 on the live book), which put months
// of costs, bills and expenses into one October day. Such a row now posts on, in order: a date written in its own
// text (invoice no / material list, "7/22/26", "7/20-24/26"), then its job's completed, build end, build start,
// contract, sales or received date, and only then the day it was entered. A row entered in the app keeps its entry
// day: that is when it happened, and moving it back could land it in a closed period.
export function textDate(...texts) {
  for (const t of texts) {
    const re = /(?:^|[^\d/])(\d{1,2})\/(\d{1,2})(?:\s*-\s*\d{1,2})?\/(\d{4}|\d{2})(?![\d/])/g;
    let m;
    while ((m = re.exec(String(t || '')))) {
      const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      const iso = `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
      const d = new Date(`${iso}T12:00:00Z`);
      if (!Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso) return iso;
    }
  }
  return null;
}
// field_ar has no source column: the sheet importer's rows carry an invoice no starting "Books A/R" (src/field/store.js).
const imported = (kind, row) => (kind === 'ar' ? /^Books A\/R/i.test(String(row.invoice_no || '')) : !!row.source && row.source !== 'app');
const JOB_DATES = ['date_completed', 'date_build_end', 'date_build_start', 'date_contract', 'date_sales', 'date_received'];
export async function rowDate(db, scope, kind, row, col) {
  const own = ledger.isoDate(row[col]);
  if (own) return own;
  if (imported(kind, row)) {
    const t = textDate(row.invoice_no, row.materials_text);
    if (t) return t;
    if (row.job_id != null) {
      const j = await db.get(`SELECT ${JOB_DATES.join(', ')} FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?`, [Number(row.job_id), scope.workspaceId, scope.projectId]);
      for (const c of JOB_DATES) if (j && j[c] && ledger.isoDate(j[c])) return ledger.isoDate(j[c]);
    }
  }
  return ledger.isoDate(row.created_at) || ledger.todayIso();
}
// The date each Field source posts on, by journal kind (Repost differences re-dates entries whose date differs).
export async function sourceDate(db, scope, kind, id) {
  const T = { cost: ['field_costs', 'cost', 'cost_date'], bill: ['field_ap', 'bill', 'invoice_date'], bill_payment: ['field_ap', 'bill', 'paid_at'], ar: ['field_ar', 'ar', 'invoice_date'], ar_payment: ['field_ar', 'ar', 'invoice_date'], expense: ['field_company_expenses', 'expense', null], expense_payment: ['field_company_expenses', 'expense', 'paid_at'] };
  const t = T[kind];
  if (!t) return null;
  const row = await db.get(`SELECT * FROM ${t[0]} WHERE id=? AND workspace_id=? AND project_id=?`, [Number(id), scope.workspaceId, scope.projectId]);
  if (!row) return null;
  if (kind === 'expense') return rowDate(db, scope, 'expense', row, (await expenseOnEntry(db, scope, row)) ? 'paid_at' : 'invoice_date');
  return rowDate(db, scope, t[1], row, t[2] || (row.paid_at != null ? 'paid_at' : 'invoice_date'));
}
const jobTag = (row) => ({ job_id: row.job_id == null ? null : Number(row.job_id) });
const billTag = (row) => ({ ...jobTag(row), vendor_id: row.vendor_id == null ? null : Number(row.vendor_id) }); // Books PR 5
// A company expense paid on or before its invoice date (or undated) was paid on entry: one [both] entry, never in A/P.
export const paidOnEntry = (row) => row.paid_at != null && (!ledger.isoDate(row.invoice_date) || ledger.isoDate(row.paid_at) <= ledger.isoDate(row.invoice_date));
// The shape a company expense posts in: true = one [both] entry on the paid date, false = the accrual entry on the invoice
// date (plus expense_payment once paid). Paid on entry is [both]; unpaid is accrual. A row paid after its invoice date
// keeps the shape its live entry already has, so a [both] entry posted before PR 5 is never re-dated by an edit or a
// Repost (which a closed period would refuse). With no live entry (an unpaid expense the back-fill skipped because it is
// dated before the book's start, paid now), the accrual entry posts only when its invoice date is inside the book and
// after the closing date; otherwise the payment posts as one [both] entry on the paid date, as it did before PR 5.
export async function expenseOnEntry(db, scope, row) {
  if (row.paid_at == null) return false;
  if (paidOnEntry(row)) return true;
  const live = await db.get(`SELECT l.basis FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id WHERE j.workspace_id=? AND j.project_id=? AND j.source_kind='expense'
    AND j.source_id=? AND j.reversal_of_id=0 AND j.locked=0 ORDER BY j.id DESC, l.id LIMIT 1`, [scope.workspaceId, scope.projectId, Number(row.id)]);
  if (live) return live.basis === 'both';
  const cfg = await ledger.settingsOf(db, scope);
  const inv = ledger.isoDate(row.invoice_date); const start = ledger.isoDate(cfg?.backfill_from); const closing = ledger.isoDate(cfg?.closing_date);
  return !(start && inv >= start && (!closing || inv > closing));
}
// One line of `cents` on an account: positive = debit, negative = credit (a vendor credit posts every bill line mirrored).
const side = (account_id, cents, basis, tag) => (cents >= 0n ? { account_id, debit: cents, basis, ...tag } : { account_id, credit: -cents, basis, ...tag });

// Job Costing: Dr the bucket's cost account (materials / sub labor / employee labor), Cr Uncategorized Costs until a
// bill or bank line settles it (spec open question 2: posts, as specified); [both]. The revenue bucket never posts.
export function costLines(row, acc) {
  const buckets = [['materials_cents', 'cogs_materials'], ['sub_labor_cents', 'cogs_subcontractors'], ['employee_labor_cents', 'cogs_labor']];
  const out = []; let total = 0n;
  for (const [col, detail] of buckets) {
    const c = ledger.big(row[col]);
    if (c <= 0n) continue;
    out.push({ account_id: Number(row.account_id) || acc.by.get(detail) || acc.defaultExpense, debit: c, basis: 'both', ...jobTag(row) });
    total += c;
  }
  if (!out.length) return [];
  out.push({ account_id: acc.need('uncategorized_costs'), credit: total, basis: 'both', ...jobTag(row) });
  return out;
}
export async function costPosted(db, scope, costId) {
  if (!(await live(db, scope))) return null;
  const row = await db.get('SELECT * FROM field_costs WHERE id=? AND workspace_id=? AND project_id=?', [Number(costId), scope.workspaceId, scope.projectId]);
  if (!row) return null;
  const acc = await ledger.accountsFor(db, scope);
  return ledger.restate(db, scope, 'cost', row.id, { date: await rowDate(db, scope, 'cost', row, 'cost_date'), memo: `Job cost #${row.id}`, lines: costLines(row, acc) });
}
const billAccount = (row, acc) => Number(row.account_id) || acc.by.get('cogs_materials') || acc.defaultExpense;
// Bill on a job entered: [accrual] Dr expense, Cr A/P.
export async function billEntered(db, scope, apId) {
  if (!(await live(db, scope))) return null;
  const row = await db.get('SELECT * FROM field_ap WHERE id=? AND workspace_id=? AND project_id=?', [Number(apId), scope.workspaceId, scope.projectId]);
  if (!row) return null;
  const acc = await ledger.accountsFor(db, scope);
  const amt = ledger.big(row.amount_cents);
  const lines = amt > 0n ? [{ account_id: billAccount(row, acc), debit: amt, basis: 'accrual', ...billTag(row) }, { account_id: acc.need('accounts_payable'), credit: amt, basis: 'accrual', ...billTag(row) }] : [];
  return ledger.restate(db, scope, 'bill', row.id, { date: await rowDate(db, scope, 'bill', row, 'invoice_date'), memo: `Bill ${row.supplier}${row.invoice_no ? ` ${row.invoice_no}` : ''}`.slice(0, 255), lines });
}
// Bill paid: [accrual] Dr A/P; [cash] Dr expense; [both] Cr bank. Marked unpaid: the payment entry is reversed.
export async function billPaid(db, scope, apId) {
  if (!(await live(db, scope))) return null;
  const row = await db.get('SELECT * FROM field_ap WHERE id=? AND workspace_id=? AND project_id=?', [Number(apId), scope.workspaceId, scope.projectId]);
  if (!row) return null;
  const paid = ledger.big(row.paid_cents);
  if (row.paid_at == null || paid <= 0n) return ledger.reverseSource(db, scope, 'bill_payment', row.id, { memo: `Bill #${row.id} marked unpaid` });
  const acc = await ledger.accountsFor(db, scope);
  const bank = Number(row.paid_bank_account_id) || acc.defaultBank;
  return ledger.restate(db, scope, 'bill_payment', row.id, { date: await rowDate(db, scope, 'bill', row, 'paid_at'), memo: `Paid ${row.supplier}`.slice(0, 255), lines: [
    { account_id: acc.need('accounts_payable'), debit: paid, basis: 'accrual', ...billTag(row) },
    { account_id: billAccount(row, acc), debit: paid, basis: 'cash', ...billTag(row) },
    { account_id: bank, credit: paid, basis: 'both', ...billTag(row) },
  ] });
}
// Company expense (no job), spec posting table (Books PR 5):
//   unpaid                      [accrual] Dr expense, Cr A/P                    (kind 'expense', invoice date)
//   paid on/before invoice date [both] Dr expense, Cr bank                      (kind 'expense', paid date)
//   paid after the invoice date the unpaid entry + [accrual] Dr A/P, [cash] Dr expense, [both] Cr bank (kind 'expense_payment', paid date)
//   (unless it has no accrual entry to keep, or a pre-PR 5 [both] one: expenseOnEntry)
// A vendor credit (kind 'credit') posts every line mirrored. Both entries restate, so a changed amount, date or bank
// re-posts and a payment marked unpaid reverses.
export async function companyExpense(db, scope, expenseId) {
  if (!(await live(db, scope))) return null;
  const row = await db.get('SELECT * FROM field_company_expenses WHERE id=? AND workspace_id=? AND project_id=?', [Number(expenseId), scope.workspaceId, scope.projectId]);
  if (!row) return null;
  const acc = await ledger.accountsFor(db, scope);
  const expense = Number(row.account_id) || acc.defaultExpense;
  const bank = Number(row.paid_bank_account_id) || acc.defaultBank;
  const sign = row.kind === 'credit' ? -1n : 1n;
  const amt = ledger.big(row.amount_cents) * sign;
  const paid = row.paid_at != null ? (row.paid_cents != null ? ledger.big(row.paid_cents) : ledger.big(row.amount_cents)) * sign : 0n;
  const t = billTag(row);
  const onEntry = await expenseOnEntry(db, scope, row);
  let lines = []; let payLines = [];
  if (onEntry) {
    if (paid !== 0n) lines = [side(expense, paid, 'both', t), side(bank, -paid, 'both', t)];
  } else {
    if (amt !== 0n) lines = [side(expense, amt, 'accrual', t), side(acc.need('accounts_payable'), -amt, 'accrual', t)];
    if (paid !== 0n) payLines = [side(acc.need('accounts_payable'), paid, 'accrual', t), side(expense, paid, 'cash', t), side(bank, -paid, 'both', t)];
  }
  const word = row.kind === 'credit' ? 'Vendor credit' : 'Expense';
  const e = await ledger.restate(db, scope, 'expense', row.id, { date: await rowDate(db, scope, 'expense', row, onEntry ? 'paid_at' : 'invoice_date'), memo: `${word} ${row.supplier}`.slice(0, 255), lines });
  const p = await ledger.restate(db, scope, 'expense_payment', row.id, { date: await rowDate(db, scope, 'expense', row, 'paid_at'), memo: `${row.kind === 'credit' ? 'Refund from' : 'Paid'} ${row.supplier}`.slice(0, 255), lines: payLines });
  return p && p.id ? p : e;
}
// field_ar row with no invoice behind it: [accrual] Dr A/R, Cr income (a negative amount, the insurance claim credit,
// posts the other way round); its paid_cents posts like a payment: [both] Dr Undeposited, [accrual] Cr A/R,
// [cash] Cr income. Both restate, so a sheet edit or a changed paid amount re-posts.
export async function arPosted(db, scope, arId) {
  if (!(await live(db, scope))) return null;
  const row = await db.get('SELECT * FROM field_ar WHERE id=? AND workspace_id=? AND project_id=?', [Number(arId), scope.workspaceId, scope.projectId]);
  if (!row) return null;
  const acc = await ledger.accountsFor(db, scope);
  const income = Number(row.account_id) || acc.defaultIncome;
  const ar = acc.need('accounts_receivable');
  const date = await rowDate(db, scope, 'ar', row, 'invoice_date');
  const amt = ledger.big(row.amount_cents);
  const t = jobTag(row);
  const billed = amt > 0n ? [{ account_id: ar, debit: amt, basis: 'accrual', ...t }, { account_id: income, credit: amt, basis: 'accrual', ...t }]
    : amt < 0n ? [{ account_id: income, debit: -amt, basis: 'accrual', ...t }, { account_id: ar, credit: -amt, basis: 'accrual', ...t }] : [];
  const a = await ledger.restate(db, scope, 'ar', row.id, { date, memo: `A/R ${row.invoice_no || `#${row.id}`}`.slice(0, 255), lines: billed });
  const paid = ledger.big(row.paid_cents);
  const payLines = paid > 0n ? [{ account_id: await receiptAccount(db, scope, acc, 'ar_payment', row.id), debit: paid, basis: 'both', ...t }, { account_id: ar, credit: paid, basis: 'accrual', ...t }, { account_id: income, credit: paid, basis: 'cash', ...t }] : [];
  const p = await ledger.restate(db, scope, 'ar_payment', row.id, { date, memo: `Paid on A/R ${row.invoice_no || `#${row.id}`}`.slice(0, 255), lines: payLines });
  const id = a?.id || p?.id;
  return id ? { id } : null;
}
// A removed Job Costing / A/P / A/R line (removeLine): every live entry of it is reversed, dated today.
const LINE_KINDS = { cost: ['cost'], ap: ['bill', 'bill_payment'], ar: ['ar', 'ar_payment'] };
export async function fieldLineRemoved(db, scope, line, id) {
  if (!(await live(db, scope))) return null;
  for (const kind of LINE_KINDS[line] || []) await ledger.reverseSource(db, scope, kind, id, { memo: `${kind} #${id} removed` });
  return null;
}
// A Job money line edited in the app (src/field/store.js editLine, 2026-10-08). A line already in Books restates through
// its own hook: a new date or amount reverses the old entry and posts the corrected one. A line with no entry yet posts
// when the edit put it inside the back-fill window, by the rule src/books/backfill.js uses, so a row dated before the
// start (an A/R line typed as 2002) is posted once it is re-dated into the book; one still before the start stays out.
const IN_WINDOW = {
  ar: 'SELECT id FROM field_ar WHERE id=? AND workspace_id=? AND project_id=? AND (invoice_date >= ? OR (invoice_date IS NULL AND created_at >= ?) OR amount_cents > COALESCE(paid_cents,0))',
  ap: "SELECT id FROM field_ap WHERE id=? AND workspace_id=? AND project_id=? AND (invoice_date >= ? OR (invoice_date IS NULL AND created_at >= ?) OR paid_at >= ? OR (paid_at IS NULL AND source='app'))",
  cost: 'SELECT id FROM field_costs WHERE id=? AND workspace_id=? AND project_id=? AND (cost_date >= ? OR (cost_date IS NULL AND created_at >= ?))',
};
export async function fieldLineEdited(db, scope, line, id) {
  if (!(await live(db, scope))) return null;
  if (!LINE_KINDS[line]) return null;
  let posted = false;
  for (const kind of LINE_KINDS[line]) if (await ledger.hasAny(db, scope, kind, id)) posted = true;
  if (!posted) {
    const cfg = await ledger.settingsOf(db, scope);
    const start = ledger.isoDate(cfg?.backfill_from);
    const args = [Number(id), scope.workspaceId, scope.projectId, start, start];
    if (line === 'ap') args.push(start);
    if (!start || !(await db.get(IN_WINDOW[line], args))) return null;
  }
  if (line === 'cost') return costPosted(db, scope, id);
  if (line === 'ar') return arPosted(db, scope, id);
  const bill = await billEntered(db, scope, id);
  const paid = await billPaid(db, scope, id);
  return bill || paid;
}
// A company expense deleted on Company Expenses (src/field/store.js removeCompanyExpense): its live entries are reversed.
export async function expenseRemoved(db, scope, id) {
  if (!(await live(db, scope))) return null;
  await ledger.reverseSource(db, scope, 'expense_payment', id, { memo: `expense #${id} removed` });
  return ledger.reverseSource(db, scope, 'expense', id, { memo: `expense #${id} removed` });
}

// Mileage (Books PR 6a, spec posting table): [both] Dr Mileage, Cr Owner's Equity, dated on the trip, tagged with its job.
// The deduction is not cash, so no bank account is touched and no bank line matches it. A personal trip, or one at $0,
// posts nothing (and reverses a live entry). books_mileage.journal_id follows the live entry (0 = none).
export async function mileagePosted(db, scope, tripId) {
  if (!(await live(db, scope))) return null;
  const row = await db.get('SELECT * FROM books_mileage WHERE id=? AND workspace_id=? AND project_id=?', [Number(tripId), scope.workspaceId, scope.projectId]);
  if (!row) return null;
  const acc = await ledger.accountsFor(db, scope);
  const amt = Number(row.business) ? ledger.big(row.deduction_cents) : 0n;
  const tag = jobTag(row);
  const lines = amt > 0n ? [{ account_id: acc.need('mileage'), debit: amt, basis: 'both', ...tag }, { account_id: acc.need('owners_equity'), credit: amt, basis: 'both', ...tag }] : [];
  const miles = `${Math.floor(Number(row.miles_tenths) / 10)}.${Number(row.miles_tenths) % 10}`;
  const r = await ledger.restate(db, scope, 'mileage', row.id, { date: ledger.isoDate(row.trip_on), memo: `Mileage ${miles} mi${row.purpose ? `: ${row.purpose}` : ''}`.slice(0, 255), lines });
  const j = await db.get("SELECT id FROM books_journal WHERE workspace_id=? AND project_id=? AND source_kind='mileage' AND source_id=? AND reversal_of_id=0 AND locked=0 ORDER BY id DESC LIMIT 1", [scope.workspaceId, scope.projectId, Number(row.id)]);
  await db.run('UPDATE books_mileage SET journal_id=? WHERE id=?', [j ? Number(j.id) : 0, row.id]);
  return r;
}
// A trip deleted on the mileage log (src/books/mileage.js deleteTrip): its live entry is reversed.
export async function mileageRemoved(db, scope, tripId) {
  if (!(await live(db, scope))) return null;
  return ledger.reverseSource(db, scope, 'mileage', tripId, { memo: `mileage #${tripId} removed` });
}
