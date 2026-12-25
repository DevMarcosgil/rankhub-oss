// src/books/payables.js — Books PR 5: the bill rules every writer shares (job page, chat, sheet sync, import, receipts,
// Add bill, the bank matcher). Entry fields, the paying bank, the payment method and the approval guard here;
// the approval policy (Task 4) at the end. Nothing here posts: the writers call the hooks.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import * as vendors from './vendors.js';
import * as ledger from './ledger.js';
import * as team from '../field/team.js';
import { visibleJobIds } from '../field/job-access.js';

// The vendor (picked, else found or created from the supplier text), the due date (typed, else invoice date + the
// vendor's terms; no invoice date = none), the expense account (picked, else the vendor's default, else none: the hook
// falls back to the book's default) and the receipt that created the bill (internal callers only).
export async function billFields(db, scope, { vendor = null, supplier = '', invoiceDate = null, dueDate = null, accountId = null, receiptId = null } = {}) {
  const v = vendor || await vendors.resolveVendor(db, scope, { supplier });
  const due = dueDate || (invoiceDate ? vendors.dueDateFor(invoiceDate, v ? v.terms_days : vendors.DEFAULT_TERMS_DAYS) : null);
  const picked = accountId != null && String(accountId).trim() !== '' && Number(accountId) !== 0;
  const account = picked ? await vendors.expenseAccountOf(db, scope, accountId) : (v && Number(v.default_account_id)) || null;
  return { vendor_id: v ? Number(v.id) : null, due_date: due, account_id: account, receipt_id: receiptId ? idOf(receiptId, 'Receipt') : null };
}
export const METHODS = ['bank', 'check', 'card', 'cash', 'other'];
export function methodOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (!METHODS.includes(s)) fail(400, `Paid by is one of: ${METHODS.join(', ')}`);
  return s;
}
// kind 'credit' (a vendor credit) exists for company expenses only: job totals, Job Profit and the Roofing Books sheet
// sum field_ap.amount_cents unsigned, so a job credit would be counted as a cost there.
export const BILL_KINDS = ['bill', 'credit'];
export function kindOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return 'bill';
  if (!BILL_KINDS.includes(s)) fail(400, 'Kind is bill or credit');
  return s;
}
// The ledger account a payment came from or a refund went to (hooks.billPaid / companyExpense read it). Blank = null =
// the book's default bank. Anything else must be an active bank, card or cash account of this book.
export async function paidBankOf(db, scope, raw) {
  if (raw == null || String(raw).trim() === '' || Number(raw) === 0) return null;
  const a = await db.get('SELECT id, is_bank, active FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(raw, 'Bank account'), scope.workspaceId, scope.projectId]);
  if (!a || !Number(a.is_bank)) fail(400, "Pick one of this book's bank, card or cash accounts");
  if (!Number(a.active)) fail(409, 'That bank account is inactive');
  return Number(a.id);
}
// Spec "Bills": Mark paid needs approval none or approved. Every writer that sets paid_at calls this first.
export function requirePayable(row, what = 'That bill') {
  if (row.approval === 'pending') fail(409, `${what} is waiting for approval. Approve it on Books › Accounts Payable first.`);
  if (row.approval === 'rejected') fail(409, `${what} was rejected. Reopen it for approval on its Bill page before marking it paid.`);
}
// ---- approvals (spec "Bills": "Mark paid needs approval='approved' when that workflow is on") ----
// The policy lives on books_settings (migration 226), off by default. Only bills a person enters (app, chat) wait;
// sheet, import and journey rows are already history, a credit is money coming back, and an expense paid on entry (or a
// receipt confirmed as paid) is money already spent.
export const APPROVAL_SOURCES = ['app', 'chat'];
export const MAX_APPROVERS = 5;
const reader = { get: one, all: q };
const BILL_TABLE = { ap: 'field_ap', expense: 'field_company_expenses' };
export async function approvalPolicy(db, scope) {
  const cfg = await ledger.settingsOf(db || reader, scope);
  return { on: !!Number(cfg?.bill_approval_on), min_cents: ledger.big(cfg?.bill_approval_min_cents), needed: Math.min(MAX_APPROVERS, Math.max(1, Number(cfg?.bill_approvals_needed) || 1)), group_id: Number(cfg?.bill_approval_group_id) || 0 };
}
export async function approvalFor(db, scope, { amount, kind = 'bill', source = 'app', paid = false } = {}) {
  if (kind === 'credit' || paid || !APPROVAL_SOURCES.includes(source)) return 'none';
  const p = await approvalPolicy(db, scope);
  if (!p.on) return 'none';
  return ledger.big(amount ?? 0) >= p.min_cents ? 'pending' : 'none';
}
export async function savePolicy(scope, input) {
  if (!(await team.permissionsFor(scope)).has('books.close')) fail(403, 'The approval rule needs the "books.close" permission');
  const on = /^(1|true|on|yes)$/i.test(String(input.bill_approval_on ?? ''));
  const min = ledger.centsIn(input.bill_approval_min, 'Minimum amount');
  const n = input.bill_approvals_needed == null || String(input.bill_approvals_needed).trim() === '' ? 1 : Number(input.bill_approvals_needed);
  if (!Number.isInteger(n) || n < 1 || n > MAX_APPROVERS) fail(400, `Approvals needed is 1 to ${MAX_APPROVERS}`);
  let group = 0;
  if (input.bill_approval_group_id != null && String(input.bill_approval_group_id).trim() !== '' && Number(input.bill_approval_group_id) !== 0) {
    const g = await one('SELECT id FROM field_user_groups WHERE id=? AND workspace_id=?', [idOf(input.bill_approval_group_id, 'Group'), scope.workspaceId]);
    if (!g) fail(404, 'Group not found');
    group = Number(g.id);
  }
  return tx(async (db) => {
    const cur = await db.get('SELECT project_id FROM books_settings WHERE project_id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    if (!cur) fail(409, 'Set up the chart first (Books › Settings)');
    await db.run('UPDATE books_settings SET bill_approval_on=?, bill_approval_min_cents=?, bill_approvals_needed=?, bill_approval_group_id=? WHERE project_id=?', [on ? 1 : 0, min.toString(), n, group, scope.projectId]);
    await activity(db, scope, 'books.settings.approval', null, `bill approval ${on ? `on: ${ledger.cents(min)} and up, ${n} approval${n === 1 ? '' : 's'}${group ? `, group #${group}` : ', books.close holders'}` : 'off'}`);
    return approvalPolicy(db, scope);
  });
}
// The owner always may; with a group, its members; without one, books.close holders.
export async function canApprove(scope, policy) {
  const user = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!user) return false;
  if (user.role === 'owner') return true;
  if (policy.group_id) return !!(await one('SELECT m.id FROM field_user_group_members m JOIN field_user_groups g ON g.id=m.group_id WHERE g.id=? AND g.workspace_id=? AND m.user_id=?', [policy.group_id, scope.workspaceId, scope.userId]));
  return (await team.permissionsFor(scope)).has('books.close');
}
// A bill row, locked. A job bill on a job this login may not open, or any company expense for an assigned-only login,
// answers like a missing bill.
export async function lockBill(db, scope, kind, id) {
  const table = BILL_TABLE[kind] || fail(400, 'Bill kind is ap or expense');
  const row = await db.get(`SELECT * FROM ${table} WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE`, [idOf(id, 'Bill'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Bill not found');
  const ids = await visibleJobIds(scope);
  if (ids && (kind === 'expense' || !ids.has(Number(row.job_id)))) fail(404, 'Bill not found');
  return row;
}
export const DECISIONS = ['approved', 'rejected'];
export async function decide(scope, input) {
  const decision = DECISIONS.includes(input.decision) ? input.decision : fail(400, 'Decision is approved or rejected');
  const kind = String(input.bill_kind || 'ap');
  const note = String(input.note ?? '').trim().slice(0, 255);
  if (decision === 'rejected' && !note) fail(400, 'Say why the bill is rejected (the person who entered it sees this)');
  return tx(async (db) => {
    const row = await lockBill(db, scope, kind, input.id ?? input.bill_id);
    if (row.approval !== 'pending') fail(409, row.approval === 'none' ? 'That bill does not need approval' : `That bill is already ${row.approval}`);
    const policy = await approvalPolicy(db, scope);
    if (!(await canApprove(scope, policy))) fail(403, policy.group_id ? 'Only the approver group set on Books › Settings approves bills' : 'Approving bills needs the "books.close" permission');
    try {
      await db.run('INSERT INTO books_bill_approvals (workspace_id, project_id, bill_kind, bill_id, user_id, decision, note) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, kind, row.id, scope.userId, decision, note]);
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'You already decided this bill'); throw e; }
    const n = Number((await db.get("SELECT COUNT(*) AS n FROM books_bill_approvals WHERE project_id=? AND bill_kind=? AND bill_id=? AND decision='approved'", [scope.projectId, kind, row.id])).n);
    const next = decision === 'rejected' ? 'rejected' : n >= policy.needed ? 'approved' : 'pending';
    if (next !== row.approval) await db.run(`UPDATE ${BILL_TABLE[kind]} SET approval=? WHERE id=?`, [next, row.id]);
    await activity(db, scope, `books.bill.${decision}`, row.id, `${kind} #${row.id} ${row.supplier}: ${decision}${note ? ` (${note})` : ''}; ${n} of ${policy.needed} approvals`);
    return { id: Number(row.id), bill_kind: kind, approval: next, approvals: n, needed: policy.needed };
  });
}
// A rejected bill goes back to waiting (books.close); its old decisions are cleared and logged.
export async function reopen(scope, input) {
  if (!(await team.permissionsFor(scope)).has('books.close')) fail(403, 'Reopening a rejected bill needs the "books.close" permission');
  const kind = String(input.bill_kind || 'ap');
  return tx(async (db) => {
    const row = await lockBill(db, scope, kind, input.id ?? input.bill_id);
    if (row.approval !== 'rejected') fail(409, 'Only a rejected bill can be reopened');
    await db.run('DELETE FROM books_bill_approvals WHERE project_id=? AND bill_kind=? AND bill_id=?', [scope.projectId, kind, row.id]);
    await db.run(`UPDATE ${BILL_TABLE[kind]} SET approval='pending' WHERE id=?`, [row.id]);
    await activity(db, scope, 'books.bill.reopened', row.id, `${kind} #${row.id} ${row.supplier}: back to waiting for approval`);
    return { id: Number(row.id), approval: 'pending' };
  });
}
export async function approvalsOf(scope, kind, id) {
  const list = await q(`SELECT a.decision, a.note, a.created_at, u.name, u.email FROM books_bill_approvals a LEFT JOIN users u ON u.id=a.user_id AND u.workspace_id=a.workspace_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.bill_kind=? AND a.bill_id=? ORDER BY a.id`, [scope.workspaceId, scope.projectId, String(kind), Number(id)]);
  return list.map((r) => ({ user: r.name || r.email || '', decision: r.decision, note: r.note, at: r.created_at }));
}
