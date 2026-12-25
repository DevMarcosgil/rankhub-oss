// src/books/exclusions.js — where an entry came from, and "Remove from Books" (Marcos 2026-10-08: "I should be able to
// click on an entry, go to it and fix it, or delete it").
//   sourceLink(): the page that holds the record an entry posts (an invoice or payment -> its Payments document, a
//   field A/R line -> the job's A/R tab, a Job Costing line -> the costing tab, a bill -> the A/P tab, a company
//   expense -> Company Expenses). Editing or deleting it there restates or reverses the entry (src/books/hooks.js).
//   removeSource(): books.close only. Reverses the source's live entry with a required reason and writes a
//   books_exclusions row (migration 173), so ledger.post() never posts that source again: the hooks, the back-fill and
//   Repost differences all skip it. includeAgain() deletes the row and re-runs the record's posting hook.
//   Audit: crm_activity books.excluded / books.included.
import { q, one } from '../db.js';
import { tx, fail, activity, idOf } from '../crm/store.js';
import * as ledger from './ledger.js';
import * as hooks from './hooks.js';

export const SOURCE_KINDS = ['invoice', 'payment', 'credit', 'ar', 'ar_payment', 'cost', 'bill', 'bill_payment', 'expense', 'expense_payment', 'mileage'];

const FIELD = { ar: ['field_ar', 'ar', 'A/R'], ar_payment: ['field_ar', 'ar', 'A/R'], cost: ['field_costs', 'costing', 'Job Costing'], bill: ['field_ap', 'ap', 'A/P'], bill_payment: ['field_ap', 'ap', 'A/P'] };

// { href, label, note } for the record behind an entry, or { href: null, note } when it is gone or has no page.
export async function sourceLink(scope, entry) {
  const kind = entry.source_kind; const id = Number(entry.source_id); const pid = scope.projectId;
  const doc = (docId, label) => ({ href: `/crm/payments?project=${pid}&tab=invoices&doc=${Number(docId)}`, label });
  if (kind === 'manual') return { href: null, note: 'A manual journal entry: edit or delete it here.' };
  if (kind === 'deposit') return { href: null, note: 'A bank deposit recorded in Books (Record deposit): undo it here to put its payments back in Undeposited Funds.' };
  if (kind === 'invoice') {
    const d = await one('SELECT id, number FROM crm_documents WHERE id=? AND workspace_id=?', [id, scope.workspaceId]);
    return d ? doc(d.id, `Open invoice ${d.number || `#${d.id}`}`) : { href: null, note: `Invoice #${id} was deleted.` };
  }
  if (kind === 'payment') {
    const p = await one('SELECT document_id FROM crm_manual_payments WHERE id=? AND workspace_id=?', [id, scope.workspaceId]);
    return p ? doc(p.document_id, 'Open the payment on its invoice') : { href: null, note: `Payment #${id} no longer exists.` };
  }
  if (kind === 'credit') {
    const a = await one('SELECT invoice_id FROM crm_credit_applications WHERE id=? AND workspace_id=?', [id, scope.workspaceId]);
    return a ? doc(a.invoice_id, 'Open the invoice the credit was applied to') : { href: null, note: `Credit application #${id} no longer exists.` };
  }
  if (FIELD[kind]) {
    const [table, tab, word] = FIELD[kind];
    const r = await one(`SELECT f.job_id, j.job_code FROM ${table} f LEFT JOIN field_jobs j ON j.id=f.job_id WHERE f.id=? AND f.workspace_id=? AND f.project_id=?`, [id, scope.workspaceId, pid]);
    if (!r) return { href: null, note: `This ${word} line was removed from its job.` };
    return { href: `/field/job?project=${pid}&job=${Number(r.job_id)}&tab=${tab}`, label: `Open ${r.job_code || `job #${r.job_id}`} › ${word}`, job_code: r.job_code || null };
  }
  if (kind === 'expense' || kind === 'expense_payment') {
    const x = await one('SELECT id, invoice_no, supplier FROM field_company_expenses WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, pid]);
    if (!x) return { href: null, note: `Company expense #${id} was deleted.` };
    return { href: `/field/expenses?project=${pid}&search=${encodeURIComponent(x.invoice_no || x.supplier || '')}#expense-${x.id}`, label: 'Open it on Company Expenses' };
  }
  if (kind === 'mileage') {
    const m = await one('SELECT id FROM books_mileage WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, pid]);
    return m ? { href: `/books/mileage-new?project=${pid}&id=${Number(m.id)}`, label: 'Open the trip on Mileage' } : { href: null, note: `Mileage trip #${id} was deleted.` };
  }
  return { href: null, note: `${kind} #${id} has no page to open.` };
}

export async function exclusionOf(scope, kind, sourceId) {
  return one(`SELECT x.*, u.name AS user_name, u.email AS user_email FROM books_exclusions x LEFT JOIN users u ON u.id=x.user_id
    WHERE x.workspace_id=? AND x.project_id=? AND x.source_kind=? AND x.source_id=?`, [scope.workspaceId, scope.projectId, String(kind), Number(sourceId)]);
}
export async function listExclusions(scope) {
  return q('SELECT * FROM books_exclusions WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 2000', [scope.workspaceId, scope.projectId]);
}

// Remove from Books: the source's live entry (the latest version, whichever entry was opened) is reversed today and
// the source is excluded. A reversal dated in a closed period needs override_reason (books.close holds it anyway).
export async function removeSource(scope, input) {
  const reason = String(input.reason || '').trim().slice(0, 255);
  if (!reason) fail(400, 'Say why this is being removed from Books (it is shown on the entry and on Books vs Jobs)');
  return tx(async (db) => {
    const j = await db.get('SELECT * FROM books_journal WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.journal_id ?? input.id, 'Entry'), scope.workspaceId, scope.projectId]);
    if (!j) fail(404, 'Journal entry not found');
    if (j.source_kind === 'manual') fail(409, 'A manual entry is edited or deleted, not removed from Books');
    if (!SOURCE_KINDS.includes(j.source_kind)) fail(409, `A ${j.source_kind} entry cannot be removed from Books`);
    if (await ledger.excludedSource(db, scope, j.source_kind, j.source_id)) fail(409, `${j.source_kind} #${j.source_id} is already removed from Books`);
    const override = String(input.override_reason || '').trim() ? { reason: String(input.override_reason).trim() } : null;
    const rev = await ledger.reverseSource(db, scope, j.source_kind, j.source_id, { memo: `Removed from Books: ${reason}`.slice(0, 255), override });
    await db.run('INSERT INTO books_exclusions (workspace_id, project_id, source_kind, source_id, journal_id, reversal_id, reason, user_id) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, j.source_kind, Number(j.source_id), Number(j.id), rev ? Number(rev.id) : 0, reason, scope.userId ?? null]);
    await activity(db, scope, 'books.excluded', j.id, `${j.source_kind} #${j.source_id} removed from Books${rev ? ` (reversal #${rev.id})` : ''}: ${reason}`);
    return { id: rev ? rev.id : Number(j.id), reversal_id: rev ? rev.id : null };
  });
}

const AGAIN = {
  invoice: (db, s, id) => hooks.invoiceIssued(db, s, id, { again: true }),
  payment: (db, s, id) => hooks.paymentRecorded(db, s, id, { again: true }),
  credit: (db, s, id) => hooks.creditApplied(db, s, id, { again: true }),
  ar: (db, s, id) => hooks.arPosted(db, s, id),
  ar_payment: (db, s, id) => hooks.arPosted(db, s, id),
  cost: (db, s, id) => hooks.costPosted(db, s, id),
  bill: (db, s, id) => hooks.billEntered(db, s, id),
  bill_payment: (db, s, id) => hooks.billPaid(db, s, id),
  expense: (db, s, id) => hooks.companyExpense(db, s, id),
  expense_payment: (db, s, id) => hooks.companyExpense(db, s, id),
  mileage: (db, s, id) => hooks.mileagePosted(db, s, id),
};
// Include again: the exclusion goes and the record posts as it is now (its next version), in one transaction.
export async function includeAgain(scope, input) {
  return tx(async (db) => {
    const j = await db.get('SELECT * FROM books_journal WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.journal_id ?? input.id, 'Entry'), scope.workspaceId, scope.projectId]);
    if (!j) fail(404, 'Journal entry not found');
    const x = await db.get('SELECT * FROM books_exclusions WHERE workspace_id=? AND project_id=? AND source_kind=? AND source_id=? FOR UPDATE', [scope.workspaceId, scope.projectId, j.source_kind, Number(j.source_id)]);
    if (!x) fail(409, `${j.source_kind} #${j.source_id} is not removed from Books`);
    await db.run('DELETE FROM books_exclusions WHERE id=?', [x.id]);
    const r = await AGAIN[j.source_kind](db, scope, Number(j.source_id));
    await activity(db, scope, 'books.included', j.id, `${j.source_kind} #${j.source_id} included in Books again${r && r.id ? ` (entry #${r.id})` : ' (nothing to post: the record is gone or at zero)'}`);
    return { id: r && r.id ? r.id : Number(j.id) };
  });
}
