// Company-wide Accounts Receivable and Accounts Payable (2026-10-09). The job page only lists one job's lines.
// Receivables: field_ar (balance = amount - paid) plus issued CRM invoices (balance = total - paid - credited).
// Payables: field_ap (balance = amount - paid) plus unpaid company expenses. Drafts, voids and trashed jobs' A/R
// lines are out. Aging is days past the due date, or the invoice date when there is no due date.
// The open total is compared to the accrual balance of the A/R or A/P system account. Those lines are posted
// basis 'accrual' (src/books/hooks.js), so a cash-basis report of the same account would not match and is not used.
// books_settings.accounting_basis does not change this tie, and nothing here posts or restates an entry.
import { q, one } from '../db.js';
import { natural } from './charts.js';
import { visibleJobIds } from '../field/job-access.js';
import * as vendors from './vendors.js'; // Books PR 5: the open amount of a company expense (a credit is negative)

export const BUCKETS = [
  { key: 'current', label: 'Current' },
  { key: 'd1_30', label: '1-30' },
  { key: 'd31_60', label: '31-60' },
  { key: 'd61_90', label: '61-90' },
  { key: 'd90', label: '90+' },
  // Live check 10/12: undated Sheet-imported bills ($15,209.26 of July bills) showed as Current. A row with neither a
  // due date nor an invoice date has an unknown age: its own bucket, never Current.
  { key: 'undated', label: 'No date' },
];
const LABELS = Object.fromEntries(BUCKETS.map((b) => [b.key, b.label]));

export const dayOf = (v) => {
  if (v == null || v === '') return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
};
const n = (v) => Number(v == null || v === '' ? 0 : v);

// Days past due. Zero or negative is current (not yet due, or dated today). null = no date at all (unknown age).
export function ageDays(asOf, due, dated) {
  const basis = dayOf(due) || dayOf(dated);
  if (!basis) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(asOf || ''))) return 0;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${basis}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((a - b) / 86400000);
}
export function bucketOf(days) {
  if (days == null) return 'undated';
  if (days <= 0) return 'current';
  if (days <= 30) return 'd1_30';
  if (days <= 60) return 'd31_60';
  if (days <= 90) return 'd61_90';
  return 'd90';
}
export function agingOf(rows) {
  const out = Object.fromEntries(BUCKETS.map((b) => [b.key, 0]));
  for (const r of rows) if (r.balance_cents) out[r.bucket] += r.balance_cents;
  return out;
}

const decorate = (row, asOf) => {
  const amount = n(row.amount_cents);
  const paid = n(row.paid_cents);
  const balance = n(row.balance_cents);
  const age = ageDays(asOf, row.due_date, row.on_date);
  const bucket = bucketOf(age);
  return {
    kind: row.kind, id: n(row.id), job_id: row.job_id == null ? null : n(row.job_id), job_code: row.job_code || '',
    party: row.party || '', number: row.invoice_no || '', on_date: dayOf(row.on_date) || '', due_date: dayOf(row.due_date) || '',
    amount_cents: amount, paid_cents: paid, balance_cents: balance, age, bucket, bucket_label: LABELS[bucket],
    paid_at: dayOf(row.paid_at), status: row.status || '',
    vendor_id: row.vendor_id == null ? null : n(row.vendor_id), vendor: row.vendor_name || '', approval: row.approval || 'none', bill_kind: row.bill_kind || '',
  };
};

// A row with no invoice date (an imported sheet row) is dated by its ledger entry, the date the A/R and A/P agings use:
// the first live entry for the record (not a reversal, not reversed), else its first entry. Uses uq_books_journal_source.
const POSTED_ON = (t, kind) => `(SELECT COALESCE(MIN(CASE WHEN bj.reversal_of_id=0 AND bj.locked=0 THEN bj.entry_date END), MIN(bj.entry_date))
    FROM books_journal bj WHERE bj.project_id=${t}.project_id AND bj.workspace_id=${t}.workspace_id AND bj.source_kind='${kind}' AND bj.source_id=${t}.id)`;

async function loadReceivables(scope) {
  const W = [scope.workspaceId, scope.projectId];
  const ar = await q(`SELECT 'ar' AS kind, a.id, a.job_id, j.job_code, c.name AS party, a.invoice_no, COALESCE(a.invoice_date, ${POSTED_ON('a', 'ar')}) AS on_date, a.due_date,
      a.amount_cents, a.paid_cents, (a.amount_cents - a.paid_cents) AS balance_cents, NULL AS paid_at, '' AS status
    FROM field_ar a JOIN field_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id AND j.deleted_at IS NULL
    LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE a.workspace_id=? AND a.project_id=?`, W);
  const inv = await q(`SELECT 'invoice' AS kind, d.id, d.field_job_id AS job_id, j.job_code, c.name AS party, d.number AS invoice_no, COALESCE(d.issue_date, ${POSTED_ON('d', 'invoice')}) AS on_date, d.due_date,
      d.total_cents AS amount_cents, (d.paid_cents + d.credited_cents) AS paid_cents, (d.total_cents - d.paid_cents - d.credited_cents) AS balance_cents, NULL AS paid_at, d.status
    FROM crm_documents d LEFT JOIN field_jobs j ON j.id=d.field_job_id AND j.workspace_id=d.workspace_id AND j.deleted_at IS NULL
    LEFT JOIN crm_contacts c ON c.id=d.contact_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status IN ('issued','partial','paid')`, W);
  return [...ar, ...inv];
}
async function loadPayables(scope) {
  const W = [scope.workspaceId, scope.projectId];
  const bills = await q(`SELECT 'bill' AS kind, a.id, a.job_id, j.job_code, a.supplier AS party, a.invoice_no, COALESCE(a.invoice_date, ${POSTED_ON('a', 'bill')}) AS on_date, a.due_date,
      a.amount_cents, COALESCE(a.paid_cents, 0) AS paid_cents, (a.amount_cents - COALESCE(a.paid_cents, 0)) AS balance_cents, a.paid_at, '' AS status,
      a.vendor_id, v.name AS vendor_name, a.approval, a.kind AS bill_kind
    FROM field_ap a JOIN field_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id AND j.deleted_at IS NULL
    LEFT JOIN books_vendors v ON v.id=a.vendor_id AND v.project_id=a.project_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.amount_cents IS NOT NULL`, W);
  // A company expense paid on or before its invoice date never sat in A/P (one [both] entry); paid later it owes
  // amount - paid until then (hooks.companyExpense). A credit is negative.
  const sign = vendors.EXPENSE_SIGN_SQL('e');
  const exp = await q(`SELECT 'expense' AS kind, e.id, NULL AS job_id, '' AS job_code, e.supplier AS party, e.invoice_no, COALESCE(e.invoice_date, ${POSTED_ON('e', 'expense')}) AS on_date, e.due_date,
      ${sign} * e.amount_cents AS amount_cents,
      ${sign} * (CASE WHEN e.paid_at IS NULL THEN COALESCE(e.paid_cents, 0) ELSE COALESCE(e.paid_cents, e.amount_cents) END) AS paid_cents,
      ${vendors.EXPENSE_OPEN_SQL('e')} AS balance_cents,
      e.paid_at, '' AS status, e.vendor_id, v.name AS vendor_name, e.approval, e.kind AS bill_kind
    FROM field_company_expenses e LEFT JOIN books_vendors v ON v.id=e.vendor_id AND v.project_id=e.project_id
    WHERE e.workspace_id=? AND e.project_id=? AND e.amount_cents IS NOT NULL`, W);
  return [...bills, ...exp];
}

async function ledgerBalance(scope, detail) {
  const row = await one(`SELECT a.type, COALESCE(SUM(l.debit_cents),0) AS dr, COALESCE(SUM(l.credit_cents),0) AS cr
    FROM books_accounts a LEFT JOIN books_journal_lines l ON l.account_id=a.id AND l.workspace_id=a.workspace_id AND l.project_id=a.project_id AND l.basis IN ('accrual','both')
    WHERE a.workspace_id=? AND a.project_id=? AND a.detail_type=?
    GROUP BY a.id, a.type`, [scope.workspaceId, scope.projectId, detail]);
  if (!row) return null;
  return Number(natural(row.type, row.dr, row.cr));
}

const like = (hay, needle) => String(hay || '').toLowerCase().includes(String(needle || '').trim().toLowerCase());

export function applyFilters(rows, filters) {
  const state = filters.state === 'paid' || filters.state === 'all' ? filters.state : 'open';
  return rows.filter((r) => {
    if (state === 'open' && r.balance_cents === 0) return false;
    if (state === 'paid' && r.balance_cents !== 0) return false;
    if (filters.job && !(like(r.job_code, filters.job) || String(r.job_id || '') === String(filters.job).trim())) return false;
    if (filters.party && !like(r.party, filters.party)) return false;
    if (filters.vendor_id && String(r.vendor_id || '') !== String(filters.vendor_id).trim()) return false;
    if (filters.approval && r.approval !== filters.approval) return false;
    if (filters.from && r.on_date && r.on_date < filters.from) return false;
    if (filters.from && !r.on_date) return false;
    if (filters.to && r.on_date && r.on_date > filters.to) return false;
    if (filters.to && !r.on_date) return false;
    return true;
  });
}

// side: 'ar' | 'ap'. asOf pins the clock (tests). An assigned-only login sees its jobs' rows only.
// The ledger check uses every open item, so it is withheld from that login: their subset would not match, and the
// company total is not theirs to see.
export async function listOpenItems(scope, side, filters = {}, asOf = new Date().toISOString().slice(0, 10)) {
  const raw = side === 'ap' ? await loadPayables(scope) : await loadReceivables(scope);
  const ids = await visibleJobIds(scope);
  const restricted = !!ids;
  const visible = restricted ? raw.filter((r) => r.job_id != null && ids.has(Number(r.job_id))) : raw;
  const rows = visible.map((r) => decorate(r, asOf)).sort((a, b) => (b.on_date || '').localeCompare(a.on_date || '') || a.id - b.id);
  const openCents = restricted ? null : rows.filter((r) => r.balance_cents !== 0).reduce((s, r) => s + r.balance_cents, 0);
  const books = restricted ? null : await ledgerBalance(scope, side === 'ap' ? 'accounts_payable' : 'accounts_receivable');
  const shown = applyFilters(rows, filters);
  return {
    rows: shown,
    aging: agingOf(shown.filter((r) => r.balance_cents !== 0)),
    shown_balance_cents: shown.reduce((s, r) => s + r.balance_cents, 0),
    tie: {
      open_cents: openCents,
      books_cents: books,
      matched: !restricted && books != null && books === openCents,
      restricted,
      basis: 'accrual',
      account: side === 'ap' ? 'Accounts Payable' : 'Accounts Receivable',
    },
  };
}
