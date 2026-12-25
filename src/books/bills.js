// src/books/bills.js — Books PR 5: the Bills page helpers on top of the existing A/P (field_ap job bills and
// field_company_expenses). One bill with its vendor, account, approvals, receipt and ledger entries; Add bill through the
// same writers as the job page; due date and account edits re-post through the hooks. Nothing here pays anything.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { visibleJobIds } from '../field/job-access.js';
import * as fstore from '../field/store.js';
import * as hooks from './hooks.js';
import * as payables from './payables.js';
import * as vendors from './vendors.js';

export const KINDS = ['ap', 'expense'];
const TABLE = { ap: 'field_ap', expense: 'field_company_expenses' };
const SOURCES = { ap: ['bill', 'bill_payment'], expense: ['expense', 'expense_payment'] };
const W = (s) => [s.workspaceId, s.projectId];
const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const num = (v) => (v == null ? null : Number(v));
export const kindOfParam = (v) => (v === 'expense' ? 'expense' : 'ap');
export const expenseAccounts = (scope) => q("SELECT id, number, name FROM books_accounts WHERE workspace_id=? AND project_id=? AND type='expense' AND active=1 ORDER BY number", W(scope));
export const bankAccounts = (scope) => q('SELECT id, number, name FROM books_accounts WHERE workspace_id=? AND project_id=? AND is_bank=1 AND active=1 ORDER BY number', W(scope));

// Same visibility as payables.lockBill, without the lock.
export async function readBill(scope, kind, id) {
  const k = kindOfParam(kind);
  const row = await one(`SELECT * FROM ${TABLE[k]} WHERE id=? AND workspace_id=? AND project_id=?`, [idOf(id, 'Bill'), ...W(scope)]);
  const ids = await visibleJobIds(scope);
  if (!row || (ids && (k === 'expense' || !ids.has(Number(row.job_id))))) fail(404, 'Bill not found');
  return row;
}
export async function billDetail(scope, { kind, id }) {
  const k = kindOfParam(kind);
  const row = await readBill(scope, k, id);
  const [vendor, account, bank, job, receipt, entries, approvals, policy] = await Promise.all([
    row.vendor_id ? one('SELECT id, name, terms_days FROM books_vendors WHERE id=? AND project_id=?', [row.vendor_id, scope.projectId]) : null,
    row.account_id ? one('SELECT id, number, name FROM books_accounts WHERE id=? AND project_id=?', [row.account_id, scope.projectId]) : null,
    row.paid_bank_account_id ? one('SELECT id, number, name FROM books_accounts WHERE id=? AND project_id=?', [row.paid_bank_account_id, scope.projectId]) : null,
    k === 'ap' ? one('SELECT id, job_code FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [row.job_id, scope.workspaceId, scope.projectId]) : null,
    row.receipt_id ? one('SELECT id, status FROM books_receipts WHERE id=? AND project_id=?', [row.receipt_id, scope.projectId]) : null,
    q(`SELECT id, source_kind, entry_date, memo, reversal_of_id, locked FROM books_journal WHERE workspace_id=? AND project_id=? AND source_kind IN (?,?) AND source_id=? ORDER BY id`, [...W(scope), ...SOURCES[k], row.id]),
    payables.approvalsOf(scope, k, row.id),
    payables.approvalPolicy(null, scope),
  ]);
  const amount = num(row.amount_cents); const paid = num(row.paid_cents);
  return {
    bill: {
      kind: k, id: Number(row.id), bill_kind: row.kind, supplier: row.supplier, invoice_no: row.invoice_no || '', invoice_date: day(row.invoice_date), due_date: day(row.due_date),
      amount_cents: amount, paid_at: day(row.paid_at), paid_cents: paid, balance_cents: amount == null ? null : row.paid_at == null ? amount - (paid || 0) : hooks.paidOnEntry(row) && k === 'expense' ? 0 : amount - (paid ?? amount),
      paid_method: row.paid_method || '', approval: row.approval, job_id: job ? Number(job.id) : null, job_code: job ? job.job_code : '',
      vendor: vendor ? { id: Number(vendor.id), name: vendor.name, terms_days: Number(vendor.terms_days) } : null,
      account: account ? { id: Number(account.id), number: account.number, name: account.name } : null,
      bank: bank ? { id: Number(bank.id), number: bank.number, name: bank.name } : null,
    },
    entries: entries.map((e) => ({ id: Number(e.id), source_kind: e.source_kind, entry_date: day(e.entry_date), memo: e.memo, status: Number(e.reversal_of_id) ? 'reversal' : Number(e.locked) ? 'reversed' : 'posted' })),
    approvals, receipt: receipt ? { id: Number(receipt.id), status: receipt.status } : null,
    policy: { on: policy.on, needed: policy.needed },
  };
}
// Add bill: a Job ID (or job_id) makes a job bill through fstore.addAp; blank makes a company expense. A vendor credit
// is a company expense. An assigned-only login may add bills to its own jobs only.
export async function enterBill(scope, input, transaction = null) {
  const code = String(input.job_code ?? '').trim();
  let jobId = null;
  if (input.job_id != null && String(input.job_id).trim() !== '') jobId = idOf(input.job_id, 'Job');
  else if (code) {
    const j = await one('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND job_code=? AND deleted_at IS NULL', [...W(scope), code]);
    if (!j) fail(404, `No job ${code} in this project`);
    jobId = Number(j.id);
  }
  const body = { supplier: input.supplier, vendor_id: input.vendor_id, invoice_no: input.invoice_no, invoice_date: input.invoice_date, due_date: input.due_date, amount: input.amount, account_id: input.account_id, kind: input.kind, payee: input.payee, source: 'app' };
  if (jobId) {
    if (payables.kindOf(input.kind) === 'credit') fail(400, 'A vendor credit is a company expense: leave the job blank');
    const r = transaction ? await fstore.insertApOnJob(transaction, scope, jobId, body)
      : await fstore.addAp(scope, { ...body, job_id: jobId });
    return { kind: 'ap', id: Number(r.id) };
  }
  if (await visibleJobIds(scope)) fail(404, 'Pick one of your jobs: company expenses are not shown to your role');
  const r = transaction ? await fstore.insertCompanyExpense(transaction, scope, body)
    : await tx((db) => fstore.insertCompanyExpense(db, scope, body));
  return { kind: 'expense', id: Number(r.id) };
}
export async function updateBill(scope, input) {
  const k = kindOfParam(input.kind);
  return tx(async (db) => {
    const row = await payables.lockBill(db, scope, k, input.id);
    const sets = []; const args = [];
    if (input.due_date !== undefined) { sets.push('due_date=?'); args.push(fstore.dateOf(input.due_date, 'Due date')); }
    if (input.account_id !== undefined) { sets.push('account_id=?'); args.push(String(input.account_id).trim() === '' || Number(input.account_id) === 0 ? null : await vendors.expenseAccountOf(db, scope, input.account_id)); }
    if (!sets.length) return { id: Number(row.id), changed: false };
    await db.run(`UPDATE ${TABLE[k]} SET ${sets.join(', ')} WHERE id=?`, [...args, row.id]);
    if (k === 'ap') { await hooks.billEntered(db, scope, row.id); await hooks.billPaid(db, scope, row.id); } else await hooks.companyExpense(db, scope, row.id);
    await activity(db, scope, 'books.bill.updated', row.id, `${k} #${row.id} ${row.supplier}: ${sets.map((x) => x.split('=')[0]).join(', ')}`);
    return { id: Number(row.id), changed: true };
  });
}
